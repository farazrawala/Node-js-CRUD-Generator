const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  orderMatchesNotConfirmRanges,
  buildNotConfirmRangeClauses,
} = require("../utils/notConfirmTagRules");
const {
  buildNotConfirmedByCallFilter,
} = require("../controllers/order");

describe("not confirm order-number rules", () => {
  it("drops orders inside a Do not include range", () => {
    const rules = [
      { action: "remove", field: "order_number_range", value: "0-1108" },
    ];
    assert.equal(orderMatchesNotConfirmRanges("1108", rules), false);
    assert.equal(orderMatchesNotConfirmRanges("#42", rules), false);
    assert.equal(orderMatchesNotConfirmRanges("1109", rules), true);
  });

  it("keeps only orders inside an Include range", () => {
    const rules = [
      { action: "add", field: "order_number_range", value: "21-35" },
    ];
    assert.equal(orderMatchesNotConfirmRanges("21", rules), true);
    assert.equal(orderMatchesNotConfirmRanges("36", rules), false);
  });

  it("builds Mongo clauses for saved range rules", () => {
    const clauses = buildNotConfirmRangeClauses([
      { action: "remove", field: "order_number_range", value: "0-1108" },
    ]);
    assert.equal(clauses.length, 1);
    assert.ok(Array.isArray(clauses[0].$nor));
  });
});

describe("not confirmed list filter", () => {
  it("excludes pending orders confirmed by call or WhatsApp", async () => {
    const filter = await buildNotConfirmedByCallFilter({
      not_confirmed_by_call: "1",
    });
    assert.deepEqual(filter.tags, {
      $nin: ["confirmed_by_call", "confirmed_by_whatsapp"],
    });
    assert.equal(String(filter.order_status), String(/^pending$/i));
  });

  it("does not apply when the query flag is off", async () => {
    assert.deepEqual(await buildNotConfirmedByCallFilter({}), {});
  });
});
