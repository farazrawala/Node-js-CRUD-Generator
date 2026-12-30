/**
 * Email Marketing recipient rules. The filter engine is WhatsApp Rules'
 * buildRuleMatch() (utils/whatsappRules.js); this adds a createdAt date range,
 * stricter rule validation, email checks and {placeholder} filling.
 *
 * Rule body:
 *   { source: { type: "all" } | { type: "store", id }
 *           | { type: "abandoned_checkout" } | { type: "abandoned_checkout_store", id },
 *     filters: [{ field, op, value, join }],   // AND binds tighter than OR
 *     date_from: "2026-12-01", date_to: "2026-12-28",   // inclusive, on order createdAt
 *     dedupeByEmail: true }
 */
const { RuleError, buildRuleMatch, filterLabel, recipientFromOrder } = require("./whatsappRules");

const FIELDS = ["tracking", "tag", "order_status", "city", "payment_method"];
/** Sources that read abandoned_checkout (status "open") instead of order. */
const CHECKOUT_SOURCES = ["abandoned_checkout", "abandoned_checkout_store"];
const SOURCE_TYPES = ["all", "store", ...CHECKOUT_SOURCES];
/** Only city filters make sense on a checkout. */
const CHECKOUT_FIELDS = ["city"];

function isCheckoutSource(rule) {
  return CHECKOUT_SOURCES.includes(String(rule?.source?.type || ""));
}
const OPS = ["has", "missing", "eq", "is_not", "contains"];
const MAX_FILTERS = 20;
/** Day boundaries for date_from / date_to. Pakistan time unless overridden. */
const DAY_OFFSET = /^[+-]\d{2}:\d{2}$/.test(String(process.env.EMAIL_MARKETING_TZ_OFFSET || ""))
  ? process.env.EMAIL_MARKETING_TZ_OFFSET
  : "+05:00";
const EMAIL_RE = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[a-z]{2,}$/i;

function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : "";
}

