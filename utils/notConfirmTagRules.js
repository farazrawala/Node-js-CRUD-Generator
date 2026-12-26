/**
 * Not Confirm list rules. Order-number ranges saved on
 * company.notconfirm_tag_conditions limit which unconfirmed orders appear.
 * action "add" = Include, anything else = Do not include.
 */

function orderNumberFromOrderNo(orderNo) {
  const match = String(orderNo || "").match(/(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

function parseOrderNumberRange(value) {
  const match = String(value || "").match(/(\d+)\D+(\d+)/);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2]);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return { low: Math.min(from, to), high: Math.max(from, to) };
}

function orderInNumberRange(orderNo, value) {
  const range = parseOrderNumberRange(value);
  const number = orderNumberFromOrderNo(orderNo);
  if (!range || !Number.isFinite(number)) return false;
  return number >= range.low && number <= range.high;
}

function orderMatchesNotConfirmRanges(orderNo, rules) {
  const rangeRules = (Array.isArray(rules) ? rules : []).filter(
    (rule) => rule?.field === "order_number_range",
  );
  const includeRanges = rangeRules.filter((rule) => rule?.action === "add");
  const excludeRanges = rangeRules.filter((rule) => rule?.action !== "add");
  if (excludeRanges.some((rule) => orderInNumberRange(orderNo, rule.value))) {
    return false;
  }
  if (
    includeRanges.length &&
    !includeRanges.some((rule) => orderInNumberRange(orderNo, rule.value))
  ) {
    return false;
  }
  return true;
}

function trailingOrderNumberExpr() {
  return {
    $convert: {
      input: {
        $let: {
          vars: {
            found: {
              $regexFind: {
                input: { $toString: { $ifNull: ["$order_no", ""] } },
                regex: "(\\d+)\\s*$",
              },
            },
          },
          in: {
            $cond: [
              { $ne: ["$$found", null] },
              { $arrayElemAt: ["$$found.captures", 0] },
              null,
            ],
          },
        },
      },
      to: "int",
      onError: null,
      onNull: null,
    },
  };
}

function orderNumberInRangeClause(range) {
  const number = trailingOrderNumberExpr();
  return {
    $expr: {
      $and: [
        { $ne: [number, null] },
        { $gte: [number, range.low] },
        { $lte: [number, range.high] },
      ],
    },
  };
}

function buildNotConfirmRangeClauses(rules) {
  const rangeRules = (Array.isArray(rules) ? rules : []).filter(
    (rule) => rule?.field === "order_number_range",
  );
  const includeRanges = rangeRules
    .filter((rule) => rule?.action === "add")
    .map((rule) => parseOrderNumberRange(rule.value))
    .filter(Boolean);
  const excludeRanges = rangeRules
    .filter((rule) => rule?.action !== "add")
    .map((rule) => parseOrderNumberRange(rule.value))
    .filter(Boolean);

  const clauses = [];
  if (includeRanges.length) {
    clauses.push({
      $or: includeRanges.map((range) => orderNumberInRangeClause(range)),
    });
  }
  for (const range of excludeRanges) {
    clauses.push({ $nor: [orderNumberInRangeClause(range)] });
  }
  return clauses;
}

/* ── Condition rows (everything except order-number ranges) as Mongo queries ──
 * Mirrors criticalConditionReason / evaluateCriticalRuleExpression in
 * controllers/order.js so the list shows what "Run rules" would have tagged. */

const MATCH_NOTHING = { _id: { $exists: false } };

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ruleTokens(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Regex that matches a status whose slug (spaces/hyphens → _) equals `value`'s slug. */
function slugEqualsRegex(value) {
  const parts = String(value || "")
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map(escapeRegex);
  if (!parts.length) return null;
  return new RegExp(`^\\s*${parts.join("[\\s_-]+")}\\s*$`, "i");
}

const HAS_TRACKING = {
  $or: [
    { courier_tracking_number: { $regex: /\S/ } },
    { tracking_number: { $regex: /\S/ } },
  ],
};

function conditionQuery(rule) {
  const tokens = ruleTokens(rule?.value);
  switch (rule?.field) {
    case "has_tag":
      return tokens.length
        ? { tags: { $in: tokens.map((t) => new RegExp(`^\\s*${escapeRegex(t)}\\s*$`, "i")) } }
        : MATCH_NOTHING;
    case "courier_status": {
      const re = slugEqualsRegex(rule?.value);
      return re
        ? { $or: [{ order_status: re }, { tracking_status: re }, { exact_courier_status: re }] }
        : MATCH_NOTHING;
    }
    case "tracking_status_contains":
      return tokens.length
        ? { $or: tokens.map((t) => ({ tracking_status: new RegExp(escapeRegex(t), "i") })) }
        : MATCH_NOTHING;
    case "exact_courier_status_is": {
      const res = tokens.map(slugEqualsRegex).filter(Boolean);
      return res.length ? { exact_courier_status: { $in: res } } : MATCH_NOTHING;
    }
    case "exact_courier_status_contains":
      return tokens.length
        ? { $or: tokens.map((t) => ({ exact_courier_status: new RegExp(escapeRegex(t), "i") })) }
        : MATCH_NOTHING;
    case "has_tracking_number":
      return HAS_TRACKING;
    case "missing_tracking_number":
      return { $nor: [HAS_TRACKING] };
    default:
      return MATCH_NOTHING;
  }
}

function usesJoins(rules) {
  return rules.some(
    (rule) => rule?.join === "and" || rule?.join === "or" || rule?.groupStart || rule?.groupEnd,
  );
}

/** AND binds tighter than OR; groupStart/groupEnd act as parentheses. */
function expressionQuery(rules) {
  if (!rules.length) return null;
  if (!usesJoins(rules)) {
    return rules.length === 1 ? conditionQuery(rules[0]) : { $or: rules.map(conditionQuery) };
  }
  const tokens = [];
  rules.forEach((rule, index) => {
    if (index > 0) tokens.push(rule?.join === "and" ? "AND" : "OR");
    if (rule?.groupStart) tokens.push("(");
    tokens.push({ q: conditionQuery(rule) });
    if (rule?.groupEnd) tokens.push(")");
  });
  let cursor = 0;
  const combine = (op, list) => (list.length === 1 ? list[0] : { [op]: list });
  const parsePrimary = () => {
    if (tokens[cursor] === "(") {
      cursor += 1;
      const inner = parseOr();
      if (tokens[cursor] === ")") cursor += 1;
      return inner;
    }
    const tok = tokens[cursor++];
    return tok && tok.q ? tok.q : MATCH_NOTHING;
  };
  const parseAnd = () => {
    const parts = [parsePrimary()];
    while (tokens[cursor] === "AND") {
      cursor += 1;
      parts.push(parsePrimary());
    }
    return combine("$and", parts);
  };
  function parseOr() {
    const parts = [parseAnd()];
    while (tokens[cursor] === "OR") {
      cursor += 1;
      parts.push(parseAnd());
    }
    return combine("$or", parts);
  }
  return parseOr();
}

/**
 * Condition rows for the Not Confirm list.
 * "Add tag" rows mark an order as confirmed → hidden.
 * "Remove tag" rows mark an order as not confirmed → shown even with a confirmed tag.
 */
function buildNotConfirmConditionQueries(rules) {
  const conditionRules = (Array.isArray(rules) ? rules : []).filter(
    (rule) => rule && rule.field && rule.field !== "order_number_range",
  );
  return {
    addQuery: expressionQuery(conditionRules.filter((r) => r.action !== "remove")),
    removeQuery: expressionQuery(conditionRules.filter((r) => r.action === "remove")),
  };
}

module.exports = {
  buildNotConfirmConditionQueries,
  orderNumberFromOrderNo,
  parseOrderNumberRange,
  orderInNumberRange,
  orderMatchesNotConfirmRanges,
  buildNotConfirmRangeClauses,
};
