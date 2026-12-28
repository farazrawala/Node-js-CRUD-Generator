const mongoose = require("mongoose");

/**
 * Email Marketing campaign. subject/html/text are a snapshot (copied from the
 * template when saved), so editing the template never changes a campaign.
 *
 * `status` is the campaign lifecycle (draft … cancelled), as the API returns it,
 * not the active/inactive flag other models use; deletion is `deletedAt`.
 */
const CAMPAIGN_STATUSES = ["draft", "scheduled", "sending", "paused", "done", "failed", "cancelled"];

const filterSchema = new mongoose.Schema(
  {
    field: { type: String, required: true, trim: true },
    op: { type: String, required: true, trim: true },
    value: { type: mongoose.Schema.Types.Mixed },
    join: { type: String, enum: ["and", "or"], default: "and" },
  },
  { _id: false },
);

const ruleSchema = new mongoose.Schema(
  {
    source: {
      type: {
        type: String,
        enum: ["all", "store", "abandoned_checkout", "abandoned_checkout_store"],
        default: "all",
      },
      id: { type: String, default: "" },
    },
    filters: { type: [filterSchema], default: [] },
    date_from: { type: String, default: "" },
    date_to: { type: String, default: "" },
    dedupeByEmail: { type: Boolean, default: true },
  },
  { _id: false },
);

const modelSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80, field_name: "Name" },
    smtp_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_smtp", required: true, field_name: "SMTP" },
    template_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_template", default: null, field_name: "Template" },
    subject: { type: String, required: true, trim: true, maxlength: 180 },
    html: { type: String, required: true, maxlength: 200000 },
    text: { type: String, default: "", maxlength: 200000 },
    rule: { type: ruleSchema, default: () => ({}) },
    status: { type: String, enum: CAMPAIGN_STATUSES, default: "draft", field_name: "Status" },
    scheduled_at: { type: Date, default: null },
    lastCount: { type: Number, default: 0 },
    stats: {
      total: { type: Number, default: 0 },
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
    },
    started_at: { type: Date, default: null },
    finished_at: { type: Date, default: null },
    /** Bumped while a sender works on it; a stale one is resumed after a restart. */
    heartbeat_at: { type: Date, default: null },
    last_error: { type: String, default: "" },

    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true, field_name: "Company" },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Created By" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Updated By" },
    deletedAt: { type: Date, default: null, field_name: "Deleted At" },
  },
  { timestamps: true, collection: "email_campaign", minimize: false },
);

modelSchema.index({ company_id: 1, deletedAt: 1, updatedAt: -1 });
modelSchema.index({ status: 1, scheduled_at: 1 });

const MODEL = mongoose.models.email_campaign || mongoose.model("email_campaign", modelSchema);
MODEL.CAMPAIGN_STATUSES = CAMPAIGN_STATUSES;
module.exports = MODEL;
