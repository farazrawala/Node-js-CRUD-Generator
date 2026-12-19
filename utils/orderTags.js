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

module.exports = {
  dropIncompleteAddressWhenConfirmedByCall,
};
