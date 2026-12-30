const mongoose = require("mongoose");

/**
 * Copy of an email exactly as sent (filled subject/html/text), one per
 * campaign or trigger log row. MongoDB deletes each copy 90 days after it was
 * sent (TTL index on createdAt); the log rows themselves are kept.
 */
const RETENTION_DAYS = 90;

const modelSchema = new mongoose.Schema(
  {
    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true },
    kind: { type: String, enum: ["campaign", "trigger"], required: true },
    log_id: { type: mongoose.Schema.Types.ObjectId, required: true },
    campaign_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_campaign", default: null },
    trigger_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_trigger", default: null },
    to: { type: String, default: "" },
    from: { type: String, default: "" },
    subject: { type: String, default: "" },
    html: { type: String, default: "" },
    text: { type: String, default: "" },
  },
  { timestamps: true, collection: "email_sent_copy" },
);

modelSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_DAYS * 24 * 60 * 60 });
modelSchema.index({ company_id: 1, log_id: 1 });

const Model = mongoose.models.email_sent_copy || mongoose.model("email_sent_copy", modelSchema);
Model.RETENTION_DAYS = RETENTION_DAYS;

/** Saves a copy; never throws (a failed copy must not fail the send). */
Model.saveCopy = async function saveCopy(fields) {
  try {
    await Model.create(fields);
  } catch (err) {
    console.error("[email-marketing] sent copy not saved:", err?.message || err);
  }
};

module.exports = Model;
