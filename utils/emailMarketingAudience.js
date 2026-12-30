/**
 * Email Marketing audience: which orders a rule matches, how many valid unique
 * emails that gives, and the recipient rows. Shared by the preview/recipients
 * endpoints, campaign save, and the sender. Never sends mail.
 * Orders are always scoped { company_id, deletedAt: null } (buildRuleMatch).
 */
const mongoose = require("mongoose");
const Order = require("../models/order");
const Integration = require("../models/integration");
const AbandonedCheckout = require("../models/abandoned_checkout");
const {
  RuleError,
  isCheckoutSource,
  buildEmailRuleMatch,
  filterLabel,
  pickEmailRecipients,
  stepLabel,
} = require("./emailMarketingRules");

const ORDER_FIELDS = {
  _id: 1,
  name: 1,
  email: 1,
  order_no: 1,
  order_status: 1,
  city: 1,
  address: 1,
  total_amount: 1,
  tags: 1,
  courier_tracking_number: 1,
  tracking_number: 1,
  tracking_id: 1,
  integration_id: 1,
  phone: 1,
  shipment: 1,
  discount: 1,
  lines_subtotal: 1,
  createdAt: 1,
};

const CHECKOUT_FIELDS = {
  _id: 1,
  customer_name: 1,
  email: 1,
  city: 1,
  total: 1,
  integration_id: 1,
  status: 1,
  abandoned_at: 1,
  abandoned_checkout_url: 1,
  line_items: 1,
  phone: 1,
  currency: 1,
  subtotal: 1,
};

/** Collection a rule reads: abandoned_checkout for checkout sources, else order. */
function modelFor(rule) {
  return isCheckoutSource(rule) ? AbandonedCheckout : Order;
}

function fieldsFor(rule) {
  return isCheckoutSource(rule) ? CHECKOUT_FIELDS : ORDER_FIELDS;
}

/** Checkout row → order-shaped row so recipients/placeholders work unchanged. */
function checkoutAsOrder(row) {
  return {
    _id: row._id,
    name: row.customer_name || "",
    email: row.email || "",
    phone: row.phone || "",
    currency: row.currency || "",
    subtotal: Number(row.subtotal) || 0,
    createdAt: row.abandoned_at || null,
    order_no: "",
    order_status: "",
    city: row.city || "",
    address: "",
    total_amount: Number(row.total) || 0,
    tags: [],
    integration_id: row.integration_id,
    abandoned_at: row.abandoned_at || null,
    abandoned_checkout_url: row.abandoned_checkout_url || "",
    line_items: Array.isArray(row.line_items) ? row.line_items : [],
  };
}

function asOrders(rule, docs) {
  return isCheckoutSource(rule) ? docs.map(checkoutAsOrder) : docs;
}

async function companyStores(companyId) {
  return Integration.find({ company_id: companyId, deletedAt: null }, { name: 1, store_type: 1 })
    .sort({ name: 1 })
    .lean();
}

/** Logo + name for the email layout: the single store's image, else the company logo. */
async function emailBrandingOf(companyId, rule = {}, req = null) {
  const Company = mongoose.models.company || require("../models/company");
  const { absoluteAssetUrl } = require("./emailMarketingLayout");
  const storeId = ["store", "abandoned_checkout_store"].includes(rule.source?.type) ? rule.source.id : null;
  const [company, store] = await Promise.all([
    Company.findById(companyId, { company_name: 1, company_logo: 1 }).lean(),
    storeId ? Integration.findOne({ _id: storeId, company_id: companyId }, { name: 1, image: 1 }).lean() : null,
  ]);
  const companyName = String(company?.company_name || "").trim();
  return {
    logoUrl: absoluteAssetUrl(store?.image, req) || absoluteAssetUrl(company?.company_logo, req),
    storeName: String(store?.name || "").trim() || companyName,
    companyName,
  };
}

async function companyNameOf(companyId) {
  const Company = mongoose.models.company || require("../models/company");
  const row = await Company.findById(companyId, { company_name: 1 }).lean();
  return String(row?.company_name || "").trim();
}

function storeNameResolver(stores, companyName = "") {
  const names = new Map(stores.map((s) => [String(s._id), String(s.name || "").trim()]));
  return (order) => names.get(String(order.integration_id || "")) || companyName;
}

/** A store source must be one of this company's integrations. */
async function assertRuleStores(companyId, rule) {
  if (rule.source?.type !== "store" && rule.source?.type !== "abandoned_checkout_store") return;
  const ok = await Integration.exists({ _id: rule.source.id, company_id: companyId, deletedAt: null });
  if (!ok) throw new RuleError("Choose one of your stores");
}

async function paymentAccountNames(companyId, rule) {
  const ids = (rule.filters || [])
    .filter((f) => f.field === "payment_method")
    .flatMap((f) => (Array.isArray(f.value) ? f.value : [f.value]))
    .filter((v) => /^[a-f0-9]{24}$/i.test(String(v || "")))
    .map((v) => new mongoose.Types.ObjectId(String(v)));
  if (!ids.length) return new Map();
  const Account = mongoose.models.account || require("../models/account");
  const rows = await Account.find({ _id: { $in: ids }, company_id: companyId }, { name: 1 }).lean();
  return new Map(rows.map((a) => [String(a._id), a.name]));
}

/**
 * One pass over the matching orders (emails only): exact unique-email total,
 * skipped / duplicate counts, plus order ids of recipients [skip, skip + take).
 */
