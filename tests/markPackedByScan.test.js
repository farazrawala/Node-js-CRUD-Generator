const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

process.env.REDIS_ENABLED = "false";

const MONGO = process.env.ORDER_PACKED_SCAN_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `order_packed_scan_it_${Date.now()}`;

let available = false;
let Order;
let orderMarkPackedByScan;
const companyId = new mongoose.Types.ObjectId();
const agent = {
  _id: new mongoose.Types.ObjectId(),
  name: "Sara",
  company_id: companyId,
};

async function call(fn, { body, params, as = agent } = {}) {
  const res = {
    code: 0,
    body: null,
    status(code) {
      this.code = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    set() {
      return this;
    },
    setHeader() {},
  };
  await fn(
    {
      body: body || {},
      params: params || {},
      query: {},
      user: as,
      headers: {},
      method: "TEST",
      originalUrl: "/test",
      get: () => undefined,
    },
    res,
  );
  return res;
}

before(async () => {
  try {
    await mongoose.connect(`${MONGO}/${DB_NAME}`, { serverSelectionTimeoutMS: 1500 });
    available = true;
  } catch {
    available = false;
    return;
  }
  Order = require("../models/order");
  ({ order_mark_packed_by_scan: orderMarkPackedByScan } = require("../controllers/order"));
});

after(async () => {
  if (!available) return;
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

describe("order_mark_packed_by_scan", () => {
  it("adds the packed tag and leaves POS and website status unchanged", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const order = await Order.create({
      company_id: companyId,
      status: "active",
      order_no: "PACK-1001",
      order_status: "packed",
      order_website_status: "packed",
      tags: ["confirmed_by_call"],
      courier_tracking_number: "KI7551992355",
    });

    const result = await call(orderMarkPackedByScan, {
      body: { code: "PACK-1001" },
    });

    assert.equal(result.code, 200, JSON.stringify(result.body));
    assert.equal(result.body.already_packed, false);
    assert.equal(result.body.data.order.order_status, "packed");
    assert.equal(result.body.data.order.order_website_status, "packed");
    assert.ok(result.body.data.order.tags.includes("packed"));

    const saved = await Order.findById(order._id).lean();
    assert.equal(saved.order_status, "packed");
    assert.equal(saved.order_website_status, "packed");
    assert.ok(saved.tags.includes("packed"));
    assert.ok(saved.packed_timestamp);
  });

  it("does not move a confirmed order to dispatched", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const order = await Order.create({
      company_id: companyId,
      status: "active",
      order_no: "PACK-1002",
      order_status: "confirmed",
      order_website_status: "confirmed",
      tags: [],
    });

    const result = await call(orderMarkPackedByScan, {
      body: { code: "PACK-1002" },
    });

    assert.equal(result.code, 200, JSON.stringify(result.body));
    const saved = await Order.findById(order._id).lean();
    assert.equal(saved.order_status, "confirmed");
    assert.equal(saved.order_website_status, "confirmed");
    assert.ok(saved.tags.includes("packed"));
  });
});
