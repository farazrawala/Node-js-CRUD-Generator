const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const {
  dropIncompleteAddressWhenConfirmedByCall,
} = require("../utils/orderTags");

process.env.REDIS_ENABLED = "false";

const MONGO = process.env.ORDER_TAGS_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `order_tags_it_${Date.now()}`;

let available = false;
let Order;
let orderUpdateTags;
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
  ({ order_update_tags: orderUpdateTags } = require("../controllers/order"));
});

after(async () => {
  if (!available) return;
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

describe("ORDER_TAG_VALUES", () => {
  it("allows not_answering", () => {
    const OrderModel = require("../models/order");
    assert.ok(OrderModel.ORDER_TAG_VALUES.includes("not_answering"));
  });

  it("allows confirmed_by_whatsapp_ai", () => {
    const OrderModel = require("../models/order");
    assert.ok(OrderModel.ORDER_TAG_VALUES.includes("confirmed_by_whatsapp_ai"));
  });
});

describe("dropIncompleteAddressWhenConfirmedByCall", () => {
  it("removes incomplete_address when confirmed_by_call is present", () => {
    assert.deepEqual(
      dropIncompleteAddressWhenConfirmedByCall([
        "incomplete_address",
        "confirmed_by_call",
        "stock_awaiting",
      ]),
      ["confirmed_by_call", "stock_awaiting"],
    );
  });

  it("keeps incomplete_address when confirmed_by_call is not present", () => {
    assert.deepEqual(
      dropIncompleteAddressWhenConfirmedByCall([
        "incomplete_address",
        "stock_awaiting",
      ]),
      ["incomplete_address", "stock_awaiting"],
    );
  });

  it("leaves other confirmation tags unchanged", () => {
    assert.deepEqual(
      dropIncompleteAddressWhenConfirmedByCall([
        "incomplete_address",
        "confirmed_by_whatsapp",
      ]),
      ["incomplete_address", "confirmed_by_whatsapp"],
    );
  });
});

describe("order_update_tags", () => {
  it("drops incomplete_address when confirmed_by_call is saved", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const order = await Order.create({
      company_id: companyId,
      status: "active",
      tags: ["incomplete_address", "stock_awaiting"],
    });

    const result = await call(orderUpdateTags, {
      params: { id: String(order._id) },
      body: {
        tags: ["incomplete_address", "stock_awaiting", "confirmed_by_call"],
      },
    });

    assert.equal(result.code, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.data.tags, [
      "stock_awaiting",
      "confirmed_by_call",
    ]);

    const saved = await Order.findById(order._id).lean();
    assert.deepEqual(saved.tags, ["stock_awaiting", "confirmed_by_call"]);
  });

  it("saves the confirmed_by_whatsapp_ai tag", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const order = await Order.create({
      company_id: companyId,
      status: "active",
      tags: ["stock_awaiting"],
    });

    const result = await call(orderUpdateTags, {
      params: { id: String(order._id) },
      body: {
        tags: ["stock_awaiting", "confirmed_by_whatsapp_ai"],
      },
    });

    assert.equal(result.code, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.data.tags, [
      "stock_awaiting",
      "confirmed_by_whatsapp_ai",
    ]);

    const saved = await Order.findById(order._id).lean();
    assert.deepEqual(saved.tags, ["stock_awaiting", "confirmed_by_whatsapp_ai"]);
  });

  it("saves the not_answering tag", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const order = await Order.create({
      company_id: companyId,
      status: "active",
      tags: ["stock_awaiting"],
    });

    const result = await call(orderUpdateTags, {
      params: { id: String(order._id) },
      body: {
        tags: ["stock_awaiting", "not_answering"],
      },
    });

    assert.equal(result.code, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.data.tags, ["stock_awaiting", "not_answering"]);

    const saved = await Order.findById(order._id).lean();
    assert.deepEqual(saved.tags, ["stock_awaiting", "not_answering"]);
  });

  it("adds packed without changing POS or website status", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const order = await Order.create({
      company_id: companyId,
      status: "active",
      order_status: "packed",
      order_website_status: "packed",
      tags: ["confirmed_by_call"],
    });

    const result = await call(orderUpdateTags, {
      params: { id: String(order._id) },
      body: {
        tags: ["confirmed_by_call", "packed"],
      },
    });

    assert.equal(result.code, 200, JSON.stringify(result.body));
    const saved = await Order.findById(order._id).lean();
    assert.deepEqual(saved.tags, ["confirmed_by_call", "packed"]);
    assert.equal(saved.order_status, "packed");
    assert.equal(saved.order_website_status, "packed");
  });
});