async function scanRecipients(companyId, rule, { skip = 0, take = 0 } = {}) {
  const seenEmails = new Set();
  let total = 0;
  let orderCount = 0;
  let skippedNoEmail = 0;
  let duplicates = 0;
  const ids = [];
  const cursor = modelFor(rule).find(buildEmailRuleMatch(companyId, rule), { _id: 1, email: 1 })
    .sort({ _id: 1 })
    .lean()
    .cursor();
  for await (const order of cursor) {
    orderCount += 1;
    const picked = pickEmailRecipients([order], { dedupeByEmail: rule.dedupeByEmail !== false, seenEmails });
    skippedNoEmail += picked.skippedNoEmail;
    duplicates += picked.duplicates;
    if (!picked.recipients.length) continue;
    if (total >= skip && ids.length < take) ids.push(order._id);
    total += 1;
  }
  return { total, orderCount, skippedNoEmail, duplicates, ids };
}

async function loadRecipients(companyId, ids, { stores, companyName, rule = {} } = {}) {
  if (!ids.length) return [];
  const [rawDocs, storeRows] = await Promise.all([
    modelFor(rule).find({ company_id: companyId, deletedAt: null, _id: { $in: ids } }, fieldsFor(rule)).sort({ _id: 1 }).lean(),
    stores ? Promise.resolve(stores) : companyStores(companyId),
  ]);
  const docs = asOrders(rule, rawDocs);
  return pickEmailRecipients(docs, {
    dedupeByEmail: false,
    storeNameOf: storeNameResolver(storeRows, companyName),
  }).recipients;
}

/** { orderCount, skippedNoEmail, duplicates, total, steps[], preview[] } */
async function previewRule(companyId, rule, { previewLimit = 20, companyName } = {}) {
  await assertRuleStores(companyId, rule);
  const name = companyName ?? (await companyNameOf(companyId));
  const [stepCounts, scan, stores, accountNames] = await Promise.all([
    Promise.all(
      Array.from({ length: rule.filters.length + 1 }, (_, i) =>
        modelFor(rule).countDocuments(buildEmailRuleMatch(companyId, rule, i)),
      ),
    ),
    scanRecipients(companyId, rule, { take: previewLimit }),
    companyStores(companyId),
    paymentAccountNames(companyId, rule),
  ]);
  const storeName = stores.find((s) => String(s._id) === String(rule.source?.id))?.name || "Store";
  const sourceLabel = {
    store: storeName,
    abandoned_checkout: "Open abandoned checkouts",
    abandoned_checkout_store: `Open abandoned checkouts: ${storeName}`,
  }[rule.source?.type] || "All orders";
  const steps = stepCounts.map((count, i) => {
    if (i === 0) return { label: stepLabel(rule, sourceLabel), count };
    const f = rule.filters[i - 1];
    const join = i > 1 && f.join === "or" ? "or" : "and";
    return { label: filterLabel(f, { paymentNameOf: (id) => accountNames.get(String(id)) }), join, count };
  });
  return {
    orderCount: scan.orderCount,
    skippedNoEmail: scan.skippedNoEmail,
    duplicates: scan.duplicates,
    total: scan.total,
    steps,
    preview: await loadRecipients(companyId, scan.ids, { stores, companyName: name, rule }),
  };
}

/** A page of recipients by recipient index (skip/limit) or by order id (afterId). */
async function recipientsPage(companyId, rule, { skip = 0, limit = 50, afterId = "" } = {}) {
  await assertRuleStores(companyId, rule);
  const companyName = await companyNameOf(companyId);
  const stores = await companyStores(companyId);
  if (afterId) {
    if (!/^[a-f0-9]{24}$/i.test(afterId)) throw new RuleError("Invalid afterId");
    const match = buildEmailRuleMatch(companyId, rule);
    match._id = { $gt: new mongoose.Types.ObjectId(afterId) };
    const [docs, scan] = await Promise.all([
      modelFor(rule).find(match, fieldsFor(rule)).sort({ _id: 1 }).limit(limit).lean(),
      scanRecipients(companyId, rule),
    ]);
    const picked = pickEmailRecipients(asOrders(rule, docs), {
      dedupeByEmail: rule.dedupeByEmail !== false,
      storeNameOf: storeNameResolver(stores, companyName),
    });
    return {
      total: scan.total,
      skip,
      limit,
      recipients: picked.recipients,
      lastId: docs.length ? String(docs[docs.length - 1]._id) : afterId,
      done: docs.length < limit,
    };
  }
  const scan = await scanRecipients(companyId, rule, { skip, take: limit });
  const list = await loadRecipients(companyId, scan.ids, { stores, companyName, rule });
  return {
    total: scan.total,
    skip,
    limit,
    recipients: list,
    lastId: list.length ? list[list.length - 1].orderId : "",
    done: skip + limit >= scan.total,
  };
}

/**
 * Walks every matching order for the sender, oldest first, yielding
 * { order, recipient } where recipient is null for orders without a valid email.
 * Duplicate emails (dedupe on) are not yielded.
 */
async function* walkAudience(companyId, rule, { companyName = "" } = {}) {
  const stores = await companyStores(companyId);
  const storeNameOf = storeNameResolver(stores, companyName);
  const seenEmails = new Set();
  const checkout = isCheckoutSource(rule);
  const cursor = modelFor(rule).find(buildEmailRuleMatch(companyId, rule), fieldsFor(rule)).sort({ _id: 1 }).lean().cursor();
  for await (const doc of cursor) {
    const order = checkout ? checkoutAsOrder(doc) : doc;
    const picked = pickEmailRecipients([order], { dedupeByEmail: rule.dedupeByEmail !== false, seenEmails, storeNameOf });
    if (picked.duplicates) continue;
    yield { order, recipient: picked.recipients[0] || null };
  }
}

module.exports = {
  emailBrandingOf,
  assertRuleStores,
  checkoutAsOrder,
  companyNameOf,
  companyStores,
  previewRule,
  recipientsPage,
  scanRecipients,
  walkAudience,
};
