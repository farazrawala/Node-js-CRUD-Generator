/**
 * Email Marketing triggers: automatic 1:1 emails on order / checkout events.
 * Base path /api/email-marketing/triggers. company_id always comes from the
 * Bearer token; another company's trigger, SMTP, template or store is 404 / 400.
 *
 *   GET  /triggers/events
 *   GET/POST /triggers          GET/PATCH/DELETE /triggers/:id
 *   POST /triggers/:id/enable | disable | test     GET /triggers/:id/logs?skip=&limit=
 *
 * Firing, queueing and sending: utils/emailTriggerEngine.js.
 */
const EmailTrigger = require("../models/email_trigger");
const EmailTriggerLog = require("../models/email_trigger_log");
const EmailSmtp = require("../models/email_smtp");
const EmailTemplate = require("../models/email_template");
const Integration = require("../models/integration");
const { RuleError, normalizeEmail, parseRule } = require("../utils/emailMarketingRules");
const { has, toObjectId } = require("../utils/emailMarketingFields");
const { clampInt, fail, handler } = require("../utils/emailMarketingHttp");
const engine = require("../utils/emailTriggerEngine");

const EVENTS = [
  { id: "order_created", label: "Order is created" },
  { id: "tag_added", label: "Tag is added", needsTag: true },
  { id: "order_status_changed", label: "Order status changes" },
  { id: "abandoned_checkout_created", label: "Abandoned checkout is created" },
];
const MAX_DELAY = 10080;

const DEFAULT_TEST_EMAIL = "johndavid78663@gmail.com";

/** { mode, test_email } from the body; only the fields sent. */
function parseMode(body, out = {}) {
  if (has(body, "mode")) {
    if (!["testing", "production"].includes(body.mode)) throw new RuleError("mode must be testing or production");
    out.mode = body.mode;
  }
  if (has(body, "test_email")) {
    const raw = String(body.test_email || "").trim();
    out.test_email = raw ? normalizeEmail(raw) : DEFAULT_TEST_EMAIL;
    if (!out.test_email) throw new RuleError("test_email must be a valid email address");
  }
  return out;
}

function scope(companyId, id) {
  const filter = { company_id: companyId, deletedAt: null };
  if (id) filter._id = id;
  return filter;
}

function present(doc) {
  if (!doc) return null;
  const id = (v) => (v ? String(v) : "");
  return {
    _id: String(doc._id),
    name: doc.name,
    enabled: Boolean(doc.enabled),
    mode: doc.mode === "testing" ? "testing" : "production",
    test_email: doc.test_email || DEFAULT_TEST_EMAIL,
    event: doc.event,
    smtp_id: id(doc.smtp_id),
    template_id: id(doc.template_id),
    subject: doc.subject || "",
    html: doc.html || "",
    text: doc.text || "",
    store_id: id(doc.store_id),
    conditions: (doc.conditions || []).map(({ field, op, value, join }) => ({ field, op, value, join: join || "and" })),
    delay_minutes: Number(doc.delay_minutes) || 0,
    once_per_order: doc.once_per_order !== false,
    stats: { sent: doc.stats?.sent || 0, failed: doc.stats?.failed || 0, skipped: doc.stats?.skipped || 0 },
    last_fired_at: doc.last_fired_at || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

async function loadTrigger(companyId, rawId) {
  const id = toObjectId(rawId);
  return id ? EmailTrigger.findOne(scope(companyId, id)).lean() : null;
}

function parseName(value) {
  const name = String(value ?? "").trim();
  if (!name) throw new RuleError("name is required");
  if (name.length > 80) throw new RuleError("name must be at most 80 characters");
  return name;
}

function parseEvent(value) {
  const event = String(value ?? "").trim();
  if (!event) throw new RuleError("event is required");
  if (!EmailTrigger.EVENTS.includes(event)) throw new RuleError(`event must be one of ${EmailTrigger.EVENTS.join(", ")}`);
  return event;
}

function parseDelay(value) {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_DELAY) throw new RuleError(`delay_minutes must be a whole number from 0 to ${MAX_DELAY}`);
  return n;
}

async function ownedSmtpId(companyId, raw) {
  if (!raw) throw new RuleError("smtp_id is required");
  const id = toObjectId(raw);
  if (!id || !(await EmailSmtp.exists(scope(companyId, id)))) throw new RuleError("Choose one of your SMTP connections");
  return id;
}

async function ownedTemplate(companyId, raw) {
  if (!raw) throw new RuleError("template_id is required");
  const id = toObjectId(raw);
  const doc = id ? await EmailTemplate.findOne(scope(companyId, id)).lean() : null;
  if (!doc) throw new RuleError("Choose one of your templates");
  return doc;
}

async function ownedStoreId(companyId, raw) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  const id = toObjectId(value);
  if (!id || !(await Integration.exists({ _id: id, company_id: companyId, deletedAt: null }))) {
    throw new RuleError("Choose one of your stores");
  }
  return id;
}