function parseDay(value, label, endOfDay) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}${DAY_OFFSET}`)
    : new Date(raw);
  if (Number.isNaN(day.getTime())) throw new RuleError(`${label} must be a date like 2026-12-28`);
  return day;
}

/**
 * Validates and normalizes a rule body. Throws RuleError (400).
 * Store ownership is checked by the caller (needs the database).
 */
function parseRule(body = {}) {
  const src = body.source || { type: "all" };
  const type = String(src.type || "all");
  if (!SOURCE_TYPES.includes(type)) throw new RuleError(`source.type must be one of ${SOURCE_TYPES.join(", ")}`);
  const needsId = type === "store" || type === "abandoned_checkout_store";
  const source = needsId ? { type, id: String(src.id || "").trim() } : { type, id: "" };
  if (needsId && !/^[a-f0-9]{24}$/i.test(source.id)) throw new RuleError("Choose a valid store");
  const checkout = CHECKOUT_SOURCES.includes(type);

  if (body.filters != null && !Array.isArray(body.filters)) throw new RuleError("filters must be a list");
  const rawFilters = body.filters || [];
  if (rawFilters.length > MAX_FILTERS) throw new RuleError(`At most ${MAX_FILTERS} filters`);
  const filters = rawFilters.map((f, i) => {
    const field = String(f?.field || "");
    const op = String(f?.op || "");
    const join = String(f?.join || "and").toLowerCase();
    if (!FIELDS.includes(field)) throw new RuleError(`Filter ${i + 1}: field must be one of ${FIELDS.join(", ")}`);
    if (checkout && !CHECKOUT_FIELDS.includes(field)) {
      throw new RuleError(`Filter ${i + 1}: ${field} does not apply to abandoned checkouts (only city)`);
    }
    if (!OPS.includes(op)) throw new RuleError(`Filter ${i + 1}: op must be one of ${OPS.join(", ")}`);
    if (join !== "and" && join !== "or") throw new RuleError(`Filter ${i + 1}: join must be and or or`);
    const out = { field, op, join };
    if (f.value !== undefined) out.value = f.value;
    return out;
  });

  const date_from = String(body.date_from ?? "").trim();
  const date_to = String(body.date_to ?? "").trim();
  const from = parseDay(date_from, "date_from", false);
  const to = parseDay(date_to, "date_to", true);
  if (from && to && from > to) throw new RuleError("date_from must be on or before date_to");

  const rule = { source, filters, date_from, date_to, dedupeByEmail: body.dedupeByEmail !== false };
  buildEmailRuleMatch(new (require("mongoose").Types.ObjectId)(), rule); // every filter value checks out
  return rule;
}

/** Mongo match: WhatsApp rule (company, deletedAt: null, source, filters[0..upTo)) + date range. */
/**
 * Abandoned-checkout sources match the abandoned_checkout collection instead:
 * { company_id, deletedAt: null, status: "open", [integration_id] } + city filters,
 * date range on abandoned_at.
 */
function buildEmailRuleMatch(companyId, rule = {}, upTo) {
  const checkout = isCheckoutSource(rule);
  if (checkout && (rule.filters || []).some((f) => !CHECKOUT_FIELDS.includes(String(f?.field || "")))) {
    throw new RuleError("Only city filters apply to abandoned checkouts");
  }
  const orderRule = checkout
    ? { ...rule, source: rule.source.type === "abandoned_checkout_store" ? { type: "store", id: rule.source.id } : { type: "all" } }
    : rule;
  const match = buildRuleMatch(companyId, orderRule, upTo);
  if (checkout) match.status = "open";
  const dateField = checkout ? "abandoned_at" : "createdAt";
  const from = parseDay(rule.date_from, "date_from", false);
  const to = parseDay(rule.date_to, "date_to", true);
  if (from || to) {
    const range = {};
    if (from) range.$gte = from;
    if (to) range.$lte = to;
    match.$and = [...(match.$and || []), { [dateField]: range }];
  }
  return match;
}

function stepLabel(rule, sourceLabel) {
  const { date_from: from, date_to: to } = rule;
  if (!from && !to) return sourceLabel;
  if (from && to) return `${sourceLabel} (${from} to ${to})`;
  return from ? `${sourceLabel} (from ${from})` : `${sourceLabel} (until ${to})`;
}

/** Checkout line items as text, one per line: "2 x Black Shirt - 2,400". */
function formatCartItems(items = []) {
  return items
    .filter((i) => i && String(i.title || "").trim())
    .map((i) => {
      const qty = Number(i.quantity) || 1;
      const total = Number(i.price) * qty;
      return `${qty} x ${String(i.title).trim()}${Number.isFinite(total) && total > 0 ? ` - ${formatTotal(total)}` : ""}`;
    })
    .join("\n");
}

/** Email send-list row (camelCase, like the WhatsApp Rules API). */
function emailRecipientFromOrder(order, storeName = "") {
  const r = recipientFromOrder(order, storeName);
  return {
    orderId: r.orderId,
    orderNo: r.orderNo,
    customerName: r.customerName,
    email: normalizeEmail(order.email),
    orderStatus: r.orderStatus,
    city: r.city,
    address: r.address,
    orderTotal: r.orderTotal,
    storeName: r.storeName,
    trackingId: r.trackingId,
    tags: r.tags,
    customerPhone: r.customerPhone,
    orderDate: order.createdAt || order.abandoned_at || null,
    deliveryCharges: Number(order.shipment) || 0,
    discount: Number(order.discount) || 0,
    subtotal: Number(order.subtotal ?? order.lines_subtotal) || 0,
    currency: String(order.currency || "").trim(),
    ...(order.abandoned_at !== undefined ? { abandonedAt: order.abandoned_at } : {}),
    ...(Array.isArray(order.line_items) && order.line_items.length ? { cartItems: formatCartItems(order.line_items) } : {}),
    ...(order.abandoned_checkout_url ? { checkoutUrl: String(order.abandoned_checkout_url) } : {}),
  };
}

/**
 * Keeps orders with a valid email; `seenEmails` carries across batches so an
 * address gets one email per campaign when dedupe is on.
 */
function pickEmailRecipients(orders, { dedupeByEmail = true, seenEmails = new Set(), storeNameOf = () => "" } = {}) {
  const recipients = [];
  let skippedNoEmail = 0;
  let duplicates = 0;
  for (const order of orders) {
    const email = normalizeEmail(order.email);
    if (!email) {
      skippedNoEmail += 1;
      continue;
    }
    if (dedupeByEmail) {
      if (seenEmails.has(email)) {
        duplicates += 1;
        continue;
      }
      seenEmails.add(email);
    }
    recipients.push(emailRecipientFromOrder(order, storeNameOf(order)));
  }
  return { recipients, skippedNoEmail, duplicates };
}

const PLACEHOLDERS = [
  "customer_name",
  "customer_email",
  "order_no",
  "order_status",
  "city",
  "address",
  "order_total",
  "store_name",
  "tracking_id",
  "company_name",
  "checkout_url",
  "cart_items",
  "order_id",
  "first_name",
  "customer_phone",
  "order_date",
  "subtotal",
  "delivery_charges",
  "discount",
  "currency",
  "cart_count",
];

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDate(value) {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function formatTotal(value) {
  if (value === "" || value == null) return "";
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : String(value);
}

/** "muneeb RASHEED" -> "Muneeb Rasheed" (also after - and '). */
function titleCaseName(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase().replace(/(^|[\s\-'])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase());
}

/** Placeholder values for one recipient (or for sample fields in snake_case). */
function placeholderValues(recipient = {}, companyName = "") {
  return {
    customer_name: titleCaseName(recipient.customerName ?? recipient.customer_name ?? ""),
    customer_email: recipient.email ?? recipient.customer_email ?? "",
    order_no: recipient.orderNo ?? recipient.order_no ?? "",
    order_status: recipient.orderStatus ?? recipient.order_status ?? "",
    city: recipient.city ?? "",
    address: recipient.address ?? "",
    order_total: formatTotal(recipient.orderTotal ?? recipient.order_total ?? ""),
    store_name: recipient.storeName ?? recipient.store_name ?? "",
    tracking_id: recipient.trackingId ?? recipient.tracking_id ?? "",
    company_name: recipient.company_name ?? companyName ?? "",
    checkout_url: recipient.checkoutUrl ?? recipient.checkout_url ?? "",
    cart_items: recipient.cartItems ?? recipient.cart_items ?? "",
    order_id: String(recipient.orderId ?? recipient.order_id ?? ""),
    first_name: titleCaseName(String(recipient.first_name ?? recipient.customerName ?? recipient.customer_name ?? "").trim().split(/\s+/)[0] || ""),
    customer_phone: recipient.customerPhone ?? recipient.customer_phone ?? "",
    order_date: recipient.order_date ?? formatDate(recipient.orderDate),
    subtotal: formatTotal(recipient.subtotal || ""),
    delivery_charges: formatTotal(recipient.deliveryCharges ?? recipient.delivery_charges ?? ""),
    discount: formatTotal(recipient.discount || ""),
    currency: recipient.currency || "PKR",
    cart_count: String(recipient.cart_count ?? (recipient.cartItems ? String(recipient.cartItems).split("\n").filter(Boolean).length : "")),
  };
}

/** Replaces {placeholder}s. HTML values are escaped; unknown {words} stay as typed. */
function fillPlaceholders(template, values, { html = false } = {}) {
  return String(template ?? "").replace(/\{\{?\s*([a-z_]+)\s*\}?\}/gi, (whole, key) => {
    const name = key.toLowerCase();
    if (!PLACEHOLDERS.includes(name)) return whole;
    const value = String(values[name] ?? "");
    return html ? escapeHtml(value).replace(/\r?\n/g, "<br>") : value;
  });
}

/** Plain-text fallback from HTML when a template has no text part. */
function htmlToText(html) {
  return String(html ?? "")
    .replace(/<(style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Renders subject/html/text for one recipient. With `branding`
 * ({ logoUrl, storeName }) the body (HTML or plain text) is wrapped in the
 * branded layout, the same one the POS preview shows.
 */
function renderEmail({ subject, html, text }, values, { branding = null, showSubject = false } = {}) {
  const filledSubject = fillPlaceholders(subject, values).replace(/[\r\n]+/g, " ").trim();
  if (!branding) {
    const body = fillPlaceholders(html, values, { html: true });
    return { subject: filledSubject, html: body, text: text ? fillPlaceholders(text, values) : htmlToText(body) };
  }
  const layout = require("./emailMarketingLayout");
  const plain = !layout.isHtmlBody(html);
  const url = String(values.checkout_url || "");
  const body = plain
    ? layout.textToHtml(html, {
        fill: (s) => fillPlaceholders(s, values, { html: true }),
        checkoutUrl: /^https?:\/\//i.test(url) ? layout.escapeHtml(url) : "",
      })
    : fillPlaceholders(html, values, { html: true });
  return {
    subject: filledSubject,
    html: layout.wrapEmailHtml({ ...branding, storeName: values.store_name || branding.storeName, subject: filledSubject, bodyHtml: body, showSubject }),
    text: text ? fillPlaceholders(text, values) : plain ? fillPlaceholders(html, values).trim() : htmlToText(body),
  };
}

module.exports = {
  CHECKOUT_SOURCES,
  isCheckoutSource,
  FIELDS,
  OPS,
  PLACEHOLDERS,
  RuleError,
  buildEmailRuleMatch,
  emailRecipientFromOrder,
  fillPlaceholders,
  formatCartItems,
  filterLabel,
  htmlToText,
  normalizeEmail,
  parseRule,
  pickEmailRecipients,
  placeholderValues,
  renderEmail,
  stepLabel,
};
