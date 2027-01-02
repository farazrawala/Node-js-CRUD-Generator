const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveDarazTerminalPosStatus,
} = require("../controllers/darazProcess");

describe("Daraz POS status sync is limited to cancelled and delivered", () => {
  it("maps Daraz cancel spellings to cancelled", () => {
    assert.equal(
      resolveDarazTerminalPosStatus({ statuses: ["canceled"] }),
      "cancelled",
    );
    assert.equal(
      resolveDarazTerminalPosStatus({ status: "Cancelled" }),
      "cancelled",
    );
    assert.equal(
      resolveDarazTerminalPosStatus({
        logistics: { exact_courier_status: "Canceled" },
      }),
      "cancelled",
    );
  });

  it("maps Daraz delivered to delivered", () => {
    assert.equal(
      resolveDarazTerminalPosStatus({ statuses: ["delivered"] }),
      "delivered",
    );
    assert.equal(
      resolveDarazTerminalPosStatus({
        line_items: [{ status: "delivered" }, { status: "delivered" }],
      }),
      "delivered",
    );
  });

  it("leaves packed, shipped, pending, and other Daraz statuses unchanged", () => {
    for (const status of [
      "pending",
      "packed",
      "ready_to_ship",
      "shipped",
      "returned",
      "failed",
      "unpaid",
    ]) {
      assert.equal(
        resolveDarazTerminalPosStatus({ statuses: [status], status }),
        null,
        status,
      );
    }
  });

  it("uses all-item cancel when the order header is still open", () => {
    assert.equal(
      resolveDarazTerminalPosStatus({
        statuses: ["pending"],
        line_items: [{ status: "canceled" }, { status: "canceled" }],
      }),
      "cancelled",
    );
  });
});
