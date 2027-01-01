/**
 * WhatsApp Rules: pure query/phone helpers, then the API controllers against a
 * throwaway local MongoDB (dropped afterwards; skipped when none answers).
 */
const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const {
  buildRuleMatch,
  filterCriteria,
  normalizeRecipientPhone,
  pickRecipients,
  RuleError,
  zonedLocalTime,
} = require("../utils/whatsappRules");

describe("whatsappRules helpers", () => {
  const companyId = new mongoose.Types.ObjectId();

  it("normalizes Pakistan numbers like chat.js", () => {
    assert.equal(normalizeRecipientPhone("0300-1234567"), "923001234567");
    assert.equal(normalizeRecipientPhone("3001234567"), "923001234567");
    assert.equal(normalizeRecipientPhone("+92 300 1234567"), "923001234567");
    assert.equal(normalizeRecipientPhone("0092 300 1234567"), "923001234567");
    assert.equal(normalizeRecipientPhone("12345"), "");
    assert.equal(normalizeRecipientPhone(""), "");
  });

  it("always scopes to the company and skips deleted orders", () => {
    const match = buildRuleMatch(companyId, { source: { type: "all" }, filters: [] });
    assert.deepEqual(match, { company_id: companyId, deletedAt: null });
  });

  it("applies only the first N filters for step counts", () => {
    const rule = {
      filters: [
        { field: "tracking", op: "missing" },
        { field: "tag", op: "has", value: "incomplete_address" },
      ],
    };
    assert.ok(buildRuleMatch(companyId, rule, 1).$and[0].$nor, "one filter is used as-is");
    assert.equal(buildRuleMatch(companyId, rule).$and[0].$and.length, 2, "two AND-ed filters");
  });

  it("rejects unknown fields, operators and bad store ids", () => {
    assert.throws(() => buildRuleMatch(companyId, { filters: [{ field: "x", op: "is" }] }), RuleError);
    assert.throws(() => buildRuleMatch(companyId, { filters: [{ field: "tag", op: "nope", value: "a" }] }), RuleError);
    assert.throws(() => buildRuleMatch(companyId, { filters: [{ field: "tag", op: "has" }] }), RuleError);
    assert.throws(() => buildRuleMatch(companyId, { source: { type: "store", id: "abc" } }), RuleError);
    assert.throws(() => buildRuleMatch(null, {}), RuleError);
  });

  it("matches orders with no tags at all", () => {
    const criteria = filterCriteria({ field: "no_tags", op: "none" });
    assert.ok(criteria.$or.some((c) => c.tags && c.tags.$eq && c.tags.$eq.length === 0));
    assert.ok(criteria.$or.some((c) => c.tags === ""));
    assert.throws(() => filterCriteria({ field: "no_tags", op: "has" }), RuleError);
  });

  it("matches orders placed within a positive whole number of hours", () => {
    const before = Date.now();
    const criteria = filterCriteria({ field: "order_age", op: "within", value: "24" });
    const after = Date.now();
    const gte = criteria.createdAt.$gte.getTime();
    assert.ok(gte >= before - 24 * 3600 * 1000 - 5);
    assert.ok(gte <= after - 24 * 3600 * 1000 + 5);
    assert.throws(() => filterCriteria({ field: "order_age", op: "within", value: "0" }), RuleError);
    assert.throws(() => filterCriteria({ field: "order_age", op: "within", value: "24.5" }), RuleError);
    assert.throws(() => filterCriteria({ field: "order_age", op: "within", value: "-2" }), RuleError);
    assert.throws(() => filterCriteria({ field: "order_age", op: "eq", value: "24" }), RuleError);
  });

  it("matches an inclusive order date range in Asia/Karachi", () => {
    const criteria = filterCriteria(
      { field: "order_date", op: "between", value: "2026-12-31..2027-01-01" },
      "Asia/Karachi",
    );
    assert.equal(criteria.createdAt.$gte.toISOString(), zonedLocalTime("2026-12-31", 0, 0, 0, 0, "Asia/Karachi").toISOString());
    assert.equal(criteria.createdAt.$lte.toISOString(), zonedLocalTime("2027-01-01", 23, 59, 59, 999, "Asia/Karachi").toISOString());
    assert.equal(criteria.createdAt.$gte.toISOString(), "2026-12-30T19:00:00.000Z");
    assert.equal(criteria.createdAt.$lte.toISOString(), "2027-01-01T18:59:59.999Z");
    assert.throws(() => filterCriteria({ field: "order_date", op: "between", value: "2026-12-31" }), RuleError);
    assert.throws(() => filterCriteria({ field: "order_date", op: "between", value: "2027-01-02..2027-01-01" }), RuleError);
    assert.throws(() => filterCriteria({ field: "order_date", op: "eq", value: "2026-12-31..2027-01-01" }), RuleError);
  });

  it("combines the new filters with AND and OR", () => {
    const andMatch = buildRuleMatch(companyId, {
      filters: [
        { field: "no_tags", op: "none" },
        { field: "order_age", op: "within", value: "48", join: "and" },
      ],
    });
    assert.equal(andMatch.$and[0].$and.length, 2);

    const orMatch = buildRuleMatch(companyId, {
      filters: [
        { field: "no_tags", op: "none" },
        { field: "order_date", op: "between", value: "2026-12-31..2027-01-01", join: "or" },
      ],
    });
    assert.equal(orMatch.$and[0].$or.length, 2);
  });

  it("dedupes phones across batches and counts unusable phones", () => {
    const seenPhones = new Set();
    const a = pickRecipients(
      [
        { _id: "1", phone: "03001234567" },
        { _id: "2", phone: "+923001234567" },
        { _id: "3", phone: "" },
      ],
      { seenPhones },
    );
    assert.equal(a.recipients.length, 1);
    assert.equal(a.duplicates, 1);
    assert.equal(a.skippedNoPhone, 1);
    const b = pickRecipients([{ _id: "4", phone: "0300 1234567" }], { seenPhones });
    assert.equal(b.recipients.length, 0);
    const every = pickRecipients(
      [
        { _id: "1", phone: "03001234567" },
        { _id: "2", phone: "03001234567" },
      ],
      { dedupeByPhone: false },
    );
    assert.equal(every.recipients.length, 2);
  });
});

