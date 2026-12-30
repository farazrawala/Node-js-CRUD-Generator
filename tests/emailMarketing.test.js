/**
 * Email Marketing: pure rule/template/validation helpers, then the API
 * controllers against a throwaway local MongoDB (dropped afterwards; skipped
 * when none answers). Mail goes to a fake nodemailer transport.
 */
const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const {
  buildEmailRuleMatch,
  fillPlaceholders,
  normalizeEmail,
  parseRule,
  pickEmailRecipients,
  placeholderValues,
  renderEmail,
  RuleError,
} = require("../utils/emailMarketingRules");
const { parseSmtp, parseTemplate, presentSmtp, sanitizeHtml } = require("../utils/emailMarketingFields");
const { decryptSecret } = require("../utils/emailMarketingCrypto");

describe("emailMarketing helpers", () => {
  const companyId = new mongoose.Types.ObjectId();

  it("normalizes and validates emails", () => {
    assert.equal(normalizeEmail("  Ali@Example.COM "), "ali@example.com");
    assert.equal(normalizeEmail("no-at-sign"), "");
    assert.equal(normalizeEmail("a@b"), "");
    assert.equal(normalizeEmail("a b@c.com"), "");
    assert.equal(normalizeEmail(""), "");
  });

  it("validates rules: fields, ops, joins, filter count, dates, store id", () => {
    assert.throws(() => parseRule({ filters: [{ field: "phone", op: "has" }] }), RuleError);
    assert.throws(() => parseRule({ filters: [{ field: "tag", op: "is", value: "x" }] }), RuleError);
    assert.throws(() => parseRule({ filters: [{ field: "tag", op: "has", value: "x", join: "xor" }] }), RuleError);
    assert.throws(() => parseRule({ filters: [{ field: "tag", op: "has" }] }), RuleError, "value required");
    assert.throws(() => parseRule({ filters: Array.from({ length: 21 }, () => ({ field: "tracking", op: "missing" })) }), RuleError);
    assert.throws(() => parseRule({ source: { type: "store", id: "nope" } }), RuleError);
    assert.throws(() => parseRule({ source: { type: "web" } }), RuleError);
    assert.throws(() => parseRule({ date_from: "yesterday" }), RuleError);
    assert.throws(() => parseRule({ date_from: "2026-12-28", date_to: "2026-12-01" }), RuleError);
    const rule = parseRule({ filters: [{ field: "tracking", op: "missing" }], date_from: "2026-12-01" });
    assert.equal(rule.dedupeByEmail, true);
    assert.deepEqual(rule.source, { type: "all", id: "" });
  });

  it("adds the inclusive date range to WhatsApp's company-scoped match", () => {
    const match = buildEmailRuleMatch(companyId, parseRule({ date_from: "2026-12-01", date_to: "2026-12-28" }));
    assert.equal(match.company_id, companyId);
    assert.equal(match.deletedAt, null);
    const { createdAt } = match.$and.find((c) => c.createdAt);
    assert.equal(createdAt.$gte.toISOString(), "2026-11-30T19:00:00.000Z"); // 1 Dec 00:00 PKT
    assert.equal(createdAt.$lte.toISOString(), "2026-12-28T18:59:59.999Z"); // 28 Dec 23:59:59.999 PKT
  });

  it("skips missing/invalid emails and dedupes case-insensitively", () => {
    const seenEmails = new Set();
    const a = pickEmailRecipients(
      [
        { _id: "1", email: "ali@example.com" },
        { _id: "2", email: "ALI@example.com " },
        { _id: "3", email: "" },
        { _id: "4", email: "bad" },
      ],
      { seenEmails },
    );
    assert.equal(a.recipients.length, 1);
    assert.equal(a.duplicates, 1);
    assert.equal(a.skippedNoEmail, 2);
    assert.equal(pickEmailRecipients([{ _id: "5", email: "ali@example.com" }], { seenEmails }).recipients.length, 0);
    assert.equal(
      pickEmailRecipients([{ email: "x@y.com" }, { email: "x@y.com" }], { dedupeByEmail: false }).recipients.length,
      2,
    );
  });

  it("fills placeholders, escaping values in HTML only", () => {
    const values = placeholderValues(
      { customerName: "Ali <b>", orderNo: "ORD-1", orderTotal: 4248, email: "a@b.co", storeName: "Store A", trackingId: "" },
      "Acme",
    );
    assert.equal(fillPlaceholders("Hi {customer_name}, {order_no}", values), "Hi Ali <b>, ORD-1");
    assert.equal(fillPlaceholders("<p>{customer_name}</p>", values, { html: true }), "<p>Ali &lt;b&gt;</p>");
    assert.equal(fillPlaceholders("{order_total} {company_name} {unknown}", values), "4,248 Acme {unknown}");
    const out = renderEmail({ subject: "Order {order_no}\n", html: "<p>Hi {customer_name}</p><br>Bye", text: "" }, values);
    assert.equal(out.subject, "Order ORD-1");
    assert.equal(out.text, "Hi Ali <b>\n\nBye");
  });

  it("strips scripts and event handlers but keeps email HTML", () => {
    const html = sanitizeHtml(
      '<table style="width:100%"><tr><td onclick="x()">Hi</td></tr></table><script>alert(1)</script>' +
        '<a href="javascript:alert(1)" onmouseover=\'y()\'>x</a><img src="https://x.com/a.png" alt="a">',
    );
    assert.ok(!/script|onclick|onmouseover|javascript:/i.test(html), html);
    assert.ok(html.includes('<table style="width:100%">'));
    assert.ok(html.includes('<img src="https://x.com/a.png" alt="a">'));
    assert.ok(!/<script/i.test(sanitizeHtml("<scr<script>ipt>alert(1)</script>")), "nested tags do not rebuild a script");
  });

  it("validates SMTP and template bodies; encrypts and hides the password", () => {
    const ok = { name: "Gmail", host: "smtp.gmail.com", username: "u", password: "secret", from_email: "shop@example.com" };
    const fields = parseSmtp(ok);
    assert.equal(fields.port, 465);
    assert.notEqual(fields.password, "secret");
    assert.equal(decryptSecret(fields.password), "secret");
    assert.equal("password" in presentSmtp({ ...fields, _id: "x" }), false);
    assert.equal(presentSmtp({ ...fields, _id: "x" }).hasPassword, true);
    for (const bad of [
      { ...ok, name: "" },
      { ...ok, name: "x".repeat(81) },
      { ...ok, host: "" },
      { ...ok, port: 70000 },
      { ...ok, port: 1.5 },
      { ...ok, password: "" },
      { ...ok, from_email: "nope" },
      { ...ok, reply_to: "nope" },
    ]) {
      assert.throws(() => parseSmtp(bad), RuleError, JSON.stringify(bad));
    }
    assert.equal(parseSmtp({ name: "New" }, { partial: true }).password, undefined, "PATCH keeps the password");
    assert.throws(() => parseTemplate({ name: "", subject: "s", html: "<p>x</p>" }), RuleError);
    assert.throws(() => parseTemplate({ name: "n", subject: "x".repeat(181), html: "<p>x</p>" }), RuleError);
    assert.throws(() => parseTemplate({ name: "n", subject: "s", html: "" }), RuleError);
    assert.throws(() => parseTemplate({ name: "n", subject: "s", html: "x".repeat(200001) }), RuleError);
  });
});

