/**
 * Abandoned checkouts (Shopify). Base path /api/abandoned-checkouts.
 * company_id comes from the Bearer token only; another company's row is a 404.
 *
 *   GET  /                 list (status=open|recovered|expired|all, integration_id, q, date_from, date_to, skip, limit)
 *   GET  /sources          Shopify stores with open counts
 *   POST /sync             { integration_id? } sync one or all Shopify stores
 *   GET  /public-sync      no auth; cron batch across every company/store
 *   GET  /:id              detail
 *   POST /:id/refresh      re-fetch from Shopify and upsert
 */
const mongoose = require("mongoose");
const AbandonedCheckout = require("../models/abandoned_checkout");
const Integration = require("../models/integration");
const { clampInt, fail, handler } = require("../utils/emailMarketingHttp");
const sync = require("../utils/abandonedCheckoutSync");

const DAY_OFFSET = "+05:00";

function oid(raw) {
  const s = String(raw ?? "").trim();
  return /^[a-f0-9]{24}$/i.test(s) ? new mongoose.Types.ObjectId(s) : null;
}

function day(value, end) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T${end ? "23:59:59.999" : "00:00:00.000"}${DAY_OFFSET}`)
    : new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function storeNames(companyId) {
  const rows = await Integration.find({ company_id: companyId, deletedAt: null }, { name: 1 }).lean();
  return new Map(rows.map((r) => [String(r._id), String(r.name || "").trim()]));
}

/** order_no of recovered orders (company-scoped) for display. */
async function recoveredOrderNos(companyId, rows) {
  const ids = rows.map((r) => r.recovered_order_id).filter(Boolean);
  if (!ids.length) return new Map();
  const Order = require("../models/order");
  const orders = await Order.find({ _id: { $in: ids }, company_id: companyId }, { order_no: 1 }).lean();
  return new Map(orders.map((o) => [String(o._id), String(o.order_no || "")]));
}

function present(row, names, orderNos = new Map()) {
  return {
    _id: String(row._id),
    integration_id: String(row.integration_id),
    store_name: names.get(String(row.integration_id)) || "",
    checkout_id: row.checkout_id,
    email: row.email || "",
    phone: row.phone || "",
    customer_name: row.customer_name || "",
    city: row.city || "",
    total: row.total || 0,
    subtotal: row.subtotal || 0,
    currency: row.currency || "",
    line_items: row.line_items || [],
    shipping_address: row.shipping_address || null,
    abandoned_checkout_url: row.abandoned_checkout_url || "",
    status: row.status,
    abandoned_at: row.abandoned_at,
    completed_at: row.completed_at,
    recovered_order_id: row.recovered_order_id ? String(row.recovered_order_id) : null,
    recovered_order_no: row.recovered_order_id ? orderNos.get(String(row.recovered_order_id)) || "" : "",
    recovered_at: row.recovered_at,
    last_synced_at: row.last_synced_at,
  };
}

async function findOwned(companyId, rawId) {
  const id = oid(rawId);
  if (!id) return null;
  return AbandonedCheckout.findOne({ _id: id, company_id: companyId, deletedAt: null }).lean();
}

const list = handler("abandoned checkout list", async (req, res, { companyId }) => {
  const q = req.query || {};
  const status = String(q.status || "open").toLowerCase();
  if (![...AbandonedCheckout.STATUSES, "all"].includes(status)) {
    return fail(res, 400, "status must be open, recovered, expired or all");
  }
  const match = { company_id: companyId, deletedAt: null };
  if (status !== "all") match.status = status;
  if (q.integration_id) {
    const id = oid(q.integration_id);
    if (!id) return fail(res, 400, "Invalid integration_id");
    match.integration_id = id;
  }
  const from = day(q.date_from, false);
  const to = day(q.date_to, true);
  if (from === undefined || to === undefined) return fail(res, 400, "Dates must look like 2026-12-28");
  if (from || to) {
    match.abandoned_at = {};
    if (from) match.abandoned_at.$gte = from;
    if (to) match.abandoned_at.$lte = to;
  }
  const text = String(q.q || "").trim().slice(0, 100);
  if (text) {
    const re = new RegExp(escapeRegex(text), "i");
    const digits = text.replace(/\D/g, "");
    match.$or = [{ email: re }, { phone: re }, { customer_name: re }];
    if (digits.length >= 4) match.$or.push({ phone_digits: new RegExp(escapeRegex(digits)) });
  }
  const skip = clampInt(q.skip, 0, 0, 1e9);
  const limit = clampInt(q.limit, 50, 1, 200);
  const [total, rows, names] = await Promise.all([
    AbandonedCheckout.countDocuments(match),
    AbandonedCheckout.find(match).sort({ abandoned_at: -1, _id: -1 }).skip(skip).limit(limit).lean(),
    storeNames(companyId),
  ]);
  const orderNos = await recoveredOrderNos(companyId, rows);
  return res.json({ success: true, data: { total, skip, limit, rows: rows.map((r) => present(r, names, orderNos)) } });
});

const detail = handler("abandoned checkout detail", async (req, res, { companyId }) => {
  const row = await findOwned(companyId, req.params.id);
  if (!row) return fail(res, 404, "Abandoned checkout not found");
  return res.json({ success: true, data: present(row, await storeNames(companyId), await recoveredOrderNos(companyId, [row])) });
});

const sources = handler("abandoned checkout sources", async (req, res, { companyId }) => {
  const [stores, counts] = await Promise.all([
    Integration.find({ company_id: companyId, store_type: "shopify", deletedAt: null }, { name: 1, store_type: 1 })
      .sort({ name: 1 })
      .lean(),
    AbandonedCheckout.aggregate([
      { $match: { company_id: companyId, deletedAt: null, status: "open" } },
      { $group: { _id: "$integration_id", count: { $sum: 1 } } },
    ]),
  ]);
  const countOf = new Map(counts.map((c) => [String(c._id), c.count]));
  return res.json({
    success: true,
    data: {
      stores: stores.map((s) => ({
        id: String(s._id),
        label: s.name || "Store",
        type: s.store_type || "shopify",
        openCount: countOf.get(String(s._id)) || 0,
      })),
    },
  });
});

const syncStores = handler("abandoned checkout sync", async (req, res, { companyId, userId }) => {
  const body = req.body || {};
  let ids;
  if (body.integration_id) {
    const id = oid(body.integration_id);
    if (!id) return fail(res, 400, "Invalid integration_id");
    const store = await sync.loadShopifyIntegration(companyId, id);
    if (!store) return fail(res, 404, "Shopify store not found");
    ids = [store._id];
  } else {
    const rows = await Integration.find(
      { company_id: companyId, store_type: "shopify", deletedAt: null, status: { $ne: "inactive" } },
      { _id: 1 },
    ).lean();
    ids = rows.map((r) => r._id);
  }
  const stores = [];
  for (const integrationId of ids) {
    try {
      const stats = await sync.syncStore({ companyId, integrationId, userId });
      stores.push({ integration_id: String(integrationId), ...stats });
    } catch (err) {
      stores.push({
        integration_id: String(integrationId),
        fetched: 0,
        upserted: 0,
        recovered: 0,
        skipped: 0,
        error: String(err?.message || err).slice(0, 300),
      });
    }
  }
  return res.json({ success: true, data: { stores } });
});

let publicSyncRunning = false;
const PUBLIC_SYNC_EMAIL_TO = "johndavid78663@gmail.com";
let publicSyncMailer = null;

/** Tests: replace the summary mailer so orderUpdateMail is not loaded. */
function setPublicSyncMailer(fn) {
  publicSyncMailer = typeof fn === "function" ? fn : null;
}

async function emailPublicSyncSummary({ due, picked, remaining, done, stores }) {
  try {
    const sendEmail = publicSyncMailer || require("../utils/orderUpdateMail").sendEmail;
    const when = new Date().toLocaleString("en-GB", {
      timeZone: "Asia/Karachi",
      dateStyle: "medium",
      timeStyle: "short",
    });
    const ok = stores.filter((s) => !s.error).length;
    const failed = stores.filter((s) => s.error).length;
    const fetched = stores.reduce((sum, s) => sum + (Number(s.fetched) || 0), 0);
    const upserted = stores.reduce((sum, s) => sum + (Number(s.upserted) || 0), 0);
    const recovered = stores.reduce((sum, s) => sum + (Number(s.recovered) || 0), 0);
    const lines = [
      `Abandoned checkout sync — ${when}`,
      "",
      `Stores due: ${due}`,
      `Stores synced this run: ${picked}`,
      `Stores ok: ${ok}`,
      `Stores failed: ${failed}`,
      `Stores remaining: ${remaining}`,
      `Done: ${done ? "yes" : "no"}`,
      "",
      `Checkouts fetched: ${fetched}`,
      `Checkouts upserted: ${upserted}`,
      `Checkouts recovered: ${recovered}`,
      "",
      "Stores:",
      ...(stores.length
        ? stores.map((s) => {
            const name = s.store_name || s.integration_id;
            if (s.error) return `- ${name}: failed — ${s.error}`;
            return `- ${name}: fetched ${s.fetched}, upserted ${s.upserted}, recovered ${s.recovered}, skipped ${s.skipped}`;
          })
        : ["- (none)"]),
      "",
      "This email is sent when /api/abandoned-checkouts/public-sync runs.",
    ];
    return await sendEmail({
      to: PUBLIC_SYNC_EMAIL_TO,
      subject: `Abandoned checkout sync: ${picked} stores synced, ${remaining} left`,
      text: lines.join("\n"),
    });
  } catch (err) {
    return {
      sent: false,
      reason: "send_failed",
      error: err?.message || "Failed to send abandoned checkout sync email",
    };
  }
}

/**
 * GET /api/abandoned-checkouts/public-sync
 * No auth. Syncs a random batch of Shopify stores across all companies.
 * Query: limit (stores this run, default 4, max 20), min_age_minutes (default 20),
 * force=1, company_id, integration_id.
 * Does not return customer emails or checkout rows.
 * Emails a store-count summary to PUBLIC_SYNC_EMAIL_TO.
 */
async function publicSync(req, res) {
  if (publicSyncRunning) {
    return res.json({
      success: true,
      data: {
        busy: true,
        picked: 0,
        remaining: null,
        done: false,
        stores: [],
        message: "A public abandoned-checkout sync is already running",
      },
    });
  }
  publicSyncRunning = true;
  try {
    const q = req.query || {};
    const companyId = q.company_id ? oid(q.company_id) : null;
    const integrationId = q.integration_id ? oid(q.integration_id) : null;
    if (q.company_id && !companyId) return fail(res, 400, "Invalid company_id");
    if (q.integration_id && !integrationId) return fail(res, 400, "Invalid integration_id");

    const limit = clampInt(q.limit, 4, 1, 20);
    const minAge = clampInt(q.min_age_minutes, 20, 0, 24 * 60);
    const force = ["1", "true", "yes"].includes(String(q.force || "").trim().toLowerCase());

    const { due, stores } = await sync.listStoresDueForSync({
      companyId,
      integrationId,
      limit,
      minAgeMinutes: minAge,
      force,
    });

    const results = [];
    for (const store of stores) {
      const row = {
        company_id: String(store.company_id),
        integration_id: String(store._id),
        store_name: String(store.name || "").trim(),
        fetched: 0,
        upserted: 0,
        recovered: 0,
        skipped: 0,
      };
      try {
        const stats = await sync.syncStore({
          companyId: store.company_id,
          integrationId: store._id,
        });
        Object.assign(row, stats);
      } catch (err) {
        row.error = String(err?.message || err).slice(0, 300);
        await Integration.updateOne(
          { _id: store._id },
          { $set: { last_abandoned_checkout_sync_at: new Date() } },
        );
      }
      results.push(row);
    }

    const remaining = Math.max(0, due - stores.length);
    const done = remaining === 0;
    const email = await emailPublicSyncSummary({
      due,
      picked: stores.length,
      remaining,
      done,
      stores: results,
    });
    return res.json({
      success: true,
      data: {
        busy: false,
        due,
        picked: stores.length,
        remaining,
        done,
        stores: results,
        email,
      },
    });
  } catch (err) {
    console.error("[abandoned-checkout] public sync failed:", err);
    return fail(res, 500, "Abandoned checkout sync failed");
  } finally {
    publicSyncRunning = false;
  }
}

const refresh = handler("abandoned checkout refresh", async (req, res, { companyId, userId }) => {
  const row = await findOwned(companyId, req.params.id);
  if (!row) return fail(res, 404, "Abandoned checkout not found");
  const integration = await sync.loadShopifyIntegration(companyId, row.integration_id);
  if (!integration) return fail(res, 404, "Shopify store not found");
  let mapped;
  try {
    mapped = await sync.fetchOneCheckout(integration, row.checkout_id);
  } catch (err) {
    return fail(res, 502, `Shopify: ${String(err?.message || err).slice(0, 200)}`);
  }
  if (mapped) {
    await sync.upsertCheckout({ companyId, integrationId: integration._id, userId }, mapped);
  } else {
    // Shopify no longer lists it: same as checkouts/delete.
    await sync.markCheckoutDeleted({ companyId, integrationId: integration._id, checkoutId: row.checkout_id });
  }
  const fresh = await findOwned(companyId, row._id);
  return res.json({ success: true, data: present(fresh, await storeNames(companyId), await recoveredOrderNos(companyId, [fresh])) });
});

module.exports = { detail, list, present, publicSync, refresh, setPublicSyncMailer, sources, syncStores };
