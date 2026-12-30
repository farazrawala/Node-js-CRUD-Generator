/**
 * Email Marketing triggers: automatic 1:1 emails when an order / abandoned
 * checkout event happens. Separate from campaigns (bulk) and from the
 * ORDER_UPDATE_SMTP_* status mail: every send uses the trigger's own
 * email_smtp connection.
 *
 * Flow
 *   order model middleware (utils/emailTriggerHooks.js) / upsertCheckout
 *     → onOrderCreated / onOrdersChanged / onCheckoutCreated   (deferred, never throws)
 *     → fire(trigger, target): conditions match? valid email?
 *     → email_trigger_log row "queued" (scheduled_for = now + delay_minutes;
 *       once_per_order → unique per trigger + order, a duplicate is dropped)
 *     → delay 0: processed at once; else by the scheduler (tick)
 *     → processLog: trigger still enabled, SMTP still there, order/checkout
 *       still matches (checkout still open) → send → sent | failed | skipped.
 *
 * Sends go through one in-process queue with a small gap between messages.
 */
const mongoose = require("mongoose");
const EmailTrigger = require("../models/email_trigger");
const EmailTriggerLog = require("../models/email_trigger_log");
const EmailSmtp = require("../models/email_smtp");
const AbandonedCheckout = require("../models/abandoned_checkout");
const {
  buildEmailRuleMatch,
  emailRecipientFromOrder,
  normalizeEmail,
  placeholderValues,
  renderEmail,
} = require("./emailMarketingRules");

const DRAFT_STATUSES = ["draft", "drafted", "checkout_draft"];
const ORDER_EVENTS = ["order_created", "order_updated", "order_status_changed", "tag_added"];
const CLAIM_STALE_MS = 5 * 60 * 1000;
const CACHE_MS = 30 * 1000;

let deferMs = 1500; // lets the caller's transaction / follow-up $addToSet land first
let gapMs = 250;
const pending = new Set();

function Order() {
  return mongoose.models.order || require("../models/order");
}
function sender() {
  return require("./emailMarketingSender");
}

function log(...args) {
  console.error("[email-trigger]", ...args);
}

function shortError(err) {
  return String(err?.message || err || "Send failed").replace(/\s+/g, " ").slice(0, 500);
}

function toId(value) {
  if (!value) return null;
  if (value instanceof mongoose.Types.ObjectId) return value;
  const raw = String(value?._id || value);
  return /^[a-f0-9]{24}$/i.test(raw) ? new mongoose.Types.ObjectId(raw) : null;
}

// ---- which companies have live triggers (keeps the order hooks ~free) --------

let anyCache = { at: 0, value: false };
const companyCache = new Map(); // companyId → { at, events: Set }

function invalidate(companyId) {
  anyCache = { at: 0, value: false };
  if (companyId) companyCache.delete(String(companyId));
  else companyCache.clear();
}

/** True when some company has an enabled trigger on an order event. */
async function anyOrderTriggers() {
  if (Date.now() - anyCache.at < CACHE_MS) return anyCache.value;
  const value = Boolean(await EmailTrigger.exists({ enabled: true, deletedAt: null, event: { $in: ORDER_EVENTS } }));
  anyCache = { at: Date.now(), value };
  return value;
}

async function companyEvents(companyId) {
  const key = String(companyId || "");
  if (!key) return new Set();
  const hit = companyCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.events;
  const id = toId(companyId);
  const events = new Set(id ? await EmailTrigger.distinct("event", { company_id: id, enabled: true, deletedAt: null }) : []);
  companyCache.set(key, { at: Date.now(), events });
  return events;
}

async function companyHasOrderTriggers(companyId) {
  const events = await companyEvents(companyId);
  return ORDER_EVENTS.some((e) => events.has(e));
}

// ---- conditions ----------------------------------------------------------------

function isCheckoutEvent(event) {
  return event === "abandoned_checkout_created";
}

/** Trigger → campaign-style rule (store + filters) for buildEmailRuleMatch. */
function ruleOf(trigger) {
  const store = trigger.store_id ? String(trigger.store_id) : "";
  const checkout = isCheckoutEvent(trigger.event);
  const source = checkout
    ? store ? { type: "abandoned_checkout_store", id: store } : { type: "abandoned_checkout" }
    : store ? { type: "store", id: store } : { type: "all" };
  return { source, filters: trigger.conditions || [] };
}

