/**
 * Abandoned checkouts: pure mapping/rule helpers, then sync/recovery, the API
 * controllers and the Email Marketing source against a throwaway local MongoDB
 * (dropped afterwards; skipped when none answers). No Shopify calls: pages are
 * injected, mail goes to a fake transport.
 */
const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { mapRestCheckout, mapGraphqlCheckout } = require("../utils/abandonedCheckoutSync");
const { buildEmailRuleMatch, parseRule, RuleError } = require("../utils/emailMarketingRules");

const restCheckout = (extra = {}) => ({
  id: 9001,
  token: "tok-9001",
  cart_token: "cart-9001",
  email: "  Ali@Example.COM ",
  phone: "+92 300 1234567",
  created_at: "2026-12-20T10:00:00Z",
  updated_at: "2026-12-20T11:00:00Z",
  completed_at: null,
  closed_at: null,
  abandoned_checkout_url: "https://shop.example/recover/9001",
  currency: "PKR",
  total_price: "4500.00",
  subtotal_price: "4300.00",
  customer: { first_name: "Ali", last_name: "Khan", email: "ali@example.com" },
  shipping_address: { first_name: "Ali", last_name: "Khan", city: "Lahore", address1: "1 Mall Rd" },
  line_items: [{ title: "Shirt", sku: "SH-1", quantity: 1, price: "4500.00", product_id: 1, variant_id: 2 }],
  ...extra,
});

describe("abandoned checkout helpers", () => {
  it("maps REST/webhook payloads", () => {
    const m = mapRestCheckout(restCheckout());
    assert.equal(m.checkout_id, "9001");
    assert.equal(m.email, "ali@example.com");
    assert.equal(m.phone_digits, "923001234567");
    assert.equal(m.customer_name, "Ali Khan");
    assert.equal(m.city, "Lahore");
    assert.equal(m.total, 4500);
    assert.equal(m.line_items[0].sku, "SH-1");
    assert.equal(m.abandoned_at.toISOString(), "2026-12-20T11:00:00.000Z");
  });

  it("maps GraphQL nodes (numeric id from gid)", () => {
    const m = mapGraphqlCheckout({
      id: "gid://shopify/AbandonedCheckout/77",
      createdAt: "2026-12-20T10:00:00Z",
      updatedAt: "2026-12-20T10:00:00Z",
      customer: { firstName: "Sara", email: "SARA@x.com" },
      totalPriceSet: { shopMoney: { amount: "10", currencyCode: "PKR" } },
      shippingAddress: { city: "Karachi" },
      lineItems: { nodes: [] },
    });
    assert.equal(m.checkout_id, "77");
    assert.equal(m.email, "sara@x.com");
    assert.equal(m.city, "Karachi");
  });

  it("checkout sources allow only city filters and match status open on abandoned_at", () => {
    assert.throws(() => parseRule({ source: { type: "abandoned_checkout" }, filters: [{ field: "tracking", op: "missing" }] }), RuleError);
    assert.throws(() => parseRule({ source: { type: "abandoned_checkout_store", id: "x" } }), RuleError);
    const companyId = new mongoose.Types.ObjectId();
    const rule = parseRule({
      source: { type: "abandoned_checkout" },
      filters: [{ field: "city", op: "eq", value: "Lahore" }],
      date_from: "2026-12-01",
    });
    const match = buildEmailRuleMatch(companyId, rule);
    assert.equal(match.status, "open");
    assert.equal(match.company_id, companyId);
    assert.ok(match.$and.some((c) => c.abandoned_at));
  });
});

const MONGO = process.env.ABANDONED_CHECKOUT_TEST_MONGO || process.env.WA_AUTOMATION_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `abandoned_checkout_it_${Date.now()}`;

