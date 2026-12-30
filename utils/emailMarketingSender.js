/**
 * Email Marketing sender. Runs a campaign in the background of this process:
 * recipients come from the saved rule at send time, placeholders are filled per
 * order, and each recipient gets one email_campaign_log row (sent | failed | skipped).
 *
 * - Pause / cancel: the campaign status is read before every message, so the
 *   queue stops at the next message.
 * - Resume (send again after pause, or after a restart): addresses already
 *   logged for the campaign are not emailed again.
 * - SMTP login / connection failure: campaign → failed, logs are kept.
 * - The scheduler starts due scheduled campaigns and picks up "sending"
 *   campaigns whose sender stopped (heartbeat older than STALE_MS).
 */
const nodemailer = require("nodemailer");
const EmailCampaign = require("../models/email_campaign");
const EmailCampaignLog = require("../models/email_campaign_log");
const EmailSmtp = require("../models/email_smtp");
const EmailSentCopy = require("../models/email_sent_copy");
const { decryptSecret } = require("./emailMarketingCrypto");
const AbandonedCheckout = require("../models/abandoned_checkout");
const { isCheckoutSource, placeholderValues, renderEmail } = require("./emailMarketingRules");
const { companyNameOf, emailBrandingOf, scanRecipients, walkAudience } = require("./emailMarketingAudience");

const STALE_MS = 2 * 60 * 1000;
const FATAL_CODES = new Set(["EAUTH", "ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ECONNREFUSED"]);

let delayRange = [300, 800];
let transportFactory = (options) => nodemailer.createTransport(options);
const running = new Set();

