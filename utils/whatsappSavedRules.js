/**
 * Validate and shape saved WhatsApp Rules (extension Rules tab).
 * Filter/source checks reuse buildRuleMatch(); store ownership is checked
 * against this company's integrations.
 */
const mongoose = require("mongoose");
const Integration = require("../models/integration");
const { CALL_OUTCOMES, RuleError, buildRuleMatch } = require("./whatsappRules");

const NAME_MAX = 80;
const TEMPLATE_MAX = 2000;
const CALL_SCRIPT_MAX = 4000;
const NOTE_MAX = 1000;
const ACTIONS = ["message", "call"];
const DELAY_MIN = 5;
const DELAY_MAX = 3600;
const DEFAULT_MIN_DELAY = 30;
const DEFAULT_MAX_DELAY = 60;

function toObjectId(value) {
  const raw = String(value || "").trim();
  return mongoose.Types.ObjectId.isValid(raw) && /^[a-f0-9]{24}$/i.test(raw)
    ? new mongoose.Types.ObjectId(raw)
    : null;
}

function asId(value) {
  if (value == null || value === "") return "";
  return String(value);
}

function asIso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseInteger(value, label) {
  if (typeof value === "boolean" || value == null || value === "") {
    throw new RuleError(`${label} must be an integer`);
  }
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n)) throw new RuleError(`${label} must be an integer`);
  return n;
}

function parseName(value) {
  const name = String(value ?? "").trim();
  if (!name) throw new RuleError("Name is required");
  if (name.length > NAME_MAX) throw new RuleError(`Name must be at most ${NAME_MAX} characters`);
  return name;
}

function parseTemplate(value) {
  if (value == null) return "";
  if (typeof value !== "string") throw new RuleError("Template must be a string");
  if (value.length > TEMPLATE_MAX) {
    throw new RuleError(`Template must be at most ${TEMPLATE_MAX} characters`);
  }
  return value;
}

function parseAction(value) {
  if (value == null || value === "") return "message";
  if (!ACTIONS.includes(value)) throw new RuleError(`action must be one of: ${ACTIONS.join(", ")}`);
  return value;
}

function parseCallScript(value) {
  if (value == null) return "";
  if (typeof value !== "string") throw new RuleError("callScript must be a string");
  if (value.length > CALL_SCRIPT_MAX) {
    throw new RuleError(`callScript must be at most ${CALL_SCRIPT_MAX} characters`);
  }
  return value;
}

function parseAiAgent(value) {
  if (value == null) return false;
  if (typeof value !== "boolean") throw new RuleError("aiAgent must be true or false");
  return value;
}

function parseDelays(minDelay, maxDelay) {
  const min = parseInteger(minDelay, "minDelay");
  const max = parseInteger(maxDelay, "maxDelay");
  if (min < DELAY_MIN || max > DELAY_MAX || min > max) {
    throw new RuleError(`Delays must be integers with ${DELAY_MIN} ≤ minDelay ≤ maxDelay ≤ ${DELAY_MAX}`);
  }
  return { minDelay: min, maxDelay: max };
}

function parseSource(source) {
  const type = String(source?.type || "all");
  if (type === "all") return { type: "all", id: "" };
  if (type === "store") {
    const id = String(source?.id || "").trim();
    if (!toObjectId(id)) throw new RuleError("Choose a valid store");
    return { type: "store", id };
  }
  throw new RuleError(`Unknown source: ${type}`);
}

function parseFilters(filters) {
  if (filters == null) return [];
  if (!Array.isArray(filters)) throw new RuleError("Filters must be an array");
  return filters.map((f) => {
    const row = {
      field: String(f?.field || ""),
      op: String(f?.op || ""),
    };
    if (f && Object.prototype.hasOwnProperty.call(f, "value")) row.value = f.value;
    if (f?.join != null && f.join !== "") row.join = String(f.join).toLowerCase();
    return row;
  });
}

function parseDedupe(value, fallback = true) {
  if (value == null) return fallback;
  return value !== false;
}

async function assertStoreOwned(companyId, source) {
  if (source?.type !== "store") return;
  const id = toObjectId(source.id);
  if (!id) throw new RuleError("Choose a valid store");
  const store = await Integration.findOne({
    _id: id,
    company_id: companyId,
    deletedAt: null,
  })
    .select("_id")
    .lean();
  if (!store) throw new RuleError("Choose a valid store");
}

/**
 * Build a full rule payload. `partial` merges onto `existing` for PATCH.
 */
