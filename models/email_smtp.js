const mongoose = require("mongoose");

/**
 * Email Marketing SMTP connection. A company can save several and pick one
 * per campaign. `password` is AES-256-GCM encrypted (utils/emailMarketingCrypto)
 * and is never selected by default or returned by the API.
 */
const modelSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80, field_name: "Name" },
    host: { type: String, required: true, trim: true, field_name: "Host" },
    port: { type: Number, default: 465, min: 1, max: 65535, field_name: "Port" },
    secure: { type: Boolean, default: true, field_name: "Secure" },
    username: { type: String, required: true, trim: true, field_name: "Username" },
    password: { type: String, required: true, select: false, field_name: "Password" },
    from_email: { type: String, required: true, trim: true, lowercase: true, field_name: "From Email" },
    from_name: { type: String, default: "", trim: true, maxlength: 120, field_name: "From Name" },
    reply_to: { type: String, default: "", trim: true, lowercase: true, field_name: "Reply To" },
    is_default: { type: Boolean, default: false, field_name: "Default" },
    last_tested_at: { type: Date, default: null },
    last_test_status: { type: String, enum: ["ok", "failed", null], default: null },
    last_test_error: { type: String, default: "" },

    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true, field_name: "Company" },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Created By" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user", field_name: "Updated By" },
    status: { type: String, enum: ["active", "inactive"], default: "active", field_name: "Status" },
    deletedAt: { type: Date, default: null, field_name: "Deleted At" },
  },
  { timestamps: true, collection: "email_smtp" },
);

modelSchema.index({ company_id: 1, deletedAt: 1, updatedAt: -1 });

module.exports = mongoose.models.email_smtp || mongoose.model("email_smtp", modelSchema);
