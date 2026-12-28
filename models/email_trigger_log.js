const mongoose = require("mongoose");

/**
 * One row per trigger attempt. `once: true` rows hold the once-per-order lock
 * (unique trigger + order / checkout); a skipped row releases it (once: false).
 * `claimed_at` lets one process at a time send a queued row.
 */
const STATUSES = ["queued", "sent", "failed", "skipped"];
const SKIP_REASONS = ["no_email", "already_sent", "condition_false", "smtp_missing", "recovered", "disabled", "not_found", "template_missing"];

const modelSchema = new mongoose.Schema(
  {
    trigger_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_trigger", required: true },
    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true },
    event: { type: String, required: true },
    order_id: { type: mongoose.Schema.Types.ObjectId, ref: "order" },
    abandoned_checkout_id: { type: mongoose.Schema.Types.ObjectId, ref: "abandoned_checkout" },
    email: { type: String, default: "" },
    status: { type: String, enum: STATUSES, default: "queued" },
    skip_reason: { type: String, enum: [...SKIP_REASONS, ""], default: "" },
    error: { type: String, default: "" },
    message_id: { type: String, default: "" },
    once: { type: Boolean, default: false },
    scheduled_for: { type: Date, default: null },
    claimed_at: { type: Date, default: null },
    sent_at: { type: Date, default: null },
  },
  { timestamps: true, collection: "email_trigger_log" },
);

modelSchema.index(
  { trigger_id: 1, order_id: 1 },
  { unique: true, partialFilterExpression: { once: true, order_id: { $exists: true } } },
);
modelSchema.index(
  { trigger_id: 1, abandoned_checkout_id: 1 },
  { unique: true, partialFilterExpression: { once: true, abandoned_checkout_id: { $exists: true } } },
);
modelSchema.index({ status: 1, scheduled_for: 1 });
modelSchema.index({ company_id: 1, trigger_id: 1, createdAt: -1 });

const MODEL = mongoose.models.email_trigger_log || mongoose.model("email_trigger_log", modelSchema);
MODEL.STATUSES = STATUSES;
MODEL.SKIP_REASONS = SKIP_REASONS;
module.exports = MODEL;
