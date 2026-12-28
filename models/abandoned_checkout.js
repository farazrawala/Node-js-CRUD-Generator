const mongoose = require("mongoose");

/**
 * Shopify abandoned checkouts. Not orders: no order_no, stock, packing or courier,
 * so they never live in the `order` collection. One row per store checkout
 * (unique integration_id + checkout_id). Recovered rows are kept, not deleted.
 */
const lineItemSchema = new mongoose.Schema(
  {
    title: { type: String, default: "" },
    sku: { type: String, default: "" },
    quantity: { type: Number, default: 0 },
    price: { type: Number, default: 0 },
    product_id: { type: String, default: "" },
    variant_id: { type: String, default: "" },
  },
  { _id: false },
);

const STATUSES = ["open", "recovered", "expired"];

const modelSchema = new mongoose.Schema(
  {
    company_id: { type: mongoose.Schema.Types.ObjectId, ref: "company", required: true },
    integration_id: { type: mongoose.Schema.Types.ObjectId, ref: "integration", required: true },
    checkout_id: { type: String, required: true, trim: true },
    checkout_token: { type: String, default: "", trim: true },
    cart_token: { type: String, default: "", trim: true },
    email: { type: String, default: "", lowercase: true, trim: true },
    phone: { type: String, default: "", trim: true },
    phone_digits: { type: String, default: "" },
    customer_name: { type: String, default: "", trim: true },
    currency: { type: String, default: "" },
    subtotal: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    line_items: { type: [lineItemSchema], default: [] },
    shipping_address: { type: mongoose.Schema.Types.Mixed, default: null },
    city: { type: String, default: "", trim: true },
    abandoned_checkout_url: { type: String, default: "" },
    checkout_created_at: { type: Date, default: null },
    checkout_updated_at: { type: Date, default: null },
    abandoned_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
    closed_at: { type: Date, default: null },
    status: { type: String, enum: STATUSES, default: "open" },
    recovered_order_id: { type: mongoose.Schema.Types.ObjectId, ref: "order", default: null },
    recovered_at: { type: Date, default: null },
    last_synced_at: { type: Date, default: null },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "abandoned_checkout" },
);

modelSchema.index({ integration_id: 1, checkout_id: 1 }, { unique: true });
modelSchema.index({ company_id: 1, deletedAt: 1, status: 1, abandoned_at: -1 });
modelSchema.index({ company_id: 1, email: 1 });
modelSchema.index({ company_id: 1, integration_id: 1, status: 1 });

const MODEL = mongoose.models.abandoned_checkout || mongoose.model("abandoned_checkout", modelSchema);
MODEL.STATUSES = STATUSES;
module.exports = MODEL;
