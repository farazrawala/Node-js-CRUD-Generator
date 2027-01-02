function parseJsonArrayField(body, field, message, { allowSingleValue = false } = {}) {
  if (typeof body[field] !== "string") return;

  const raw = body[field].trim();
  if (!raw) {
    body[field] = [];
    return;
  }

  if (!raw.startsWith("[")) {
    if (!allowSingleValue) {
      const error = new Error(message);
      error.statusCode = 400;
      throw error;
    }
    body[field] = [raw];
    return;
  }

  try {
    body[field] = JSON.parse(raw);
  } catch {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  }

  if (!Array.isArray(body[field])) {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  }
}

function normalizeDealProductsInBody(body) {
  if (!body || typeof body !== "object") return;

  parseJsonArrayField(
    body,
    "deal_products",
    "deal_products must be a valid JSON array.",
  );
  parseJsonArrayField(
    body,
    "deal_product_ids",
    "deal_product_ids must be a valid JSON array.",
    { allowSingleValue: true },
  );
}

module.exports = { normalizeDealProductsInBody };
