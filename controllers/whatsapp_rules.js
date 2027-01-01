/**
 * WhatsApp Rules — data for the WhatsApp Web extension's Rules tab.
 * Mounted under /api/chat/rules/* so the extension's /api/chat allowlist covers it.
 *
 *   GET  /api/chat/rules/sources     { allOrders, stores[], statuses[], cities[], paymentMethods[] }
 *   GET  /api/chat/rules/tags        [tag, …] built-in + already used by this company
 *   POST /api/chat/rules/preview     { total, skippedNoPhone, duplicates, orderCount, steps[], preview[] }
 *   POST /api/chat/rules/recipients  { total, skip, limit, recipients[], lastId, done }
 *
 * Saved rules (shared per company):
 *   GET    /api/chat/rules/saved
 *   POST   /api/chat/rules/saved
 *   PATCH  /api/chat/rules/saved/:id
 *   DELETE /api/chat/rules/saved/:id
 *   POST   /api/chat/rules/saved/:id/run
 *   POST   /api/chat/rules/:id/call-result   { orderId, phone, outcome, durationSec?, note? }
 *
 * company_id always comes from the Bearer token (never the body/query), so a
 * user only ever sees their own company's orders.
 */
const mongoose = require("mongoose");
const Order = require("../models/order");
const Integration = require("../models/integration");
const WaRule = require("../models/wa_rule");
const { coalesceObjectId } = require("../utils/modelHelper");
const { RuleError, buildRuleMatch, filterLabel, pickRecipients } = require("../utils/whatsappRules");
const {
  parseCallResult,
  parseSavedRule,
  parseRunBody,
  parseUpdatedAt,
  presentRule,
  toObjectId,
} = require("../utils/whatsappSavedRules");

const PREVIEW_LIMIT_MAX = 50;
const BATCH_LIMIT_MAX = 200;
const ORDER_FIELDS = {
  _id: 1,
  name: 1,
  phone: 1,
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
  shipment: 1,
};

function companyIdOf(req) {
  const raw = req.user?.company_id;
  if (!raw) return null;
  const id = coalesceObjectId(raw?._id || raw);
  return id instanceof mongoose.Types.ObjectId ? id : null;
}

function userIdOf(req) {
  const id = coalesceObjectId(req.user?._id);
  return id instanceof mongoose.Types.ObjectId ? id : null;
}

function fail(res, status, message, extra = {}) {
  return res.status(status).json({ success: false, message, ...extra });
}

