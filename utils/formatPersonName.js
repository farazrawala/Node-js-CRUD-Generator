/**
 * Format a person name for outbound messages.
 * "MUDDASSIR ASHRAFI" → "Muddassir Ashrafi"
 * "khawaja ikhlaq" → "Khawaja Ikhlaq"
 */
function toCamelCaseName(value) {
  return String(value || "")
    .trim()
    .split(/(\s+)/)
    .map((part) => {
      if (!part || /^\s+$/.test(part)) return part;
      return part
        .split("-")
        .map((word) => {
          if (!word) return word;
          return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
        })
        .join("-");
    })
    .join("");
}

module.exports = {
  toCamelCaseName,
};
