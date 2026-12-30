/**
 * Email Marketing: SMTP connections, templates and the campaign builder helpers.
 * Campaigns live in controllers/email_marketing_campaigns.js.
 * Base path /api/email-marketing. company_id always comes from the Bearer token;
 * another company's record is a plain 404.
 *
 *   GET/POST          /smtp              GET/PATCH/DELETE /smtp/:id      POST /smtp/:id/test
 *   GET/POST          /templates         GET/PATCH/DELETE /templates/:id POST /templates/:id/preview
 *   GET /sources   GET /tags   POST /preview   POST /recipients
 */
const EmailSmtp = require("../models/email_smtp");
const EmailTemplate = require("../models/email_template");
const EmailCampaign = require("../models/email_campaign");
const whatsappRulesCtrl = require("./whatsapp_rules");
const { clampInt, fail, handler } = require("../utils/emailMarketingHttp");
const { normalizeEmail, parseRule, placeholderValues, renderEmail } = require("../utils/emailMarketingRules");
const {
  parseSmtp,
  parseTemplate,
  presentSmtp,
  presentTemplate,
  toObjectId,
} = require("../utils/emailMarketingFields");
const { companyNameOf, emailBrandingOf, previewRule, recipientsPage } = require("../utils/emailMarketingAudience");
const sender = require("../utils/emailMarketingSender");

const PREVIEW_LIMIT_MAX = 50;
const RECIPIENTS_LIMIT_MAX = 200;

function scope(companyId, id) {
  const filter = { company_id: companyId, deletedAt: null };
  if (id) filter._id = id;
  return filter;
}

async function findOwned(Model, companyId, rawId, select) {
  const id = toObjectId(rawId);
  if (!id) return null;
  const query = Model.findOne(scope(companyId, id));
  if (select) query.select(select);
  return query.lean();
}

// ---- SMTP ------------------------------------------------------------------

/** Keeps a single default per company. */
async function clearOtherDefaults(companyId, keepId) {
  await EmailSmtp.updateMany(
    { company_id: companyId, deletedAt: null, is_default: true, _id: { $ne: keepId } },
    { $set: { is_default: false } },
    { timestamps: false }, // losing the default is not an edit; keep the list order
  );
}

/** Lean SMTP row plus hasPassword, without the password itself. */
async function smtpForResponse(companyId, id) {
  const doc = await EmailSmtp.findOne(scope(companyId, id)).select("+password").lean();
  if (!doc) return null;
  const out = presentSmtp(doc);
  out.hasPassword = Boolean(doc.password);
  return out;
}

const listSmtp = handler("smtp list", async (req, res, { companyId }) => {
  const docs = await EmailSmtp.find(scope(companyId)).select("+password").sort({ updatedAt: -1 }).lean();
  return res.json({ success: true, data: docs.map(presentSmtp) });
});

const createSmtp = handler("smtp create", async (req, res, { companyId, userId }) => {
  const fields = parseSmtp(req.body);
  const hasOthers = await EmailSmtp.exists(scope(companyId));
  if (!hasOthers) fields.is_default = true; // the first connection is the default
  const doc = await EmailSmtp.create({ ...fields, company_id: companyId, created_by: userId, updated_by: userId });
  if (doc.is_default) await clearOtherDefaults(companyId, doc._id);
  return res.status(201).json({ success: true, data: await smtpForResponse(companyId, doc._id) });
});

const getSmtp = handler("smtp get", async (req, res, { companyId }) => {
  const id = toObjectId(req.params?.id);
  const data = id ? await smtpForResponse(companyId, id) : null;
  if (!data) return fail(res, 404, "SMTP connection not found");
  return res.json({ success: true, data });
});

const updateSmtp = handler("smtp update", async (req, res, { companyId, userId }) => {
  const existing = await findOwned(EmailSmtp, companyId, req.params?.id);
  if (!existing) return fail(res, 404, "SMTP connection not found");
  const fields = parseSmtp(req.body, { partial: true });
  await EmailSmtp.updateOne(scope(companyId, existing._id), { $set: { ...fields, updated_by: userId } });
  if (fields.is_default) await clearOtherDefaults(companyId, existing._id);
  return res.json({ success: true, data: await smtpForResponse(companyId, existing._id) });
});

const deleteSmtp = handler("smtp delete", async (req, res, { companyId, userId }) => {
  const existing = await findOwned(EmailSmtp, companyId, req.params?.id);
  if (!existing) return fail(res, 404, "SMTP connection not found");
  const busy = await EmailCampaign.exists({ company_id: companyId, deletedAt: null, smtp_id: existing._id, status: "sending" });
  if (busy) return fail(res, 400, "A campaign is sending through this SMTP connection. Pause or cancel it first.");
  await EmailSmtp.updateOne(scope(companyId, existing._id), {
    $set: { deletedAt: new Date(), is_default: false, updated_by: userId },
  });
  return res.json({ success: true });
});

