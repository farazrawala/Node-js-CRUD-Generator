const assert = require("node:assert/strict");
const test = require("node:test");

const { normalizeDealProductsInBody } = require("../utils/productDealFields");

test("normalizeDealProductsInBody parses multipart deal products", () => {
  const body = {
    deal_products: JSON.stringify([{ product_id: "product-1", attributes: [] }]),
  };

  normalizeDealProductsInBody(body);

  assert.deepEqual(body.deal_products, [
    { product_id: "product-1", attributes: [] },
  ]);
});

test("normalizeDealProductsInBody rejects invalid JSON and non-array data", () => {
  for (const value of ["not-json", JSON.stringify({ product_id: "product-1" })]) {
    assert.throws(
      () => normalizeDealProductsInBody({ deal_products: value }),
      { message: "deal_products must be a valid JSON array.", statusCode: 400 },
    );
  }
});

test("normalizeDealProductsInBody parses multipart deal product ids", () => {
  const emptyDeal = { deal_product_ids: "[]" };
  normalizeDealProductsInBody(emptyDeal);
  assert.deepEqual(emptyDeal.deal_product_ids, []);

  const selectedDeal = {
    deal_product_ids: JSON.stringify(["6b38d88f4e2b3464c09ffdca"]),
  };
  normalizeDealProductsInBody(selectedDeal);
  assert.deepEqual(selectedDeal.deal_product_ids, ["6b38d88f4e2b3464c09ffdca"]);
});

test("normalizeDealProductsInBody rejects invalid deal product id JSON", () => {
  assert.throws(
    () => normalizeDealProductsInBody({ deal_product_ids: "[not-json" }),
    { message: "deal_product_ids must be a valid JSON array.", statusCode: 400 },
  );
});
