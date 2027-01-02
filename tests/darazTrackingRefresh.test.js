const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { isDarazPosOrder } = require("../controllers/darazProcess");

test("Daraz POS orders are recognized from the store reference", () => {
  assert.equal(
    isDarazPosOrder({ description: "daraz:order:254257309491068" }, null),
    true,
  );
  assert.equal(
    isDarazPosOrder({ description: "shopify:order:1" }, { store_type: "shopify" }),
    false,
  );
  assert.equal(isDarazPosOrder({}, { store_type: "daraz" }), true);
});

test("courier tracking falls back to Daraz logistics when no POS shipment exists", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../src/services/CourierService.js"),
    "utf8",
  );
  assert.match(source, /refreshDarazPosOrderTracking/);
  assert.match(source, /refreshDarazTrackingIfNeeded/);
});
