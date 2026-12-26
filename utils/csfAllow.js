/**
 * Add an IP to CSF Quick Allow (`csf -a`), the same action as WHM → CSF → Quick Allow.
 *
 * pos_admin runs under root's pm2, so `csf` can be called directly.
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

function runCsf(bin, args) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: CSF_TIMEOUT_MS, windowsHide: true },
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
    const { error, stdout, stderr } = await runCsf(bin, args);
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
        `csf exited with ${error?.code ?? "unknown code"}${error?.signal ? ` (signal ${error.signal})` : ""} and printed nothing — check that Node runs as root and CSF is installed at ${bin}.`;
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
