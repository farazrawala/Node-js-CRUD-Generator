const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const engine = require("../utils/stampEngine");

describe("stamp engine", () => {
  it("builds the remaining-order message", () => {
    assert.equal(engine.progressMessage(8, 10, "Free Shirt"), "2 more orders for Free Shirt");
    assert.equal(engine.progressMessage(9, 10, "Free Shirt"), "1 more order for Free Shirt");
    assert.equal(engine.progressMessage(10, 10, "Free Shirt"), "You unlocked Free Shirt");
  });

  it("matches phones on the last 10 digits", () => {
    assert.equal(engine.phonesMatch("03494555744", "+92 349 4555744"), true);
    assert.equal(engine.phonesMatch("03001111111", "03002222222"), false);
  });

  it("counts a delivered order and skips a cancelled one", () => {
    assert.equal(engine.orderQualifiesByStatus({ order_status: "delivered" }, "delivered"), true);
    assert.equal(engine.orderQualifiesByStatus({ order_status: "packed" }, "delivered"), false);
    assert.equal(engine.orderQualifiesByStatus({ order_status: "cancelled" }, "created"), false);
    assert.equal(engine.orderQualifiesByStatus({ order_status: "packed", packed_timestamp: new Date() }, "packed"), true);
  });

  it("filters Night Suit category orders", () => {
    const program = { categoryFilter: "Night Suit" };
    assert.equal(
      engine.orderMatchesProgram({}, [{ name: "Little Diva", categoryNames: ["Night Suit"] }], program),
      true,
    );
    assert.equal(
      engine.orderMatchesProgram({}, [{ name: "Socks", categoryNames: ["Accessories"] }], program),
      false,
    );
  });

  it("uses the program stamp target", () => {
    assert.equal(engine.targetForProgram({ stampsNeeded: 10 }), 10);
  });

  it("flags almost-there print copy", () => {
    assert.equal(engine.almostThereMessage(9, 10, "Free Shirt"), "Next order unlocks Free Shirt");
    assert.equal(engine.almostThereMessage(7, 10, "Free Shirt"), "");
  });
});
