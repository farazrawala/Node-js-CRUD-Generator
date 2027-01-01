const mongoose = require("mongoose");

const TYPES = [
  "earn",
  "welcome",
  "reverse",
  "unlock",
  "claim",
  "adjust",
  "print",
  "scan",
  "fraud",
];

const modelSchema = new mongoose.Schema(
  {
    company_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "company",
      required: true,
    },
    card_id: { type: mongoose.Schema.Types.ObjectId, ref: "stamp_card", default: null },
    token_id: { type: mongoose.Schema.Types.ObjectId, ref: "stamp_token", default: null },
    order_id: { type: mongoose.Schema.Types.ObjectId, ref: "order", default: null },
    order_no: { type: String, default: "", trim: true },
    phoneDigits: { type: String, default: "", trim: true },
    programId: { type: String, default: "", trim: true },
    type: { type: String, enum: TYPES, required: true },
    stamps: { type: Number, default: 0 },
    note: { type: String, default: "", trim: true },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null },
  },
  { timestamps: true, collection: "stamp_event" },
);

modelSchema.index({ company_id: 1, createdAt: -1 });
modelSchema.index({ company_id: 1, card_id: 1, createdAt: -1 });
modelSchema.statics.TYPES = TYPES;

module.exports =
  mongoose.models.stamp_event || mongoose.model("stamp_event", modelSchema);
