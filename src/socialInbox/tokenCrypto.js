/**
 * AES-256-GCM for Meta Page and user tokens, same scheme as
 * src/shopify/tokenCrypto.js with its own key.
 * Production must set SOCIAL_TOKEN_ENCRYPTION_KEY. Development falls back to
 * a process-local dev key.
 * @module src/socialInbox/tokenCrypto
 */

const crypto = require("crypto");

const ENC_PREFIX = "enc:v1:";

function isLive() {
  return (
    process.env.NODE_ENV === "production" ||
    String(process.env.APP_ENV || "").toLowerCase() === "live"
  );
}

function encryptionKey() {
  const raw = String(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || "");
  if (raw) return crypto.createHash("sha256").update(raw).digest();
  if (isLive()) {
    const error = new Error(
      "Set SOCIAL_TOKEN_ENCRYPTION_KEY before connecting a Facebook Page.",
    );
    error.status = 503;
    throw error;
  }
  return crypto.createHash("sha256").update("dev-only-social-token-key").digest();
}

function encryptToken(plaintext) {
  if (plaintext == null || plaintext === "") return null;
  const text = String(plaintext);
  if (text.startsWith(ENC_PREFIX)) return text;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString("base64")}`;
}

function decryptToken(stored) {
  if (stored == null || stored === "") return null;
  const text = String(stored);
  if (!text.startsWith(ENC_PREFIX)) return text;
  try {
    const payload = Buffer.from(text.slice(ENC_PREFIX.length), "base64");
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      encryptionKey(),
      payload.subarray(0, 12),
    );
    decipher.setAuthTag(payload.subarray(12, 28));
    return Buffer.concat([
      decipher.update(payload.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
  } catch (error) {
    const err = new Error(
      "Unable to decrypt the Facebook Page token. Check SOCIAL_TOKEN_ENCRYPTION_KEY, then reconnect the Page.",
    );
    err.status = 500;
    err.cause = error;
    throw err;
  }
}

module.exports = { ENC_PREFIX, encryptToken, decryptToken };
