/**
 * Email Marketing campaigns. Base path /api/email-marketing/campaigns.
 * company_id always comes from the Bearer token; another company's campaign,
 * SMTP or template is a plain 404 / 400.
 *
 *   GET/POST /campaigns   GET/PATCH/DELETE /campaigns/:id
 *   POST /campaigns/:id/preview | send | pause | cancel
 *   GET  /campaigns/:id/logs?skip=&limit=
 */
const EmailCampaign = require("../models/email_campaign");
const EmailCampaignLog = require("../models/email_campaign_log");
const EmailSmtp = require("../models/email_smtp");
const EmailTemplate = require("../models/email_template");
const { RuleError, parseRule } = require("../utils/emailMarketingRules");
const {
  has,
  parseCampaignName,
  parseScheduledAt,
  parseTemplateContent,
  presentCampaign,
  toObjectId,
} = require("../utils/emailMarketingFields");
const { clampInt, fail, handler } = require("../utils/emailMarketingHttp");
const { emailBrandingOf, previewRule } = require("../utils/emailMarketingAudience");
const sender = require("../utils/emailMarketingSender");

const EDITABLE = ["draft", "scheduled", "paused"];
const SENDABLE = ["draft", "scheduled", "paused", "failed"];

function scope(companyId, id) {
  const filter = { company_id: companyId, deletedAt: null };
  if (id) filter._id = id;
  return filter;
}

async function loadCampaign(companyId, rawId) {
  const id = toObjectId(rawId);
  return id ? EmailCampaign.findOne(scope(companyId, id)).lean() : null;
}

async function ownedSmtpId(companyId, raw) {
  const id = toObjectId(raw);
  if (!id || !(await EmailSmtp.exists(scope(companyId, id)))) throw new RuleError("Choose one of your SMTP connections");
  return id;
}

async function ownedTemplate(companyId, raw) {
  const id = toObjectId(raw);
  const doc = id ? await EmailTemplate.findOne(scope(companyId, id)).lean() : null;
  if (!doc) throw new RuleError("Choose one of your templates");
  return doc;
}

/**
 * Subject/html/text snapshot: the template's, with any subject/html/text in
 * the body taking precedence. Without a template both subject and html are needed.
 */
function snapshot(body, template, { required }) {
  const own = parseTemplateContent(body, { partial: true });
  const content = template ? { subject: template.subject, html: template.html, text: template.text || "", ...own } : own;
  if (required && (!content.subject || !content.html)) {
    throw new RuleError("Choose a template, or enter a subject and html");
  }
  return content;
}

async function countFor(companyId, rule) {
  const result = await previewRule(companyId, rule, { previewLimit: 0 });
  return result.total;
}

const list = handler("campaign list", async (req, res, { companyId }) => {
  const docs = await EmailCampaign.find(scope(companyId)).sort({ updatedAt: -1 }).lean();
  return res.json({ success: true, data: docs.map(presentCampaign) });
});

const create = handler("campaign create", async (req, res, { companyId, userId }) => {
  const body = req.body || {};
  const name = parseCampaignName(body.name);
  const smtpId = await ownedSmtpId(companyId, body.smtp_id);
  const template = body.template_id ? await ownedTemplate(companyId, body.template_id) : null;
  const content = snapshot(body, template, { required: true });
  const rule = parseRule(body.rule || {});
  const scheduledAt = has(body, "scheduled_at") ? parseScheduledAt(body.scheduled_at) : null;
  const lastCount = await countFor(companyId, rule); // also checks the store belongs to the company

  const doc = await EmailCampaign.create({
    name,
    smtp_id: smtpId,
    template_id: template?._id || null,
    ...content,
    rule,
    status: scheduledAt ? "scheduled" : "draft",
    scheduled_at: scheduledAt,
    lastCount,
    company_id: companyId,
    created_by: userId,
    updated_by: userId,
  });
  return res.status(201).json({ success: true, data: presentCampaign(doc.toObject()) });
});

const get = handler("campaign get", async (req, res, { companyId }) => {
  const doc = await loadCampaign(companyId, req.params?.id);
  if (!doc) return fail(res, 404, "Campaign not found");
  return res.json({ success: true, data: presentCampaign(doc) });
});

