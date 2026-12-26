const mongoose = require("mongoose");

/** Default GL account refs on company — validated against tenant in pre("validate"). */
const COMPANY_DEFAULT_ACCOUNT_REF_FIELDS = [
  "default_cash_account",
  "default_sales_account",
  "default_purchase_account",
  "default_sales_discount_account",
  "default_purchase_discount_account",
  "default_account_receivable_account",
  "default_account_payable_account",
  "default_shipping_account",
  "default_equity_account_id",
  "default_cod_account",
  "default_cod_account_id",
  "default_bank_transfer",
  "default_paid_online",
];

/** Account.company_id must match this row’s `_id` and/or parent `company_id` (branch vs root). */
function allowedCompanyIdsForDefaultAccounts(doc) {
  const set = new Set();
  if (doc._id) set.add(String(doc._id));
  if (doc.company_id) set.add(String(doc.company_id));
  return set;
}

function getDocField(doc, field) {
  if (doc && typeof doc.get === "function") return doc.get(field);
  return doc[field];
}

async function validateCompanyDefaultAccountRefs(doc) {
  const allowed = allowedCompanyIdsForDefaultAccounts(doc);
  if (allowed.size === 0) return;

  let Account;
  try {
    Account = mongoose.model("account");
  } catch {
    const hasRef = COMPANY_DEFAULT_ACCOUNT_REF_FIELDS.some((f) => {
      const v = getDocField(doc, f);
      return v != null && v !== "";
    });
    if (hasRef) {
      throw new Error(
        "account model must be registered before validating company default GL refs",
      );
    }
    return;
  }

  for (const field of COMPANY_DEFAULT_ACCOUNT_REF_FIELDS) {
    const ref = getDocField(doc, field);
    if (ref == null || ref === "") continue;
    const acc = await Account.findById(ref).select("company_id").lean();
    if (!acc) {
      throw new Error(`${field}: referenced account not found`);
    }
    if (!acc.company_id || !allowed.has(String(acc.company_id))) {
      throw new Error(
        `${field}: account must belong to this company row or its parent tenant (company_id)`,
      );
    }
  }
}

/**
 * Company collection holds both **root tenants** and **child org rows** (e.g. branch / franchise site).
 *
 * - **Root tenant:** `company_id` is unset/null. Other models’ `company_id` points at this document’s `_id`.
 * - **Child under a parent:** `company_id` is set to the **parent company** `_id` (same collection, self-ref).
 *   Example: `getMyBranches` loads `{ _id: userTenant }` OR `{ company_id: userTenant }` so users see their
 *   tenant row plus subsidiaries that point at that tenant.
 *
 * Do not confuse with `user.company_id`, which is always “the tenant the user belongs to” (usually the root `_id`).
 */
