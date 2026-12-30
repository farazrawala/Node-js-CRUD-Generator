const mongoose = require("mongoose");

const modelSchema = new mongoose.Schema(
  {
    store_type: {
      type: String,
      required: true,
      enum: ["shopify", "woocommerce", "daraz"],
      default: "shopify",
    },
    name: {
      type: String,
      required: true,
    },
    address: {
      type: String,
      // required: true,
    },
    city: {
      type: String,
      // required: true,
    },
    state: {
      type: String,
      // required: true,
    },
    email: {
      type: String,
      // required: true,
    },
    phone: {
      type: String,
      // required: true,
    },
    url: {
      type: String,
      required: true,
    },
    key: {
      type: String,
      required: true,
      field_name: "Key/client_id",
    },
    secret: {
      type: String,
      required: true,
      field_name: "Secret/client_secret",
    },
    token: {
      type: String,
      // required: true,
      field_name: "Token / Daraz seller code",
    },
    token_expiry: {
      type: Date,
      default: null,
      field_name: "Token Expiry",
    },
    refresh_token: {
      type: String,
      field_name: "Refresh Token",
    },
    refresh_token_expiry: {
      type: Date,
      default: null,
      field_name: "Refresh Token Expiry",
      // Daraz PK: always 24 hours from generate/refresh (see buildDarazRefreshTokenExpiry).
    },
    description: {
      type: String,
      required: true,
    },

    image: {
      type: String,
      field_name: "Store Image",
      field_type: "image",
    },

    smtp_host: {
      type: String,
      field_name: "SMTP Host",
      default: "ssl://smtp.gmail.com",
    },
    smtp_port: {
      type: Number,
      field_name: "SMTP Port",
      default: 465,
    },
    smtp_username: {
      type: String,
      field_name: "SMTP Username",
    },
    smtp_password: {
      type: String,
      field_name: "SMTP 2FA Password",
    },

    webhook_order_secret: {
      type: String,
      field_name: "Webhook Order Secret",
    },

    sync_product_name: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync product name",
      field_type: "select",
    },
    sync_product_slug: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync product slug",
      field_type: "select",
    },
    sync_product_image: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync product image",
      field_type: "select",
    },
    sync_product_price: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync product price",
      field_type: "select",
    },
    sync_product_description: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync product description",
      field_type: "select",
    },
    sync_product_status: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync product status",
      field_type: "select",
    },
    sync_product_stock: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync product stock",
      field_type: "select",
    },
    sync_product_barcode: {
      type: String,
      enum: ["yes", "no"],
      default: "yes",
      field_name: "Sync barcode",
      field_type: "select",
    },

    /**
     * custom_app: merchant pasted a custom-app Admin API token (existing flow).
     * oauth: OrdersHub Shopify app install. `token` is encrypted and must not
     * be refreshed with the client-credentials grant.
     */
    auth_mode: {
      type: String,
      enum: ["custom_app", "oauth"],
      default: "custom_app",
      field_name: "Auth Mode",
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
    /** Last abandoned-checkout pull for this store. Used by the public cron so 20+ companies × stores are synced in small batches. */
    last_abandoned_checkout_sync_at: {
      type: Date,
      default: null,
      field_name: "Last Abandoned Checkout Sync",
    },
    deletedAt: {
      type: Date,
      default: null,
      field_name: "Deleted At",
    },
  },
  { timestamps: true },
);

const MODEL = mongoose.model("integration", modelSchema);

module.exports = MODEL;
