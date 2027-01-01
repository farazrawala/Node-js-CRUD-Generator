const mongoose = require("mongoose");

const scanSchema = new mongoose.Schema(
  {
    deviceId: { type: String, default: "", trim: true },
    phoneDigits: { type: String, default: "", trim: true },
    ip: { type: String, default: "", trim: true },
    userAgent: { type: String, default: "", trim: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const modelSchema = new mongoose.Schema(
  {
    company_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "company",
      required: true,
    },
    order_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "order",
      required: true,
    },
    order_no: { type: String, default: "", trim: true },
    token: { type: String, required: true, unique: true, trim: true },
    phone: { type: String, default: "", trim: true },
    phoneDigits: { type: String, default: "", trim: true },
    printedAt: { type: Date, default: null },
    printCount: { type: Number, default: 0 },
    scannedAt: { type: Date, default: null },
    earnedAt: { type: Date, default: null },
    reversedAt: { type: Date, default: null },
    pendingPhone: { type: String, default: "", trim: true },
    scans: { type: [scanSchema], default: [] },
    fraudFlagged: { type: Boolean, default: false },
    fraudResolved: { type: Boolean, default: false },
    fraudNote: { type: String, default: "", trim: true },
  },
  { timestamps: true, collection: "stamp_token" },
);

modelSchema.index({ company_id: 1, order_id: 1 }, { unique: true });
modelSchema.index({ company_id: 1, fraudFlagged: 1, fraudResolved: 1 });
modelSchema.index({ company_id: 1, printedAt: -1 });

module.exports =
  mongoose.models.stamp_token || mongoose.model("stamp_token", modelSchema);
