/**
 * WhatsApp Rules (extension campaign builder): turn a rule body into a
 * company-scoped order query, plus phone/recipient helpers.
 *
 * Rule body:
 *   {
 *     source:  { type: "all" } | { type: "store", id: "<integrationId>" },
 *     filters: [{ field, op, value }],   // all AND-ed
 *     dedupeByPhone: true,
 *   }
 *
 * Filters (spec op first; the aliases after it are accepted too):
 *   tracking        missing | has          (courier_tracking_number, aliases tracking_number / tracking_id)
 *   tag             has | missing (not_has) value: tag
 *   no_tags         none                   orders with no tags at all
 *   order_status    eq (is) | is_not        value: status or [statuses]
 *   city            eq (is) | contains | is_not   value: text (case-insensitive)
 *   payment_method  eq (is) | is_not        value: account id (payment_method_accounts_id)
 *   order_age       within                 value: positive whole hours, e.g. "24"
 *   order_date      between                value: "YYYY-MM-DD..YYYY-MM-DD" (inclusive, store TZ or Asia/Karachi)
 *   last_call_outcome eq (is) | is_not     value: answered | no_answer | busy | failed (or a list);
 *                                          is_not also matches orders never called
 */
const mongoose = require("mongoose");

const TRACKING_FIELDS = ["courier_tracking_number", "tracking_number", "tracking_id"];
const NON_BLANK = /\S/;
const MAX_FILTERS = 20;
const DEFAULT_TIMEZONE = "Asia/Karachi";
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const CALL_OUTCOMES = ["answered", "no_answer", "busy", "failed"];

class RuleError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toObjectId(value) {
  const raw = String(value || "").trim();
  return mongoose.Types.ObjectId.isValid(raw) && /^[a-f0-9]{24}$/i.test(raw)
    ? new mongoose.Types.ObjectId(raw)
    : null;
}

function listValue(value) {
  const list = (Array.isArray(value) ? value : [value])
    .map((v) => String(v ?? "").trim())
    .filter(Boolean);
  if (!list.length) throw new RuleError("Filter value is required");
  return list;
}

/** Same rule as OMS "Does not have a tracking number": missing, null or blank. */
function trackingCriteria(op) {
  const present = TRACKING_FIELDS.map((field) => ({ [field]: { $regex: NON_BLANK } }));
  if (op === "has") return { $or: present };
  if (op === "missing") return { $nor: present };
  throw new RuleError(`Unknown tracking operator: ${op}`);
}

function isValidTimeZone(tz) {
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function resolveTimeZone(rule = {}) {
  const tz = String(rule.timezone || "").trim();
  return tz && isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
}

function parseYmd(value, label) {
  const raw = String(value || "").trim();
  if (!YMD.test(raw)) throw new RuleError(`${label} must be a date like 2026-12-31`);
  const [year, month, day] = raw.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    throw new RuleError(`${label} is not a real date`);
  }
  return raw;
}

/** Offset of `timeZone` at `utcMs`: local clock interpreted as UTC, minus the instant. */
function timeZoneOffsetMs(utcMs, timeZone) {
  const whole = utcMs - (utcMs % 1000);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(whole));
  const num = (type) => Number(parts.find((p) => p.type === type)?.value);
  const hour = num("hour") === 24 ? 0 : num("hour");
  const asUtc = Date.UTC(num("year"), num("month") - 1, num("day"), hour, num("minute"), num("second"));
  return asUtc - whole;
}

/** Instant of a local wall time in `timeZone`. */
function zonedLocalTime(ymd, hour, minute, second, ms, timeZone) {
  const [year, month, day] = ymd.split("-").map(Number);
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  let utc = wallAsUtc - timeZoneOffsetMs(wallAsUtc, timeZone);
  utc = wallAsUtc - timeZoneOffsetMs(utc, timeZone);
  return new Date(utc + ms);
}

function noTagsCriteria(op) {
  if (op !== "none") throw new RuleError(`Unknown no_tags operator: ${op}`);
  return {
    $or: [
      { tags: { $exists: false } },
      { tags: null },
      { tags: { $eq: [] } },
      { tags: "" },
      { tags: { $regex: /^\s*$/ } },
    ],
  };
}

function orderAgeCriteria(op, value) {
  if (op !== "within") throw new RuleError(`Unknown order_age operator: ${op}`);
  const raw = String(value ?? "").trim();
  if (!/^[1-9]\d*$/.test(raw)) throw new RuleError("order_age must be a positive whole number of hours");
  const hours = Number(raw);
  return { createdAt: { $gte: new Date(Date.now() - hours * 60 * 60 * 1000) } };
}