function handleError(res, err, label) {
  if (err instanceof RuleError) return fail(res, 400, err.message);
  console.error(`[chat/rules] ${label} failed:`, err);
  return fail(res, 500, "Something went wrong");
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function companyStores(companyId) {
  return Integration.find({ company_id: companyId, deletedAt: null }, { name: 1, store_type: 1 })
    .sort({ name: 1 })
    .lean();
}

function storeNameResolver(req, stores) {
  const names = new Map(stores.map((s) => [String(s._id), String(s.name || "").trim()]));
  const companyName = String(req.user?.company_id?.company_name || "").trim();
  return (order) => names.get(String(order.integration_id || "")) || companyName;
}

async function paymentAccountNames(companyId, ids) {
  if (!ids.length) return new Map();
  const Account = mongoose.models.account || require("../models/account");
  const accounts = await Account.find({ _id: { $in: ids }, company_id: companyId }, { name: 1 }).lean();
  return new Map(accounts.map((a) => [String(a._id), a.name]));
}

async function sources(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const base = { company_id: companyId, deletedAt: null };
    const [stores, byStore, cities, payments] = await Promise.all([
      companyStores(companyId),
      Order.aggregate([{ $match: base }, { $group: { _id: "$integration_id", count: { $sum: 1 } } }]),
      Order.aggregate([
        { $match: { ...base, city: { $regex: /\S/ } } },
        { $group: { _id: { $toLower: { $trim: { input: "$city" } } }, name: { $first: "$city" }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 300 },
      ]),
      Order.aggregate([
        { $match: { ...base, payment_method_accounts_id: { $ne: null } } },
        { $group: { _id: "$payment_method_accounts_id", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 50 },
      ]),
    ]);

    const countOf = new Map(byStore.map((row) => [String(row._id ?? ""), row.count]));
    const allCount = byStore.reduce((sum, row) => sum + row.count, 0);
    const accountNames = await paymentAccountNames(companyId, payments.map((p) => p._id));

    return res.json({
      success: true,
      data: {
        allOrders: { id: "all", label: "All orders", count: allCount },
        stores: stores.map((s) => ({
          id: String(s._id),
          label: s.name || "Store",
          type: s.store_type || "",
          count: countOf.get(String(s._id)) || 0,
        })),
        // Extras for the filter dropdowns.
        statuses: Order.ORDER_STATUS_VALUES,
        cities: cities.map((c) => ({ label: String(c.name).trim(), count: c.count })),
        paymentMethods: payments
          .filter((p) => accountNames.has(String(p._id)))
          .map((p) => ({ id: String(p._id), label: accountNames.get(String(p._id)), count: p.count })),
      },
    });
  } catch (err) {
    return handleError(res, err, "sources");
  }
}

async function tags(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const used = await Order.distinct("tags", { company_id: companyId, deletedAt: null });
    const all = [...new Set([...Order.ORDER_TAG_VALUES, ...used.filter(Boolean).map(String)])].sort();
    return res.json({ success: true, data: all });
  } catch (err) {
    return handleError(res, err, "tags");
  }
}

async function timezoneForSource(companyId, source) {
  if (String(source?.type || "") !== "store") return "Asia/Karachi";
  const id = String(source.id || "").trim();
  if (!/^[a-f0-9]{24}$/i.test(id)) return "Asia/Karachi";
  const store = await Integration.findOne(
    { _id: id, company_id: companyId, deletedAt: null },
    { timezone: 1, time_zone: 1 },
  ).lean();
  return String(store?.timezone || store?.time_zone || "").trim() || "Asia/Karachi";
}

async function ruleFromBody(body = {}, companyId) {
  const source = body.source || { type: "all" };
  return {
    source,
    filters: Array.isArray(body.filters) ? body.filters : [],
    dedupeByPhone: body.dedupeByPhone !== false,
    timezone: await timezoneForSource(companyId, source),
  };
}

/**
 * One pass over the matching orders (phones only): exact total / no-phone /
 * duplicate counts, plus the order ids of recipients [skip, skip + take).
 */
async function scanRecipients(companyId, rule, { skip = 0, take = 0 } = {}) {
  const seenPhones = new Set();
  let total = 0;
  let skippedNoPhone = 0;
  let duplicates = 0;
  const ids = [];
  const cursor = Order.find(buildRuleMatch(companyId, rule), { _id: 1, phone: 1 })
    .sort({ _id: 1 })
    .lean()
    .cursor();
  for await (const order of cursor) {
    const picked = pickRecipients([order], { dedupeByPhone: rule.dedupeByPhone, seenPhones });
    skippedNoPhone += picked.skippedNoPhone;
    duplicates += picked.duplicates;
    if (!picked.recipients.length) continue;
    if (total >= skip && ids.length < take) ids.push(order._id);
    total += 1;
  }
  return { total, skippedNoPhone, duplicates, ids };
}

/**
 * Add each order's product lines (for {order_details}):
 * items: [{ name, quantity, price, lineTotal }], in the order they were added.
 */
async function attachItems(companyId, recipients) {
  if (!recipients.length) return recipients;
  const ids = recipients
    .map((r) => r.orderId)
    .filter((id) => /^[a-f0-9]{24}$/i.test(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const OrderItem = mongoose.models.order_item || require("../models/order_item");
  const rows = await OrderItem.find(
    { company_id: companyId, order_id: { $in: ids }, deletedAt: null, status: { $ne: "inactive" } },
    { order_id: 1, name: 1, qty: 1, price: 1, subtotal: 1 },
  )
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  const byOrder = new Map();
  for (const row of rows) {
    const key = String(row.order_id);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push({
      name: String(row.name || "").trim(),
      quantity: Number(row.qty) || 0,
      price: Number(row.price) || 0,
      lineTotal: Number(row.subtotal ?? (Number(row.price) || 0) * (Number(row.qty) || 0)),
    });
  }
  for (const r of recipients) r.items = byOrder.get(r.orderId) || [];
  return recipients;
}

async function loadRecipients(req, companyId, ids) {
  if (!ids.length) return [];
  const [docs, stores] = await Promise.all([
    Order.find({ company_id: companyId, _id: { $in: ids } }, ORDER_FIELDS).sort({ _id: 1 }).lean(),
    companyStores(companyId),
  ]);
  const list = pickRecipients(docs, { dedupeByPhone: false, storeNameOf: storeNameResolver(req, stores) }).recipients;
  return attachItems(companyId, list);
}

async function preview(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const rule = await ruleFromBody(req.body, companyId);
    const previewLimit = clampInt(req.body?.previewLimit, 20, 0, PREVIEW_LIMIT_MAX);
    buildRuleMatch(companyId, rule); // validate before any query

    // Count after the source, then after each added rule (30,004 → 130 → 30).
    const [stepCounts, scan, stores, accountNames] = await Promise.all([
      Promise.all(
        Array.from({ length: rule.filters.length + 1 }, (_, i) =>
          Order.countDocuments(buildRuleMatch(companyId, rule, i)),
        ),
      ),
      scanRecipients(companyId, rule, { take: previewLimit }),
      companyStores(companyId),
      paymentAccountNames(
        companyId,
        rule.filters
          .filter((f) => f.field === "payment_method" && /^[a-f0-9]{24}$/i.test(String(f.value || "")))
          .map((f) => new mongoose.Types.ObjectId(String(f.value))),
      ),
    ]);

    const sourceLabel =
      rule.source?.type === "store" ?
        stores.find((s) => String(s._id) === String(rule.source.id))?.name || "Store"
      : "All orders";
    const paymentNameOf = (id) => accountNames.get(String(id));
    const steps = stepCounts.map((count, i) => {
      if (i === 0) return { label: sourceLabel, count };
      const f = rule.filters[i - 1];
      const join = i > 1 && String(f?.join || "and").toLowerCase() === "or" ? "or" : "and";
      return { label: filterLabel(f, { paymentNameOf }), join, count };
    });

    return res.json({
      success: true,
      data: {
        total: scan.total,
        skippedNoPhone: scan.skippedNoPhone,
        duplicates: scan.duplicates,
        orderCount: stepCounts[stepCounts.length - 1],
        steps,
        preview: await loadRecipients(req, companyId, scan.ids),
      },
    });
  } catch (err) {
    return handleError(res, err, "preview");
  }
}

/**
 * Send list in pages. `skip`/`limit` count recipients (after phone checks and
 * dedupe). Optional `afterId` instead pages by order id, which stays stable
 * while orders change during a long send; then dedupe across pages is the
 * caller's job and `total` is still the full count.
 */
async function recipients(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const rule = await ruleFromBody(req.body, companyId);
    const limit = clampInt(req.body?.limit, 50, 1, BATCH_LIMIT_MAX);
    const skip = clampInt(req.body?.skip, 0, 0, Number.MAX_SAFE_INTEGER);
    const afterId = String(req.body?.afterId || "").trim();
    buildRuleMatch(companyId, rule);

    if (afterId) {
      if (!/^[a-f0-9]{24}$/i.test(afterId)) return fail(res, 400, "Invalid afterId");
      const match = buildRuleMatch(companyId, rule);
      match._id = { $gt: new mongoose.Types.ObjectId(afterId) };
      const [docs, stores, scan] = await Promise.all([
        Order.find(match, ORDER_FIELDS).sort({ _id: 1 }).limit(limit).lean(),
        companyStores(companyId),
        scanRecipients(companyId, rule),
      ]);
      const picked = pickRecipients(docs, {
        dedupeByPhone: rule.dedupeByPhone,
        storeNameOf: storeNameResolver(req, stores),
      });
      return res.json({
        success: true,
        data: {
          total: scan.total,
          skip,
          limit,
          recipients: await attachItems(companyId, picked.recipients),
          skippedNoPhone: picked.skippedNoPhone,
          lastId: docs.length ? String(docs[docs.length - 1]._id) : afterId,
          done: docs.length < limit,
        },
      });
    }

    const scan = await scanRecipients(companyId, rule, { skip, take: limit });
    const list = await loadRecipients(req, companyId, scan.ids);
    return res.json({
      success: true,
      data: {
        total: scan.total,
        skip,
        limit,
        recipients: list,
        lastId: list.length ? list[list.length - 1].orderId : "",
        done: skip + limit >= scan.total,
      },
    });
  } catch (err) {
    return handleError(res, err, "recipients");
  }
}

function savedScope(companyId, id) {
  const filter = { company_id: companyId, deletedAt: null };
  if (id) filter._id = id;
  return filter;
}

async function loadSavedRule(companyId, rawId) {
  const id = toObjectId(rawId);
  if (!id) return null;
  return WaRule.findOne(savedScope(companyId, id)).lean();
}

async function listSaved(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const docs = await WaRule.find(savedScope(companyId)).sort({ updatedAt: -1 }).lean();
    return res.json({ success: true, data: docs.map(presentRule) });
  } catch (err) {
    return handleError(res, err, "saved list");
  }
}

