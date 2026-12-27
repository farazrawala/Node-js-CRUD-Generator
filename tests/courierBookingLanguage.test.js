const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  hasInappropriateCourierLanguage,
  assertCourierBookingLanguage,
} = require("../src/utils/courierBookingLanguage");

describe("courierBookingLanguage", () => {
  it("allows English city names", () => {
    assert.equal(hasInappropriateCourierLanguage("Lahore"), false);
  });

  it("rejects Urdu city text", () => {
    assert.equal(hasInappropriateCourierLanguage("لاہور"), true);
  });

  it("throws when the city language is not English", () => {
    assert.throws(
      () =>
        assertCourierBookingLanguage({
          order_no: "ORD-1294",
          address: "House 12",
          city: "لاہور",
        }),
      /city language is not appropriate/,
    );
  });

  it("allows Urdu in the street address when the city is English", () => {
    assert.doesNotThrow(() =>
      assertCourierBookingLanguage({
        address: "اردو",
        city: "Lahore",
      }),
    );
  });
});