const MONGO = process.env.EMAIL_MARKETING_TEST_MONGO || process.env.WA_AUTOMATION_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `email_marketing_it_${Date.now()}`;

describe("email-marketing API", () => {
  let available = false;
  let ctrl;
  let campaigns;
  let sender;
  let models;
  const companyId = new mongoose.Types.ObjectId();
  const otherCompanyId = new mongoose.Types.ObjectId();
  const storeA = new mongoose.Types.ObjectId();
  const otherStore = new mongoose.Types.ObjectId();
  const user = { _id: new mongoose.Types.ObjectId(), company_id: { _id: companyId, company_name: "Acme" } };
  const otherUser = { _id: new mongoose.Types.ObjectId(), company_id: { _id: otherCompanyId, company_name: "Other" } };
  const sentMail = [];
  let failNext = null;

  before(async () => {
    try {
      await mongoose.connect(`${MONGO}/${DB_NAME}`, { serverSelectionTimeoutMS: 1500 });
      available = true;
    } catch {
      return;
    }
    ctrl = require("../controllers/email_marketing");
    campaigns = require("../controllers/email_marketing_campaigns");
    sender = require("../utils/emailMarketingSender");
    sender.setDelayRange(0, 0);
    sender.setTransportFactory(() => ({
      verify: async () => true,
      sendMail: async (mail) => {
        if (failNext) {
          const err = failNext;
          failNext = null;
          throw err;
        }
        sentMail.push(mail);
        return { messageId: `<${sentMail.length}@test>` };
      },
      close() {},
    }));
    models = {
      Order: require("../models/order"),
      Log: require("../models/email_campaign_log"),
      Campaign: require("../models/email_campaign"),
      Smtp: require("../models/email_smtp"),
    };
    await require("../models/integration").collection.insertMany([
      { _id: storeA, name: "Store A", company_id: companyId, deletedAt: null },
      { _id: otherStore, name: "Other store", company_id: otherCompanyId, deletedAt: null },
    ]);

    // Store A, December: 60 orders without tracking, tagged not_answering.
    // 4 have no usable email, 2 repeat an earlier email → 54 unique valid emails.
    const docs = [];
    const base = (i, extra = {}) => ({
      _id: new mongoose.Types.ObjectId(),
      company_id: companyId,
      integration_id: storeA,
      name: `Customer ${i}`,
      email: `c${i}@example.com`,
      order_no: `ORD-${i}`,
      order_status: "placed",
      city: "Lahore",
      total_amount: 1000 + i,
      tags: ["not_answering"],
      courier_tracking_number: "",
      deletedAt: null,
      createdAt: new Date("2026-12-10T10:00:00Z"),
      ...extra,
    });
    for (let i = 0; i < 60; i += 1) docs.push(base(i));
    docs[1].email = "";
    docs[2].email = "not-an-email";
    delete docs[3].email;
    docs[4].email = "   ";
    docs[5].email = "C0@Example.com"; // duplicate of c0
    docs[6].email = docs[7].email; // duplicate
    docs.push(base(100, { courier_tracking_number: "LE1" })); // has tracking
    docs.push(base(101, { tags: [] })); // no tag
    docs.push(base(102, { createdAt: new Date("2026-11-20T10:00:00Z") })); // before the range
    docs.push(base(103, { createdAt: new Date("2026-12-28T18:30:00Z") })); // 28 Dec 23:30 PKT: inside
    docs.push(base(104, { createdAt: new Date("2026-12-28T19:30:00Z") })); // 29 Dec 00:30 PKT: outside
    docs.push(base(105, { deletedAt: new Date() }));
    docs.push(base(106, { company_id: otherCompanyId, integration_id: otherStore }));
    docs[docs.length - 4].email = "inside@example.com";
    await models.Order.collection.insertMany(docs);
  });

  after(async () => {
    if (!available) return;
    sender.setTransportFactory(null);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  async function call(fn, { body = {}, params = {}, query = {}, as = user } = {}) {
    const res = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };
    await fn({ user: as, body, params, query }, res);
    return res;
  }

  const rule = (extra = {}) => ({
    source: { type: "store", id: String(storeA) },
    filters: [
      { field: "tracking", op: "missing" },
      { field: "tag", op: "has", value: "not_answering", join: "and" },
    ],
    date_from: "2026-12-01",
    date_to: "2026-12-28",
    dedupeByEmail: true,
    ...extra,
  });

  const smtpBody = (extra = {}) => ({
    name: "Gmail Marketing",
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    username: "shop@example.com",
    password: "app-password-123",
    from_email: "shop@example.com",
    from_name: "My Store",
    ...extra,
  });

  async function waitFor(check, ms = 5000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("timed out");
  }

  it("401 without a company in the token", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.listSmtp, { as: { _id: user._id } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.success, false);
  });

  it("previews 54 unique valid emails with step counts", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.preview, { body: rule() });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const d = res.body.data;
    assert.equal(d.orderCount, 61, "60 + the in-range 28 Dec order");
    assert.equal(d.skippedNoEmail, 4);
    assert.equal(d.duplicates, 2);
    assert.equal(d.total, 55);
    assert.equal(d.steps[0].label, "Store A (2026-12-01 to 2026-12-28)");
    assert.equal(d.steps[0].count, 63, "all Store A December orders, none from Nov/29 Dec/deleted/other company");
    assert.deepEqual(d.steps.slice(1), [
      { label: "Does not have tracking id", join: "and", count: 62 },
      { label: "Has tag not_answering", join: "and", count: 61 },
    ]);
    assert.equal(d.preview.length, 20);
    assert.deepEqual(Object.keys(d.preview[0]).sort(), [
      "address", "city", "currency", "customerName", "customerPhone", "deliveryCharges", "discount", "email", "orderDate", "orderId", "orderNo", "orderStatus", "orderTotal", "storeName", "subtotal", "tags", "trackingId",
    ]);
    assert.equal(d.preview[0].storeName, "Store A");
    assert.equal(d.preview[0].email, "c0@example.com");

    const noDates = await call(ctrl.preview, { body: rule({ date_from: "", date_to: "" }) });
    assert.equal(noDates.body.data.total, 57, "Nov and 29 Dec orders join");
    const every = await call(ctrl.preview, { body: rule({ dedupeByEmail: false }) });
    assert.equal(every.body.data.total, 57);
  });

  it("pages recipients and caps limits", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const page = await call(ctrl.recipients, { body: { ...rule(), skip: 50, limit: 50 } });
    assert.equal(page.body.data.total, 55);
    assert.equal(page.body.data.recipients.length, 5);
    assert.equal(page.body.data.done, true);
    const big = await call(ctrl.recipients, { body: { ...rule(), limit: 999 } });
    assert.equal(big.body.data.limit, 200);
  });

  it("rejects another company's store and bad rules", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.preview, { body: rule({ source: { type: "store", id: String(otherStore) } }) });
    assert.equal(res.statusCode, 400);
    const bad = await call(ctrl.preview, { body: rule({ filters: [{ field: "phone", op: "has" }] }) });
    assert.equal(bad.statusCode, 400);
  });

  it("SMTP CRUD never returns the password, keeps one default, isolates companies", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const a = await call(ctrl.createSmtp, { body: smtpBody() });
    assert.equal(a.statusCode, 201, JSON.stringify(a.body));
    assert.equal(a.body.data.hasPassword, true);
    assert.equal(a.body.data.is_default, true, "first connection is the default");
    assert.ok(!JSON.stringify(a.body).includes("app-password-123"));
    assert.equal("password" in a.body.data, false);

    const stored = await models.Smtp.findById(a.body.data._id).select("+password").lean();
    assert.notEqual(stored.password, "app-password-123");

    const b = await call(ctrl.createSmtp, { body: smtpBody({ name: "Second", is_default: true }) });
    const list = await call(ctrl.listSmtp);
    assert.equal(list.body.data.length, 2);
    assert.equal(list.body.data[0]._id, b.body.data._id, "newest first");
    assert.equal(list.body.data.filter((s) => s.is_default).length, 1);
    assert.ok(list.body.data.every((s) => !("password" in s)));

    const patched = await call(ctrl.updateSmtp, { params: { id: a.body.data._id }, body: { name: "Renamed" } });
    assert.equal(patched.body.data.name, "Renamed");
    const again = await models.Smtp.findById(a.body.data._id).select("+password").lean();
    assert.equal(again.password, stored.password, "omitted password is kept");

    const invalid = await call(ctrl.createSmtp, { body: smtpBody({ from_email: "x" }) });
    assert.equal(invalid.statusCode, 400);

    for (const fn of [ctrl.getSmtp, ctrl.updateSmtp, ctrl.deleteSmtp, ctrl.testSmtp]) {
      const res = await call(fn, { params: { id: a.body.data._id }, body: { name: "x" }, as: otherUser });
      assert.equal(res.statusCode, 404);
    }
    assert.equal((await call(ctrl.listSmtp, { as: otherUser })).body.data.length, 0);

    const tested = await call(ctrl.testSmtp, { params: { id: a.body.data._id }, body: { to: "me@example.com" } });
    assert.equal(tested.body.data.last_test_status, "ok");
    assert.equal(sentMail.pop().to, "me@example.com");

    const del = await call(ctrl.deleteSmtp, { params: { id: b.body.data._id } });
    assert.deepEqual(del.body, { success: true });
    assert.equal((await call(ctrl.getSmtp, { params: { id: b.body.data._id } })).statusCode, 404);
  });

  it("templates: sanitize, preview with sample fields, isolate companies", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const created = await call(ctrl.createTemplate, {
      body: {
        name: "Not answering follow-up",
        subject: "Hi {customer_name}, about order {order_no}",
        html: '<p onclick="x()">Hi {customer_name}, order {order_no} at {store_name} from {company_name}</p><script>bad()</script>',
      },
    });
    assert.equal(created.statusCode, 201);
    assert.ok(!/script|onclick/.test(created.body.data.html));
    const id = created.body.data._id;
    const preview = await call(ctrl.previewTemplate, { params: { id }, body: { customer_name: "Sara", order_no: "ORD-9" } });
    assert.equal(preview.body.data.subject, "Hi Sara, about order ORD-9");
    assert.equal(preview.body.data.html, "<p>Hi Sara, order ORD-9 at My Store from Acme</p>");
    assert.equal(preview.body.data.text, "Hi Sara, order ORD-9 at My Store from Acme");
    for (const fn of [ctrl.getTemplate, ctrl.updateTemplate, ctrl.deleteTemplate, ctrl.previewTemplate]) {
      assert.equal((await call(fn, { params: { id }, body: { name: "x" }, as: otherUser })).statusCode, 404);
    }
    assert.equal((await call(ctrl.createTemplate, { body: { name: "x", subject: "", html: "<p/>" } })).statusCode, 400);
  });

  it("campaign: create from template, send, logs, snapshot and isolation", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const smtp = (await call(ctrl.listSmtp)).body.data[0];
    const tpl = await call(ctrl.createTemplate, {
      body: { name: "T", subject: "Order {order_no}", html: "<p>Hi {customer_name} ({order_total})</p>" },
    });

    const missing = await call(campaigns.create, { body: { name: "x", smtp_id: smtp._id, rule: rule() } });
    assert.equal(missing.statusCode, 400, "no template and no subject/html");
    const otherSmtp = await call(ctrl.createSmtp, { body: smtpBody(), as: otherUser });
    const foreign = await call(campaigns.create, {
      body: { name: "x", smtp_id: otherSmtp.body.data._id, template_id: tpl.body.data._id, rule: rule() },
    });
    assert.equal(foreign.statusCode, 400, "another company's SMTP");

    const created = await call(campaigns.create, {
      body: { name: "Not answering — 28 Dec", smtp_id: smtp._id, template_id: tpl.body.data._id, rule: rule() },
    });
    assert.equal(created.statusCode, 201, JSON.stringify(created.body));
    const c = created.body.data;
    assert.equal(c.status, "draft");
    assert.equal(c.lastCount, 55);
    assert.equal(c.subject, "Order {order_no}");

    // Editing the template later does not change the campaign.
    await call(ctrl.updateTemplate, { params: { id: tpl.body.data._id }, body: { subject: "Changed" } });
    assert.equal((await call(campaigns.get, { params: { id: c._id } })).body.data.subject, "Order {order_no}");

    for (const fn of [campaigns.get, campaigns.update, campaigns.remove, campaigns.send, campaigns.pause, campaigns.cancel, campaigns.logs, campaigns.preview]) {
      assert.equal((await call(fn, { params: { id: c._id }, body: { name: "x" }, as: otherUser })).statusCode, 404);
    }

    sentMail.length = 0;
    failNext = Object.assign(new Error("Mailbox unavailable"), { code: "EENVELOPE", responseCode: 550 });
    const started = await call(campaigns.send, { params: { id: c._id } });
    assert.equal(started.body.data.status, "sending");
    await waitFor(async () => (await models.Campaign.findById(c._id).lean()).status === "done");

    const done = await models.Campaign.findById(c._id).lean();
    assert.deepEqual({ ...done.stats }, { total: 59, sent: 54, failed: 1, skipped: 4 });
    assert.equal(sentMail.length, 54);
    assert.equal(sentMail[0].subject, "Order ORD-6");
    assert.equal(sentMail[0].from.address, "shop@example.com");
    assert.match(sentMail.find((m) => m.to === "c8@example.com").html, /Hi Customer 8 \(1,008\)/);
    assert.equal(new Set(sentMail.map((m) => m.to)).size, 54, "no address twice");

    const logs = await call(campaigns.logs, { params: { id: c._id }, query: { limit: 10 } });
    assert.equal(logs.body.data.total, 59);
    assert.equal(logs.body.data.logs.length, 10);
    assert.deepEqual(Object.keys(logs.body.data.logs[0]).sort(), ["_id", "email", "error", "order_id", "sent_at", "status"]);

    const sentRow = logs.body.data.logs.find((l) => l.status === "sent");
    const copy = await call(ctrl.sentCopy, { params: { logId: sentRow._id } });
    assert.equal(copy.statusCode, 200);
    assert.equal(copy.body.data.to, sentRow.email);
    assert.equal(copy.body.data.html, sentMail.find((m) => m.to === sentRow.email).html, "copy is the email as sent");
    assert.equal((await call(ctrl.sentCopy, { params: { logId: String(new mongoose.Types.ObjectId()) } })).statusCode, 404);

    assert.equal((await call(campaigns.update, { params: { id: c._id }, body: { name: "y" } })).statusCode, 400, "done is not editable");
  });

  it("SMTP auth failure fails the campaign and keeps logs; pause stops the queue", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const smtp = (await call(ctrl.listSmtp)).body.data[0];
    const body = { name: "Auth", smtp_id: smtp._id, subject: "S {order_no}", html: "<p>x</p>", rule: rule() };

    const authCampaign = (await call(campaigns.create, { body })).body.data;
    failNext = Object.assign(new Error("Invalid login: 535 5.7.8"), { code: "EAUTH", responseCode: 535 });
    await call(campaigns.send, { params: { id: authCampaign._id } });
    await waitFor(async () => (await models.Campaign.findById(authCampaign._id).lean()).status === "failed");
    const failed = await models.Campaign.findById(authCampaign._id).lean();
    assert.match(failed.last_error, /535/);
    assert.equal(failed.stats.sent, 0);
    assert.equal(await models.Log.countDocuments({ campaign_id: failed._id, status: "sent" }), 0);

    sender.setDelayRange(30, 30);
    const paused = (await call(campaigns.create, { body: { ...body, name: "Pause" } })).body.data;
    await call(campaigns.send, { params: { id: paused._id } });
    await waitFor(async () => (await models.Campaign.findById(paused._id).lean()).stats.sent >= 2);
    const res = await call(campaigns.pause, { params: { id: paused._id } });
    assert.equal(res.body.data.status, "paused");
    await new Promise((r) => setTimeout(r, 150));
    const afterPause = (await models.Campaign.findById(paused._id).lean()).stats.sent;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await models.Campaign.findById(paused._id).lean()).stats.sent, afterPause, "queue stopped");
    assert.ok(afterPause < 55);
    assert.equal((await call(campaigns.remove, { params: { id: paused._id } })).statusCode, 200, "paused can be deleted");

    // Resume picks up where it stopped: nobody gets a second copy.
    sender.setDelayRange(0, 0);
    const resume = (await call(campaigns.create, { body: { ...body, name: "Resume" } })).body.data;
    sender.setDelayRange(20, 20);
    await call(campaigns.send, { params: { id: resume._id } });
    await waitFor(async () => (await models.Campaign.findById(resume._id).lean()).stats.sent >= 3);
    await call(campaigns.pause, { params: { id: resume._id } });
    await new Promise((r) => setTimeout(r, 100));
    sender.setDelayRange(0, 0);
    await call(campaigns.send, { params: { id: resume._id } });
    await waitFor(async () => (await models.Campaign.findById(resume._id).lean()).status === "done");
    const logs = await models.Log.find({ campaign_id: resume._id, status: "sent" }).lean();
    assert.equal(logs.length, 55);
    assert.equal(new Set(logs.map((l) => l.email)).size, 55);
  });

  it("refuses to delete a sending campaign; scheduled campaigns start when due", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const smtp = (await call(ctrl.listSmtp)).body.data[0];
    const scheduled = await call(campaigns.create, {
      body: { name: "Later", smtp_id: smtp._id, subject: "S", html: "<p>x</p>", rule: rule(), scheduled_at: "2026-01-01T00:00:00Z" },
    });
    assert.equal(scheduled.body.data.status, "scheduled");
    await models.Campaign.updateOne({ _id: scheduled.body.data._id }, { $set: { status: "sending" } });
    assert.equal((await call(campaigns.remove, { params: { id: scheduled.body.data._id } })).statusCode, 400);
    await models.Campaign.updateOne({ _id: scheduled.body.data._id }, { $set: { status: "scheduled" } });
    const started = await sender.tick(new Date());
    assert.ok(started.includes(scheduled.body.data._id));
    await waitFor(async () => (await models.Campaign.findById(scheduled.body.data._id).lean()).status === "done");
  });
});