/** Tags a tag_added trigger watches (its tag "has" conditions). */
function watchedTags(trigger) {
  return (trigger.conditions || [])
    .filter((c) => c.field === "tag" && c.op === "has")
    .flatMap((c) => (Array.isArray(c.value) ? c.value : [c.value]))
    .map((v) => String(v ?? "").trim())
    .filter(Boolean);
}

/** Does the order / checkout match the trigger's store + conditions right now? */
async function conditionsMatch(trigger, target) {
  const match = buildEmailRuleMatch(trigger.company_id, ruleOf(trigger));
  const Model = target.kind === "checkout" ? AbandonedCheckout : Order();
  if (target.kind === "checkout") delete match.status; // open-ness is checked separately (recovered)
  return Boolean(await Model.exists({ $and: [match, { _id: target.id }] }));
}

// ---- loading a target + rendering ------------------------------------------------

const ORDER_FIELDS =
  "_id company_id integration_id name email order_no order_status city address total_amount tags courier_tracking_number tracking_number tracking_id deletedAt phone shipment discount lines_subtotal createdAt";

function checkoutAsOrder(row) {
  return {
    _id: row._id,
    company_id: row.company_id,
    integration_id: row.integration_id,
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
    abandoned_at: row.abandoned_at || null,
    abandoned_checkout_url: row.abandoned_checkout_url || "",
    status: row.status,
  };
}

/** Order-shaped row (checkouts mapped), or null when gone / another company. */
async function loadTarget(companyId, target) {
  if (target.kind === "checkout") {
    const row = await AbandonedCheckout.findOne({ _id: target.id, company_id: companyId, deletedAt: null }).lean();
    return row ? checkoutAsOrder(row) : null;
  }
  return Order().findOne({ _id: target.id, company_id: companyId, deletedAt: null }).select(ORDER_FIELDS).lean();
}

/** Subject/html/text for one order, in the campaign layout (store logo). */
async function renderFor(trigger, order) {
  const { companyNameOf, emailBrandingOf } = require("./emailMarketingAudience");
  const companyId = trigger.company_id;
  const companyName = await companyNameOf(companyId).catch(() => "");
  const storeRule = order?.integration_id ? { source: { type: "store", id: String(order.integration_id) } } : {};
  const branding = await emailBrandingOf(companyId, storeRule).catch(() => ({ logoUrl: "", storeName: companyName }));
  const recipient = emailRecipientFromOrder(order || {}, branding.storeName || companyName);
  return renderEmail(trigger, placeholderValues(recipient, companyName), { branding });
}

// ---- sending ---------------------------------------------------------------------

let chain = Promise.resolve();

