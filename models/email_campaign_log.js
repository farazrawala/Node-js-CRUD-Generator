const mongoose = require("mongoose");

/** One row per campaign recipient: sent | failed | skipped. */
const modelSchema = new mongoose.Schema(
  {
    campaign_id: { type: mongoose.Schema.Types.ObjectId, ref: "email_campaign", required: true },
    order_id: { type: mongoose.Schema.Types.ObjectId, ref: "order", default: null },
    email: { type: String, default: "", trim: true, lowercase: true },
    /** Delivery result, not the active/inactive flag other models use. */
    status: { type: String, enum: ["sent", "failed", "skipped"], required: true },
    error: { type: String, default: "" },
    message_id: { type: String, default: "" },
    sent_at: { type: Date, default: null },

    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "email_campaign_log" },
);

modelSchema.index({ company_id: 1, campaign_id: 1, createdAt: -1 });
modelSchema.index({ campaign_id: 1, email: 1 });

module.exports = mongoose.models.email_campaign_log || mongoose.model("email_campaign_log", modelSchema);
