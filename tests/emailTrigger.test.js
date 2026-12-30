/**
 * Email Marketing triggers against a throwaway local MongoDB (dropped
 * afterwards; skipped when none answers). Orders are written through the real
 * order model so the model hooks fire. Mail goes to a fake nodemailer transport.
 */
const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { touchesWatched } = require("../utils/emailTriggerHooks");

const MONGO = process.env.EMAIL_MARKETING_TEST_MONGO || process.env.WA_AUTOMATION_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `email_trigger_it_${Date.now()}`;

describe("emailTrigger hooks helpers", () => {
  it("spots updates that touch tags or order_status", () => {
    assert.equal(touchesWatched({ $addToSet: { tags: "x" } }), true);
    assert.equal(touchesWatched({ $pull: { tags: "x" } }), true);
    assert.equal(touchesWatched({ $set: { order_status: "confirmed" } }), true);
    assert.equal(touchesWatched({ order_status: "confirmed" }), true);
    assert.equal(touchesWatched({ $set: { note: "hi" } }), false);
    assert.equal(touchesWatched([{ $set: { a: 1 } }]), true);
  });
});

describe("email-marketing triggers", () => {
  let available = false;
  let ctrl;
  let mk;
  let engine;
  let sender;
  let Order;
  let Log;
  let Trigger;
  const companyId = new mongoose.Types.ObjectId();
  const otherCompanyId = new mongoose.Types.ObjectId();
  const storeA = new mongoose.Types.ObjectId();
  const user = { _id: new mongoose.Types.ObjectId(), company_id: { _id: companyId, company_name: "Acme" } };
  const otherUser = { _id: new mongoose.Types.ObjectId(), company_id: { _id: otherCompanyId, company_name: "Other" } };
  const sentMail = [];
  let smtpId;
  let templateId;
  let addressTemplateId;
  let n = 0;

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

  async function newOrder(extra = {}) {
    n += 1;
    const order = await Order.create({
      company_id: companyId,
      integration_id: storeA,
      name: `Customer ${n}`,
      email: `c${n}@example.com`,
      order_no: `ORD-T${n}`,
      order_status: "placed",
      city: "Lahore",
      tags: [],
      ...extra,
    });
    await engine.idle();
    return order;
  }

  async function makeTrigger(body) {
    const res = await call(ctrl.create, { body: { smtp_id: smtpId, template_id: templateId, ...body } });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    return res.body.data;
  }

  async function disableAll() {
    await Trigger.updateMany({}, { $set: { enabled: false } });
    engine.invalidate();
  }

  before(async () => {
    try {
      await mongoose.connect(`${MONGO}/${DB_NAME}`, { serverSelectionTimeoutMS: 1500 });
      available = true;
    } catch {
      return;
    }
    ctrl = require("../controllers/email_marketing_triggers");
    mk = require("../controllers/email_marketing");
    engine = require("../utils/emailTriggerEngine");
    sender = require("../utils/emailMarketingSender");
    Order = require("../models/order");
    Log = require("../models/email_trigger_log");
    Trigger = require("../models/email_trigger");
    engine.setTiming({ defer: 0, gap: 0 });
    sender.setDelayRange(0, 0);
    sender.setTransportFactory(() => ({
      verify: async () => true,
      sendMail: async (mail) => {
        sentMail.push(mail);
        return { messageId: `<${sentMail.length}@test>` };
      },
      close() {},
    }));
    await require("../models/integration").collection.insertOne({ _id: storeA, name: "Store A", company_id: companyId, deletedAt: null });
    await Promise.all([Log.init(), Trigger.init()]);

    const smtp = await call(mk.createSmtp, {
      body: {
        name: "Shop mail",
        host: "smtp.example.com",
        port: 465,
        secure: true,
        username: "shop@example.com",
        password: "secret-123",
        from_email: "shop@example.com",
      },
    });
    assert.equal(smtp.statusCode, 201, JSON.stringify(smtp.body));
    smtpId = smtp.body.data._id;
    const tpl = await call(mk.createTemplate, {
      body: { name: "Order confirmation", subject: "Thanks {customer_name}, order {order_no} is confirmed", html: "<p>Hi {customer_name}</p>" },
    });
    assert.equal(tpl.statusCode, 201, JSON.stringify(tpl.body));
    templateId = tpl.body.data._id;
    const addr = await call(mk.createTemplate, {
      body: { name: "Address", subject: "Please provide your complete address", html: "<p>Order {order_no}: we need your full address.</p>" },
    });
    addressTemplateId = addr.body.data._id;
  });

  after(async () => {
    if (!available) return;
    await engine.idle();
    sender.setTransportFactory(null);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("validates, creates, lists, disables a trigger; other companies get 404", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    assert.equal((await call(ctrl.list, { as: { _id: user._id } })).statusCode, 401);
    const bad = [
      {},
      { name: "x", event: "nope" },
      { name: "x", event: "order_created", smtp_id: String(new mongoose.Types.ObjectId()) },
      { name: "x", event: "tag_added", conditions: [] },
      { name: "x", event: "order_created", delay_minutes: 10081 },
      { name: "x", event: "order_created", store_id: String(new mongoose.Types.ObjectId()) },
      { name: "x", event: "abandoned_checkout_created", conditions: [{ field: "tag", op: "has", value: "a" }] },
    ];
    for (const body of bad) {
      const res = await call(ctrl.create, { body: { smtp_id: smtpId, template_id: templateId, ...body } });
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }

    const trig = await makeTrigger({ name: "Order confirmation", event: "order_created", enabled: false });
    assert.equal(trig.subject, "Thanks {customer_name}, order {order_no} is confirmed", "template snapshot");
    assert.deepEqual(trig.stats, { sent: 0, failed: 0, skipped: 0 });
    const listed = await call(ctrl.list);
    assert.equal(listed.body.data[0]._id, trig._id);
    assert.equal((await call(ctrl.events)).body.data.find((e) => e.id === "tag_added").needsTag, true);

    for (const fn of [ctrl.get, ctrl.update, ctrl.remove, ctrl.enable, ctrl.logs, ctrl.test]) {
      const res = await call(fn, { params: { id: trig._id }, body: { name: "x" }, as: otherUser });
      assert.equal(res.statusCode, 404);
    }
    const on = await call(ctrl.enable, { params: { id: trig._id } });
    assert.equal(on.body.data.enabled, true);
    const off = await call(ctrl.disable, { params: { id: trig._id } });
    assert.equal(off.body.data.enabled, false);
    assert.equal((await call(ctrl.remove, { params: { id: trig._id } })).statusCode, 200);
    assert.equal((await call(ctrl.get, { params: { id: trig._id } })).statusCode, 404);
  });

  it("order_created sends once; a re-import of the same order does not resend", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    await disableAll();
    const trig = await makeTrigger({ name: "Confirm", event: "order_created" });
    const before = sentMail.length;
    const order = await newOrder({ name: "Ali" });
    assert.equal(sentMail.length, before + 1);
    const mail = sentMail.at(-1);
    assert.equal(mail.to, order.email);
    assert.equal(mail.subject, `Thanks Ali, order ${order.order_no} is confirmed`);
    assert.match(mail.html, /Store A/, "campaign layout with store name");

    // Re-import: the order is updated and the created event arrives again.
    await Order.updateOne({ _id: order._id }, { $set: { order_status: "confirmed" } });
    engine.onOrderCreated(order._id);
    await engine.idle();
    assert.equal(sentMail.length, before + 1, "no second email");

    // Drafts do not fire.
    await newOrder({ order_status: "draft" });
    assert.equal(sentMail.length, before + 1);

    const logs = await call(ctrl.logs, { params: { id: trig._id } });
    assert.equal(logs.body.data.total, 1);
    assert.equal(logs.body.data.logs[0].status, "sent");
    const fresh = (await call(ctrl.get, { params: { id: trig._id } })).body.data;
    assert.equal(fresh.stats.sent, 1);
    assert.ok(fresh.last_fired_at);
  });

  it("incomplete_address tag sends the address email (on import and when added later)", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    await disableAll();
    await makeTrigger({
      name: "Incomplete address",
      event: "tag_added",
      template_id: addressTemplateId,
      conditions: [{ field: "tag", op: "has", value: "incomplete_address" }],
    });
    const before = sentMail.length;
    const imported = await newOrder({ tags: ["incomplete_address"] });
    assert.equal(sentMail.length, before + 1);
    assert.equal(sentMail.at(-1).subject, "Please provide your complete address");
    assert.equal(sentMail.at(-1).to, imported.email);

    const later = await newOrder();
    assert.equal(sentMail.length, before + 1, "no tag yet");
    await Order.updateOne({ _id: later._id }, { $addToSet: { tags: "incomplete_address" } });
    await engine.idle();
    assert.equal(sentMail.length, before + 2);

    // Address completed (tag removed) then re-added on a later import: once only.
    await Order.updateOne({ _id: later._id }, { $pull: { tags: "incomplete_address" } });
    await Order.findOneAndUpdate({ _id: later._id }, { $addToSet: { tags: "incomplete_address" } });
    await engine.idle();
    assert.equal(sentMail.length, before + 2);
  });

  it("no email → skipped", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    await disableAll();
    const trig = await makeTrigger({ name: "Confirm no email", event: "order_created" });
    const before = sentMail.length;
    await newOrder({ email: "" });
    assert.equal(sentMail.length, before);
    const rows = await Log.find({ trigger_id: trig._id }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "skipped");
    assert.equal(rows[0].skip_reason, "no_email");
    assert.equal((await Trigger.findById(trig._id).lean()).stats.skipped, 1);
  });

  it("delay: tag removed before the send → skipped; still there → sent", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    await disableAll();
    const trig = await makeTrigger({
      name: "Delayed address",
      event: "tag_added",
      template_id: addressTemplateId,
      delay_minutes: 60,
      conditions: [{ field: "tag", op: "has", value: "incomplete_address" }],
    });
    const before = sentMail.length;
    const fixed = await newOrder({ tags: ["incomplete_address"] });
    const stays = await newOrder({ tags: ["incomplete_address"] });
    assert.equal(sentMail.length, before, "queued, not sent");
    const queued = await Log.find({ trigger_id: trig._id, status: "queued" }).lean();
    assert.equal(queued.length, 2);
    assert.ok(queued[0].scheduled_for > new Date(Date.now() + 59 * 60000));

    await Order.updateOne({ _id: fixed._id }, { $pull: { tags: "incomplete_address" } });
    await engine.idle();
    assert.deepEqual(await engine.tick(new Date()), [], "nothing due yet");
    const done = await engine.tick(new Date(Date.now() + 61 * 60000));
    assert.equal(done.length, 2);
    const byOrder = Object.fromEntries((await Log.find({ trigger_id: trig._id }).lean()).map((r) => [String(r.order_id), r]));
    assert.equal(byOrder[String(fixed._id)].status, "skipped");
    assert.equal(byOrder[String(fixed._id)].skip_reason, "condition_false");
    assert.equal(byOrder[String(stays._id)].status, "sent");
    assert.equal(sentMail.length, before + 1);
    assert.equal(sentMail.at(-1).to, stays.email);
  });

  it("order_status_changed fires when the new status matches the conditions", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    await disableAll();
    await makeTrigger({
      name: "Dispatched",
      event: "order_status_changed",
      conditions: [{ field: "order_status", op: "eq", value: "dispatched" }],
    });
    const before = sentMail.length;
    const order = await newOrder();
    await Order.findByIdAndUpdate(order._id, { $set: { order_status: "confirmed" } });
    await engine.idle();
    assert.equal(sentMail.length, before, "confirmed does not match");
    const doc = await Order.findById(order._id);
    doc.order_status = "dispatched";
    await doc.save();
    await engine.idle();
    assert.equal(sentMail.length, before + 1);
  });

  it("abandoned checkout: sent when open, skipped when recovered before the delay", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    await disableAll();
    const sync = require("../utils/abandonedCheckoutSync");
    const Checkout = require("../models/abandoned_checkout");
    const now = await makeTrigger({ name: "Left behind", event: "abandoned_checkout_created" });
    const before = sentMail.length;
    const mapped = (id, email) => ({ checkout_id: id, email, customer_name: "Sara", city: "Karachi", abandoned_checkout_url: "https://shop/x" });
    await sync.upsertCheckout({ companyId, integrationId: storeA }, mapped("c1", "sara@example.com"));
    await engine.idle();
    assert.equal(sentMail.length, before + 1);
    assert.equal(sentMail.at(-1).to, "sara@example.com");
    await sync.upsertCheckout({ companyId, integrationId: storeA }, mapped("c1", "sara@example.com"));
    await engine.idle();
    assert.equal(sentMail.length, before + 1, "an update is not a new checkout");

    await call(ctrl.disable, { params: { id: now._id } });
    const later = await makeTrigger({ name: "Left behind 1h", event: "abandoned_checkout_created", delay_minutes: 60 });
    const { row } = await sync.upsertCheckout({ companyId, integrationId: storeA }, mapped("c2", "omar@example.com"));
    await engine.idle();
    await Checkout.updateOne({ _id: row._id }, { $set: { status: "recovered" } });
    await engine.tick(new Date(Date.now() + 61 * 60000));
    const log = await Log.findOne({ trigger_id: later._id }).lean();
    assert.equal(log.status, "skipped");
    assert.equal(log.skip_reason, "recovered");
    assert.equal(sentMail.length, before + 1);
  });

  it("test send goes to the given email, takes no once-per-order lock", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    await disableAll();
    const trig = await makeTrigger({ name: "Confirm test", event: "order_created", enabled: false });
    const order = await newOrder({ name: "Zara" });
    const before = sentMail.length;
    const res = await call(ctrl.test, { params: { id: trig._id }, body: { order_id: String(order._id), email: "me@example.com" } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.sent, true);
    assert.equal(sentMail.length, before + 1);
    assert.equal(sentMail.at(-1).to, "me@example.com");
    assert.match(sentMail.at(-1).subject, /Thanks Zara/);
    assert.equal(await Log.countDocuments({ trigger_id: trig._id }), 0);
    assert.equal((await call(ctrl.test, { params: { id: trig._id }, body: { email: "nope" } })).statusCode, 400);
  });
});
