/**
 * Signed OAuth state and Meta webhook signature checks.
 * @module src/socialInbox/signatures
 */

const crypto = require("crypto");

const STATE_TTL_SEC = 15 * 60;

function timingSafeEqualText(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

function hmacBase64Url(secret, text) {
  return crypto.createHmac("sha256", secret).update(text).digest("base64url");
}

/**
 * State = base64url(JSON payload) + "." + HMAC. Carries company_id, user_id,
 * a nonce, and an expiry. The secret is the app secret, so the browser cannot
 * forge a state for another company.
 */
function signState(payload, secret, nowSec = Math.trunc(Date.now() / 1000)) {
  if (!secret) throw new Error("State secret is required");
  const body = Buffer.from(
    JSON.stringify({
      ...payload,
      nonce: crypto.randomBytes(12).toString("hex"),
      exp: nowSec + STATE_TTL_SEC,
    }),
  ).toString("base64url");
  return `${body}.${hmacBase64Url(secret, body)}`;
}

/** Returns the payload, or null when the signature is wrong or expired. */
function verifyState(state, secret, nowSec = Math.trunc(Date.now() / 1000)) {
  const [body, signature] = String(state || "").split(".");
  if (!body || !signature || !secret) return null;
  if (!timingSafeEqualText(hmacBase64Url(secret, body), signature)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || !Number.isFinite(payload.exp) || payload.exp < nowSec) return null;
  if (!payload.company_id || !payload.user_id) return null;
  return payload;
}

/** Meta sends `X-Hub-Signature-256: sha256=<hex HMAC of raw body>`. */
function verifyWebhookSignature(rawBody, header, appSecret) {
  const value = String(header || "");
  if (!value.startsWith("sha256=") || !appSecret || rawBody == null) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody));
  const digest = crypto.createHmac("sha256", appSecret).update(body).digest("hex");
  return timingSafeEqualText(digest, value.slice("sha256=".length));
}

/** GET handshake. Returns the challenge to echo, or null. */
function verifyWebhookHandshake(query, verifyToken) {
  const mode = query?.["hub.mode"];
  const token = query?.["hub.verify_token"];
  const challenge = query?.["hub.challenge"];
  if (mode !== "subscribe" || !verifyToken || challenge == null) return null;
  if (!timingSafeEqualText(token, verifyToken)) return null;
  return String(challenge);
}

module.exports = {
  STATE_TTL_SEC,
  signState,
  verifyState,
  verifyWebhookSignature,
  verifyWebhookHandshake,
};
