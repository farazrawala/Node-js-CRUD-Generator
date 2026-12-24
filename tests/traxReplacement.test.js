const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TraxCourier = require("../src/couriers/TraxCourier");

describe("Trax replacement errors", () => {
  it("returns 422 so Cloudflare does not hide Trax's message", () => {
    const courier = new TraxCourier({ token: "test-key", base_url: "https://sonic.pk" });
    const err = courier.providerError(
      { status: 400, data: { message: "Invalid orig tracking number" } },
      "Trax replacement booking failed",
    );
    assert.equal(err.httpStatus, 422);
    assert.equal(err.message, "Invalid orig tracking number");
  });

  it("keeps an upstream 502 message on 422", () => {
    const courier = new TraxCourier({ token: "test-key", base_url: "https://sonic.pk" });
    const err = courier.providerError(
      { status: 502, data: "Bad gateway" },
      "Trax replacement booking failed",
    );
    assert.equal(err.httpStatus, 422);
    assert.match(err.message, /Bad gateway/);
    assert.match(err.message, /Trax HTTP 502/);
  });
});
