/**
 * Saving `confirmed_by_call` means the address was checked on the call,
 * so drop `incomplete_address` when both would otherwise be stored.
 */
function dropIncompleteAddressWhenConfirmedByCall(tags) {
  const list = Array.isArray(tags)
    ? [...new Set(tags.map((tag) => String(tag ?? "").trim()).filter(Boolean))]
    : [];
  if (!list.includes("confirmed_by_call")) return list;
  return list.filter((tag) => tag !== "incomplete_address");
}

const TRACKING_CONFIRMATION_TAGS = [
  "confirmed_by_call",
  "confirmed_by_whatsapp",
  "confirmed_by_whatsapp_ai",
];

/**
 * Once courier tracking_history has at least 2 rows, confirmation tags
 * are no longer needed on the order.
 */
function confirmationTagsToRemoveForTrackingHistory(history) {
  if (!Array.isArray(history) || history.length < 2) return [];
  return [...TRACKING_CONFIRMATION_TAGS];
}

module.exports = {
  dropIncompleteAddressWhenConfirmedByCall,
  confirmationTagsToRemoveForTrackingHistory,
};
