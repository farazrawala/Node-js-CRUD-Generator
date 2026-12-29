/**
 * Shopify abandoned checkouts: map Shopify payloads (REST/webhook or GraphQL),
 * upsert them into `abandoned_checkout`, sync a store, and mark rows recovered
 * when the real order is imported. Never writes to `order`.
 *
 * custom_app stores: REST GET /checkouts.json via the merchant token.
 * oauth stores:      GraphQL abandonedCheckouts via the OrdersHub app token.
 * Both need read_orders only. The GraphQL customer {} block needs
 * read_customers; without it the query is retried without customer and
 * email/phone come from the addresses (rows with neither are skipped).
 */
const mongoose = require("mongoose");
const AbandonedCheckout = require("../models/abandoned_checkout");
const Integration = require("../models/integration");
const Order = require("../models/order");
const { coalesceObjectId } = require("./modelHelper");

const EMAIL_RE = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[a-z]{2,}$/i;
const EMAIL_FALLBACK_DAYS = 14;
const PAGE_LIMIT = 250;
const MAX_PAGES = Number(process.env.ABANDONED_CHECKOUT_MAX_PAGES || 40);

function expireDays() {
  const n = Number(process.env.ABANDONED_CHECKOUT_EXPIRE_DAYS || 30);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

function cleanEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : "";
}

function cleanPhone(value) {
  const phone = String(value ?? "").trim();
  return phone.replace(/\D/g, "").length >= 7 ? phone : "";
}

function numericId(value) {
  const raw = String(value ?? "").trim();
  const m = raw.match(/(\d+)(?:\?.*)?$/);
  return m ? m[1] : raw;
}

function toDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function money(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function joinName(first, last) {
  return [first, last].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
}

function addressOf(a) {
  if (!a || typeof a !== "object") return null;
  return {
    name: joinName(a.first_name ?? a.firstName, a.last_name ?? a.lastName) || String(a.name || ""),
    address1: a.address1 || "",
    address2: a.address2 || "",
    city: a.city || "",
    province: a.province || "",
    zip: a.zip || "",
    country: a.country || "",
    phone: a.phone || "",
  };
}

/** Common shape from either source. Returns null when the payload has no id. */
function finishMapped(m) {
  if (!m.checkout_id) return null;
  m.email = cleanEmail(m.email);
  m.phone = cleanPhone(m.phone);
  m.phone_digits = m.phone.replace(/\D/g, "");
  m.city = String(m.shipping_address?.city || m.billing_city || "").trim();
  delete m.billing_city;
  m.abandoned_at = m.checkout_updated_at || m.checkout_created_at || null;
  return m;
}

/** REST checkout / checkouts/* webhook payload → row fields. */
function mapRestCheckout(c = {}) {
  const customer = c.customer || {};
  const ship = addressOf(c.shipping_address);
  const bill = addressOf(c.billing_address);
  return finishMapped({
    checkout_id: String(c.id ?? "").trim(),
    checkout_token: String(c.token || "").trim(),
    cart_token: String(c.cart_token || "").trim(),
    email: c.email || c.contact_email || customer.email || "",
    phone: c.phone || customer.phone || ship?.phone || bill?.phone || "",
    customer_name: joinName(customer.first_name, customer.last_name) || ship?.name || bill?.name || "",
    currency: c.currency || c.presentment_currency || "",
    subtotal: money(c.subtotal_price),
    total: money(c.total_price),
    line_items: (Array.isArray(c.line_items) ? c.line_items : []).map((l) => ({
      title: String(l.title || l.name || ""),
      sku: String(l.sku || ""),
      quantity: Number(l.quantity) || 0,
      price: money(l.price),
      product_id: l.product_id != null ? String(l.product_id) : "",
      variant_id: l.variant_id != null ? String(l.variant_id) : "",
    })),
    shipping_address: ship,
    billing_city: bill?.city || "",
    abandoned_checkout_url: String(c.abandoned_checkout_url || ""),
    checkout_created_at: toDate(c.created_at),
    checkout_updated_at: toDate(c.updated_at),
    completed_at: toDate(c.completed_at),
    closed_at: toDate(c.closed_at),
  });
}

/** GraphQL AbandonedCheckout node → row fields. */
function mapGraphqlCheckout(n = {}) {
  const customer = n.customer || {};
  const ship = addressOf(n.shippingAddress);
  const bill = addressOf(n.billingAddress);
  return finishMapped({
    checkout_id: numericId(n.id),
    checkout_token: "",
    cart_token: "",
    email: customer.email || customer.defaultEmailAddress?.emailAddress || "",
    phone: customer.phone || ship?.phone || bill?.phone || "",
    customer_name: joinName(customer.firstName, customer.lastName) || ship?.name || bill?.name || "",
    currency: n.totalPriceSet?.shopMoney?.currencyCode || "",
    subtotal: money(n.subtotalPriceSet?.shopMoney?.amount),
    total: money(n.totalPriceSet?.shopMoney?.amount),
    line_items: (n.lineItems?.nodes || []).map((l) => ({
      title: String(l.title || ""),
      sku: String(l.sku || ""),
      quantity: Number(l.quantity) || 0,
      price: money(l.originalUnitPriceSet?.shopMoney?.amount),
      product_id: l.product?.legacyResourceId ? String(l.product.legacyResourceId) : "",
      variant_id: l.variant?.legacyResourceId ? String(l.variant.legacyResourceId) : "",
    })),
    shipping_address: ship,
    billing_city: bill?.city || "",
    abandoned_checkout_url: String(n.abandonedCheckoutUrl || ""),
    checkout_created_at: toDate(n.createdAt),
    checkout_updated_at: toDate(n.updatedAt),
    completed_at: toDate(n.completedAt),
    closed_at: null,
  });
}

/** Look for the POS order a completed checkout turned into (same store, email, after checkout start). */
async function findOrderForCompletedCheckout(companyId, integrationId, mapped) {
  if (!mapped.email) return null;
  const since = mapped.checkout_created_at || new Date(Date.now() - EMAIL_FALLBACK_DAYS * 86400000);
  const rows = await Order.find(
    {
      company_id: companyId,
      integration_id: integrationId,
      deletedAt: null,
      email: new RegExp(`^${mapped.email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
      createdAt: { $gte: since },
    },
    { _id: 1 },
  )
    .sort({ createdAt: 1 })
    .limit(2)
    .lean();
  return rows.length === 1 ? rows[0]._id : null;
}

/**
 * Upserts one mapped checkout. Returns { row, created, recovered, skipped }.
 * Never duplicates (unique integration_id + checkout_id); never un-recovers.
 */
async function upsertCheckout({ companyId, integrationId, userId = null }, mapped, now = new Date()) {
  if (!mapped) return { skipped: true, reason: "missing_id" };
  if (!mapped.email && !mapped.phone) return { skipped: true, reason: "no_contact" };
  const company_id = coalesceObjectId(companyId);
  const integration_id = coalesceObjectId(integrationId);
  const key = { integration_id, checkout_id: mapped.checkout_id };

  const existing = await AbandonedCheckout.findOne(key, { status: 1, recovered_order_id: 1, company_id: 1 }).lean();
  if (existing && String(existing.company_id) !== String(company_id)) {
    return { skipped: true, reason: "other_company" };
  }

  const set = { ...mapped, company_id, last_synced_at: now, updated_by: userId || undefined };
  if (!set.checkout_token) delete set.checkout_token;
  if (!set.cart_token) delete set.cart_token;
  let recovered = false;
  if (existing?.status === "recovered") {
    // keep recovered state and order link
  } else if (mapped.completed_at) {
    set.status = "recovered";
    set.recovered_at = now;
    const orderId = existing?.recovered_order_id || (await findOrderForCompletedCheckout(company_id, integration_id, mapped));
    if (orderId) set.recovered_order_id = orderId;
    recovered = true;
  } else if (mapped.closed_at) {
    set.status = "expired";
  } else if (!existing) {
    set.status = "open";
  }

  let created = false;
  try {
    const res = await AbandonedCheckout.updateOne(
      key,
      { $set: set, $setOnInsert: { created_by: userId || undefined, deletedAt: null } },
      { upsert: true },
    );
    created = Boolean(res.upsertedCount);
  } catch (err) {
    if (err?.code !== 11000) throw err;
    await AbandonedCheckout.updateOne(key, { $set: set }); // lost an insert race
  }
  const row = await AbandonedCheckout.findOne(key).lean();
  if (created && row?.status === "open") require("./emailTriggerEngine").onCheckoutCreated(row);
  return { row, created, recovered };
}

/**
 * After an order import: mark the matching checkout recovered.
 * Match order: checkout_id → checkout_token → cart_token → unique open email within 14 days.
 */
async function recoverForOrder({ companyId, integrationId, posOrderId, remoteOrder = {}, now = new Date() }) {
  const company_id = coalesceObjectId(companyId);
  const integration_id = coalesceObjectId(integrationId);
  const order_id = coalesceObjectId(posOrderId);
  if (!company_id || !integration_id || !order_id) return null;

  const base = { company_id, integration_id, deletedAt: null };
  const notTaken = { $or: [{ status: { $ne: "recovered" } }, { recovered_order_id: null }, { recovered_order_id: order_id }] };
  const keys = [
    ["checkout_id", remoteOrder.checkout_id],
    ["checkout_token", remoteOrder.checkout_token],
    ["cart_token", remoteOrder.cart_token],
  ];
  let target = null;
  for (const [field, raw] of keys) {
    const value = String(raw ?? "").trim();
    if (!value) continue;
    target = await AbandonedCheckout.findOne({ ...base, [field]: value, ...notTaken }, { _id: 1 }).lean();
    if (target) break;
  }
  if (!target) {
    const email = cleanEmail(remoteOrder.email || remoteOrder.contact_email || remoteOrder.customer?.email);
    if (email) {
      const rows = await AbandonedCheckout.find(
        { ...base, email, status: "open", abandoned_at: { $gte: new Date(now - EMAIL_FALLBACK_DAYS * 86400000) } },
        { _id: 1 },
      )
        .limit(2)
        .lean();
      if (rows.length === 1) target = rows[0];
    }
  }
  if (!target) return null;

  const set = { status: "recovered", recovered_order_id: order_id, recovered_at: now };
  const completed = toDate(remoteOrder.processed_at || remoteOrder.created_at);
  if (completed) set.completed_at = completed;
  await AbandonedCheckout.updateOne({ _id: target._id }, { $set: set });
  return AbandonedCheckout.findById(target._id).lean();
}

/** Same as recoverForOrder but never throws (used inside order import). */
async function safeRecoverForOrder(args) {
  try {
    return await recoverForOrder(args);
  } catch (err) {
    console.warn("[abandoned-checkout] recovery failed:", err?.message || err);
    return null;
  }
}

/** checkouts/delete: keep recovered rows, expire the rest. */
async function markCheckoutDeleted({ companyId, integrationId, checkoutId, now = new Date() }) {
  const filter = {
    company_id: coalesceObjectId(companyId),
    integration_id: coalesceObjectId(integrationId),
    checkout_id: String(numericId(checkoutId)),
  };
  const row = await AbandonedCheckout.findOne(filter, { status: 1, recovered_order_id: 1 }).lean();
  if (!row) return null;
  if (row.recovered_order_id || row.status === "recovered") return row;
  await AbandonedCheckout.updateOne({ _id: row._id }, { $set: { status: "expired", closed_at: now } });
  return AbandonedCheckout.findById(row._id).lean();
}

/** Open rows older than ABANDONED_CHECKOUT_EXPIRE_DAYS → expired. */
async function expireStale({ companyId, now = new Date() } = {}) {
  const filter = { status: "open", abandoned_at: { $lt: new Date(now - expireDays() * 86400000) } };
  if (companyId) filter.company_id = coalesceObjectId(companyId);
  const res = await AbandonedCheckout.updateMany(filter, { $set: { status: "expired" } });
  return res.modifiedCount || 0;
}

let expiryTimer = null;
function startExpiryScheduler(everyMs = 60 * 60 * 1000) {
  if (expiryTimer) return;
  expiryTimer = setInterval(() => {
    expireStale().catch((err) => console.error("[abandoned-checkout] expiry:", err?.message || err));
  }, everyMs);
  if (typeof expiryTimer.unref === "function") expiryTimer.unref();
}

// ─── Shopify fetchers ────────────────────────────────────────────────────────

const GQL_FIELDS = (withCustomer) => `
  id abandonedCheckoutUrl createdAt updatedAt completedAt
  ${withCustomer ? "customer { firstName lastName email phone }" : ""}
  totalPriceSet { shopMoney { amount currencyCode } }
  subtotalPriceSet { shopMoney { amount } }
  shippingAddress { firstName lastName address1 address2 city province zip country phone }
  billingAddress { firstName lastName city phone }
  lineItems(first: 50) { nodes { title sku quantity originalUnitPriceSet { shopMoney { amount } } product { legacyResourceId } variant { legacyResourceId } } }
`;

function isAccessDenied(err) {
  return /access denied|read_customers|ACCESS_DENIED/i.test(String(err?.message || ""));
}

async function oauthClient(integration) {
  const { ShopifyConnection } = require("../src/shopify/models");
  const { clientForConnection } = require("../src/shopify/client");
  const connection = await ShopifyConnection.findOne({
    company_id: integration.company_id,
    integration_id: integration._id,
    status: "connected",
  }).select("+access_token_enc +refresh_token_enc");
  if (!connection) throw new Error("This Shopify store is not connected. Reconnect it.");
  return clientForConnection(connection);
}

/** Yields arrays of mapped checkouts, page by page. */
async function* fetchCheckoutPages(integration, { since } = {}) {
  if (integration.auth_mode === "oauth") {
    const client = await oauthClient(integration);
    let withCustomer = true;
    let cursor = null;
    let pages = 0;
    const query = since ? `created_at:>=${since.toISOString()}` : null;
    do {
      let data;
      try {
        data = await client.query(
          `query AC($cursor: String, $query: String) {
            abandonedCheckouts(first: 100, after: $cursor, query: $query, sortKey: CREATED_AT) {
              pageInfo { hasNextPage endCursor } nodes { ${GQL_FIELDS(withCustomer)} }
            }
          }`,
          { cursor, query },
        );
      } catch (err) {
        if (withCustomer && isAccessDenied(err)) {
          withCustomer = false;
          continue;
        }
        throw err;
      }
      const conn = data?.abandonedCheckouts;
      yield (conn?.nodes || []).map(mapGraphqlCheckout);
      pages += 1;
      cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cursor && pages < MAX_PAGES);
    return;
  }

  const { runWithShopifyClient } = require("../controllers/shopifyProcess");
  const process = { integration_id: integration, company_id: integration.company_id };
  let sinceId = 0;
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const query = { limit: PAGE_LIMIT, since_id: sinceId };
    if (since) query.created_at_min = since.toISOString();
    const list = await runWithShopifyClient(integration, process, async (client) => {
      const res = await client.get({ path: "checkouts", query });
      return Array.isArray(res?.body?.checkouts) ? res.body.checkouts : [];
    });
    yield list.map(mapRestCheckout);
    if (list.length < PAGE_LIMIT) break;
    sinceId = Math.max(...list.map((c) => Number(c.id) || 0));
  }
}

/** Fetch one checkout by id. Returns mapped fields or null. */
async function fetchOneCheckout(integration, checkoutId) {
  const id = numericId(checkoutId);
  if (integration.auth_mode === "oauth") {
    const client = await oauthClient(integration);
    const run = (withCustomer) =>
      client.query(`query One($id: ID!) { abandonedCheckout(id: $id) { ${GQL_FIELDS(withCustomer)} } }`, {
        id: `gid://shopify/AbandonedCheckout/${id}`,
      });
    let data;
    try {
      data = await run(true);
    } catch (err) {
      if (!isAccessDenied(err)) throw err;
      data = await run(false);
    }
    return data?.abandonedCheckout ? mapGraphqlCheckout(data.abandonedCheckout) : null;
  }
  const { runWithShopifyClient } = require("../controllers/shopifyProcess");
  const process = { integration_id: integration, company_id: integration.company_id };
  const list = await runWithShopifyClient(integration, process, async (client) => {
    // REST has no single-checkout GET; page from id-1 and take the first.
    const res = await client.get({ path: "checkouts", query: { since_id: Math.max(0, Number(id) - 1), limit: 1, status: "any" } });
    return Array.isArray(res?.body?.checkouts) ? res.body.checkouts : [];
  });
  const hit = list.find((c) => String(c.id) === String(id));
  return hit ? mapRestCheckout(hit) : null;
}

async function loadShopifyIntegration(companyId, integrationId) {
  const id = coalesceObjectId(integrationId);
  if (!id || !mongoose.isValidObjectId(id)) return null;
  return Integration.findOne({ _id: id, company_id: coalesceObjectId(companyId), store_type: "shopify", deletedAt: null }).lean();
}

/** Sync one store. Returns { fetched, upserted, recovered, skipped }. */
async function syncStore({ companyId, integrationId, userId = null, fetchPages = fetchCheckoutPages }) {
  const integration = await loadShopifyIntegration(companyId, integrationId);
  if (!integration) {
    const err = new Error("Shopify store not found");
    err.status = 404;
    throw err;
  }
  const stats = { fetched: 0, upserted: 0, recovered: 0, skipped: 0 };
  const since = new Date(Date.now() - expireDays() * 86400000);
  for await (const page of fetchPages(integration, { since })) {
    for (const mapped of page) {
      stats.fetched += 1;
      const out = await upsertCheckout({ companyId: integration.company_id, integrationId: integration._id, userId }, mapped);
      if (out.skipped) stats.skipped += 1;
      else stats.upserted += 1;
      if (out.recovered) stats.recovered += 1;
    }
  }
  await expireStale({ companyId: integration.company_id });
  await Integration.updateOne(
    { _id: integration._id },
    { $set: { last_abandoned_checkout_sync_at: new Date() } },
  );
  return stats;
}

/**
 * Shopify stores due for a public/cron abandoned-checkout pull.
 * Picks a random sample of `limit` stores from the due set.
 */
async function listStoresDueForSync({
  companyId = null,
  integrationId = null,
  limit = 4,
  minAgeMinutes = 20,
  force = false,
} = {}) {
  const filter = {
    store_type: "shopify",
    deletedAt: null,
    status: { $ne: "inactive" },
  };
  if (companyId) filter.company_id = coalesceObjectId(companyId);
  if (integrationId) filter._id = coalesceObjectId(integrationId);
  if (!force) {
    const cutoff = new Date(Date.now() - Math.max(0, minAgeMinutes) * 60 * 1000);
    filter.$or = [
      { last_abandoned_checkout_sync_at: null },
      { last_abandoned_checkout_sync_at: { $exists: false } },
      { last_abandoned_checkout_sync_at: { $lte: cutoff } },
    ];
  }
  const cap = Math.min(20, Math.max(1, Number(limit) || 4));
  const [due, stores] = await Promise.all([
    Integration.countDocuments(filter),
    Integration.aggregate([
      { $match: filter },
      { $sample: { size: cap } },
      { $project: { name: 1, company_id: 1, last_abandoned_checkout_sync_at: 1 } },
    ]),
  ]);
  return { due, stores };
}

module.exports = {
  EMAIL_FALLBACK_DAYS,
  expireDays,
  expireStale,
  fetchCheckoutPages,
  fetchOneCheckout,
  listStoresDueForSync,
  loadShopifyIntegration,
  mapGraphqlCheckout,
  mapRestCheckout,
  markCheckoutDeleted,
  recoverForOrder,
  safeRecoverForOrder,
  startExpiryScheduler,
  syncStore,
  upsertCheckout,
};