/** Sends one message through `smtp` (row with +password). Serialized per process. */
function sendOne(smtp, to, message) {
  const run = chain.then(async () => {
    const { transportFor, fromHeader } = sender();
    const transport = transportFor(smtp);
    try {
      return await transport.sendMail({
        from: fromHeader(smtp),
        to,
        replyTo: smtp.reply_to || undefined,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
    } finally {
      if (typeof transport.close === "function") transport.close();
      if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
    }
  });
  chain = run.catch(() => {});
  return run;
}

async function bumpStat(triggerId, key, fired = false) {
  const set = fired ? { last_fired_at: new Date() } : {};
  await EmailTrigger.updateOne({ _id: triggerId }, { $inc: { [`stats.${key}`]: 1 }, ...(fired ? { $set: set } : {}) }, { timestamps: false });
}

async function skip(row, reason, error = "") {
  // A skip releases the once-per-order lock: a later event may send.
  await EmailTriggerLog.updateOne(
    { _id: row._id },
    { $set: { status: "skipped", skip_reason: reason, error, once: false, claimed_at: null } },
  );
  await bumpStat(row.trigger_id, "skipped");
  return "skipped";
}

/** Sends (or skips) one claimed-or-claimable queued log row. Returns its final status. */
async function processLog(logId, now = new Date()) {
  const row = await EmailTriggerLog.findOneAndUpdate(
    {
      _id: logId,
      status: "queued",
      $or: [{ claimed_at: null }, { claimed_at: { $lt: new Date(now - CLAIM_STALE_MS) } }],
    },
    { $set: { claimed_at: now } },
    { new: true },
  ).lean();
  if (!row) return null;
  try {
    const trigger = await EmailTrigger.findOne({ _id: row.trigger_id, company_id: row.company_id }).lean();
    if (!trigger || trigger.deletedAt || !trigger.enabled) return await skip(row, "disabled");
    if (!trigger.subject || !trigger.html) return await skip(row, "template_missing");
    const smtp = await EmailSmtp.findOne({ _id: trigger.smtp_id, company_id: row.company_id, deletedAt: null })
      .select("+password")
      .lean();
    if (!smtp) return await skip(row, "smtp_missing");

    const target = row.abandoned_checkout_id
      ? { kind: "checkout", id: row.abandoned_checkout_id }
      : { kind: "order", id: row.order_id };
    const order = await loadTarget(row.company_id, target);
    if (!order) return await skip(row, "not_found");
    if (target.kind === "checkout" && order.status !== "open") return await skip(row, "recovered");
    if (!(await conditionsMatch(trigger, target))) return await skip(row, "condition_false");
    const customerEmail = normalizeEmail(order.email);
    const testing = trigger.mode === "testing";
    // Testing mode: send to the test address (even when the customer has no email).
    const email = testing ? normalizeEmail(trigger.test_email || "") : customerEmail;
    if (!email) return await skip(row, "no_email");

    const message = await renderFor(trigger, order);
    if (testing) message.subject = `[Test${customerEmail ? ` for ${customerEmail}` : ""}] ${message.subject}`;
    try {
      const info = await sendOne(smtp, email, message);
      await EmailTriggerLog.updateOne(
        { _id: row._id },
        { $set: { status: "sent", email, sent_at: new Date(), message_id: String(info?.messageId || ""), claimed_at: null } },
      );
      await require("../models/email_sent_copy").saveCopy({
        company_id: row.company_id,
        kind: "trigger",
        log_id: row._id,
        trigger_id: trigger._id,
        to: email,
        from: smtp.from_email,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
      await bumpStat(trigger._id, "sent", true);
      return "sent";
    } catch (err) {
      await EmailTriggerLog.updateOne(
        { _id: row._id },
        { $set: { status: "failed", email, error: shortError(err), claimed_at: null } },
      );
      await bumpStat(trigger._id, "failed", true);
      return "failed";
    }
  } catch (err) {
    // Unexpected (database) error: leave it queued; the scheduler retries after the claim goes stale.
    log("process", String(logId), shortError(err));
    return null;
  }
}

/**
 * Fires one trigger for one order / checkout. Returns
 * "queued" | "sent" | "failed" | "skipped" | "no_match" | "duplicate".
 */
async function fire(trigger, target, { now = new Date() } = {}) {
  if (!trigger.enabled || trigger.deletedAt) return "no_match";
  if (!(await conditionsMatch(trigger, target))) return "no_match";
  const order = await loadTarget(trigger.company_id, target);
  if (!order) return "no_match";
  const idField = target.kind === "checkout" ? "abandoned_checkout_id" : "order_id";
  const base = { trigger_id: trigger._id, company_id: trigger.company_id, event: trigger.event, [idField]: target.id };

  const email = normalizeEmail(order.email);
  if (!email) {
    await EmailTriggerLog.create({ ...base, status: "skipped", skip_reason: "no_email", once: false });
    await bumpStat(trigger._id, "skipped");
    return "skipped";
  }
  if (trigger.once_per_order && (await EmailTriggerLog.exists({ trigger_id: trigger._id, [idField]: target.id, once: true }))) {
    return "duplicate";
  }
  const delay = Math.max(0, Number(trigger.delay_minutes) || 0);
  let row;
  try {
    row = await EmailTriggerLog.create({
      ...base,
      email,
      status: "queued",
      once: Boolean(trigger.once_per_order),
      scheduled_for: new Date(now.getTime() + delay * 60000),
    });
  } catch (err) {
    if (err?.code === 11000) return "duplicate"; // lost a race with another event / process
    throw err;
  }
  if (delay > 0) return "queued";
  return (await processLog(row._id, now)) || "queued";
}

async function enabledTriggers(companyId, events) {
  const id = toId(companyId);
  if (!id) return [];
  const live = await companyEvents(id);
  if (!events.some((e) => live.has(e))) return [];
  return EmailTrigger.find({ company_id: id, enabled: true, deletedAt: null, event: { $in: events } }).lean();
}

async function fireAll(triggers, target) {
  for (const trigger of triggers) {
    try {
      await fire(trigger, target);
    } catch (err) {
      log("fire", String(trigger._id), String(target.id), shortError(err));
    }
  }
}

// ---- events ------------------------------------------------------------------------

function isDraft(status) {
  return DRAFT_STATUSES.includes(String(status || "").trim().toLowerCase());
}

/** Order now exists (or left draft): order_created + tag_added for the tags it already has. */
async function handleCreated(order) {
  if (!order || order.deletedAt || isDraft(order.order_status)) return;
  const triggers = await enabledTriggers(order.company_id, ["order_created", "tag_added"]);
  if (!triggers.length) return;
  const tags = new Set((order.tags || []).map(String));
  const due = triggers.filter((t) => t.event === "order_created" || watchedTags(t).some((tag) => tags.has(tag)));
  await fireAll(due, { kind: "order", id: order._id });
}

/** prev = { _id, company_id, tags, order_status } before the write; compares with now. */
async function handleChanged(prev) {
  const order = await Order().findOne({ _id: prev._id }).select("_id company_id tags order_status deletedAt").lean();
  if (!order || order.deletedAt) return;
  if (isDraft(prev.order_status) && !isDraft(order.order_status)) {
    await handleCreated(order);
    return;
  }
  if (isDraft(order.order_status)) return;
  const before = new Set((prev.tags || []).map(String));
  const added = (order.tags || []).map(String).filter((t) => !before.has(t));
  const statusChanged = String(prev.order_status || "") !== String(order.order_status || "");
  if (!added.length && !statusChanged) return;

  const triggers = await enabledTriggers(order.company_id, ["tag_added", "order_status_changed", "order_updated"]);
  const due = triggers.filter((t) => {
    if (t.event === "tag_added") return watchedTags(t).some((tag) => added.includes(tag));
    if (t.event === "order_status_changed") return statusChanged;
    return true; // order_updated: tags or status changed and conditions (checked in fire) match
  });
  await fireAll(due, { kind: "order", id: order._id });
}

/** Runs `fn` later, outside the caller's request / transaction. Never throws. */
function defer(label, fn) {
  const p = new Promise((resolve) => {
    const timer = setTimeout(() => {
      Promise.resolve()
        .then(fn)
        .catch((err) => log(label, shortError(err)))
        .finally(resolve);
    }, deferMs);
    if (typeof timer.unref === "function" && deferMs > 0) timer.unref();
  });
  pending.add(p);
  p.finally(() => pending.delete(p));
}

function onOrderCreated(orderId) {
  const id = toId(orderId);
  if (!id) return;
  defer("order_created", async () => {
    const order = await Order().findOne({ _id: id }).select("_id company_id tags order_status deletedAt").lean();
    await handleCreated(order);
  });
}

/** rows: order docs as they were before a write that touched tags / order_status. */
function onOrdersChanged(rows) {
  const list = (rows || []).filter((r) => r && r._id);
  if (!list.length) return;
  defer("order_changed", async () => {
    for (const prev of list) await handleChanged(prev);
  });
}

function onCheckoutCreated(row) {
  if (!row?._id || row.status !== "open") return;
  defer("abandoned_checkout_created", async () => {
    const triggers = await enabledTriggers(row.company_id, ["abandoned_checkout_created"]);
    await fireAll(triggers, { kind: "checkout", id: toId(row._id) });
  });
}

// ---- scheduler -------------------------------------------------------------------

/** Sends due queued rows (delayed triggers, or ones a crash left behind). */
async function tick(now = new Date()) {
  const due = await EmailTriggerLog.find(
    {
      status: "queued",
      scheduled_for: { $lte: now },
      $or: [{ claimed_at: null }, { claimed_at: { $lt: new Date(now - CLAIM_STALE_MS) } }],
    },
    { _id: 1 },
  )
    .sort({ scheduled_for: 1 })
    .limit(100)
    .lean();
  const done = [];
  for (const row of due) {
    const status = await processLog(row._id, now);
    if (status) done.push({ id: String(row._id), status });
  }
  return done;
}

let timer = null;
function startScheduler(everyMs = 30000) {
  if (timer) return;
  timer = setInterval(() => {
    tick().catch((err) => log("scheduler", shortError(err)));
  }, everyMs);
  if (typeof timer.unref === "function") timer.unref();
}

/** Tests: run deferred work at once / without the send gap, and wait for it. */
function setTiming({ defer: d, gap } = {}) {
  if (d !== undefined) deferMs = d;
  if (gap !== undefined) gapMs = gap;
}
async function idle() {
  while (pending.size) await Promise.all([...pending]);
  await chain;
}

module.exports = {
  DRAFT_STATUSES,
  ORDER_EVENTS,
  anyOrderTriggers,
  companyHasOrderTriggers,
  conditionsMatch,
  fire,
  idle,
  invalidate,
  loadTarget,
  onCheckoutCreated,
  onOrderCreated,
  onOrdersChanged,
  processLog,
  renderFor,
  ruleOf,
  sendOne,
  setTiming,
  startScheduler,
  tick,
  watchedTags,
};