const modelSchema = new mongoose.Schema(
  {
    company_name: {
      type: String,
      required: true,
    },
    company_slug: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
      // required: true,
    },
    company_phone: {
      type: String,
      // required: true,
    },
    company_email: {
      type: String,
      // required: true,
    },
    whatsapp_number: {
      type: String,
      field_name: "Whatsapp Number",
      default: "92",
      maxlength: [12, "Whatsapp Number must be at most 12 digits"],
      set(value) {
        if (value == null || value === "") return "92";
        let digits = String(value).trim().replace(/\D/g, "");
        if (!digits) return "92";
        if (digits.startsWith("00")) digits = digits.slice(2);
        if (digits.startsWith("0")) digits = `92${digits.slice(1)}`;
        if (!digits.startsWith("92")) digits = `92${digits}`;
        return digits.slice(0, 12);
      },
      validate: {
        validator(value) {
          if (value == null || value === "") return true;
          return /^92\d{0,10}$/.test(String(value));
        },
        message:
          "Whatsapp Number must start with 92 and be at most 12 digits (e.g. 923001234567)",
      },
    },
    company_address: {
      type: String,
      // required: true,
    },
    company_logo: {
      type: String,
      field_name: "Logo Image",
      field_type: "image",
    },
    company_banner: {
      type: String,
      field_name: "Banner Image",
      field_type: "image",
    },
    barcode_settings: {
      type: String,
      field_name: "Barcode Settings",
    },
    critical_tag_conditions: {
      type: [
        new mongoose.Schema(
          {
            action: {
              type: String,
              enum: ["add", "remove"],
              default: "add",
            },
            field: {
              type: String,
              trim: true,
              default: "",
            },
            value: {
              type: String,
              default: "",
            },
            join: {
              type: String,
              enum: ["", "and", "or"],
              default: "",
            },
            groupStart: {
              type: Boolean,
              default: false,
            },
            groupEnd: {
              type: Boolean,
              default: false,
            },
          },
          { _id: false },
        ),
      ],
      default: [],
      field_name: "Critical Tag Conditions",
    },
    notconfirm_tag_conditions: {
      type: [
        new mongoose.Schema(
          {
            action: {
              type: String,
              enum: ["add", "remove"],
              default: "add",
            },
            field: {
              type: String,
              trim: true,
              default: "",
            },
            value: {
              type: String,
              default: "",
            },
            join: {
              type: String,
              enum: ["", "and", "or"],
              default: "",
            },
            groupStart: {
              type: Boolean,
              default: false,
            },
            groupEnd: {
              type: Boolean,
              default: false,
            },
          },
          { _id: false },
        ),
      ],
      default: [],
      field_name: "Critical Tag Conditions",
    },
    processing_tag_conditions: {
      type: [
        new mongoose.Schema(
          {
            action: {
              type: String,
              enum: ["add", "remove"],
              default: "add",
            },
            field: {
              type: String,
              trim: true,
              default: "",
            },
            value: {
              type: String,
              default: "",
            },
            join: {
              type: String,
              enum: ["", "and", "or"],
              default: "",
            },
            groupStart: {
              type: Boolean,
              default: false,
            },
            groupEnd: {
              type: Boolean,
              default: false,
            },
          },
          { _id: false },
        ),
      ],
      default: [],
      field_name: "Processing Tag Conditions",
    },
    incomplete_tag_conditions: {
      type: [
        new mongoose.Schema(
          {
            action: {
              type: String,
              enum: ["add", "remove"],
              default: "add",
            },
            field: {
              type: String,
              trim: true,
              default: "",
            },
            value: {
              type: String,
              default: "",
            },
            join: {
              type: String,
              enum: ["", "and", "or"],
              default: "",
            },
            groupStart: {
              type: Boolean,
              default: false,
            },
            groupEnd: {
              type: Boolean,
              default: false,
            },
          },
          { _id: false },
        ),
      ],
      default: [],
      field_name: "Incomplete Tag Conditions",
    },
    merge_hold_tag_conditions: {
      type: [
        new mongoose.Schema(
          {
            action: {
              type: String,
              enum: ["add", "remove"],
              default: "add",
            },
            field: {
              type: String,
              trim: true,
              default: "",
            },
            value: {
              type: String,
              default: "",
            },
            join: {
              type: String,
              enum: ["", "and", "or"],
              default: "",
            },
            groupStart: {
              type: Boolean,
              default: false,
            },
            groupEnd: {
              type: Boolean,
              default: false,
            },
          },
          { _id: false },
        ),
      ],
      default: [],
      field_name: "Merge Hold Tag Conditions",
    },
    printer_settings: {
      type: String,
      field_name: "Printer Settings",
    },
    custom_printer_settings: {
      type: String,
      field_name: "Custom Printer Settings",
    },

    unknown_whatsapp_settings: [
      {
        daily_limit: {
          type: Number,
          field_name: "Daily Limit",
          default: 5,
        },
        usage: {
          type: Number,
          field_name: "Usage",
          default: 0,
        },
        increase_daily: {
          type: Number,
          default: 1,
          field_name: "Increase Daily",
        },
      },
    ],

    theme_color: {
      type: String,
      field_name: "Theme Color",
    },

    /** Pre-filled tax % / discount % for new POS orders (0–100). Unset = POS built-in default. */
    default_tax_percentage: {
      type: Number,
      field_name: "Default Tax %",
      min: 0,
      max: 100,
    },
    default_discount_percentage: {
      type: Number,
      field_name: "Default Discount %",
      min: 0,
      max: 100,
    },

    allow_upload_product_image_original: {
      type: Boolean,
      field_name: "Allow Upload Product Image Original",
      default: false,
    },

    google_address: {
      type: String,
      field_name: "Google Address",
    },
    address_latitude: {
      type: String,
      field_name: "Address Latitude",
    },
    address_longitude: {
      type: String,
      field_name: "Address Longitude",
    },

    bigcommerce_settings: {
      type: String,
      field_name: "BigCommerce Settings",
    },
    display_store_on_bigcommerce: {
      type: Boolean,
      field_name: "Display Store on BigCommerce",
      default: false,
    },
    /** Product Settings */
    product_settings: {
      // JSON string of product feature flags. Defaults to allowing oversell
      // (add-to-cart / sell when on-hand is insufficient) so new companies can
      // transact while inventory is still being set up; negative on-hand is
      // fully supported by the weighted-average-cost logic.
      type: String,
      field_name: "Product Settings",
      default: '{"allow_add_to_cart_when_stock_insufficient":true}',
    },
    default_printer_settings: {
      type: String,
      field_name: "Default Printer Settings",
    },

    default_cash_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Cash Account",
    },
    default_cod_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default COD Account",
    },
    default_sales_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Sales Account",
    },
    default_purchase_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Purchase Account",
    },
    default_sales_discount_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Sales Discount Account",
    },
    default_purchase_discount_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Purchase Discount Account",
    },
    default_account_receivable_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Account Receivable Account",
    },
    default_account_payable_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Account Payable Account",
    },
    default_shipping_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Shipping Account",
    },
    default_expense_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Expense Account",
    },
    default_salary_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Salary Account",
    },
    default_fixed_asset_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Fixed Asset Account",
    },
    default_adjustment_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Adjustment Account",
    },
    default_equity_account_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Equity Account",
    },
    default_cod_account_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default COD Account",
    },
    default_bank_transfer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Bank Transfer Account",
    },
    default_paid_online: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Paid Online Account",
    },
    default_other_expense_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Other Expense Account",
    },
    default_utilities_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Utilities Account",
    },
    default_withdraw_account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Default Withdraw Account",
    },

    warehouse_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "warehouse",
      field_name: "Default Store",
    },

    whatsapp_local_settings: {
      type: String,
      field_name: "Whatsapp Local Settings",
    },

    whatsapp_order_confirmation_template: {
      type: String,
      field_name: "WhatsApp Order Confirmation Template",
      default:
        "Dear Customer, {{integration_store_name}} ki taraf se aapke order ki confirmation ke liye call ki gayi thi, lekin aapki taraf se koi response nahi mila. Barah-e-karam jald rabta karein taake aapka order confirm kiya ja sake.",
    },

    /**
     * Local SMS alert settings (POS saves this as JSON string), same role as
     * `whatsapp_local_settings`. Shape:
     * {
     *   "send_sms_on_order": true,
     *   "send_sms_on_order_message": "Hi {name}, ...",
     *   "send_sms_greater_than": false,
     *   "send_sms_greater_than_amount": 0
     * }
     */
    local_sms: {
      type: String,
      field_name: "Local SMS Settings",
    },
    /** @deprecated Prefer `local_sms` (POS). Kept for older payloads. */
    sms_local_settings: {
      type: String,
      field_name: "SMS Local Settings",
    },
    send_sms_on_order: {
      type: Boolean,
      default: false,
      field_name: "Send SMS On Order",
    },
    send_sms_on_order_message: {
      type: String,
      field_name: "SMS On Order Message",
    },
    send_sms_greater_than: {
      type: Boolean,
      default: false,
      field_name: "SMS Only Above Amount",
    },
    send_sms_greater_than_amount: {
      type: Number,
      default: 0,
      field_name: "SMS Minimum Order Amount",
    },

    /**
     * Preferred courier for CourierService / CourierFactory.
     * Values: TCS | Leopard | BlueEX | M&P | Call Courier | Trax
     */
    preferred_courier: {
      type: String,
      field_name: "Preferred Courier",
      default: "TCS",
    },
    /** JSON/object shipping prefs (cost center overrides, default cities, etc.). */
    shipping_settings: {
      type: mongoose.Schema.Types.Mixed,
      field_name: "Shipping Settings",
      default: {},
    },

    // sync timestamps
    last_order_fetch_at: {
      type: Date,
      field_name: "Last Order Fetch At",
    },
    last_product_sync_at: {
      type: Date,
      field_name: "Last Product Sync At",
    },

    /** POS cart drafts (subdocs get Mongo `_id` automatically). */
    draft_orders: [
      {
        payload: {
          type: mongoose.Schema.Types.Mixed,
          field_name: "Draft Payload",
        },
        label: {
          type: String,
          field_name: "Draft Label",
        },
        updated_at: {
          type: Date,
          default: Date.now,
          field_name: "Updated At",
        },
      },
    ],

    // default fields
    /** Parent company `_id` when this row is a branch/subsidiary; omit for root tenant companies. */
    company_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "company",
      field_name: "Parent company",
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