/** Validates conditions with the campaign filter rules for this event. */
function parseConditions(event, conditions, storeId) {
  if (conditions != null && !Array.isArray(conditions)) throw new RuleError("conditions must be a list");
  const list = conditions || [];
  const checkout = event === "abandoned_checkout_created";
  const id = storeId ? String(storeId) : "";
  const source = checkout
    ? id ? { type: "abandoned_checkout_store", id } : { type: "abandoned_checkout" }
    : id ? { type: "store", id } : { type: "all" };
  const { filters } = parseRule({ source, filters: list });
  if (event === "tag_added" && !engine.watchedTags({ conditions: filters }).length) {
    throw new RuleError('A "Tag is added" trigger needs a condition: tag has <tag>, e.g. incomplete_address');
  }
  return filters;
}

const events = handler("trigger events", async (req, res) => res.json({ success: true, data: EVENTS }));

const list = handler("trigger list", async (req, res, { companyId }) => {
  const docs = await EmailTrigger.find(scope(companyId)).sort({ updatedAt: -1 }).lean();
  return res.json({ success: true, data: docs.map(present) });
});

const create = handler("trigger create", async (req, res, { companyId, userId }) => {
  const body = req.body || {};
  const name = parseName(body.name);
  const event = parseEvent(body.event);
  const smtpId = await ownedSmtpId(companyId, body.smtp_id);
  const template = await ownedTemplate(companyId, body.template_id);
  const storeId = await ownedStoreId(companyId, body.store_id);
  const conditions = parseConditions(event, body.conditions, storeId);
  const doc = await EmailTrigger.create({
    name,
    enabled: body.enabled !== false,
    ...parseMode(body),
    event,
    smtp_id: smtpId,
    template_id: template._id,
    subject: template.subject || "",
    html: template.html || "",
    text: template.text || "",
    store_id: storeId,
    conditions,
    delay_minutes: parseDelay(body.delay_minutes),
    once_per_order: body.once_per_order !== false,
    company_id: companyId,
    created_by: userId,
    updated_by: userId,
  });
  engine.invalidate(companyId);
  return res.status(201).json({ success: true, data: present(doc.toObject()) });
});

const get = handler("trigger get", async (req, res, { companyId }) => {
  const doc = await loadTrigger(companyId, req.params?.id);
  if (!doc) return fail(res, 404, "Trigger not found");
  return res.json({ success: true, data: present(doc) });
});