const MONGO = process.env.WA_AUTOMATION_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `whatsapp_rules_it_${Date.now()}`;

describe("whatsapp-rules API", () => {
  let available = false;
  let ctrl;
  let Order;
  const companyId = new mongoose.Types.ObjectId();
  const otherCompanyId = new mongoose.Types.ObjectId();
  const storeA = new mongoose.Types.ObjectId();
  const storeB = new mongoose.Types.ObjectId();
  const user = { _id: new mongoose.Types.ObjectId(), company_id: { _id: companyId, company_name: "Acme" } };

  before(async () => {
    try {
      await mongoose.connect(`${MONGO}/${DB_NAME}`, { serverSelectionTimeoutMS: 1500 });
      available = true;
    } catch {
      return;
    }
    ctrl = require("../controllers/whatsapp_rules");
    Order = require("../models/order");
    const Integration = require("../models/integration");
    await Integration.collection.insertMany([
      { _id: storeA, name: "Store A", company_id: companyId, deletedAt: null },
      { _id: storeB, name: "Store B", company_id: companyId, deletedAt: null },
    ]);

    // Store A: 30,004 orders. 130 without tracking, 30 of those tagged
    // incomplete_address (one sharing a phone, one with no phone).
    const docs = [];
    const base = (i, extra) => ({
      _id: new mongoose.Types.ObjectId(),
      company_id: companyId,
      integration_id: storeA,
      name: `Customer ${i}`,
      phone: `0300${String(1000000 + i).slice(-7)}`,
      order_no: `ORD-${i}`,
      order_status: "placed",
      city: i % 2 ? "Lahore" : "Karachi",
      tags: [],
      deletedAt: null,
      courier_tracking_number: `CN${i}`,
      ...extra,
    });
    for (let i = 0; i < 30004; i += 1) {
      if (i < 30) {
        docs.push(base(i, { courier_tracking_number: i % 3 ? "" : null, tags: ["incomplete_address"] }));
      } else if (i < 130) {
        docs.push(base(i, { courier_tracking_number: i % 2 ? "   " : undefined }));
      } else {
        docs.push(base(i));
      }
    }
    docs[1].phone = docs[0].phone; // duplicate phone
    docs[2].phone = "n/a"; // no usable phone
    docs.push(base(99999, { integration_id: storeB, courier_tracking_number: "", tags: ["incomplete_address"] }));
    docs.push(base(99998, { company_id: otherCompanyId, courier_tracking_number: "", tags: ["incomplete_address"] }));
    docs.push(base(99997, { deletedAt: new Date(), courier_tracking_number: "", tags: ["incomplete_address"] }));
    docs[0].shipment = 250;
    docs[0].total_amount = 2249;
    await Order.collection.insertMany(docs);
    const OrderItem = require("../models/order_item");
    await OrderItem.collection.insertMany([
      { company_id: companyId, order_id: docs[0]._id, name: "Little Diva Hooded Long Coat - Pink [7-8 years]", qty: 1, price: 1999, subtotal: 1999, status: "active", deletedAt: null, createdAt: new Date(1) },
      { company_id: companyId, order_id: docs[0]._id, name: "Removed line", qty: 1, price: 5, subtotal: 5, status: "active", deletedAt: new Date(), createdAt: new Date(2) },
      { company_id: otherCompanyId, order_id: docs[0]._id, name: "Other company line", qty: 9, price: 1, subtotal: 9, status: "active", deletedAt: null, createdAt: new Date(3) },
    ]);
  });

  after(async () => {
    if (!available) return;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  async function call(fn, body = {}, as = user, params = {}) {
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
    await fn({ user: as, body, query: {}, params }, res);
    return res;
  }

  const sampleRule = (extra = {}) => ({
    source: { type: "store", id: String(storeA) },
    filters: [
      { field: "tracking", op: "missing" },
      { field: "tag", op: "has", value: "incomplete_address" },
    ],
    ...extra,
  });

  it("counts shrink 30,004 → 130 → 30 for the sample rule", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.preview, sampleRule());
    assert.equal(res.statusCode, 200);
    const d = res.body.data;
    assert.deepEqual(d.steps, [
      { label: "Store A", count: 30004 },
      { label: "Does not have tracking id", join: "and", count: 130 },
      { label: "Has tag incomplete_address", join: "and", count: 30 },
    ]);
    assert.equal(d.orderCount, 30);
    assert.equal(d.skippedNoPhone, 1);
    assert.equal(d.duplicates, 1);
    assert.equal(d.total, 28);
    assert.equal(d.preview[0].phone, "923001000000");
    assert.equal(d.preview[0].storeName, "Store A");
    assert.equal(d.preview[0].orderNo, "ORD-0");
    assert.equal(d.preview[0].customerName, "Customer 0");
    assert.equal(d.preview[0].trackingId, "");
    assert.equal(typeof d.preview[0].orderTotal, "number");
    assert.deepEqual(d.preview[0].tags, ["incomplete_address"]);
  });

  it("includes product lines and delivery for {order_details}", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.preview, { ...sampleRule(), previewLimit: 2 });
    const [first, second] = res.body.data.preview;
    assert.deepEqual(first.items, [
      { name: "Little Diva Hooded Long Coat - Pink [7-8 years]", quantity: 1, price: 1999, lineTotal: 1999 },
    ]);
    assert.equal(first.deliveryCharge, 250);
    assert.equal(first.orderTotal, 2249);
    assert.deepEqual(second.items, []);
    assert.equal(second.deliveryCharge, null);
    const page = await call(ctrl.recipients, { ...sampleRule(), limit: 1, afterId: "" });
    assert.equal(page.body.data.recipients[0].items.length, 1);
    const cursor = await call(ctrl.recipients, { ...sampleRule(), limit: 1, afterId: String(new mongoose.Types.ObjectId("000000000000000000000000")) });
    assert.equal(cursor.body.data.recipients[0].items[0].quantity, 1);
  });

  it("sends for every matching order when dedupe is off", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.preview, sampleRule({ dedupeByPhone: false }));
    assert.equal(res.body.data.total, 29);
  });

  it("never returns another company's orders", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.preview, { source: { type: "all" }, filters: sampleRule().filters });
    // 30 in Store A + 1 in Store B; the other company's and the deleted order are excluded.
    assert.equal(res.body.data.orderCount, 31);
    const other = await call(ctrl.preview, sampleRule(), {
      _id: user._id,
      company_id: { _id: otherCompanyId },
    });
    // The other company only sees its own single matching order.
    assert.equal(other.body.data.orderCount, 1);
    assert.ok(other.body.data.preview.every((r) => r.orderNo === "ORD-99998"));
  });

  it("pages recipients with skip/limit (spec) and afterId (stable cursor)", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const first = await call(ctrl.recipients, { ...sampleRule(), skip: 0, limit: 20 });
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.data.total, 28);
    assert.equal(first.body.data.skip, 0);
    assert.equal(first.body.data.limit, 20);
    assert.equal(first.body.data.recipients.length, 20);
    const second = await call(ctrl.recipients, { ...sampleRule(), skip: 20, limit: 20 });
    assert.equal(second.body.data.recipients.length, 8);
    assert.equal(second.body.data.done, true);
    const all = [...first.body.data.recipients, ...second.body.data.recipients];
    assert.equal(new Set(all.map((r) => r.phone)).size, 28, "dedupe holds across pages");
    assert.ok(all.every((r) => /^92\d{10}$/.test(r.phone)));

    const a = await call(ctrl.recipients, { ...sampleRule(), limit: 20, afterId: "" });
    const b = await call(ctrl.recipients, { ...sampleRule(), limit: 20, afterId: a.body.data.lastId });
    assert.equal(b.body.data.total, 28);
    assert.equal(b.body.data.done, true);
    const orders = [...a.body.data.recipients, ...b.body.data.recipients].map((r) => r.orderId);
    assert.equal(new Set(orders).size, orders.length);
  });

  it("accepts spec ops (eq / missing) and labels them", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.preview, {
      source: { type: "store", id: String(storeA) },
      filters: [
        { field: "tracking", op: "missing" },
        { field: "tag", op: "missing", value: "incomplete_address" },
        { field: "city", op: "eq", value: "lahore" },
        { field: "order_status", op: "eq", value: "placed" },
      ],
      previewLimit: 0,
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      res.body.data.steps.map((s) => s.label),
      ["Store A", "Does not have tracking id", "Does not have tag incomplete_address", "City is lahore", "Order status is placed"],
    );
    assert.equal(res.body.data.steps[2].count, 100);
    assert.equal(res.body.data.steps[3].count, 50);
    assert.equal(res.body.data.preview.length, 0);
  });

  it("lists stores with counts and the company's tags", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const res = await call(ctrl.sources);
    assert.deepEqual(res.body.data.allOrders, { id: "all", label: "All orders", count: 30005 });
    const byName = Object.fromEntries(res.body.data.stores.map((s) => [s.label, s.count]));
    assert.equal(byName["Store A"], 30004);
    assert.equal(byName["Store B"], 1);
    assert.ok(res.body.data.cities.some((c) => c.label === "Lahore"));
    const tags = await call(ctrl.tags);
    assert.ok(Array.isArray(tags.body.data));
    assert.ok(tags.body.data.includes("incomplete_address"));
    assert.ok(tags.body.data.includes("confirmed_by_call"));
  });

  it("combines rules with OR (AND binds tighter)", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    // has tracking (29,874)  OR  (no tracking AND tag incomplete_address) (30) → 29,904
    const res = await call(ctrl.preview, {
      source: { type: "store", id: String(storeA) },
      filters: [
        { field: "tracking", op: "has" },
        { field: "tracking", op: "missing", join: "or" },
        { field: "tag", op: "has", value: "incomplete_address", join: "and" },
      ],
      previewLimit: 0,
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      res.body.data.steps.map((s) => [s.join || "", s.count]),
      [["", 30004], ["and", 29874], ["or", 30004], ["and", 29904]],
    );
    const bad = await call(ctrl.preview, { filters: [{ field: "tracking", op: "has" }, { field: "tracking", op: "has", join: "xor" }] });
    assert.equal(bad.statusCode, 400);
  });

  it("rejects a user without a company and bad input", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    assert.equal((await call(ctrl.preview, sampleRule(), { _id: user._id })).statusCode, 401);
    assert.equal((await call(ctrl.preview, { filters: [{ field: "zzz" }] })).statusCode, 400);
    assert.equal((await call(ctrl.recipients, { ...sampleRule(), afterId: "x" })).statusCode, 400);
  });

  const savedBody = (extra = {}) => ({
    name: "Not Answering",
    source: { type: "store", id: String(storeA) },
    filters: [
      { field: "tracking", op: "missing" },
      { field: "tag", op: "has", value: "incomplete_address", join: "and" },
    ],
    dedupeByPhone: true,
    template: "Hi {customer_name}",
    minDelay: 30,
    maxDelay: 60,
    ...extra,
  });

  it("saves, lists, updates, runs and soft-deletes company rules", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const created = await call(ctrl.createSaved, savedBody());
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.data.name, "Not Answering");
    assert.equal(created.body.data.source.id, String(storeA));
    assert.equal(created.body.data.lastCount, 0);
    assert.equal(created.body.data.lastRun, null);
    const id = created.body.data._id;
    const loadedAt = created.body.data.updatedAt;

    const listed = await call(ctrl.listSaved);
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.body.data[0]._id, id);

    const patched = await call(
      ctrl.updateSaved,
      { name: "No Answer", updatedAt: loadedAt },
      user,
      { id },
    );
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.body.data.name, "No Answer");
    assert.equal(patched.body.data.template, "Hi {customer_name}");

    const stale = await call(
      ctrl.updateSaved,
      { name: "Stale", updatedAt: loadedAt },
      user,
      { id },
    );
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.message, "Someone else changed this rule");
    assert.equal(stale.body.data.name, "No Answer");

    const ran = await call(
      ctrl.runSaved,
      { status: "done", sent: 3, failed: 0, notOnWa: 0, total: 3 },
      user,
      { id },
    );
    assert.equal(ran.statusCode, 200);
    assert.equal(ran.body.data.lastCount, 3);
    assert.equal(ran.body.data.lastRun.status, "done");
    assert.equal(ran.body.data.lastRun.sent, 3);
    assert.equal(ran.body.data.lastRun.by, String(user._id));

    const other = await call(ctrl.updateSaved, { name: "Hack", updatedAt: ran.body.data.updatedAt }, {
      _id: user._id,
      company_id: { _id: otherCompanyId },
    }, { id });
    assert.equal(other.statusCode, 404);

    const removed = await call(ctrl.deleteSaved, {}, user, { id });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.body.success, true);
    const afterDelete = await call(ctrl.listSaved);
    assert.equal(afterDelete.body.data.some((r) => r._id === id), false);
    assert.equal((await call(ctrl.deleteSaved, {}, user, { id })).statusCode, 404);
  });

  it("rejects invalid saved rules and a missing company", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    assert.equal((await call(ctrl.listSaved, {}, { _id: user._id })).statusCode, 401);
    assert.equal((await call(ctrl.createSaved, savedBody({ name: "" }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ name: "x".repeat(81) }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ minDelay: 4 }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ minDelay: 90, maxDelay: 30 }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ template: "x".repeat(2001) }))).statusCode, 400);
    assert.equal(
      (await call(ctrl.createSaved, savedBody({ source: { type: "store", id: String(new mongoose.Types.ObjectId()) } }))).statusCode,
      400,
    );
    assert.equal(
      (await call(ctrl.createSaved, savedBody({ filters: Array.from({ length: 21 }, () => ({ field: "tracking", op: "has" })) }))).statusCode,
      400,
    );
    assert.equal((await call(ctrl.updateSaved, { name: "X" }, user, { id: "nope" })).statusCode, 404);
  });

  it("previews, sends and saves the new no_tags, order_age and order_date filters", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const now = Date.now();
    const recent = new Date(now - 2 * 3600 * 1000);
    const old = new Date(now - 80 * 3600 * 1000);
    const inRange = zonedLocalTime("2026-12-31", 12, 0, 0, 0, "Asia/Karachi");
    const outOfRange = zonedLocalTime("2026-12-29", 12, 0, 0, 0, "Asia/Karachi");
    const extra = [
      {
        _id: new mongoose.Types.ObjectId(),
        company_id: companyId,
        integration_id: storeA,
        name: "No Tags",
        phone: "03001110001",
        order_no: "NT-1",
        order_status: "placed",
        tags: [],
        createdAt: recent,
        deletedAt: null,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        company_id: companyId,
        integration_id: storeA,
        name: "Blank Tags",
        phone: "03001110002",
        order_no: "NT-2",
        order_status: "placed",
        tags: "",
        createdAt: recent,
        deletedAt: null,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        company_id: companyId,
        integration_id: storeA,
        name: "Has Tag",
        phone: "03001110003",
        order_no: "NT-3",
        order_status: "placed",
        tags: ["not_answering"],
        createdAt: recent,
        deletedAt: null,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        company_id: companyId,
        integration_id: storeA,
        name: "Old Order",
        phone: "03001110004",
        order_no: "NT-4",
        order_status: "placed",
        tags: [],
        createdAt: old,
        deletedAt: null,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        company_id: companyId,
        integration_id: storeA,
        name: "In Range",
        phone: "03001110005",
        order_no: "NT-5",
        order_status: "placed",
        tags: [],
        createdAt: inRange,
        deletedAt: null,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        company_id: companyId,
        integration_id: storeA,
        name: "Out Of Range",
        phone: "03001110006",
        order_no: "NT-6",
        order_status: "placed",
        tags: [],
        createdAt: outOfRange,
        deletedAt: null,
      },
    ];
    await Order.collection.insertMany(extra);

    const matches = async (filters, orderNo) => {
      const match = buildRuleMatch(companyId, {
        source: { type: "store", id: String(storeA) },
        filters,
      });
      return Order.countDocuments({ ...match, order_no: orderNo });
    };

    const noTags = await call(ctrl.preview, {
      source: { type: "store", id: String(storeA) },
      filters: [{ field: "no_tags", op: "none" }],
      previewLimit: 0,
    });
    assert.equal(noTags.statusCode, 200);
    assert.equal(await matches([{ field: "no_tags", op: "none" }], "NT-1"), 1);
    assert.equal(await matches([{ field: "no_tags", op: "none" }], "NT-2"), 1);
    assert.equal(await matches([{ field: "no_tags", op: "none" }], "NT-3"), 0);

    const age = await call(ctrl.recipients, {
      source: { type: "store", id: String(storeA) },
      filters: [{ field: "order_age", op: "within", value: "24" }],
      limit: 50,
    });
    assert.equal(age.statusCode, 200);
    assert.equal(await matches([{ field: "order_age", op: "within", value: "24" }], "NT-1"), 1);
    assert.equal(await matches([{ field: "order_age", op: "within", value: "24" }], "NT-4"), 0);

    const range = await call(ctrl.preview, {
      source: { type: "store", id: String(storeA) },
      filters: [{ field: "order_date", op: "between", value: "2026-12-31..2027-01-01" }],
      previewLimit: 0,
    });
    assert.equal(range.statusCode, 200);
    assert.equal(await matches([{ field: "order_date", op: "between", value: "2026-12-31..2027-01-01" }], "NT-5"), 1);
    assert.equal(await matches([{ field: "order_date", op: "between", value: "2026-12-31..2027-01-01" }], "NT-6"), 0);

    const combinedFilters = [
      { field: "no_tags", op: "none" },
      { field: "order_age", op: "within", value: "24", join: "and" },
      { field: "tag", op: "has", value: "not_answering", join: "or" },
    ];
    const combined = await call(ctrl.preview, {
      source: { type: "store", id: String(storeA) },
      filters: combinedFilters,
      previewLimit: 0,
    });
    assert.equal(combined.statusCode, 200);
    assert.equal(await matches(combinedFilters, "NT-1"), 1, "no tags AND recent");
    assert.equal(await matches(combinedFilters, "NT-3"), 1, "OR has tag not_answering");
    assert.equal(await matches(combinedFilters, "NT-4"), 0, "old untagged order is outside the AND group");

    const saved = await call(ctrl.createSaved, savedBody({
      name: "No tags today",
      filters: [
        { field: "no_tags", op: "none" },
        { field: "order_age", op: "within", value: "72", join: "and" },
        { field: "order_date", op: "between", value: "2026-12-31..2027-01-01", join: "or" },
      ],
    }));
    assert.equal(saved.statusCode, 201);
    assert.equal(saved.body.data.filters[0].field, "no_tags");
    assert.equal((await call(ctrl.createSaved, savedBody({
      filters: [{ field: "order_age", op: "within", value: "abc" }],
    }))).statusCode, 400);
    assert.equal((await call(ctrl.preview, {
      filters: [{ field: "order_date", op: "between", value: "31-12-2026..01-01-2027" }],
    })).statusCode, 400);
  });
  it("saves and loads message and call rules; old rules count as message", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const WaRule = require("../models/wa_rule");

    const msg = await call(ctrl.createSaved, savedBody({ name: "Msg" }));
    assert.equal(msg.statusCode, 201);
    assert.equal(msg.body.data.action, "message");
    assert.equal(msg.body.data.aiAgent, false);
    assert.equal(msg.body.data.callScript, "");

    const callRule = await call(ctrl.createSaved, savedBody({
      name: "Call",
      action: "call",
      template: "",
      callScript: "Confirm the order",
      aiAgent: true,
      dedupeByPhone: false,
      minDelay: 10,
      maxDelay: 20,
    }));
    assert.equal(callRule.statusCode, 201);
    const c = callRule.body.data;
    assert.equal(c.action, "call");
    assert.equal(c.callScript, "Confirm the order");
    assert.equal(c.aiAgent, true);
    assert.equal(c.dedupeByPhone, false);
    assert.equal(c.minDelay, 10);
    assert.equal(c.maxDelay, 20);

    const listed = (await call(ctrl.listSaved)).body.data;
    assert.equal(listed.find((r) => r._id === c._id).action, "call");
    assert.equal(listed.find((r) => r._id === msg.body.data._id).action, "message");

    // PATCH without action keeps it; switching to message then needs a template.
    const patched = await call(ctrl.updateSaved, { name: "Call 2", updatedAt: c.updatedAt }, user, { id: c._id });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.body.data.action, "call");
    assert.equal(patched.body.data.aiAgent, true);
    assert.equal((await call(ctrl.updateSaved, { action: "message", updatedAt: patched.body.data.updatedAt }, user, { id: c._id })).statusCode, 400);

    const legacy = await WaRule.collection.insertOne({
      name: "Legacy", source: { type: "all", id: "" }, filters: [], template: "Hi",
      minDelay: 30, maxDelay: 60, company_id: companyId, deletedAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    });
    const legacyRow = (await call(ctrl.listSaved)).body.data.find((r) => r._id === String(legacy.insertedId));
    assert.equal(legacyRow.action, "message");
    assert.equal(legacyRow.aiAgent, false);
  });

  it("validates action, template and call settings", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    assert.equal((await call(ctrl.createSaved, savedBody({ action: "sms" }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ action: 1 }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ template: "" }))).statusCode, 400, "message needs a template");
    assert.equal((await call(ctrl.createSaved, savedBody({ template: undefined }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ action: "call", template: "" }))).statusCode, 201);
    assert.equal((await call(ctrl.createSaved, savedBody({ action: "call", aiAgent: "yes" }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ action: "call", callScript: 5 }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ action: "call", callScript: "x".repeat(4001) }))).statusCode, 400);
    assert.equal((await call(ctrl.createSaved, savedBody({ action: "call", minDelay: 4 }))).statusCode, 400);
  });

  it("records call outcomes on the order and filters by them", async (t) => {
    if (!available) return t.skip("no local MongoDB");
    const callRule = (await call(ctrl.createSaved, savedBody({ name: "Calls", action: "call", template: "" }))).body.data;
    const msgRule = (await call(ctrl.createSaved, savedBody({ name: "Msgs" }))).body.data;
    const mk = (n) => ({
      _id: new mongoose.Types.ObjectId(), company_id: companyId, integration_id: storeB,
      name: `Caller ${n}`, phone: `0311000000${n}`, order_no: `CALL-${n}`, tags: [], deletedAt: null,
    });
    const [o1, o2, o3] = [mk(1), mk(2), mk(3)];
    await Order.collection.insertMany([o1, o2, o3]);
    const foreign = { ...mk(4), company_id: otherCompanyId };
    await Order.collection.insertOne(foreign);

    const ok = await call(ctrl.callResult, {
      orderId: String(o1._id), phone: "923110000001", outcome: "answered", durationSec: 42, note: "Confirmed",
    }, user, { id: callRule._id });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.data.outcome, "answered");
    const r2 = await call(ctrl.callResult, { orderId: String(o2._id), phone: "923110000002", outcome: "no_answer" }, user, { id: callRule._id });
    assert.equal(r2.statusCode, 200);

    const stored = await Order.findById(o1._id).lean();
    assert.equal(stored.last_call_outcome, "answered");
    assert.ok(stored.last_call_at instanceof Date);
    assert.equal(stored.call_history.length, 1);
    assert.equal(stored.call_history[0].durationSec, 42);
    assert.equal(stored.call_history[0].note, "Confirmed");
    assert.equal(String(stored.call_history[0].rule_id), callRule._id);
    assert.equal(String(stored.call_history[0].by), String(user._id));

    const bad = (body, id = callRule._id, as = user) => call(ctrl.callResult, body, as, { id }).then((r) => r.statusCode);
    assert.equal(await bad({ orderId: String(o3._id), outcome: "maybe" }), 400);
    assert.equal(await bad({ outcome: "busy" }), 400);
    assert.equal(await bad({ orderId: String(o3._id), outcome: "busy", durationSec: -1 }), 400);
    assert.equal(await bad({ orderId: String(o3._id), outcome: "busy" }, msgRule._id), 400, "message rule");
    assert.equal(await bad({ orderId: String(o3._id), outcome: "busy" }, String(new mongoose.Types.ObjectId())), 404);
    assert.equal(await bad({ orderId: String(foreign._id), outcome: "busy" }), 404, "other company's order");
    assert.equal(await bad({ orderId: String(o3._id), outcome: "busy" }, callRule._id, { _id: user._id }), 401);

    const count = async (op) => (await call(ctrl.preview, {
      source: { type: "store", id: String(storeB) },
      filters: [{ field: "last_call_outcome", op, value: "answered" }],
      previewLimit: 0,
    })).body.data;
    const notAnswered = await count("is_not");
    const baseline = (await call(ctrl.preview, { source: { type: "store", id: String(storeB) }, previewLimit: 0 })).body.data.orderCount;
    assert.equal(notAnswered.orderCount, baseline - 1, "everyone except the answered order, including never-called");
    assert.equal(notAnswered.steps[1].label, "Last call was not answered");
    assert.equal((await count("eq")).orderCount, 1);
  });
});