const testSmtp = handler("smtp test", async (req, res, { companyId }) => {
  const smtp = await findOwned(EmailSmtp, companyId, req.params?.id, "+password");
  if (!smtp) return fail(res, 404, "SMTP connection not found");
  const rawTo = String(req.body?.to || "").trim();
  const to = rawTo ? normalizeEmail(rawTo) : smtp.from_email;
  if (!to) return fail(res, 400, "to must be a valid email address");
  const result = await sender.testSmtp(smtp, to);
  const data = {
    last_tested_at: new Date(),
    last_test_status: result.ok ? "ok" : "failed",
    last_test_error: result.error,
  };
  await EmailSmtp.updateOne(scope(companyId, smtp._id), { $set: data });
  return res.json({ success: true, data });
});

// ---- templates -------------------------------------------------------------

const listTemplates = handler("template list", async (req, res, { companyId }) => {
  const docs = await EmailTemplate.find(scope(companyId)).sort({ updatedAt: -1 }).lean();
  return res.json({ success: true, data: docs.map(presentTemplate) });
});

const createTemplate = handler("template create", async (req, res, { companyId, userId }) => {
  const fields = parseTemplate(req.body);
  const doc = await EmailTemplate.create({ ...fields, company_id: companyId, created_by: userId, updated_by: userId });
  return res.status(201).json({ success: true, data: presentTemplate(doc.toObject()) });
});

const getTemplate = handler("template get", async (req, res, { companyId }) => {
  const doc = await findOwned(EmailTemplate, companyId, req.params?.id);
  if (!doc) return fail(res, 404, "Template not found");
  return res.json({ success: true, data: presentTemplate(doc) });
});

const updateTemplate = handler("template update", async (req, res, { companyId, userId }) => {
  const existing = await findOwned(EmailTemplate, companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Template not found");
  const fields = parseTemplate(req.body, { partial: true });
  const doc = await EmailTemplate.findOneAndUpdate(
    scope(companyId, existing._id),
    { $set: { ...fields, updated_by: userId } },
    { new: true },
  ).lean();
  return res.json({ success: true, data: presentTemplate(doc) });
});

const deleteTemplate = handler("template delete", async (req, res, { companyId, userId }) => {
  const existing = await findOwned(EmailTemplate, companyId, req.params?.id);
  if (!existing) return fail(res, 404, "Template not found");
  // Campaigns keep their own subject/html snapshot, so deleting is safe.
  await EmailTemplate.updateOne(scope(companyId, existing._id), { $set: { deletedAt: new Date(), updated_by: userId } });
  return res.json({ success: true });
});

const SAMPLE = {
  customer_name: "Ali Khan",
  customer_email: "ali@example.com",
  order_no: "ORD-1001",
  order_status: "placed",
  city: "Lahore",
  address: "House 12, Street 4, Johar Town",
  order_total: 4248,
  store_name: "My Store",
  tracking_id: "LE123456789",
  cart_items: "2 x Black Shirt - 2,400\n1 x Blue Jeans - 1,848",
};

const previewTemplate = handler("template preview", async (req, res, { companyId }) => {
  const doc = await findOwned(EmailTemplate, companyId, req.params?.id);
  if (!doc) return fail(res, 404, "Template not found");
  const sample = { ...SAMPLE };
  for (const key of Object.keys(SAMPLE)) {
    if (req.body?.[key] !== undefined && req.body[key] !== null) sample[key] = String(req.body[key]).slice(0, 500);
  }
  const companyName = String(req.user?.company_id?.company_name || "").trim() || (await companyNameOf(companyId));
  const values = placeholderValues(sample, companyName);
  const branding = await emailBrandingOf(companyId, {}, req).catch(() => ({ logoUrl: "", storeName: companyName }));
  const layout = renderEmail(doc, values, { branding });
  return res.json({ success: true, data: { ...renderEmail(doc, values), layout_html: layout.html, companyLogo: branding.logoUrl } });
});

/** POST /templates/:id/test { smtp_id?, to } — sends the template with sample values and the branded layout. */
const testTemplate = handler("template test", async (req, res, { companyId }) => {
  const doc = await findOwned(EmailTemplate, companyId, req.params?.id);
  if (!doc) return fail(res, 404, "Template not found");
  const smtpId = String(req.body?.smtp_id || "").trim();
  const smtp = smtpId
    ? await findOwned(EmailSmtp, companyId, smtpId, "+password")
    : await EmailSmtp.findOne({ ...scope(companyId), status: { $ne: "inactive" } })
        .sort({ is_default: -1, updatedAt: -1 })
        .select("+password")
        .lean();
  if (!smtp) return fail(res, smtpId ? 404 : 400, smtpId ? "SMTP connection not found" : "Add an SMTP connection first");
  const to = normalizeEmail(String(req.body?.to || "").trim());
  if (!to) return fail(res, 400, "to must be a valid email address");
  const companyName = String(req.user?.company_id?.company_name || "").trim() || (await companyNameOf(companyId));
  const branding = await emailBrandingOf(companyId, {}, req).catch(() => ({ logoUrl: "", storeName: companyName }));
  const message = renderEmail(doc, placeholderValues({ ...SAMPLE, customer_email: to }, companyName), { branding });
  const result = await sender.sendTestEmail(smtp, to, message);
  if (!result.ok) return fail(res, 502, `Test email failed: ${result.error}`);
  return res.json({ success: true, data: { to, smtp_id: String(smtp._id), subject: message.subject } });
});

/** GET /sent-copy/:logId — the email as sent for a campaign or trigger log row (kept 90 days). */
const sentCopy = handler("sent copy", async (req, res, { companyId }) => {
  const EmailSentCopy = require("../models/email_sent_copy");
  const logId = toObjectId(req.params?.logId);
  if (!logId) return fail(res, 404, "Sent email not found");
  const doc = await EmailSentCopy.findOne({ company_id: companyId, log_id: logId }).lean();
  if (!doc) return fail(res, 404, `No copy of this email. Copies are kept for ${EmailSentCopy.RETENTION_DAYS} days after sending.`);
  return res.json({
    success: true,
    data: { to: doc.to, from: doc.from, subject: doc.subject, html: doc.html, text: doc.text, sent_at: doc.createdAt, kind: doc.kind },
  });
});

// ---- campaign builder helpers ---------------------------------------------

const preview = handler("preview", async (req, res, { companyId }) => {
  const rule = parseRule(req.body);
  const previewLimit = clampInt(req.body?.previewLimit, 20, 0, PREVIEW_LIMIT_MAX);
  const companyName = String(req.user?.company_id?.company_name || "").trim() || undefined;
  return res.json({ success: true, data: await previewRule(companyId, rule, { previewLimit, companyName }) });
});

const recipients = handler("recipients", async (req, res, { companyId }) => {
  const rule = parseRule(req.body);
  const data = await recipientsPage(companyId, rule, {
    limit: clampInt(req.body?.limit, 50, 1, RECIPIENTS_LIMIT_MAX),
    skip: clampInt(req.body?.skip, 0, 0, Number.MAX_SAFE_INTEGER),
    afterId: String(req.body?.afterId || "").trim(),
  });
  return res.json({ success: true, data });
});

/** GET /sources: WhatsApp Rules' order sources + { abandonedCheckouts: { all, stores[] } }. */
async function sources(req, res) {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (!body?.success || !body.data) return json(body);
    const companyId = companyIdOfReq(req);
    return Promise.all([abandonedCheckoutSources(companyId), sourceLogos(companyId, req)])
      .then(([extra, logos]) =>
        json({
          ...body,
          data: {
            ...body.data,
            stores: (body.data.stores || []).map((s) => ({ ...s, logo: logos.stores.get(String(s.id)) || "" })),
            companyLogo: logos.companyLogo,
            companyName: logos.companyName,
            abandonedCheckouts: extra,
          },
        }),
      )
      .catch((err) => {
        console.error("[email-marketing] checkout sources failed:", err?.message || err);
        return json(body);
      });
  };
  return whatsappRulesCtrl.sources(req, res);
}

