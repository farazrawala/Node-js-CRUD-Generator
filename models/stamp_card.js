const mongoose = require("mongoose");

const progressSchema = new mongoose.Schema(
  {
    programId: { type: String, required: true },
    stamps: { type: Number, default: 0 },
    lifetimeStamps: { type: Number, default: 0 },
    unlocked: { type: Boolean, default: false },
    unlockedAt: { type: Date, default: null },
    claimed: { type: Boolean, default: false },
    claimedAt: { type: Date, default: null },
    claimCode: { type: String, default: "", trim: true },
    reward: { type: String, default: "", trim: true },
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
    phone: { type: String, default: "", trim: true },
    phoneDigits: { type: String, required: true, trim: true },
    customerName: { type: String, default: "", trim: true },
    email: { type: String, default: "", trim: true },
    qualifyingOrders: { type: Number, default: 0 },
    welcomeGiven: { type: Boolean, default: false },
    lastOrderNo: { type: String, default: "", trim: true },
    lastStampAt: { type: Date, default: null },
    programs: { type: [progressSchema], default: [] },
  },
  { timestamps: true, collection: "stamp_card" },
);

modelSchema.index({ company_id: 1, phoneDigits: 1 }, { unique: true });
modelSchema.index({ company_id: 1, lastStampAt: -1 });

module.exports =
  mongoose.models.stamp_card || mongoose.model("stamp_card", modelSchema);
