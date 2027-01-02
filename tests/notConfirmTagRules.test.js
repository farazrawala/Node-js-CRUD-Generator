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
  it("excludes pending orders confirmed by call or WhatsApp, or tagged not answering", async () => {
    const filter = await buildNotConfirmedByCallFilter({
      not_confirmed_by_call: "1",
    });
    assert.deepEqual(filter.tags, {
      $nin: ["confirmed_by_call", "confirmed_by_whatsapp", "confirmed_by_whatsapp_ai", "not_answering"],
    });
    assert.equal(String(filter.order_status), String(/^pending$/i));
    assert.ok(
      (filter.$and || []).some(
        (clause) => clause?.tags?.$ne === "not_answering",
      ),
    );
  });

  it("does not apply when the query flag is off", async () => {
    assert.deepEqual(await buildNotConfirmedByCallFilter({}), {});
  });
});

const { buildNotConfirmConditionQueries } = require("../utils/notConfirmTagRules");

describe("not confirm condition rows", () => {
  it("hides orders matching an Add tag row (has tag Not Answering)", () => {
    const { addQuery, removeQuery } = buildNotConfirmConditionQueries([
      { action: "remove", field: "order_number_range", value: "0-1108" },
      { action: "add", field: "has_tag", value: "not_answering", join: "or" },
    ]);
    assert.equal(removeQuery, null);
    assert.ok(addQuery.tags.$in[0].test("Not_Answering"));
  });

  it("respects AND over OR and groups", () => {
    const { addQuery } = buildNotConfirmConditionQueries([
      { action: "add", field: "has_tag", value: "a" },
      { action: "add", field: "has_tag", value: "b", join: "and" },
      { action: "add", field: "has_tag", value: "c", join: "or" },
    ]);
    assert.ok(Array.isArray(addQuery.$or));
    assert.equal(addQuery.$or.length, 2);
    assert.ok(Array.isArray(addQuery.$or[0].$and));
  });
});
