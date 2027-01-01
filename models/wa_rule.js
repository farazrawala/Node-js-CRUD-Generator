const mongoose = require("mongoose");

/**
 * Saved WhatsApp Rules for the extension Rules tab.
 * Shared per company so every user sees the same list on any browser.
 * Matching/sending still use /api/chat/rules/preview and /recipients.
 */
const filterSchema = new mongoose.Schema(
  {
    field: { type: String, required: true, trim: true },
    op: { type: String, required: true, trim: true },
    value: { type: mongoose.Schema.Types.Mixed },
    join: { type: String, enum: ["and", "or"], default: "and" },
  },
  { _id: false },
);

const lastRunSchema = new mongoose.Schema(
  {
    status: { type: String, default: "" },
    sent: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    notOnWa: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    finishedAt: { type: Date, default: null },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null },
  },
  { _id: false },
);

const modelSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80, field_name: "Name" },
    source: {
      type: {
        type: String,
        enum: ["all", "store"],
        default: "all",
      },
      id: { type: String, default: "" },
    },
    filters: { type: [filterSchema], default: [] },
    dedupeByPhone: { type: Boolean, default: true },
    // "message" sends `template`; "call" places calls (callScript / aiAgent).
    // Documents saved before this field existed count as "message".
    action: { type: String, enum: ["message", "call"], default: "message" },
    template: { type: String, default: "", maxlength: 2000 },
    callScript: { type: String, default: "", maxlength: 4000 },
    aiAgent: { type: Boolean, default: false },
    minDelay: { type: Number, default: 30, min: 5, max: 3600 },
    maxDelay: { type: Number, default: 60, min: 5, max: 3600 },
    lastCount: { type: Number, default: 0 },
    lastRun: { type: lastRunSchema, default: null },

    company_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "company",
      required: true,
      field_name: "Company",
    },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Created By" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Updated By" },
    deletedAt: { type: Date, default: null, field_name: "Deleted At" },
  },
  { timestamps: true, collection: "wa_rule", minimize: false },
);

modelSchema.index({ company_id: 1, deletedAt: 1, updatedAt: -1 });

const MODEL = mongoose.model("wa_rule", modelSchema);

module.exports = MODEL;
