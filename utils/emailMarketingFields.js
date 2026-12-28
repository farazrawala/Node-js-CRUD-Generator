/**
 * Email Marketing body parsing (SMTP, templates, campaigns) and API presenters.
 * Parsers throw RuleError (400) with a message the POS can show as is.
 */
const mongoose = require("mongoose");
const { RuleError, normalizeEmail } = require("./emailMarketingRules");
const { encryptSecret } = require("./emailMarketingCrypto");

function has(body, key) {
  return Object.prototype.hasOwnProperty.call(body || {}, key) && body[key] !== undefined;
}

function text(value) {
  return String(value ?? "").trim();
}

function requireLength(value, label, min, max) {
  const v = text(value);
  if (v.length < min) throw new RuleError(`${label} is required`);
  if (v.length > max) throw new RuleError(`${label} can be at most ${max} characters`);
  return v;
}

function toBool(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

function toObjectId(value) {
  const raw = text(value);
  return /^[a-f0-9]{24}$/i.test(raw) ? new mongoose.Types.ObjectId(raw) : null;
}

// ---- SMTP ------------------------------------------------------------------

/**
 * Fields to $set for an SMTP connection. `partial` (PATCH) validates only the
 * fields sent; a missing or empty password keeps the stored one.
 */
function parseSmtp(body = {}, { partial = false } = {}) {
  const out = {};
  const need = (key) => !partial || has(body, key);

  if (need("name")) out.name = requireLength(body.name, "name", 1, 80);
  if (need("host")) {
    out.host = requireLength(body.host, "host", 1, 255);
    if (/\s|\//.test(out.host)) throw new RuleError("host must be a server name like smtp.gmail.com");
  }
  if (has(body, "port") || !partial) {
    const port = has(body, "port") && body.port !== "" ? Number(body.port) : 465;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RuleError("port must be a whole number from 1 to 65535");
    out.port = port;
  }
  if (has(body, "secure")) out.secure = toBool(body.secure);
  else if (!partial) out.secure = out.port === 465;
  if (need("username")) out.username = requireLength(body.username, "username", 1, 255);
  if (!partial || text(body.password)) {
    const password = String(body.password ?? "");
    if (!password) throw new RuleError("password is required");
    if (password.length > 500) throw new RuleError("password is too long");
    out.password = encryptSecret(password);
  }
  if (need("from_email")) {
    out.from_email = normalizeEmail(body.from_email);
    if (!out.from_email) throw new RuleError("from_email must be a valid email address");
  }
  if (has(body, "from_name")) out.from_name = requireLength(body.from_name || " ", "from_name", 0, 120);
  if (has(body, "reply_to")) {
    const raw = text(body.reply_to);
    out.reply_to = raw ? normalizeEmail(raw) : "";
    if (raw && !out.reply_to) throw new RuleError("reply_to must be a valid email address");
  }
  if (has(body, "is_default")) out.is_default = toBool(body.is_default);
  if (has(body, "status")) {
    if (!["active", "inactive"].includes(body.status)) throw new RuleError("status must be active or inactive");
    out.status = body.status;
  }
  return out;
}

/** SMTP as the API returns it: never the password. */
function presentSmtp(doc) {
  if (!doc) return null;
  return {
    _id: String(doc._id),
    name: doc.name,
    host: doc.host,
    port: doc.port,
    secure: Boolean(doc.secure),
    username: doc.username,
    hasPassword: Boolean(doc.password) || doc.hasPassword === true,
    from_email: doc.from_email,
    from_name: doc.from_name || "",
    reply_to: doc.reply_to || "",
    is_default: Boolean(doc.is_default),
    status: doc.status || "active",
    last_tested_at: doc.last_tested_at || null,
    last_test_status: doc.last_test_status || null,
    last_test_error: doc.last_test_error || "",
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// ---- templates -------------------------------------------------------------

/**
 * Keeps normal email HTML; removes <script>, inline event handlers
 * (onclick=…), javascript: links and other active content.
 */
function sanitizeHtml(html) {
  let out = String(html ?? "");
  let before;
  do {
    before = out;
    out = out
      .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<script\b[^>]*\/?>/gi, "")
      .replace(/<\/?(iframe|object|embed|applet|frame|frameset|base|meta)\b[^>]*>/gi, "")
      .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/(href|src|action|formaction|background)\s*=\s*(["']?)\s*(javascript|vbscript|data:text\/html)[^"'\s>]*\2/gi, '$1="#"');
  } while (out !== before);
  return out;
}

function parseTemplateContent(body = {}, { partial = false, required = true } = {}) {
  const out = {};
  const need = (key) => (!partial && required) || has(body, key);
  if (need("subject")) {
    out.subject = requireLength(body.subject, "subject", 1, 180);
    if (/[\r\n]/.test(out.subject)) throw new RuleError("subject must be one line");
  }
  if (need("html")) {
    const html = String(body.html ?? "");
    if (!html.trim()) throw new RuleError("html is required");
    if (html.length > 200000) throw new RuleError("html can be at most 200000 characters");
    out.html = sanitizeHtml(html);
  }
  if (has(body, "text")) {
    const t = String(body.text ?? "");
    if (t.length > 200000) throw new RuleError("text can be at most 200000 characters");
    out.text = t;
  }
  return out;
}

function parseTemplate(body = {}, { partial = false } = {}) {
  const out = parseTemplateContent(body, { partial });
  if (!partial || has(body, "name")) out.name = requireLength(body.name, "name", 1, 80);
  if (has(body, "status")) {
    if (!["active", "inactive"].includes(body.status)) throw new RuleError("status must be active or inactive");
    out.status = body.status;
  }
  return out;
}

function presentTemplate(doc) {
  if (!doc) return null;
  return {
    _id: String(doc._id),
    name: doc.name,
    subject: doc.subject,
    html: doc.html,
    text: doc.text || "",
    status: doc.status || "active",
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// ---- campaigns -------------------------------------------------------------

function parseScheduledAt(value) {
  if (value === null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new RuleError("scheduled_at must be a date and time");
  return date;
}

function presentCampaign(doc) {
  if (!doc) return null;
  const rule = doc.rule || {};
  return {
    _id: String(doc._id),
    name: doc.name,
    smtp_id: doc.smtp_id ? String(doc.smtp_id) : "",
    template_id: doc.template_id ? String(doc.template_id) : null,
    subject: doc.subject,
    html: doc.html,
    text: doc.text || "",
    rule: {
      source: { type: rule.source?.type || "all", ...(rule.source?.type === "store" ? { id: rule.source.id } : {}) },
      filters: (rule.filters || []).map((f) => ({ field: f.field, op: f.op, value: f.value, join: f.join || "and" })),
      date_from: rule.date_from || "",
      date_to: rule.date_to || "",
      dedupeByEmail: rule.dedupeByEmail !== false,
    },
    status: doc.status,
    scheduled_at: doc.scheduled_at || null,
    lastCount: doc.lastCount || 0,
    stats: {
      total: doc.stats?.total || 0,
      sent: doc.stats?.sent || 0,
      failed: doc.stats?.failed || 0,
      skipped: doc.stats?.skipped || 0,
    },
    started_at: doc.started_at || null,
    finished_at: doc.finished_at || null,
    last_error: doc.last_error || "",
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

module.exports = {
  has,
  parseCampaignName: (value) => requireLength(value, "name", 1, 80),
  parseScheduledAt,
  parseSmtp,
  parseTemplate,
  parseTemplateContent,
  presentCampaign,
  presentSmtp,
  presentTemplate,
  sanitizeHtml,
  toObjectId,
};
