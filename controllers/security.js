const {
  getClientIp,
  normalizePublicIp,
  unblockIp,
} = require("../utils/imunifyWhitelist");
const { quickAllowIp } = require("../utils/csfAllow");

function isAdmin(req) {
  const roles = req.user?.role;
  return Array.isArray(roles) && roles.includes("ADMIN");
}

/**
 * POST /security/whitelist-my-ip — admin unblocks an IP in Imunify360 (graylist removal +
 * whitelist). Body `{ ip }` targets another device (e.g. a blocked shop tablet, which cannot
 * reach the API itself); without it, the IP this request came from is used.
 */
async function whitelistMyIp(req, res) {
  if (!isAdmin(req)) {
    return res.status(403).json({
      success: false,
      message: "Only admins can whitelist IP addresses.",
    });
  }

  const rawTarget = String(req.body?.ip || "").trim();
  const ip = rawTarget ? normalizePublicIp(rawTarget) : getClientIp(req);
  if (!ip) {
    return res.status(422).json({
      success: false,
      status: "skipped",
      ip: rawTarget,
      message: rawTarget
        ? "Enter a valid public IP address."
        : "Could not determine a public IP for this connection.",
    });
  }

  const who = req.user?.email || "unknown user";
  const comment = rawTarget ? `POS unblock by ${who}` : `POS shop - ${who}`;
  const result = await unblockIp(ip, comment);
  const ok = result.status === "added" || result.status === "already";
  // 500, not 502: Cloudflare replaces origin 502/504 bodies with its own error
  // page, which hid the real Imunify/CSF message from the POS toast.
  return res.status(ok ? 200 : result.status === "failed" ? 500 : 422).json({
    success: ok,
    ...result,
  });
}

/**
 * POST /security/quick-allow — admin adds an IP to CSF Quick Allow (`csf -a`).
 * Body `{ ip, comment }` targets that address; without `ip`, the request IP is used.
 */
async function csfQuickAllow(req, res) {
  if (!isAdmin(req)) {
    return res.status(403).json({
      success: false,
      message: "Only admins can add IP addresses to CSF Quick Allow.",
    });
  }

  const rawTarget = String(req.body?.ip || "").trim();
  const ip = rawTarget ? normalizePublicIp(rawTarget) : getClientIp(req);
  if (!ip) {
    return res.status(422).json({
      success: false,
      status: "skipped",
      ip: rawTarget,
      message: rawTarget
        ? "Enter a valid public IP address."
        : "Could not determine a public IP for this connection.",
    });
  }

  const who = req.user?.email || "unknown user";
  const comment =
    String(req.body?.comment || "").trim() ||
    (rawTarget ? `POS Quick Allow by ${who}` : `POS shop - ${who}`);
  const result = await quickAllowIp(ip, comment);
  const ok = result.status === "added" || result.status === "already";
  // 500, not 502: Cloudflare replaces origin 502/504 bodies with its own error
  // page, which hid the real CSF message from the POS toast.
  return res.status(ok ? 200 : result.status === "failed" ? 500 : 422).json({
    success: ok,
    ...result,
  });
}

module.exports = { whitelistMyIp, csfQuickAllow };
