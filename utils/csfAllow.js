/**
 * Add an IP to CSF Quick Allow (`csf -a`), the same action as WHM → CSF → Quick Allow.
 *
 * Live PM2 runs as the cPanel user (`kaprabazar`), not root. CSF refuses non-root
 * callers, so this helper retries with `sudo -n` when the direct call is denied.
 * Where CSF is not installed (local Windows/dev) every call resolves as "skipped".
 */
const { execFile } = require("child_process");
const fs = require("fs");
const fileLogger = require("./fileLogger");
const {
  normalizePublicIp,
  sanitizeComment,
} = require("./imunifyWhitelist");

const CSF_TIMEOUT_MS = 20000;
const CSF_CANDIDATES = [
  process.env.CSF_BIN,
  "csf",
  "/usr/sbin/csf",
  "/usr/bin/csf",
].filter(Boolean);

let resolvedBin = null;
let csfMissing = false;

function csfEnv() {
  const extra = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const current = process.env.PATH || process.env.Path || "";
  const sep = process.platform === "win32" ? ";" : ":";
  return {
    ...process.env,
    PATH: current ? `${extra}${sep}${current}` : extra,
  };
}

function runCsf(bin, args) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: CSF_TIMEOUT_MS, windowsHide: true, env: csfEnv() },
      (error, stdout, stderr) => {
        resolve({
          error,
          stdout: String(stdout || "").trim(),
          stderr: String(stderr || "").trim(),
        });
      },
    );
  });
}

function candidateBins() {
  if (process.env.CSF_BIN) return [process.env.CSF_BIN];
  return CSF_CANDIDATES.filter((bin, index, list) => list.indexOf(bin) === index);
}

function binLooksPresent(bin) {
  if (!bin.includes("/") && !bin.includes("\\")) return true;
  try {
    return fs.existsSync(bin);
  } catch {
    return false;
  }
}

function absoluteCsfBin(bin) {
  if (bin.includes("/") || bin.includes("\\")) return bin;
  if (fs.existsSync("/usr/sbin/csf")) return "/usr/sbin/csf";
  if (fs.existsSync("/usr/bin/csf")) return "/usr/bin/csf";
  return "/usr/sbin/csf";
}

function looksLikePrivilegeError(error, detail) {
  if (!error) return false;
  if (error.code === "EACCES" || error.code === "EPERM") return true;
  return /must be root|need to be root|permission denied|operation not permitted|access denied|not permitted/i.test(
    String(detail || ""),
  );
}

async function runCsfMaybeSudo(bin, args) {
  const first = await runCsf(bin, args);
  if (!first.error || first.error.code === "ENOENT") return first;

  const detail = first.stderr || first.stdout || first.error?.message || "";
  if (process.platform === "win32" || !looksLikePrivilegeError(first.error, detail)) {
    return first;
  }

  const sudoBin = absoluteCsfBin(bin);
  const sudo = await runCsf("sudo", ["-n", sudoBin, ...args]);
  if (sudo.error?.code === "ENOENT") return first;

  if (sudo.error) {
    const sudoDetail = sudo.stderr || sudo.stdout || sudo.error?.message || "";
    fileLogger.error("CSF Quick Allow sudo retry failed", {
      bin: sudoBin,
      detail: sudoDetail,
    });
    return {
      error: sudo.error,
      stdout: sudo.stdout,
      stderr:
        sudoDetail ||
        `CSF needs root. The API is not running as root, and passwordless sudo for ${sudoBin} is not available.`,
    };
  }
  return sudo;
}

/**
 * Allow `ip` in CSF (csf.allow + iptables ACCEPT).
 * Resolves { status: "added" | "already" | "skipped" | "failed", ip, message } — never rejects.
 */
async function quickAllowIp(ip, comment) {
  const cleanIp = normalizePublicIp(ip);
  if (!cleanIp) {
    return {
      status: "skipped",
      ip: String(ip || ""),
      message: "Not a public IP address.",
    };
  }
  if (csfMissing) {
    return {
      status: "skipped",
      ip: cleanIp,
      message: "CSF is not installed on this server.",
    };
  }

  const args = ["-a", cleanIp, sanitizeComment(comment) || "POS Quick Allow"];
  const bins = resolvedBin ? [resolvedBin] : candidateBins();
  let lastMissing = null;

  for (const bin of bins) {
    if (!binLooksPresent(bin)) continue;
    const { error, stdout, stderr } = await runCsfMaybeSudo(bin, args);
    if (error?.code === "ENOENT") {
      lastMissing = error;
      continue;
    }

    resolvedBin = bin;
    const detail = stderr || stdout || error?.message || "";

    if (error) {
      if (/already|exists/i.test(detail)) {
        return {
          status: "already",
          ip: cleanIp,
          message: "IP is already in CSF Quick Allow.",
        };
      }
      fileLogger.error("CSF Quick Allow failed", { ip: cleanIp, detail });
      const reason =
        detail.trim() ||
        `csf exited with ${error?.code ?? "unknown code"}${error?.signal ? ` (signal ${error.signal})` : ""} and printed nothing — the API user needs root or passwordless sudo for ${absoluteCsfBin(bin)}.`;
      return { status: "failed", ip: cleanIp, message: reason.slice(0, 300) };
    }

    if (/already|exists/i.test(stdout)) {
      fileLogger.info("CSF Quick Allow already present", { ip: cleanIp });
      return {
        status: "already",
        ip: cleanIp,
        message: stdout || "IP is already in CSF Quick Allow.",
      };
    }

    fileLogger.info("CSF Quick Allow added", { ip: cleanIp, comment });
    return {
      status: "added",
      ip: cleanIp,
      message: stdout || "IP added to CSF Quick Allow.",
    };
  }

  csfMissing = true;
  if (lastMissing) {
    return {
      status: "skipped",
      ip: cleanIp,
      message: "CSF is not installed on this server.",
    };
  }
  return {
    status: "skipped",
    ip: cleanIp,
    message: "CSF is not installed on this server.",
  };
}

module.exports = {
  quickAllowIp,
};