async function createSaved(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const fields = await parseSavedRule(companyId, req.body);
    const userId = userIdOf(req);
    const doc = await WaRule.create({
      ...fields,
      company_id: companyId,
      created_by: userId,
      updated_by: userId,
    });
    return res.status(201).json({ success: true, data: presentRule(doc.toObject()) });
  } catch (err) {
    return handleError(res, err, "saved create");
  }
}

async function updateSaved(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const existing = await loadSavedRule(companyId, req.params?.id);
    if (!existing) return fail(res, 404, "Rule not found");

    const clientUpdatedAt = parseUpdatedAt(req.body?.updatedAt);
    if (existing.updatedAt && existing.updatedAt.getTime() > clientUpdatedAt.getTime()) {
      return fail(res, 409, "Someone else changed this rule", { data: presentRule(existing) });
    }

    const fields = await parseSavedRule(companyId, req.body, { existing, partial: true });
    const userId = userIdOf(req);
    const updated = await WaRule.findOneAndUpdate(
      {
        ...savedScope(companyId, existing._id),
        updatedAt: { $lte: clientUpdatedAt },
      },
      { $set: { ...fields, updated_by: userId } },
      { new: true },
    ).lean();

    if (!updated) {
      const current = await loadSavedRule(companyId, existing._id);
      if (!current) return fail(res, 404, "Rule not found");
      return fail(res, 409, "Someone else changed this rule", { data: presentRule(current) });
    }
    return res.json({ success: true, data: presentRule(updated) });
  } catch (err) {
    return handleError(res, err, "saved update");
  }
}

