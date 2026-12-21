const test = require("node:test");
const assert = require("node:assert/strict");
const {
  pairPosLinesToRemoteLines,
} = require("../utils/shopifyOrderLineRematch");

test("pairs a single existing POS line to the only Shopify line", () => {
  const pairs = pairPosLinesToRemoteLines(
    [
      {
        _id: "pos-1",
        name: "Little Diva Hooded Long Coat - Black [11-12 years]",
        qty: 1,
        price: 1999,
      },
    ],
    [
      {
        name: "Little Diva Hooded Long Coat - Purple - 11-12 years",
        qty: 1,
        price: 1999,
      },
    ],
  );

  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].pos._id, "pos-1");
  assert.equal(
    pairs[0].remote.name,
    "Little Diva Hooded Long Coat - Purple - 11-12 years",
  );
});

test("pairs existing POS lines by stored Shopify line name", () => {
  const pairs = pairPosLinesToRemoteLines(
    [
      {
        _id: "pos-black",
        name: "Little Diva Hooded Long Coat - Black - 11-12 years",
        qty: 1,
        price: 1999,
      },
      {
        _id: "pos-purple",
        name: "Little Diva Hooded Long Coat - Purple - 11-12 years",
        qty: 1,
        price: 1999,
      },
    ],
    [
      {
        name: "Little Diva Hooded Long Coat - Purple - 11-12 years",
        qty: 1,
        price: 1999,
      },
      {
        name: "Little Diva Hooded Long Coat - Black - 11-12 years",
        qty: 1,
        price: 1999,
      },
    ],
  );

  assert.equal(pairs.length, 2);
  assert.equal(
    pairs.find((pair) => pair.pos._id === "pos-purple").remote.name,
    "Little Diva Hooded Long Coat - Purple - 11-12 years",
  );
});
