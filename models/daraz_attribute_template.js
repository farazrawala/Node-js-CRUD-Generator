const mongoose = require("mongoose");

// Saved Daraz section presets (category + attribute values) a company can apply on the product form.
const modelSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    daraz_category_id: {
      type: String,
      trim: true,
      default: "",
    },
    daraz_category_path: {
      type: String,
      trim: true,
      default: "",
    },
    // JSON text of { attributeName: value }, as the product form stores daraz_attributes.
    // Kept as a string so the generic create/update handlers store it untouched.
    daraz_attributes: {
      type: String,
      default: "{}",
    },

    // default fields
    company_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "company",
      required: true,
      field_name: "Company",
    },
    created_by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "user",
      field_name: "Created By",
    },
    updated_by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "user",
      field_name: "Updated By",
    },
    status: {
      type: String,
      required: true,
      enum: ["active", "inactive"],
      default: "active",
    },
    deletedAt: {
      type: Date,
      default: null,
      field_name: "Deleted At",
    },
  },
  { timestamps: true },
);

const MODEL = mongoose.model("daraz_attribute_template", modelSchema);

module.exports = MODEL;