async function deleteSaved(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const existing = await loadSavedRule(companyId, req.params?.id);
    if (!existing) return fail(res, 404, "Rule not found");
    await WaRule.updateOne(savedScope(companyId, existing._id), {
      $set: { deletedAt: new Date(), updated_by: userIdOf(req) },
    });
    return res.json({ success: true });
  } catch (err) {
    return handleError(res, err, "saved delete");
  }
}

async function runSaved(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const existing = await loadSavedRule(companyId, req.params?.id);
    if (!existing) return fail(res, 404, "Rule not found");
    const run = parseRunBody(req.body);
    const userId = userIdOf(req);
    const updated = await WaRule.findOneAndUpdate(
      savedScope(companyId, existing._id),
      {
        $set: {
          lastCount: run.sent,
          lastRun: {
            status: run.status,
            sent: run.sent,
            failed: run.failed,
            notOnWa: run.notOnWa,
            total: run.total,
            finishedAt: new Date(),
            by: userId,
          },
          updated_by: userId,
        },
      },
      { new: true },
    ).lean();
    if (!updated) return fail(res, 404, "Rule not found");
    return res.json({ success: true, data: presentRule(updated) });
  } catch (err) {
    return handleError(res, err, "saved run");
  }
}

/**
 * Record one call's outcome against the order (call audiences). Sets
 * last_call_outcome for the last_call_outcome filter and keeps the latest 50
 * attempts in call_history.
 */
async function callResult(req, res) {
  const companyId = companyIdOf(req);
  if (!companyId) return fail(res, 401, "Log in to the POS first");
  try {
    const rule = await loadSavedRule(companyId, req.params?.id);
    if (!rule) return fail(res, 404, "Rule not found");
    if (rule.action !== "call") return fail(res, 400, "This rule does not place calls");
    const result = parseCallResult(req.body);
    const at = new Date();
    const updated = await Order.findOneAndUpdate(
      { _id: result.orderId, company_id: companyId, deletedAt: null },
      {
        $set: { last_call_outcome: result.outcome, last_call_at: at },
        $push: {
          call_history: {
            $each: [{
              outcome: result.outcome,
              phone: result.phone,
              durationSec: result.durationSec,
              note: result.note,
              rule_id: rule._id,
              by: userIdOf(req),
              at,
            }],
            $slice: -50,
          },
        },
      },
      { new: true, projection: { _id: 1, last_call_outcome: 1, last_call_at: 1 } },
    ).lean();
    if (!updated) return fail(res, 404, "Order not found");
    return res.json({
      success: true,
      data: {
        orderId: String(updated._id),
        outcome: updated.last_call_outcome,
        at: updated.last_call_at.toISOString(),
      },
    });
  } catch (err) {
    return handleError(res, err, "call result");
  }
}

module.exports = {
  callResult,
  sources,
  tags,
  preview,
  recipients,
  listSaved,
  createSaved,
  updateSaved,
  deleteSaved,
  runSaved,
};