const update = handler("campaign update", async (req, res, { companyId, userId }) => {
  const existing = await loadCampaign(companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Campaign not found");
  if (!EDITABLE.includes(existing.status)) {
    return fail(res, 400, `A ${existing.status} campaign cannot be edited`);
  }
  const body = req.body || {};
  const set = { updated_by: userId };
  if (has(body, "name")) set.name = parseCampaignName(body.name);
  if (has(body, "smtp_id")) set.smtp_id = await ownedSmtpId(companyId, body.smtp_id);

  if (has(body, "template_id") && body.template_id) {
    const template = await ownedTemplate(companyId, body.template_id);
    Object.assign(set, snapshot(body, template, { required: true }), { template_id: template._id });
  } else {
    if (has(body, "template_id")) set.template_id = null;
    Object.assign(set, snapshot(body, null, { required: false }));
  }

  if (has(body, "rule")) {
    set.rule = parseRule(body.rule || {});
    set.lastCount = await countFor(companyId, set.rule);
  }
  if (has(body, "scheduled_at")) {
    set.scheduled_at = parseScheduledAt(body.scheduled_at);
    if (existing.status !== "paused") set.status = set.scheduled_at ? "scheduled" : "draft";
  }

  const doc = await EmailCampaign.findOneAndUpdate(
    { ...scope(companyId, existing._id), status: { $in: EDITABLE } },
    { $set: set },
    { new: true },
  ).lean();
  if (!doc) return fail(res, 400, "This campaign started sending and can no longer be edited");
  return res.json({ success: true, data: presentCampaign(doc) });
});

const remove = handler("campaign delete", async (req, res, { companyId, userId }) => {
  const existing = await loadCampaign(companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Campaign not found");
  const result = await EmailCampaign.updateOne(
    { ...scope(companyId, existing._id), status: { $ne: "sending" } },
    { $set: { deletedAt: new Date(), updated_by: userId } },
  );
  if (!result.modifiedCount) return fail(res, 400, "Pause or cancel the campaign before deleting it");
  return res.json({ success: true });
});

const preview = handler("campaign preview", async (req, res, { companyId }) => {
  const existing = await loadCampaign(companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Campaign not found");
  const rule = parseRule(existing.rule || {});
  const companyName = String(req.user?.company_id?.company_name || "").trim() || undefined;
  const result = await previewRule(companyId, rule, {
    previewLimit: clampInt(req.body?.previewLimit, 20, 0, 50),
    companyName,
  });
  const doc = await EmailCampaign.findOneAndUpdate(
    scope(companyId, existing._id),
    { $set: { lastCount: result.total } },
    { new: true },
  ).lean();
  const branding = await emailBrandingOf(companyId, rule, req).catch(() => ({ logoUrl: "" }));
  return res.json({
    success: true,
    data: { campaign: presentCampaign(doc), preview: { ...result, storeLogo: branding.logoUrl, storeName: branding.storeName } },
  });
});

const send = handler("campaign send", async (req, res, { companyId, userId }) => {
  const existing = await loadCampaign(companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Campaign not found");
  if (!SENDABLE.includes(existing.status)) {
    return fail(res, 400, `A ${existing.status} campaign cannot be sent`);
  }
  if (!(await EmailSmtp.exists(scope(companyId, existing.smtp_id)))) {
    return fail(res, 400, "The campaign's SMTP connection was deleted. Choose another one first.");
  }
  parseRule(existing.rule || {}); // a rule saved before stricter validation fails here, not mid-send

  const now = new Date();
  const resuming = existing.status === "paused" || existing.status === "failed";
  const set = { status: "sending", heartbeat_at: now, finished_at: null, last_error: "", updated_by: userId };
  if (!resuming || !existing.started_at) set.started_at = now;
  if (!resuming) set.stats = { total: 0, sent: 0, failed: 0, skipped: 0 };

  const doc = await EmailCampaign.findOneAndUpdate(
    { ...scope(companyId, existing._id), status: existing.status },
    { $set: set },
    { new: true },
  ).lean();
  if (!doc) return fail(res, 400, "The campaign changed. Refresh and try again.");
  sender.startCampaign(doc._id);
  return res.json({ success: true, data: presentCampaign(doc) });
});

function transition(label, from, to, message) {
  return handler(label, async (req, res, { companyId, userId }) => {
    const existing = await loadCampaign(companyId, req.params?.id);
    if (!existing) return fail(res, 404, "Campaign not found");
    const set = { status: to, updated_by: userId };
    if (to === "cancelled") set.finished_at = new Date();
    const doc = await EmailCampaign.findOneAndUpdate(
      { ...scope(companyId, existing._id), status: { $in: from } },
      { $set: set },
      { new: true },
    ).lean();
    if (!doc) return fail(res, 400, message(existing.status));
    return res.json({ success: true, data: presentCampaign(doc) });
  });
}

const pause = transition("campaign pause", ["sending", "scheduled"], "paused", (s) => `A ${s} campaign cannot be paused`);
const cancel = transition(
  "campaign cancel",
  ["draft", "scheduled", "sending", "paused", "failed"],
  "cancelled",
  (s) => `A ${s} campaign cannot be cancelled`,
);

const logs = handler("campaign logs", async (req, res, { companyId }) => {
  const existing = await loadCampaign(companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Campaign not found");
  const skip = clampInt(req.query?.skip, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = clampInt(req.query?.limit, 50, 1, 200);
  const filter = { company_id: companyId, campaign_id: existing._id, deletedAt: null };
  const [total, rows] = await Promise.all([
    EmailCampaignLog.countDocuments(filter),
    EmailCampaignLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
  ]);
  return res.json({
    success: true,
    data: {
      total,
      skip,
      limit,
      logs: rows.map((row) => ({
        _id: String(row._id),
        email: row.email,
        order_id: row.order_id ? String(row.order_id) : null,
        status: row.status,
        error: row.error || "",
        sent_at: row.sent_at || null,
      })),
    },
  });
});

module.exports = { list, create, get, update, remove, preview, send, pause, cancel, logs };