async function parseSavedRule(companyId, body = {}, { existing = null, partial = false } = {}) {
  const src = body && typeof body === "object" ? body : {};
  const base = existing || {};

  const name = partial && !Object.prototype.hasOwnProperty.call(src, "name")
    ? parseName(base.name)
    : parseName(src.name);

  const source = partial && !Object.prototype.hasOwnProperty.call(src, "source")
    ? parseSource(base.source)
    : parseSource(src.source || { type: "all" });

  const filters = partial && !Object.prototype.hasOwnProperty.call(src, "filters")
    ? parseFilters(base.filters)
    : parseFilters(src.filters);

  const dedupeByPhone = partial && !Object.prototype.hasOwnProperty.call(src, "dedupeByPhone")
    ? parseDedupe(base.dedupeByPhone, true)
    : parseDedupe(src.dedupeByPhone, true);

  const has = (key) => Object.prototype.hasOwnProperty.call(src, key);
  const pick = (key, parse, fallback) => (partial && !has(key) ? parse(base[key] ?? fallback) : parse(src[key] ?? fallback));

  const action = pick("action", parseAction, "message");
  const template = pick("template", parseTemplate, "");
  const callScript = pick("callScript", parseCallScript, "");
  const aiAgent = pick("aiAgent", parseAiAgent, false);
  if (action === "message" && !template.trim()) throw new RuleError("Template is required for message rules");

  const delays = parseDelays(
    partial && !Object.prototype.hasOwnProperty.call(src, "minDelay")
      ? (base.minDelay ?? DEFAULT_MIN_DELAY)
      : (src.minDelay ?? DEFAULT_MIN_DELAY),
    partial && !Object.prototype.hasOwnProperty.call(src, "maxDelay")
      ? (base.maxDelay ?? DEFAULT_MAX_DELAY)
      : (src.maxDelay ?? DEFAULT_MAX_DELAY),
  );

  buildRuleMatch(companyId, { source, filters, dedupeByPhone });
  await assertStoreOwned(companyId, source);

  return { name, source, filters, dedupeByPhone, action, template, callScript, aiAgent, ...delays };
}

function parseRunBody(body = {}) {
  const status = String(body.status ?? "").trim();
  if (!status) throw new RuleError("status is required");
  const counts = {};
  for (const key of ["sent", "failed", "notOnWa", "total"]) {
    const n = parseInteger(body[key], key);
    if (n < 0) throw new RuleError(`${key} must be a non-negative integer`);
    counts[key] = n;
  }
  return { status, ...counts };
}

/** Body of POST /api/chat/rules/:id/call-result. */
function parseCallResult(body = {}) {
  const src = body && typeof body === "object" ? body : {};
  const orderId = toObjectId(src.orderId);
  if (!orderId) throw new RuleError("orderId is required");
  const outcome = String(src.outcome ?? "");
  if (!CALL_OUTCOMES.includes(outcome)) {
    throw new RuleError(`outcome must be one of: ${CALL_OUTCOMES.join(", ")}`);
  }
  if (src.phone != null && typeof src.phone !== "string") throw new RuleError("phone must be a string");
  let durationSec = null;
  if (src.durationSec != null && src.durationSec !== "") {
    durationSec = parseInteger(src.durationSec, "durationSec");
    if (durationSec < 0) throw new RuleError("durationSec must be a non-negative integer");
  }
  if (src.note != null && typeof src.note !== "string") throw new RuleError("note must be a string");
  const note = String(src.note ?? "").trim();
  if (note.length > NOTE_MAX) throw new RuleError(`note must be at most ${NOTE_MAX} characters`);
  return { orderId, outcome, phone: String(src.phone ?? "").trim(), durationSec, note };
}

function parseUpdatedAt(value) {
  if (value == null || value === "") throw new RuleError("updatedAt is required");
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new RuleError("updatedAt is invalid");
  return d;
}

function presentRule(doc) {
  if (!doc) return null;
  const lastRun = doc.lastRun && (doc.lastRun.status || doc.lastRun.finishedAt)
    ? {
        status: String(doc.lastRun.status || ""),
        sent: Number(doc.lastRun.sent) || 0,
        failed: Number(doc.lastRun.failed) || 0,
        notOnWa: Number(doc.lastRun.notOnWa) || 0,
        total: Number(doc.lastRun.total) || 0,
        finishedAt: asIso(doc.lastRun.finishedAt),
        by: asId(doc.lastRun.by),
      }
    : null;
  const sourceType = doc.source?.type === "store" ? "store" : "all";
  return {
    _id: asId(doc._id),
    name: String(doc.name || ""),
    source: sourceType === "store"
      ? { type: "store", id: String(doc.source?.id || "") }
      : { type: "all" },
    filters: Array.isArray(doc.filters) ? doc.filters.map((f) => {
      const row = { field: f.field, op: f.op };
      if (f.value !== undefined) row.value = f.value;
      if (f.join) row.join = f.join;
      return row;
    }) : [],
    dedupeByPhone: doc.dedupeByPhone !== false,
    action: doc.action === "call" ? "call" : "message",
    template: String(doc.template || ""),
    callScript: String(doc.callScript || ""),
    aiAgent: doc.aiAgent === true,
    minDelay: Number(doc.minDelay) || DEFAULT_MIN_DELAY,
    maxDelay: Number(doc.maxDelay) || DEFAULT_MAX_DELAY,
    lastCount: Number(doc.lastCount) || 0,
    lastRun,
    created_by: asId(doc.created_by),
    updated_by: asId(doc.updated_by),
    createdAt: asIso(doc.createdAt),
    updatedAt: asIso(doc.updatedAt),
  };
}

module.exports = {
  parseCallResult,
  parseSavedRule,
  parseRunBody,
  parseUpdatedAt,
  presentRule,
  toObjectId,
};