function orderDateCriteria(op, value, timeZone) {
  if (op !== "between") throw new RuleError(`Unknown order_date operator: ${op}`);
  const raw = String(value ?? "").trim();
  const parts = raw.split("..");
  if (parts.length !== 2) throw new RuleError("order_date must look like 2026-12-31..2027-01-01");
  const from = parseYmd(parts[0], "order_date from");
  const to = parseYmd(parts[1], "order_date to");
  if (from > to) throw new RuleError("order_date from must be on or before to");
  return {
    createdAt: {
      $gte: zonedLocalTime(from, 0, 0, 0, 0, timeZone),
      $lte: zonedLocalTime(to, 23, 59, 59, 999, timeZone),
    },
  };
}

const OP_ALIASES = { is: "eq", not_has: "missing" };

function normalizeOp(op) {
  const raw = String(op || "");
  return OP_ALIASES[raw] || raw;
}

function filterCriteria(filter, timeZone = DEFAULT_TIMEZONE) {
  const field = String(filter?.field || "");
  const op = normalizeOp(filter?.op);
  switch (field) {
    case "tracking":
      return trackingCriteria(op);
    case "no_tags":
      return noTagsCriteria(op);
    case "order_age":
      return orderAgeCriteria(op, filter?.value);
    case "order_date":
      return orderDateCriteria(op, filter?.value, timeZone);
    case "tag": {
      const [tag] = listValue(filter.value);
      if (op === "has") return { tags: tag };
      if (op === "missing") return { tags: { $ne: tag } };
      break;
    }
    case "order_status": {
      const statuses = listValue(filter.value);
      if (op === "eq") return { order_status: { $in: statuses } };
      if (op === "is_not") return { order_status: { $nin: statuses } };
      break;
    }
    case "city": {
      const [city] = listValue(filter.value);
      const text = escapeRegex(city);
      if (op === "eq") return { city: { $regex: new RegExp(`^\\s*${text}\\s*$`, "i") } };
      if (op === "is_not") return { city: { $not: new RegExp(`^\\s*${text}\\s*$`, "i") } };
      if (op === "contains") return { city: { $regex: new RegExp(text, "i") } };
      break;
    }
    case "payment_method": {
      const ids = listValue(filter.value).map(toObjectId);
      if (ids.some((id) => !id)) throw new RuleError("Invalid payment method");
      if (op === "eq") return { payment_method_accounts_id: { $in: ids } };
      if (op === "is_not") return { payment_method_accounts_id: { $nin: ids } };
      break;
    }
    case "last_call_outcome": {
      const outcomes = listValue(filter.value);
      const bad = outcomes.find((o) => !CALL_OUTCOMES.includes(o));
      if (bad) throw new RuleError(`Unknown call outcome: ${bad}`);
      if (op === "eq") return { last_call_outcome: { $in: outcomes } };
      if (op === "is_not") return { last_call_outcome: { $nin: outcomes } };
      break;
    }
    default:
      throw new RuleError(`Unknown filter field: ${field || "(empty)"}`);
  }
  throw new RuleError(`Unknown ${field} operator: ${op}`);
}

function sourceCriteria(source) {
  const type = String(source?.type || "all");
  if (type === "all") return null;
  if (type === "store") {
    const id = toObjectId(source.id);
    if (!id) throw new RuleError("Choose a valid store");
    return { integration_id: id };
  }
  throw new RuleError(`Unknown source: ${type}`);
}

/**
 * Combine filters with their `join` ("and" | "or", joining each to the one
 * before; the first filter's join is ignored). AND binds tighter than OR:
 * A AND B OR C AND D  →  (A and B) or (C and D).
 */
function filterLogic(filters, timeZone = DEFAULT_TIMEZONE) {
  const groups = [];
  filters.forEach((f, i) => {
    const join = String(f?.join || "and").toLowerCase();
    if (join !== "and" && join !== "or") throw new RuleError(`Unknown join: ${f.join}`);
    if (i === 0 || join === "and") {
      if (!groups.length) groups.push([]);
      groups[groups.length - 1].push(filterCriteria(f, timeZone));
    } else {
      groups.push([filterCriteria(f, timeZone)]);
    }
  });
  if (!groups.length) return null;
  const parts = groups.map((g) => (g.length === 1 ? g[0] : { $and: g }));
  return parts.length === 1 ? parts[0] : { $or: parts };
}

/**
 * Mongo match for the source plus the first `upTo` filters (all of them by
 * default). company_id always comes from the caller (the logged-in user).
 */
