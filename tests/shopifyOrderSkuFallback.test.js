const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("Shopify order line matching does not fall back to SKU", () => {
  const helpers = fs.readFileSync(
    path.join(__dirname, "../utils/processHelpers.js"),
    "utf8",
  );
  assert.match(
    helpers,
    /if \(sku && storeKey !== "shopify" && storeKey !== "daraz"\)/,
  );
  assert.doesNotMatch(
    helpers,
    /if \(storeKey === "shopify"\) \{\s*const shopifySkuMatch/,
  );
});

test("Shopify order variation matching uses product and variant id, not SKU", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../controllers/shopifyProcess.js"),
    "utf8",
  );
  assert.match(
    source,
    /findPosProductBySyncReference\(\s*resolveIntegrationId\(process\),\s*companyId,\s*shopifyReferenceId,/,
  );
  assert.doesNotMatch(
    source,
    /remoteSku && \(await findExistingProductBySku\(remoteSku, companyId\)\)/,
  );
  assert.match(source, /if \(sku && !shopifyReferenceId\)/);
  assert.match(source, /rematchExistingShopifyOrderLines/);
});
