const mongoose = require("mongoose");

const modelSchema = new mongoose.Schema(
  {
    order_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "order",
      required: true,
    },
    order_status: {
      type: String,
    },
    /**
     * Who/what drove this status change (not only which user id was stamped).
     * Shopify/Woo sync jobs often run as the Admin who queued them, so `created_by`
     * alone cannot tell store sync apart from a manual OMS click.
     */
    source: {
      type: String,
      enum: [
        "oms",
        "shopify",
        "woocommerce",
        "daraz",
        "courier",
        "import",
        "system",
      ],
      field_name: "Change Source",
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

const MODEL = mongoose.model("order_status_updates", modelSchema);

module.exports = MODEL;
