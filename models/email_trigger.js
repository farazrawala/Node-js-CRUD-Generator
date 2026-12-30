const mongoose = require("mongoose");

/**
 * Email Marketing trigger: when `event` happens to an order / abandoned checkout
 * of this company and `conditions` match, send the saved subject/html/text
 * (snapshot of the template at save time) through `smtp_id`.
 * Conditions use the campaign filter language: [{ field, op, value, join }].
 * Sends and skips are logged in email_trigger_log (utils/emailTriggerEngine.js).
 */
const EVENTS = ["order_created", "order_updated", "order_status_changed", "tag_added", "abandoned_checkout_created"];

const conditionSchema = new mongoose.Schema(
  {
    field: { type: String, required: true },
    op: { type: String, required: true },
    value: { type: mongoose.Schema.Types.Mixed },
    join: { type: String, enum: ["and", "or"], default: "and" },
  },
  { _id: false },
);

const modelSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 80 },
    enabled: { type: Boolean, default: true },
    // testing: every email goes to test_email instead of the customer.
    mode: { type: String, enum: ["testing", "production"], default: "production" },
    test_email: { type: String, default: "johndavid78663@gmail.com", trim: true, lowercase: true },
    event: { type: String, enum: EVENTS, required: true },
    smtp_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_smtp", required: true },
    template_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_template", required: true },
    subject: { type: String, default: "" },
    html: { type: String, default: "" },
    text: { type: String, default: "" },
    store_id: { type: mongoose.Schema.Types.ObjectId, ref: "integration", default: null },
    conditions: { type: [conditionSchema], default: [] },
    delay_minutes: { type: Number, default: 0, min: 0, max: 10080 },
    once_per_order: { type: Boolean, default: true },
    last_fired_at: { type: Date, default: null },
    stats: {
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
    },
    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "email_trigger" },
);

modelSchema.index({ company_id: 1, deletedAt: 1, enabled: 1, event: 1 });
modelSchema.index({ company_id: 1, deletedAt: 1, updatedAt: -1 });

const MODEL = mongoose.models.email_trigger || mongoose.model("email_trigger", modelSchema);
MODEL.EVENTS = EVENTS;
module.exports = MODEL;
