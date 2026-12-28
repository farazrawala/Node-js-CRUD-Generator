/**
 * AES-256-GCM for Email Marketing SMTP passwords (same scheme as
 * src/socialInbox/tokenCrypto.js, with its own key).
 * Production must set EMAIL_SMTP_ENCRYPTION_KEY; development falls back to a
 * fixed dev key. Never log the plaintext.
 */
const crypto = require("crypto");

const ENC_PREFIX = "enc:v1:";

function isLive() {
  return process.env.NODE_ENV === "production" || String(process.env.APP_ENV || "").toLowerCase() === "live";
}

function encryptionKey() {
  const raw = String(process.env.EMAIL_SMTP_ENCRYPTION_KEY || "");
  if (raw) return crypto.createHash("sha256").update(raw).digest();
  if (isLive()) {
    const error = new Error("Email marketing is not configured on the server (EMAIL_SMTP_ENCRYPTION_KEY).");
    error.status = 503;
    throw error;
  }
  return crypto.createHash("sha256").update("dev-only-email-smtp-key").digest();
}

function encryptSecret(plaintext) {
  const text = String(plaintext ?? "");
  if (!text) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return `${ENC_PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")}`;
}

function decryptSecret(stored) {
  const text = String(stored ?? "");
  if (!text.startsWith(ENC_PREFIX)) return text;
  try {
    const payload = Buffer.from(text.slice(ENC_PREFIX.length), "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), payload.subarray(0, 12));
    decipher.setAuthTag(payload.subarray(12, 28));
    return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    const error = new Error("Could not read the saved SMTP password. Enter it again on the SMTP connection.");
    error.status = 400;
    throw error;
  }
}

module.exports = { ENC_PREFIX, encryptSecret, decryptSecret };