function buildRuleMatch(companyId, rule = {}, upTo) {
  if (!companyId) throw new RuleError("company_id is required");
  const filters = Array.isArray(rule.filters) ? rule.filters : [];
  if (filters.length > MAX_FILTERS) throw new RuleError(`At most ${MAX_FILTERS} rules`);
  const used = upTo == null ? filters : filters.slice(0, upTo);
  const and = [];
  const source = sourceCriteria(rule.source);
  if (source) and.push(source);
  const logic = filterLogic(used, resolveTimeZone(rule));
  if (logic) and.push(logic);
  const match = { company_id: companyId, deletedAt: null };
  if (and.length) match.$and = and;
  return match;
}

/** Pakistan numbers: 03xx… / 3xx… / 0092… → 92…; same as chat.js. "" when unusable. */
function normalizeRecipientPhone(value) {
  let digits = String(value || "").trim().replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `92${digits.slice(1)}`;
  if (!digits.startsWith("92") && digits.length === 10 && digits.startsWith("3")) {
    digits = `92${digits}`;
  }
  return digits.length >= 10 && digits.length <= 15 ? digits : "";
}

function trackingOf(order) {
  for (const field of TRACKING_FIELDS) {
    const v = String(order?.[field] ?? "").trim();
    if (v) return v;
  }
  return "";
}

/** One send-list row (camelCase, as the Rules API returns it). */
function recipientFromOrder(order, storeName = "") {
  return {
    orderId: String(order._id),
    orderNo: String(order.order_no || "").trim(),
    customerName: String(order.name || "").trim(),
    phone: normalizeRecipientPhone(order.phone),
    customerPhone: String(order.phone || "").trim(),
    orderStatus: String(order.order_status || "").trim(),
    city: String(order.city || "").trim(),
    address: String(order.address || "").trim(),
    orderTotal: Number(order.total_amount) || 0,
    // Delivery line for {order_details}; omitted when there is no charge.
    deliveryCharge: Number(order.shipment) > 0 ? Number(order.shipment) : null,
    storeName,
    trackingId: trackingOf(order),
    tags: Array.isArray(order.tags) ? order.tags : [],
  };
}

/** Human label for a step in the count breakdown ("Does not have tracking id"). */
function filterLabel(filter, { paymentNameOf = (id) => id } = {}) {
  const op = normalizeOp(filter?.op);
  const value = Array.isArray(filter?.value) ? filter.value.join(", ") : String(filter?.value ?? "");
  switch (filter?.field) {
    case "tracking":
      return op === "has" ? "Has tracking id" : "Does not have tracking id";
    case "tag":
      return op === "missing" ? `Does not have tag ${value}` : `Has tag ${value}`;
    case "no_tags":
      return "Has no tags";
    case "order_age":
      return `Placed in the last ${value} hours`;
    case "order_date":
      return `Order date ${value}`;
    case "order_status":
      return op === "is_not" ? `Order status is not ${value}` : `Order status is ${value}`;
    case "city":
      if (op === "contains") return `City contains ${value}`;
      return op === "is_not" ? `City is not ${value}` : `City is ${value}`;
    case "last_call_outcome":
      return op === "is_not" ? `Last call was not ${value}` : `Last call was ${value}`;
    case "payment_method": {
      const name = paymentNameOf(value) || value;
      return op === "is_not" ? `Payment method is not ${name}` : `Payment method is ${name}`;
    }
    default:
      return String(filter?.field || "Rule");
  }
}

/**
 * Walk orders in order and keep the usable ones. `seenPhones` carries across
 * batches so a phone is sent once per campaign when dedupe is on.
 */
function pickRecipients(orders, { dedupeByPhone = true, seenPhones = new Set(), storeNameOf = () => "" } = {}) {
  const recipients = [];
  let skippedNoPhone = 0;
  let duplicates = 0;
  for (const order of orders) {
    const r = recipientFromOrder(order, storeNameOf(order));
    if (!r.phone) {
      skippedNoPhone += 1;
      continue;
    }
    if (dedupeByPhone) {
      if (seenPhones.has(r.phone)) {
        duplicates += 1;
        continue;
      }
      seenPhones.add(r.phone);
    }
    recipients.push(r);
  }
  return { recipients, skippedNoPhone, duplicates };
}

module.exports = {
  CALL_OUTCOMES,
  DEFAULT_TIMEZONE,
  RuleError,
  TRACKING_FIELDS,
  buildRuleMatch,
  filterCriteria,
  filterLabel,
  normalizeRecipientPhone,
  pickRecipients,
  recipientFromOrder,
  resolveTimeZone,
  trackingOf,
  zonedLocalTime,
};
