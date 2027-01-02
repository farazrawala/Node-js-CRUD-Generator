const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const {
  darazOrderLineReferenceId,
  resolveMissingDarazOrderLineProduct,
} = require("../controllers/darazProcess");
const {
  resolvePosProductForRemoteLine,
} = require("../utils/processHelpers");

process.env.REDIS_ENABLED = "false";

const MONGO = process.env.DARAZ_ORDER_TEST_MONGO || "mongodb://127.0.0.1:27017";
const DB_NAME = `daraz_order_unlinked_it_${Date.now()}`;

let available = false;
let Product;
let SyncProduct;
let Integration;

before(async () => {
  try {
    await mongoose.connect(`${MONGO}/${DB_NAME}`, {
      serverSelectionTimeoutMS: 1500,
    });
    available = true;
  } catch {
    available = false;
    return;
  }
  Product = require("../models/product");
  SyncProduct = require("../models/sync_product");
  Integration = require("../models/integration");
});

after(async () => {
  if (!available) return;
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

test("Daraz order line matching does not fall back to SKU", () => {
  const helpers = fs.readFileSync(
    path.join(__dirname, "../utils/processHelpers.js"),
    "utf8",
  );
  assert.match(
    helpers,
    /if \(sku && storeKey !== "shopify" && storeKey !== "daraz"\)/,
  );
});

test("Daraz order import creates a POS product when the line is not linked", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../controllers/darazProcess.js"),
    "utf8",
  );
  assert.match(source, /resolveMissingDarazOrderLineProduct/);
  assert.match(source, /rematchExistingDarazOrderLines/);
  assert.match(source, /ORDER_IMPORT_PRODUCT_STATUS = "inactive"/);
  assert.doesNotMatch(
    source,
    /createDarazOrderImportProduct[\s\S]{0,400}findExistingProductBySku/,
  );
});

test("Daraz order line reference uses item id and sku id", () => {
  assert.equal(
    darazOrderLineReferenceId({ product_id: "111", sku_id: "222" }),
    "111:222",
  );
  assert.equal(darazOrderLineReferenceId({ product_id: "111" }), "111");
  assert.equal(darazOrderLineReferenceId({ sku_id: "222" }), "222");
});

test("unlinked Daraz line creates a new product instead of matching SKU", async (t) => {
  if (!available) {
    t.skip("MongoDB is not available");
    return;
  }

  const companyId = new mongoose.Types.ObjectId();
  const createdBy = new mongoose.Types.ObjectId();
  const integration = await Integration.create({
    store_type: "daraz",
    name: "Daraz test",
    url: "https://api.daraz.pk/rest",
    key: "test-key",
    secret: "test-secret",
    description: "Daraz order import test",
    company_id: companyId,
    created_by: createdBy,
    status: "active",
  });
  const integrationId = integration._id;
  const skuTwin = await Product.create({
    product_name: "Kids Winter Hoodie Set | Just do it Printed",
    product_price: 1999,
    sku: "10716755",
    product_code: "10716755",
    unit: "Piece",
    company_id: companyId,
    status: "active",
    created_by: createdBy,
  });

  const line = {
    product_id: "90001",
    sku_id: "90002",
    sku: "10716755",
    name: "2Pcs Bodycon & Gown - Maroon",
    quantity: 1,
    price: 3864,
  };
  const ctx = {
    companyId,
    process: {
      integration_id: integrationId,
      created_by: createdBy,
    },
    stats: {},
  };

  const matched = await resolvePosProductForRemoteLine({
    integrationId,
    companyId,
    remoteProductId: line.product_id,
    remoteVariantId: line.sku_id,
    sku: line.sku,
    name: line.name,
    store: "daraz",
  });
  assert.equal(matched, null);

  const created = await resolveMissingDarazOrderLineProduct(line, matched, ctx);
  assert.ok(created?._id);
  assert.notEqual(String(created._id), String(skuTwin._id));
  assert.equal(created.product_name, "2Pcs Bodycon & Gown - Maroon");
  assert.equal(created.status, "inactive");

  const mapping = await SyncProduct.findOne({
    product_id: created._id,
    integration_id: integrationId,
    deletedAt: null,
  }).lean();
  assert.equal(mapping?.refference_id, "90001:90002");
});