// Social inbox: the company's own Meta app. The secret is stored encrypted and never selected by default.
modelSchema.add({
  meta_app_id: { type: String, default: "", trim: true },
  meta_app_secret: { type: String, default: "", select: false },
});

modelSchema.index(
  { company_id: 1, status: 1 },
  { sparse: true, name: "company_parent_status_1" },
);

modelSchema.pre("validate", async function () {
  await validateCompanyDefaultAccountRefs(this);
});

/**
 * findByIdAndUpdate does not run document pre("validate"); validate merged default_* refs when touched.
 */
modelSchema.pre(
  ["findOneAndUpdate", "findByIdAndUpdate"],
  async function (next) {
    try {
      const raw = this.getUpdate();
      if (!raw || Array.isArray(raw)) return next();

      const plain =
        raw.$set && typeof raw.$set === "object" ?
          { ...raw.$set }
        : Object.fromEntries(
            Object.entries(raw).filter(([k]) => !k.startsWith("$")),
          );

      const touched = COMPANY_DEFAULT_ACCOUNT_REF_FIELDS.some((f) =>
        Object.prototype.hasOwnProperty.call(plain, f),
      );
      if (!touched) return next();

      const filter = this.getFilter();
      if (!filter || !(filter._id ?? filter.id)) return next();

      const existing = await this.model.findOne(filter).lean();
      if (!existing) return next();

      const merged = { ...existing, ...plain };
      await validateCompanyDefaultAccountRefs(merged);
      next();
    } catch (err) {
      next(err);
    }
  },
);

const MODEL = mongoose.model("company", modelSchema);
MODEL.COMPANY_DEFAULT_ACCOUNT_REF_FIELDS = COMPANY_DEFAULT_ACCOUNT_REF_FIELDS;
MODEL.validateCompanyDefaultAccountRefs = validateCompanyDefaultAccountRefs;

module.exports = MODEL;
