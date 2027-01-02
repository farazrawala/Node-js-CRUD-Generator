const test = require("node:test");
const assert = require("node:assert/strict");
const {
  confirmationTagsToRemoveForTrackingHistory,
} = require("../utils/orderTags");

test("keeps confirmation tags when tracking_history has fewer than 2 rows", () => {
  assert.deepEqual(confirmationTagsToRemoveForTrackingHistory([]), []);
  assert.deepEqual(
    confirmationTagsToRemoveForTrackingHistory([{ status: "Booked" }]),
    [],
  );
  assert.deepEqual(confirmationTagsToRemoveForTrackingHistory(null), []);
});

test("removes confirmed_by_call and confirmed_by_whatsapp when tracking_history has 2 or more rows", () => {
  assert.deepEqual(
    confirmationTagsToRemoveForTrackingHistory([
      { status: "Booked" },
      { status: "Picked" },
    ]),
    ["confirmed_by_call", "confirmed_by_whatsapp", "confirmed_by_whatsapp_ai"],
  );
});