/** Tests: zero delay, fake transport. */
function setDelayRange(min, max) {
  delayRange = [min, max];
}
function setTransportFactory(fn) {
  transportFactory = fn || ((options) => nodemailer.createTransport(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextDelay() {
  const [min, max] = delayRange;
  return min + Math.floor(Math.random() * Math.max(0, max - min + 1));
}

function shortError(err) {
  return String(err?.message || err || "Send failed").replace(/\s+/g, " ").slice(0, 500);
}

function isFatal(err) {
  return FATAL_CODES.has(String(err?.code || "")) || Number(err?.responseCode) === 535;
}

/** nodemailer transport for a stored SMTP row (selected with +password). */
function transportFor(smtp, { pool = false } = {}) {
  return transportFactory({
    host: smtp.host,
    port: smtp.port,
    secure: Boolean(smtp.secure),
    auth: { user: smtp.username, pass: decryptSecret(smtp.password) },
    pool,
    maxConnections: 1,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
}

function fromHeader(smtp) {
  return smtp.from_name ? { name: smtp.from_name, address: smtp.from_email } : smtp.from_email;
}

/** Verifies login and sends one test email. Returns { ok, error }. */
async function testSmtp(smtp, to) {
  const transport = transportFor(smtp);
  try {
    if (typeof transport.verify === "function") await transport.verify();
    await transport.sendMail({
      from: fromHeader(smtp),
      to,
      replyTo: smtp.reply_to || undefined,
      subject: "SMTP test from your POS",
      text: `This is a test email from the "${smtp.name}" SMTP connection. If you can read it, the connection works.`,
    });
    return { ok: true, error: "" };
  } catch (err) {
    return { ok: false, error: shortError(err) };
  } finally {
    if (typeof transport.close === "function") transport.close();
  }
}

/** Sends one rendered email ({ subject, html, text }) as a test. Returns { ok, error }. */
async function sendTestEmail(smtp, to, message) {
  const transport = transportFor(smtp);
  try {
    await transport.sendMail({
      from: fromHeader(smtp),
      to,
      replyTo: smtp.reply_to || undefined,
      subject: `[Test] ${message.subject}`,
      html: message.html,
      text: message.text,
    });
    return { ok: true, error: "" };
  } catch (err) {
    return { ok: false, error: shortError(err) };
  } finally {
    if (typeof transport.close === "function") transport.close();
  }
}

async function finish(campaignId, set) {
  await EmailCampaign.updateOne({ _id: campaignId, status: "sending" }, { $set: { ...set, heartbeat_at: null } });
}

/** Sends one campaign to the end, or until it is paused / cancelled / fails. */
async function runCampaign(campaignId) {
  const key = String(campaignId);
  if (running.has(key)) return;
  running.add(key);
  let transport = null;
  try {
    const campaign = await EmailCampaign.findOne({ _id: campaignId, status: "sending", deletedAt: null }).lean();
    if (!campaign) return;
    const companyId = campaign.company_id;
    const smtp = await EmailSmtp.findOne({ _id: campaign.smtp_id, company_id: companyId, deletedAt: null })
      .select("+password")
      .lean();
    if (!smtp) {
      await finish(campaign._id, { status: "failed", last_error: "The SMTP connection was deleted.", finished_at: new Date() });
      return;
    }

    const rule = campaign.rule || {};
    const companyName = await companyNameOf(companyId);
    const branding = await emailBrandingOf(companyId, rule).catch(() => ({ logoUrl: "", storeName: companyName }));
    // Each email carries the logo of the store the order/checkout came from.
    const brandingCache = new Map();
    const brandingFor = async (order) => {
      const id = String(order?.integration_id || "");
      if (!id) return branding;
      if (!brandingCache.has(id)) {
        brandingCache.set(
          id,
          await emailBrandingOf(companyId, { source: { type: "store", id } }).catch(() => branding),
        );
      }
      return brandingCache.get(id);
    };
    const scan = await scanRecipients(companyId, rule);
    const done = await EmailCampaignLog.find({ campaign_id: campaign._id, company_id: companyId }, { email: 1, order_id: 1, status: 1 }).lean();
    const loggedEmails = new Set(done.filter((l) => l.email).map((l) => l.email));
    const loggedSkips = new Set(done.filter((l) => l.status === "skipped").map((l) => String(l.order_id)));
    await EmailCampaign.updateOne(
      { _id: campaign._id },
      { $set: { "stats.total": scan.total + scan.skippedNoEmail, heartbeat_at: new Date() } },
    );

    transport = transportFor(smtp, { pool: true });
    const from = fromHeader(smtp);
    let first = true;

    for await (const { order, recipient } of walkAudience(companyId, rule, { companyName })) {
      const willSend = recipient && !loggedEmails.has(recipient.email);
      // Wait first, then check status, so a pause never lets one more email out.
      if (willSend && !first) await sleep(nextDelay());
      const current = await EmailCampaign.findOne({ _id: campaign._id }, { status: 1, deletedAt: 1 }).lean();
      if (!current || current.status !== "sending" || current.deletedAt) return; // paused / cancelled

      if (!recipient) {
        if (loggedSkips.has(String(order._id))) continue;
        await EmailCampaignLog.create({
          company_id: companyId,
          campaign_id: campaign._id,
          order_id: order._id,
          email: "",
          status: "skipped",
          error: "No valid email on the order",
          created_by: campaign.updated_by,
        });
        await EmailCampaign.updateOne({ _id: campaign._id }, { $inc: { "stats.skipped": 1 }, $set: { heartbeat_at: new Date() } });
        continue;
      }
      if (!willSend) continue;
      first = false;

      // Abandoned-checkout campaigns: the customer may have ordered since the
      // audience was read. Re-check right before sending.
      if (isCheckoutSource(rule)) {
        const still = await AbandonedCheckout.exists({ _id: order._id, company_id: companyId, status: "open", deletedAt: null });
        if (!still) {
          await EmailCampaignLog.create({
            company_id: companyId,
            campaign_id: campaign._id,
            order_id: order._id,
            email: recipient.email,
            status: "skipped",
            error: "Checkout is no longer open (recovered or expired)",
            created_by: campaign.updated_by,
          });
          loggedEmails.add(recipient.email);
          await EmailCampaign.updateOne({ _id: campaign._id }, { $inc: { "stats.skipped": 1 }, $set: { heartbeat_at: new Date() } });
          continue;
        }
      }

      const message = renderEmail(campaign, placeholderValues(recipient, companyName), { branding: await brandingFor(order) });
      try {
        const info = await transport.sendMail({
          from,
          to: recipient.email,
          replyTo: smtp.reply_to || undefined,
          subject: message.subject,
          html: message.html,
          text: message.text,
        });
        const sentLog = await EmailCampaignLog.create({
          company_id: companyId,
          campaign_id: campaign._id,
          order_id: order._id,
          email: recipient.email,
          status: "sent",
          message_id: String(info?.messageId || ""),
          sent_at: new Date(),
          created_by: campaign.updated_by,
        });
        await EmailSentCopy.saveCopy({
          company_id: companyId,
          kind: "campaign",
          log_id: sentLog._id,
          campaign_id: campaign._id,
          to: recipient.email,
          from: smtp.from_email,
          subject: message.subject,
          html: message.html,
          text: message.text,
        });
        loggedEmails.add(recipient.email);
        await EmailCampaign.updateOne({ _id: campaign._id }, { $inc: { "stats.sent": 1 }, $set: { heartbeat_at: new Date() } });
      } catch (err) {
        if (isFatal(err)) {
          await finish(campaign._id, {
            status: "failed",
            last_error: `SMTP error: ${shortError(err)}`,
            finished_at: new Date(),
          });
          return;
        }
        await EmailCampaignLog.create({
          company_id: companyId,
          campaign_id: campaign._id,
          order_id: order._id,
          email: recipient.email,
          status: "failed",
          error: shortError(err),
          created_by: campaign.updated_by,
        });
        loggedEmails.add(recipient.email);
        await EmailCampaign.updateOne({ _id: campaign._id }, { $inc: { "stats.failed": 1 }, $set: { heartbeat_at: new Date() } });
      }
    }
    await finish(campaign._id, { status: "done", finished_at: new Date() });
  } catch (err) {
    console.error("[email-marketing] campaign", key, "failed:", shortError(err));
    await finish(campaignId, { status: "failed", last_error: shortError(err), finished_at: new Date() }).catch(() => {});
  } finally {
    if (transport && typeof transport.close === "function") transport.close();
    running.delete(key);
  }
}

/** Starts the campaign in the background; returns at once. */
function startCampaign(campaignId) {
  runCampaign(campaignId).catch((err) => console.error("[email-marketing] start failed:", shortError(err)));
}

/** Claims due scheduled campaigns and stalled senders. Safe with several processes. */
async function tick(now = new Date()) {
  const started = [];
  for (;;) {
    const due = await EmailCampaign.findOneAndUpdate(
      { status: "scheduled", scheduled_at: { $lte: now }, deletedAt: null },
      { $set: { status: "sending", started_at: now, heartbeat_at: now, last_error: "" } },
      { new: true },
    ).lean();
    if (!due) break;
    started.push(String(due._id));
    startCampaign(due._id);
  }
  const stale = await EmailCampaign.find(
    { status: "sending", deletedAt: null, $or: [{ heartbeat_at: null }, { heartbeat_at: { $lt: new Date(now - STALE_MS) } }] },
    { _id: 1 },
  ).lean();
  for (const row of stale) {
    if (running.has(String(row._id))) continue;
    const claimed = await EmailCampaign.findOneAndUpdate(
      { _id: row._id, status: "sending", $or: [{ heartbeat_at: null }, { heartbeat_at: { $lt: new Date(now - STALE_MS) } }] },
      { $set: { heartbeat_at: now } },
    );
    if (claimed) {
      started.push(String(row._id));
      startCampaign(row._id);
    }
  }
  return started;
}

let timer = null;
function startScheduler(everyMs = 30000) {
  if (timer) return;
  timer = setInterval(() => {
    tick().catch((err) => console.error("[email-marketing] scheduler:", shortError(err)));
  }, everyMs);
  if (typeof timer.unref === "function") timer.unref();
}

module.exports = {
  fromHeader,
  shortError,
  transportFor,
  isRunning: (id) => running.has(String(id)),
  runCampaign,
  setDelayRange,
  setTransportFactory,
  startCampaign,
  startScheduler,
  sendTestEmail,
  testSmtp,
  tick,
};