/** Absolute logo URLs for the email layout preview: store images + company logo. */
async function sourceLogos(companyId, req) {
  const Integration = require("../models/integration");
  const Company = require("../models/company");
  const { absoluteAssetUrl } = require("../utils/emailMarketingLayout");
  const [stores, company] = await Promise.all([
    Integration.find({ company_id: companyId, deletedAt: null }, { image: 1 }).lean(),
    Company.findById(companyId, { company_name: 1, company_logo: 1 }).lean(),
  ]);
  return {
    stores: new Map(stores.map((s) => [String(s._id), absoluteAssetUrl(s.image, req)])),
    companyLogo: absoluteAssetUrl(company?.company_logo, req),
    companyName: String(company?.company_name || "").trim(),
  };
}

function companyIdOfReq(req) {
  return require("../utils/emailMarketingHttp").companyIdOf(req);
}

async function abandonedCheckoutSources(companyId) {
  const AbandonedCheckout = require("../models/abandoned_checkout");
  const Integration = require("../models/integration");
  const [counts, stores] = await Promise.all([
    AbandonedCheckout.aggregate([
      { $match: { company_id: companyId, deletedAt: null, status: "open" } },
      { $group: { _id: "$integration_id", count: { $sum: 1 } } },
    ]),
    Integration.find({ company_id: companyId, store_type: "shopify", deletedAt: null }, { name: 1 }).sort({ name: 1 }).lean(),
  ]);
  const countOf = new Map(counts.map((c) => [String(c._id), c.count]));
  return {
    all: { id: "abandoned_checkout", label: "All open abandoned checkouts", count: counts.reduce((s, c) => s + c.count, 0) },
    stores: stores.map((s) => ({
      id: String(s._id),
      type: "abandoned_checkout_store",
      label: `${s.name || "Store"} (abandoned checkouts)`,
      count: countOf.get(String(s._id)) || 0,
    })),
  };
}

module.exports = {
  listSmtp,
  createSmtp,
  getSmtp,
  updateSmtp,
  deleteSmtp,
  testSmtp,
  listTemplates,
  createTemplate,
  getTemplate,
  updateTemplate,
  deleteTemplate,
  previewTemplate,
  testTemplate,
  sentCopy,
  // WhatsApp Rules' order sources plus abandoned-checkout counts.
  sources,
  tags: whatsappRulesCtrl.tags,
  preview,
  recipients,
};
