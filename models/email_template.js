const mongoose = require("mongoose");

/** Reusable Email Marketing template (HTML with {placeholders}). */
const modelSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80, field_name: "Name" },
    subject: { type: String, required: true, trim: true, maxlength: 180, field_name: "Subject" },
    html: { type: String, required: true, maxlength: 200000, field_name: "HTML" },
    text: { type: String, default: "", maxlength: 200000, field_name: "Text" },

    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true, field_name: "Company" },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Created By" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Updated By" },
    status: { type: String, enum: ["active", "inactive"], default: "active", field_name: "Status" },
    deletedAt: { type: Date, default: null, field_name: "Deleted At" },
  },
  { timestamps: true, collection: "email_template" },
);

modelSchema.index({ company_id: 1, deletedAt: 1, updatedAt: -1 });

module.exports = mongoose.models.email_template || mongoose.model("email_template", modelSchema);
