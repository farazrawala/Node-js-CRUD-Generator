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

module.exports = {
  orderNumberFromOrderNo,
  parseOrderNumberRange,
  orderInNumberRange,
  orderMatchesNotConfirmRanges,
  buildNotConfirmRangeClauses,
};