describe("abandoned checkouts with MongoDB", () => {
  let available = false;
  let sync;
  let ctrl;
  let emailCtrl;
  let campaigns;
  let sender;
  let AC;
  let Order;
  const companyId = new mongoose.Types.ObjectId();
  const otherCompanyId = new mongoose.Types.ObjectId();
  const storeA = new mongoose.Types.ObjectId();
  const storeB = new mongoose.Types.ObjectId();
  const otherStore = new mongoose.Types.ObjectId();
  const user = { _id: new mongoose.Types.ObjectId(), company_id: { _id: companyId, company_name: "Acme" } };
  const otherUser = { _id: new mongoose.Types.ObjectId(), company_id: { _id: otherCompanyId, company_name: "Other" } };
  const scope = { companyId, integrationId: storeA };
  const sentMail = [];
  let onSend = null;

  before(async () => {
    try {
      await mongoose.connect(`${MONGO}/${DB_NAME}`, { serverSelectionTimeoutMS: 1500 });
      available = true;
    } catch {
      return;
    }
    sync = require("../utils/abandonedCheckoutSync");
    ctrl = require("../controllers/abandoned_checkout");
    emailCtrl = require("../controllers/email_marketing");
    campaigns = require("../controllers/email_marketing_campaigns");
    sender = require("../utils/emailMarketingSender");
    sender.setDelayRange(0, 0);
    sender.setTransportFactory(() => ({
      verify: async () => true,
      sendMail: async (mail) => {
        sentMail.push(mail);
        if (onSend) await onSend(mail);
        return { messageId: `<${sentMail.length}@test>` };
      },
      close() {},
    }));
    AC = require("../models/abandoned_checkout");
    Order = require("../models/order");
    await AC.init();
    await require("../models/integration").collection.insertMany([
      { _id: storeA, name: "Store A", store_type: "shopify", company_id: companyId, deletedAt: null, status: "active" },
      { _id: storeB, name: "Store B", store_type: "shopify", company_id: companyId, deletedAt: null, status: "active" },
      { _id: otherStore, name: "Other", store_type: "shopify", company_id: otherCompanyId, deletedAt: null, status: "active" },
    ]);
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

  async function waitFor(check, ms = 5000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("timed out");
  }

  const recent = (h = 1) => new Date(Date.now() - h * 3600000).toISOString();

  it("upsert does not duplicate a checkout_id and skips rows without contact", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const first = await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ updated_at: recent() })));
    assert.equal(first.created, true);
    const again = await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ updated_at: recent(), total_price: "5000" })));
    assert.equal(again.created, false);
    assert.equal(await AC.countDocuments({ integration_id: storeA, checkout_id: "9001" }), 1);
    assert.equal(again.row.total, 5000);
    const none = await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ id: 9002, email: "", phone: "", customer: {} })));
    assert.equal(none.skipped, true);

    // syncStore with injected pages
    const pages = async function* () {
      yield [mapRestCheckout(restCheckout({ id: 9001, updated_at: recent() })), mapRestCheckout(restCheckout({ id: 9003, email: "b@x.com", updated_at: recent() }))];
    };
    const stats = await sync.syncStore({ companyId, integrationId: storeA, fetchPages: pages });
    assert.deepEqual(stats, { fetched: 2, upserted: 2, recovered: 0, skipped: 0 });
    assert.equal(await AC.countDocuments({ integration_id: storeA }), 2);
  });

  it("company isolation: other company gets 404 and an empty list", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const row = await AC.findOne({ checkout_id: "9001" }).lean();
    assert.equal((await call(ctrl.detail, { params: { id: row._id }, as: otherUser })).statusCode, 404);
    assert.equal((await call(ctrl.refresh, { params: { id: row._id }, as: otherUser })).statusCode, 404);
    assert.equal((await call(ctrl.list, { as: otherUser })).body.data.total, 0);
    assert.equal((await call(ctrl.list, { as: { _id: user._id } })).statusCode, 401);
    assert.equal((await call(ctrl.syncStores, { body: { integration_id: String(storeA) }, as: otherUser })).statusCode, 404);
    await assert.rejects(sync.syncStore({ companyId: otherCompanyId, integrationId: storeA, fetchPages: async function* () {} }));
    const mine = await call(ctrl.detail, { params: { id: row._id } });
    assert.equal(mine.body.data.store_name, "Store A");
    assert.equal(mine.body.data.status, "open");
    const sources = await call(ctrl.sources);
    assert.equal(sources.body.data.stores.find((s) => s.id === String(storeA)).openCount, 2);
  });

  it("recovers by checkout_id, then by token, without deleting the row", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const orderA = new mongoose.Types.ObjectId();
    const byId = await sync.recoverForOrder({ ...scope, posOrderId: orderA, remoteOrder: { checkout_id: 9001, email: "zzz@x.com" } });
    assert.equal(byId.status, "recovered");
    assert.equal(String(byId.recovered_order_id), String(orderA));

    await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ id: 9004, token: "tok-9004", email: "c@x.com", updated_at: recent() })));
    const orderB = new mongoose.Types.ObjectId();
    const byToken = await sync.recoverForOrder({ ...scope, posOrderId: orderB, remoteOrder: { checkout_token: "tok-9004" } });
    assert.equal(byToken.checkout_id, "9004");
    assert.equal(await AC.countDocuments({ checkout_id: { $in: ["9001", "9004"] } }), 2, "rows kept");

    // A later sync of the same checkout does not reopen it.
    await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ id: 9001, updated_at: recent() })));
    assert.equal((await AC.findOne({ checkout_id: "9001" }).lean()).status, "recovered");

    // Email fallback needs exactly one open match.
    await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ id: 9005, email: "dup@x.com", updated_at: recent() })));
    await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ id: 9006, email: "dup@x.com", updated_at: recent() })));
    assert.equal(await sync.recoverForOrder({ ...scope, posOrderId: new mongoose.Types.ObjectId(), remoteOrder: { email: "dup@x.com" } }), null);
    const single = await sync.recoverForOrder({ ...scope, posOrderId: new mongoose.Types.ObjectId(), remoteOrder: { email: "B@X.com" } });
    assert.equal(single.checkout_id, "9003");
  });

  it("a completed checkout becomes recovered and still exists", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const posOrder = new mongoose.Types.ObjectId();
    await Order.collection.insertOne({
      _id: posOrder,
      company_id: companyId,
      integration_id: storeA,
      email: "done@x.com",
      deletedAt: null,
      createdAt: new Date(),
    });
    await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ id: 9007, email: "done@x.com", created_at: recent(2), updated_at: recent(2) })));
    const out = await sync.upsertCheckout(
      scope,
      mapRestCheckout(restCheckout({ id: 9007, email: "done@x.com", created_at: recent(2), updated_at: recent(), completed_at: recent() })),
    );
    assert.equal(out.recovered, true);
    assert.equal(out.row.status, "recovered");
    assert.equal(String(out.row.recovered_order_id), String(posOrder));
    assert.ok(out.row.completed_at);
  });

  it("delete without an order → expired; recovered stays recovered", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const expired = await sync.markCheckoutDeleted({ ...scope, checkoutId: "9005" });
    assert.equal(expired.status, "expired");
    const kept = await sync.markCheckoutDeleted({ ...scope, checkoutId: "9001" });
    assert.equal(kept.status, "recovered");
    // Old open rows expire.
    await sync.upsertCheckout(scope, mapRestCheckout(restCheckout({ id: 9008, email: "old@x.com", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z" })));
    assert.ok((await sync.expireStale({ companyId })) >= 1);
    assert.equal((await AC.findOne({ checkout_id: "9008" }).lean()).status, "expired");
  });

  it("recovered and expired rows are excluded from open lists", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const open = await call(ctrl.list);
    const ids = open.body.data.rows.map((r) => r.checkout_id).sort();
    assert.deepEqual(ids, ["9006"]);
    const all = await call(ctrl.list, { query: { status: "all" } });
    assert.ok(all.body.data.total >= 7);
    const recovered = await call(ctrl.list, { query: { status: "recovered", q: "c@x" } });
    assert.deepEqual(recovered.body.data.rows.map((r) => r.checkout_id), ["9004"]);
    assert.equal((await call(ctrl.list, { query: { status: "nope" } })).statusCode, 400);
  });

  it("email marketing preview counts unique emails of open checkouts only", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    // Store B: 3 open (2 share an email), 1 no email (phone only), 1 recovered.
    const mk = (id, extra) => sync.upsertCheckout({ companyId, integrationId: storeB }, mapRestCheckout(restCheckout({ id, updated_at: recent(), ...extra })));
    await mk(1, { email: "p@x.com", customer: {} });
    await mk(2, { email: "P@x.com", customer: {} });
    await mk(3, { email: "q@x.com", customer: {} });
    await mk(4, { email: "", customer: {} });
    await mk(5, { email: "r@x.com", customer: {} });
    await sync.recoverForOrder({ companyId, integrationId: storeB, posOrderId: new mongoose.Types.ObjectId(), remoteOrder: { checkout_id: 5 } });

    const body = { source: { type: "abandoned_checkout_store", id: String(storeB) } };
    const res = await call(emailCtrl.preview, { body });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.total, 2, "p@x.com once + q@x.com");
    assert.equal(res.body.data.skippedNoEmail, 1);
    assert.equal(res.body.data.duplicates, 1);
    const sample = res.body.data.preview[0];
    assert.equal(sample.storeName, "Store B");
    assert.equal(sample.orderNo, "");
    assert.equal(sample.orderTotal, 4500);

    const bad = await call(emailCtrl.preview, { body: { ...body, filters: [{ field: "tag", op: "has", value: "x" }] } });
    assert.equal(bad.statusCode, 400);
    const foreign = await call(emailCtrl.preview, { body: { source: { type: "abandoned_checkout_store", id: String(otherStore) } } });
    assert.equal(foreign.statusCode, 400);

    const sources = await call(emailCtrl.sources);
    assert.equal(sources.body.data.abandonedCheckouts.stores.find((s) => s.id === String(storeB)).count, 4);
  });

  it("public sync batches stores across companies and returns counts only", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const Integration = require("../models/integration");
    const listed = await sync.listStoresDueForSync({ limit: 2, force: true });
    assert.ok(listed.due >= 3, "company stores plus the other company's store");
    assert.equal(listed.stores.length, 2);
    assert.equal(new Set(listed.stores.map((s) => String(s._id))).size, 2);

    const original = sync.syncStore;
    const seen = [];
    const mailed = [];
    sync.syncStore = async ({ companyId, integrationId }) => {
      seen.push({ companyId: String(companyId), integrationId: String(integrationId) });
      await Integration.updateOne(
        { _id: integrationId },
        { $set: { last_abandoned_checkout_sync_at: new Date() } },
      );
      return { fetched: 2, upserted: 2, recovered: 0, skipped: 0 };
    };
    ctrl.setPublicSyncMailer(async (payload) => {
      mailed.push(payload);
      return { sent: true, to: payload.to };
    });
    try {
      const res = await call(ctrl.publicSync, { query: { limit: "2", force: "1" }, as: null });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.data.picked, 2);
      assert.equal(res.body.data.stores.length, 2);
      assert.equal(res.body.data.stores[0].email, undefined);
      assert.ok(res.body.data.stores.every((s) => s.company_id && s.integration_id));
      assert.equal(seen.length, 2);
      assert.equal(mailed.length, 1);
      assert.equal(mailed[0].to, "johndavid78663@gmail.com");
      assert.match(mailed[0].subject, /2 stores synced/);
      assert.match(mailed[0].text, /Stores synced this run: 2/);
    } finally {
      sync.syncStore = original;
      ctrl.setPublicSyncMailer(null);
    }
  });

  it("campaign send re-checks status and skips a checkout recovered mid-send", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const smtp = await call(emailCtrl.createSmtp, {
      body: { name: "S", host: "smtp.example.com", username: "u", password: "p", from_email: "shop@example.com" },
    });
    const created = await call(campaigns.create, {
      body: {
        name: "Come back",
        smtp_id: smtp.body.data._id,
        subject: "You left {order_total} in your cart, {customer_name}",
        html: "<p>{store_name}</p>",
        rule: { source: { type: "abandoned_checkout_store", id: String(storeB) } },
      },
    });
    assert.equal(created.statusCode, 201, JSON.stringify(created.body));
    sentMail.length = 0;
    // After the first email, the other customer completes checkout.
    onSend = async (mail) => {
      const other = mail.to === "p@x.com" ? "q@x.com" : "p@x.com";
      await AC.updateMany({ integration_id: storeB, email: other }, { $set: { status: "recovered" } });
    };
    await call(campaigns.send, { params: { id: created.body.data._id } });
    await waitFor(async () => (await require("../models/email_campaign").findById(created.body.data._id).lean()).status === "done");
    onSend = null;
    assert.equal(sentMail.length, 1);
    assert.match(sentMail[0].subject, /4,500/);
    const logs = await require("../models/email_campaign_log").find({ campaign_id: created.body.data._id }).lean();
    assert.ok(logs.some((l) => l.status === "skipped" && /no longer open/.test(l.error)));
  });
});
