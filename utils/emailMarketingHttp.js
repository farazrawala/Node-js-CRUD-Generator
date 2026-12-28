/** Request helpers shared by the Email Marketing controllers. */
const mongoose = require("mongoose");
const { coalesceObjectId } = require("./modelHelper");
const { RuleError } = require("./emailMarketingRules");

/** company_id from the Bearer token only (never body/query). */
function companyIdOf(req) {
  const raw = req.user?.company_id;
  if (!raw) return null;
  const id = coalesceObjectId(raw?._id || raw);
  return id instanceof mongoose.Types.ObjectId ? id : null;
}

function userIdOf(req) {
  const id = coalesceObjectId(req.user?._id);
  return id instanceof mongoose.Types.ObjectId ? id : null;
}

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function handleError(res, err, label) {
  if (err instanceof RuleError) return fail(res, 400, err.message);
  if (err?.name === "ValidationError") return fail(res, 400, Object.values(err.errors || {})[0]?.message || err.message);
  if (err?.status && err.status < 600 && err.expose !== false && err.status !== 500) return fail(res, err.status, err.message);
  console.error(`[email-marketing] ${label} failed:`, err?.message || err);
  return fail(res, 500, "Something went wrong");
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Wraps a handler: 401 without a company, errors → envelope. */
function handler(label, fn) {
  return async (req, res) => {
    const companyId = companyIdOf(req);
    if (!companyId) return fail(res, 401, "Log in to the POS first");
    try {
      return await fn(req, res, { companyId, userId: userIdOf(req) });
    } catch (err) {
      return handleError(res, err, label);
    }
  };
}

module.exports = { clampInt, companyIdOf, fail, handleError, handler, userIdOf };