/** PATCH: given fields only. Saving re-copies the template (template_id given or not). */
const update = handler("trigger update", async (req, res, { companyId, userId }) => {
  const existing = await loadTrigger(companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Trigger not found");
  const body = req.body || {};
  const set = { updated_by: userId };
  if (has(body, "name")) set.name = parseName(body.name);
  if (has(body, "enabled")) set.enabled = body.enabled !== false;
  parseMode(body, set);
  const event = has(body, "event") ? parseEvent(body.event) : existing.event;
  set.event = event;
  if (has(body, "smtp_id")) set.smtp_id = await ownedSmtpId(companyId, body.smtp_id);
  const template = await ownedTemplate(companyId, has(body, "template_id") ? body.template_id : existing.template_id);
  Object.assign(set, { template_id: template._id, subject: template.subject || "", html: template.html || "", text: template.text || "" });
  const storeId = has(body, "store_id") ? await ownedStoreId(companyId, body.store_id) : existing.store_id || null;
  set.store_id = storeId;
  set.conditions = parseConditions(event, has(body, "conditions") ? body.conditions : existing.conditions, storeId);
  if (has(body, "delay_minutes")) set.delay_minutes = parseDelay(body.delay_minutes);
  if (has(body, "once_per_order")) set.once_per_order = body.once_per_order !== false;

  const doc = await EmailTrigger.findOneAndUpdate(scope(companyId, existing._id), { $set: set }, { new: true, runValidators: true }).lean();
  if (!doc) return fail(res, 404, "Trigger not found");
  engine.invalidate(companyId);
  return res.json({ success: true, data: present(doc) });
});

const remove = handler("trigger delete", async (req, res, { companyId, userId }) => {
  const existing = await loadTrigger(companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Trigger not found");
  await EmailTrigger.updateOne(scope(companyId, existing._id), { $set: { deletedAt: new Date(), enabled: false, updated_by: userId } });
  engine.invalidate(companyId);
  return res.json({ success: true });
});

function toggle(label, enabled) {
  return handler(label, async (req, res, { companyId, userId }) => {
    const id = toObjectId(req.params?.id);
    if (!id) return fail(res, 404, "Trigger not found");
    const doc = await EmailTrigger.findOneAndUpdate(scope(companyId, id), { $set: { enabled, updated_by: userId } }, { new: true }).lean();
    if (!doc) return fail(res, 404, "Trigger not found");
    engine.invalidate(companyId);
    return res.json({ success: true, data: present(doc) });
  });
}

const enable = toggle("trigger enable", true);
const disable = toggle("trigger disable", false);

/** Sends the trigger's email once. Not logged, takes no once-per-order lock. */
const test = handler("trigger test", async (req, res, { companyId }) => {
  const trigger = await loadTrigger(companyId, req.params?.id);
  if (!trigger) return fail(res, 404, "Trigger not found");
  const body = req.body || {};
  let order = null;
  if (body.order_id) {
    const id = toObjectId(body.order_id);
    const kind = trigger.event === "abandoned_checkout_created" ? "checkout" : "order";
    order = id ? await engine.loadTarget(companyId, { kind, id }) : null;
    if (!order) return fail(res, 404, kind === "checkout" ? "Abandoned checkout not found" : "Order not found");
  }
  const rawEmail = body.email || order?.email || "";
  const email = normalizeEmail(rawEmail);
  if (!email) return fail(res, 400, body.email ? "Enter a valid email" : "Give an email, or an order that has one");
  const smtp = await EmailSmtp.findOne(scope(companyId, trigger.smtp_id)).select("+password").lean();
  if (!smtp) return fail(res, 400, "The trigger's SMTP connection was deleted. Choose another one first.");

  const sample = order || { name: "Test Customer", email, order_no: "TEST-001", city: "Lahore", total_amount: 1000, tags: [] };
  const message = await engine.renderFor(trigger, sample);
  try {
    await engine.sendOne(smtp, email, message);
  } catch (err) {
    return fail(res, 400, `Send failed: ${String(err?.message || err).slice(0, 300)}`);
  }
  return res.json({ success: true, data: { sent: true, email } });
});

const logs = handler("trigger logs", async (req, res, { companyId }) => {
  const trigger = await loadTrigger(companyId, req.params?.id);
  if (!trigger) return fail(res, 404, "Trigger not found");
  const skip = clampInt(req.query?.skip, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = clampInt(req.query?.limit, 50, 1, 200);
  const filter = { company_id: companyId, trigger_id: trigger._id };
  const [total, rows] = await Promise.all([
    EmailTriggerLog.countDocuments(filter),
    EmailTriggerLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
  ]);
  return res.json({
    success: true,
    data: {
      total,
      skip,
      limit,
      logs: rows.map((row) => ({
        _id: String(row._id),
        event: row.event,
        order_id: row.order_id ? String(row.order_id) : null,
        abandoned_checkout_id: row.abandoned_checkout_id ? String(row.abandoned_checkout_id) : null,
        email: row.email || "",
        status: row.status,
        skip_reason: row.skip_reason || "",
        error: row.error || "",
        scheduled_for: row.scheduled_for || null,
        sent_at: row.sent_at || null,
        createdAt: row.createdAt,
      })),
    },
  });
});

module.exports = { events, list, create, get, update, remove, enable, disable, test, logs };
