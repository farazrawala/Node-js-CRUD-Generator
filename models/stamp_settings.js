const mongoose = require("mongoose");

const programSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, default: "", trim: true },
    enabled: { type: Boolean, default: true },
    stampsNeeded: { type: Number, default: 10, min: 1, max: 100 },
    reward: { type: String, default: "Free Shirt", trim: true },
    categoryFilter: { type: String, default: "", trim: true },
  },
  { _id: false },
);

const modelSchema = new mongoose.Schema(
  {
    company_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "company",
      required: true,
      unique: true,
    },
    enabled: { type: Boolean, default: true },
    programName: { type: String, default: "Night Suit Stamp Card", trim: true },
    earnWhen: {
      type: String,
      enum: ["created", "packed", "delivered"],
      default: "delivered",
    },
    minOrderAmount: { type: Number, default: 0, min: 0 },
    expiryDays: { type: Number, default: 0, min: 0, max: 3650 },
    welcomeStamp: { type: Boolean, default: true },
    printInvoice: { type: Boolean, default: true },
    printThermal: { type: Boolean, default: true },
    printCourierLabel: { type: Boolean, default: true },
    printSticker: { type: Boolean, default: true },
    autoPrintOnPacked: { type: Boolean, default: true },
    almostTherePrint: { type: Boolean, default: true },
    labelText: {
      type: String,
      default: "Scan to collect your stamp",
      trim: true,
    },
    staffPinHash: { type: String, default: "" },
    staffPinSet: { type: Boolean, default: false },
    fraudDeviceLimit: { type: Number, default: 3, min: 2, max: 20 },
    programs: { type: [programSchema], default: [] },
    startedAt: { type: Date, default: Date.now },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
  },
  { timestamps: true, collection: "stamp_settings" },
);

module.exports =
  mongoose.models.stamp_settings || mongoose.model("stamp_settings", modelSchema);
