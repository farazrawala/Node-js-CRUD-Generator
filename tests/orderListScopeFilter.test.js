/**
 * OMS store / type / website filters on the order list.
 * Unit checks always run. The list endpoint check uses a throwaway local MongoDB
 * database and is skipped when no MongoDB answers.
 */
const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

process.env.REDIS_ENABLED = "false";

const {
  buildOrderListScopeFilter,
  getOnlineOrders,
} = require("../controllers/order");

const MONGO = process.env.ORDER_LIST_SCOPE_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `order_list_scope_it_${Date.now()}`;

let available = false;
let Order;
const companyId = new mongoose.Types.ObjectId();
const darazStoreId = new mongoose.Types.ObjectId();
const shopifyStoreId = new mongoose.Types.ObjectId();
const agent = {
  _id: new mongoose.Types.ObjectId(),
  name: "Sara",
  company_id: companyId,
};

async function call(fn, { query, as = agent } = {}) {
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
      body: {},
      params: {},
      query: query || {},
      user: as,
      headers: {},
      method: "GET",
      originalUrl: "/test",
      get: () => undefined,
    },
    res,
  );
  return res;
}

describe("buildOrderListScopeFilter", () => {
  it("keeps only the selected store", () => {
    const { filter, error } = buildOrderListScopeFilter({
      integration_id: String(darazStoreId),
    });
    assert.equal(error, null);
    assert.equal(String(filter.integration_id), String(darazStoreId));
  });

  it("rejects a store id that is not an ObjectId", () => {
    const { error } = buildOrderListScopeFilter({ integration_id: "Moeez Eshop" });
    assert.equal(error.status, 400);
    assert.equal(error.body.error, "Invalid integration_id");
  });

  it("applies order type and website status", () => {
    const { filter, error } = buildOrderListScopeFilter({
      order_type: "Website",
      order_website_status: "Pending",
    });
    assert.equal(error, null);
    assert.equal(filter.order_type, "website");
    assert.equal(filter.order_website_status.test("pending"), true);
    assert.equal(filter.order_website_status.test("shipped"), false);
  });
});

describe("getOnlineOrders store filter", () => {
  before(async () => {
    try {
      await mongoose.connect(`${MONGO}/${DB_NAME}`, { serverSelectionTimeoutMS: 1500 });
      available = true;
    } catch {
      available = false;
      return;
    }
    require("../models/user");
    require("../models/integration");
    Order = require("../models/order");
    await Order.create([
      {
        company_id: companyId,
        order_no: "ORD-1462",
        order_type: "online",
        order_status: "pending",
        integration_id: shopifyStoreId,
        integration_order_id: "2382",
        status: "active",
        deletedAt: null,
      },
      {
        company_id: companyId,
        order_no: "ORD-1400",
        order_type: "online",
        order_status: "pending",
        integration_id: darazStoreId,
        integration_order_id: "253521602704854",
        status: "active",
        deletedAt: null,
      },
    ]);
  });

  after(async () => {
    if (!available) return;
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  it("returns only orders for the selected store", async (t) => {
    if (!available) return t.skip("no local MongoDB");

    const unfiltered = await call(getOnlineOrders, {
      query: { limit: "10", skip: "0", skipLineItems: "1" },
    });
    assert.equal(unfiltered.code, 200);
    assert.equal(unfiltered.body.pagination.total, 2);

    const filtered = await call(getOnlineOrders, {
      query: {
        limit: "10",
        skip: "0",
        skipLineItems: "1",
        integration_id: String(darazStoreId),
      },
    });
    assert.equal(filtered.code, 200);
    assert.equal(filtered.body.pagination.total, 1);
    assert.equal(filtered.body.data.length, 1);
    assert.equal(filtered.body.data[0].order_no, "ORD-1400");
    assert.equal(filtered.body.data[0].integration_order_id, "253521602704854");
  });
});
