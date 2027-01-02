const mongoose = require("mongoose");

function toMoneyNumber(v, fallback = 0) {
  if (v === "" || v === null || v === undefined) return fallback;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  return Number.isFinite(n) ? n : fallback;
}

function roundMoney2(n) {
  return Math.round(toMoneyNumber(n, 0) * 100) / 100;
}

/** Grand total from line subtotal snapshot, discount, shipping and service charges (POS header). */
function computeTotalAmount(
  linesSubtotal,
  discount,
  shipment,
  serviceCharges = 0,
) {
  const lines = roundMoney2(Math.max(0, linesSubtotal));
  const disc = roundMoney2(Math.max(0, discount));
  const ship = roundMoney2(Math.max(0, shipment));
  const service = roundMoney2(Math.max(0, toMoneyNumber(serviceCharges, 0)));
  return roundMoney2(Math.max(0, lines - disc + ship + service));
}

/** Change due to customer: overpay only; never negative (server-derived, not client-trusted). */
function deriveChangeGiven(amountReceived, totalAmount) {
  const ar = roundMoney2(Math.max(0, toMoneyNumber(amountReceived, 0)));
  const tot = roundMoney2(Math.max(0, toMoneyNumber(totalAmount, 0)));
  return roundMoney2(Math.max(0, ar - tot));
}

function trimOrEmpty(v) {
  if (v == null) return "";
  return String(v).trim();
}

/** Loose email check only when a value is present (walk-in may omit). */
function isPlausibleEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/**
 * Single source of truth for `order_status` enum (keep purchase_order aligned manually if shared).
 *
 * Integration / checkout semantics:
 * - pending_payment — order received, no payment initiated (unpaid)
 * - failed — payment failed or declined
 * - processing — payment received, order awaiting fulfillment
 * - completed — order fulfilled and complete
 * - on_hold — awaiting payment confirmation (e.g. manual bank transfer)
 * - cancelled — cancelled by admin or customer
 * - refunded — order fully or partially refunded
 * - draft / drafted — checkout block order not yet finalized (auto-draft; `drafted` is legacy)
 * - checkout_draft — in-progress block-checkout order (newer draft state)
 */
const ORDER_STATUS_VALUES = [
  "active", // Live / open POS-style order
  "placed", // Order placed
  "confirmed", // Confirmed for fulfillment
  "duplicate", // Marked duplicate
  "packed", // Packed
  "dispatched", // Packing desk / handed to courier desk
  "products_skipped", // Products skipped
  "delivered", // Delivered
  "draft", // Draft / not finalized
  "pending", // Pending
  "in_transit", // In transit
  // "pending_payment", // Received, payment not started (unpaid)
  "on_hold", // Awaiting payment confirmation (e.g. bank transfer)
  "cancelled", // Cancelled by admin or customer
  "cancel_by_customer", // Cancelled by the customer
  "failed", // Payment failed or declined
  "processing", // Payment received, awaiting fulfillment
  "return", // Return in progress / recorded
  "return_received", // Return received
  "shipment_cancel", // Courier shipment cancelled — awaiting a new booking
];

/** Allowed values for `order.tags`. */
const ORDER_TAG_VALUES = [
  "coupon",
  "order_merged",
  "last_order_return",
  "incomplete_address",
  "not_answering",
  "stock_awaiting",
  "customer_cancel",
  "previous_data",
  "confirmed_by_email",
  "confirmed_by_sms",
  "confirmed_by_whatsapp",
  "confirmed_by_whatsapp_ai",
  "confirmed_by_call",
  "return_received",
  "packed",
  "critical",
  "shipper_advise",
  "allow_to_open",
  "replacement",
  "payment_received",
  "ready_to_dispatch",
];

/**
 * Stock effect by order_status (warehouse_inventory + inventory_movements).
 * Transition only when effect changes: IN→OUT deducts, OUT→IN restores, same→same no-op.
 * See docs/order-status-stock.md.
 */
const ORDER_STATUS_STOCK = Object.freeze({
  out: Object.freeze([
    "active",
    "placed",
    "confirmed",
    "packed",
    "dispatched",
    "delivered",
    "in_transit",
    // "pending_payment",
    "processing",
    // website / legacy (not in ORDER_STATUS_VALUES)
    "shipped",
    "completed",
  ]),
  in: Object.freeze([
    "duplicate",
    "draft",
    "pending",
    "on_hold",
    "products_skipped",
    "cancelled",
    "cancel_by_customer",
    "failed",
    "return",
    "return_received",
    "shipment_cancel",
    // website / legacy (not in ORDER_STATUS_VALUES)
    "refunded",
  ]),
});

const ORDER_STATUS_STOCK_OUT = new Set(ORDER_STATUS_STOCK.out);
const ORDER_STATUS_STOCK_IN = new Set(ORDER_STATUS_STOCK.in);

/**
 * @param {string|null|undefined} status
 * @returns {"out"|"in"|null}
 */
function getOrderStatusStockEffect(status) {
  const s = status == null ? "" : String(status).trim();
  if (!s) return null;
  if (ORDER_STATUS_STOCK_OUT.has(s)) return "out";
  if (ORDER_STATUS_STOCK_IN.has(s)) return "in";
  return null;
}

/**
 * @param {string|null|undefined} fromStatus
 * @param {string|null|undefined} toStatus
 * @returns {"out"|"in"|"none"}
 */
function getOrderStatusStockAction(fromStatus, toStatus) {
  const from = getOrderStatusStockEffect(fromStatus);
  const to = getOrderStatusStockEffect(toStatus);
  if (!to) return "none";
  // First commit (create / unknown → OUT): treat missing/unknown from as IN
  const fromEffect = from || "in";
  if (fromEffect === to) return "none";
  return to;
}

/**
 * Website / store order statuses retained from Shopify + WooCommerce imports.
 * WooCommerce uses hyphenated slugs; Shopify uses snake_case financial/fulfillment values.
 */
const ORDER_WEBSITE_STATUS_VALUES = [
  // Existing / POS display
  "pending",
  "confirmed",
  "packed",
  "shipped",
  "delivered",
  "cancelled",
  "refunded",
  "return",
  // WooCommerce order statuses
  "processing",
  "on-hold",
  "completed",
  "failed",
  "trash",
  "checkout-draft",
  "auto-draft",
  // Shopify financial_status
  "authorized",
  "partially_paid",
  "paid",
  "partially_refunded",
  "voided",
  // Shopify fulfillment_status
  "fulfilled",
  "partial",
  "restocked",
  "unfulfilled",
];

/** POS `order_status` → `order_website_status` when status is changed in OMS/POS. */
const POS_TO_WEBSITE_STATUS = Object.freeze({
  pending: "pending",
  draft: "pending",
  placed: "confirmed",
  confirmed: "confirmed",
  processing: "processing",
  active: "processing",
  packed: "packed",
  dispatched: "packed",
  in_transit: "shipped",
  delivered: "delivered",
  completed: "completed",
  cancelled: "voided",
  cancel_by_customer: "voided",
  failed: "failed",
  on_hold: "on-hold",
  return: "return",
  return_received: "return",
  shipment_cancel: "pending",
  duplicate: "voided",
  products_skipped: "on-hold",
});

function mapPosOrderStatusToWebsiteStatus(posStatus) {
  const key = String(posStatus || "")
    .trim()
    .toLowerCase();
  const mapped = POS_TO_WEBSITE_STATUS[key];
  if (mapped && ORDER_WEBSITE_STATUS_VALUES.includes(mapped)) {
    return mapped;
  }
  return null;
}

/**
 * Suggested lifecycle groupings for app logic (stock, revenue, UI filters).
 * Not enforced by Mongoose — use `classifyOrderStatus` / Sets in controllers.
 */
const ORDER_STATUS_GROUPS = {
  /** Before firm commit / payment intent */
  draftLike: new Set(["drafted", "draft", "checkout_draft"]),
  /** Open sales / work in progress (incl. unpaid and awaiting fulfillment) */
  open: new Set([
    "active",
    "placed",
    "confirmed",
    "pending",
    "pending_payment",
    "on_hold",
    "processing",
    "products_skipped",
    "shipment_cancel",
  ]),
  /** Physical / digital fulfillment */
  fulfillment: new Set(["packed", "dispatched", "in_transit", "shipped", "delivered"]),
  /** Closed — no further fulfillment; adjust stock/GL rules carefully per value */
  terminal: new Set(["completed", "cancelled", "cancel_by_customer", "refunded", "failed"]),
};

// Counter schema for auto-increment
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

if (!mongoose.models.counter) {
  mongoose.model("counter", counterSchema);
}

/** Numeric suffix from standard tenant format `ORD-####` (ignores legacy formats like ORD-BRA-####). */
function parseOrdNumericSuffix(orderNo) {
  const m = String(orderNo ?? "")
    .trim()
    .match(/^ORD-(\d+)$/i);
  if (!m) return 0;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatOrderNo(seq) {
  return `ORD-${String(seq).padStart(4, "0")}`;
}

function toCompanyObjectId(companyId) {
  if (!companyId) return null;
  return companyId instanceof mongoose.Types.ObjectId ?
      companyId
    : new mongoose.Types.ObjectId(String(companyId));
}

/**
 * Next `ORD-####` for one tenant: max numeric suffix across all rows (including soft-deleted) + 1.
 * So deleting ORD-008 still yields ORD-009 (numbers are never reused).
 */
async function allocateOrderNoForCompany(companyId) {
  const Order = mongoose.model("order");
  const match = {
    order_no: { $regex: /^ORD-\d+$/i },
  };
  const cid = toCompanyObjectId(companyId);
  if (cid) match.company_id = cid;

  const [row] = await Order.aggregate([
    { $match: match },
    {
      $project: {
        seq: {
          $convert: {
            input: {
              $arrayElemAt: [{ $split: ["$order_no", "-"] }, 1],
            },
            to: "int",
            onError: 0,
            onNull: 0,
          },
        },
      },
    },
    { $group: { _id: null, maxSeq: { $max: "$seq" } } },
  ]);

  return formatOrderNo((row?.maxSeq || 0) + 1);
}

/** Cross-tenant guard: optional POS `customer_id` must reference a user with the same `company_id`. */
async function assertCustomerUserMatchesOrderCompany(customerId, companyId) {
  if (!customerId || !companyId) return null;
  const User = mongoose.model("user");
  const user = await User.findById(customerId).select("company_id").lean();
  if (!user) return "Referenced customer user not found";
  if (user.company_id == null) {
    return "Customer user must have a company_id for tenant orders";
  }
  if (String(user.company_id) !== String(companyId)) {
    return "customer_id must belong to the order's company_id";
  }
  return null;
}

/**
 * Sales document number: `order_no` (e.g. ORD-####). Purchase orders use `purchase_order_no` in
 * `models/purchase_order.js` — same snake_case style with an entity prefix, not two different casing systems.
 */
const modelSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      // required: true,
    },
    order_no: {
      type: String,
      field_name: "Order No",
    },

    integration_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "integration",
      field_name: "Integration",
    },

    integration_order_id: {
      type: String,
      field_name: "Integration Order ID",
    },

    /** Seller invoice number from Daraz (`invoice_number` on the order item). */
    invoice_number: {
      type: String,
      field_name: "Invoice Number",
    },

    email: {
      type: String,
      // required: true,
    },
    phone: {
      type: String,
      // required: true,
    },
    /**
     * Earlier orders for this phone, counted by order_status.
     * Example: { pending: 1, delivered: 3, return: 2 }
     */
    phone_order_counts: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
      field_name: "Phone Order Counts",
    },
    /** Optional POS / CRM link; transactions use reference_user_id when set. */
    customer_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "user",
      field_name: "Customer",
    },
    courier_tracking_number: {
      type: String,
      field_name: "Courier Tracking Number",
    },
    /** One entry per shipping label print (who, when). Count = array length. */
    print_history: {
      type: [
        {
          printed_by: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "user",
            default: null,
          },
          printed_at: { type: Date, default: Date.now },
          _id: false,
        },
      ],
      default: [],
      field_name: "Print History",
    },
    /** One entry per payment record (who recorded it, proof image, when). */
    payment_history: {
      type: [
        {
          payment_by: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "user",
            default: null,
          },
          payment_image: { type: String, default: "" },
          payment_at: { type: Date, default: Date.now },
          _id: false,
        },
      ],
      default: [],
      field_name: "Payment History",
    },
    courier_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "courier",
      field_name: "Courier",
    },
    preferred_courier_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "courier",
      field_name: "Courier",
    },
    // /** Courier billed shipping cost for this order. */
    // order_shipment_cost: {
    //   type: Number,
    //   default: null,
    //   field_name: "Order Shipment Cost",
    // },
    // /** COD amount received from courier for this shipment. */
    // order_shipment_cod_received: {
    //   type: Number,
    //   default: null,
    //   field_name: "Order Shipment COD Received",
    // },
    // /** Courier delivery period / service window (e.g. overnight, 2-3 days). */
    // order_shipment_period: {
    //   type: String,
    //   default: null,
    //   field_name: "Order Shipment Period",
    // },
    // /** Weight the courier charged for this shipment. */
    // order_shipment_weight_charged: {
    //   type: Number,
    //   default: null,
    //   field_name: "Order Shipment Weight Charged",
    // },
    /**
     * Every courier settlement posted for this order.
     * Each posting is one entry; amounts are no longer stored as single fields.
     */
    order_shipment_records: {
      type: [
        {
          order_shipment_cost: { type: Number, default: null },
          order_shipment_cod_received: { type: Number, default: null },
          order_shipment_period: { type: String, default: null },
          order_shipment_weight_charged: { type: Number, default: null },
          received_at: { type: Date, default: Date.now },
        },
      ],
      default: [],
      field_name: "Order Shipment Records",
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
    zip: {
      type: String,
      // required: true,
    },
    country: {
      type: String,
      // required: true,
    },
    description: {
      type: String,
    },
    note: {
      type: String,
      field_name: "Note",
    },
    // Restaurant POS dine-in: the table the bill was for. Names are copied so reports and
    // reprints keep them after a table is renamed. table_id = restaurant_floors.tables._id.
    table_id: {
      type: String,
      trim: true,
      default: null,
      field_name: "Table ID",
    },
    table_name: {
      type: String,
      trim: true,
      maxlength: 30,
      default: "",
      field_name: "Table",
    },
    floor_name: {
      type: String,
      trim: true,
      maxlength: 60,
      default: "",
      field_name: "Floor",
    },
    discount: {
      type: Number,
      default: 0,
    },
    discount_percentage: {
      type: Number,
      default: 0,
    },
    shipment: {
      type: Number,
      default: 0,
    },
    service_charges: {
      type: Number,
      field_name: "Service Charges",
      default: 0,
      min: 0,
    },
    amount_received: {
      type: Number,
      field_name: "Amount Received",
      default: 0,
      min: 0,
    },
    change_given: {
      type: Number,
      field_name: "Change Given",
      default: 0,
      min: 0,
    },
    /**
     * Customer's A/R balance just before this sale was posted (snapshot at create, so
     * reprints show the same figure). Negative = customer advance. Server-owned.
     */
    previous_balance: {
      type: Number,
      field_name: "Previous Balance",
      default: 0,
    },
    /**
     * true = POS sale rung up without internet and uploaded later by the offline queue;
     * false = saved straight to the server. Set once at create (`order_save`); never changed
     * by updates. No default on purpose: unset (older orders, shop/integration imports)
     * means "unknown", so the orders list shows no badge for them.
     */
    synced_offline: {
      type: Boolean,
      field_name: "Synced Later",
    },
    /**
     * Idempotency key generated on the POS (UUID) when the sale is rung up. A retried
     * upload with the same key returns the existing order instead of saving a duplicate.
     */
    client_order_id: {
      type: String,
      trim: true,
      maxlength: 64,
      field_name: "Client Order ID",
    },
    payment_method_accounts_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "account",
      field_name: "Payment Method Accounts",
    },
    /** Sum of order line subtotals (snapshot at save; keep in sync with order_item). */
    lines_subtotal: {
      type: Number,
      default: 0,
      min: 0,
      field_name: "Lines subtotal",
    },
    /** lines_subtotal − discount + shipment + service_charges (stored; derived in pre-validate / update hooks). */
    total_amount: {
      type: Number,
      default: 0,
      min: 0,
      field_name: "Total amount",
    },
    /**
     * COD collect amount saved from Add tracking (Total amount).
     * 0 when the booking is not cash on delivery.
     */
    cod_amount_receivable: {
      type: Number,
      default: null,
      min: 0,
      field_name: "COD Amount Receivable",
    },
    order_type: {
      type: String,
      enum: ["offline", "online", "bigcommerce", "website", "shop"],
      default: "offline",
    },
    local_sms: {
      type: String,
      field_name: "Local SMS",
    },
    api_sms: {
      type: String,
      field_name: "API SMS",
    },
    email_alerts: {
      type: String,
      field_name: "Email Alerts",
    },

    /**
     * Sales lifecycle tags (OMS / ops labels). Prefer `ORDER_TAG_VALUES`.
     */
    tracking_status: {
      type: String,
      field_name: "Tracking Status",
    },
    /**
     * Courier's own status from the latest fetch.
     * Same labels as Courier statuses: Booked, Arrived, Out For Delivery, Returned, …
     */
    exact_courier_status: {
      type: String,
      default: "",
      field_name: "Exact Courier Status",
    },
    tracking_details: {
      type: String,
      field_name: "Tracking Details",
    },
    /** Set each time the courier tracking API is synced for this order. */
    last_tracking_sync: {
      type: Date,
      default: null,
      field_name: "Last Tracking Sync",
    },
    /** Set only when the courier booking status (exact_courier_status) changes. */
    last_tracking_activity_sync: {
      type: Date,
      default: null,
      field_name: "Last Tracking Activity Sync",
    },
    /**
     * Set when a live courier scan brings a new tracking_status, order_status,
     * or exact_courier_status.
     */
    last_courier_activity: {
      type: Date,
      default: null,
      field_name: "Last Courier Activity",
    },
    /**
     * Full courier tracking-detail rows from the latest scan
     * (Leopard "Tracking Detail", TCS checkpoints, PostEx trackDetail, …).
     * Keys stay as the courier sent them.
     */
    tracking_history: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
      field_name: "Tracking History",
    },
    /**
     * Each time staff submit shipper advice (reattempt or return).
     * count is 1 for the first submission on this order.
     */
    shipper_advice_history: {
      type: [
        {
          count: { type: Number, default: 1 },
          remarks: { type: String, default: "" },
          status: { type: String, default: "" },
          created_at: { type: Date, default: Date.now },
        },
      ],
      default: [],
      field_name: "Shipper Advice History",
    },

    /** Latest outcome recorded by a WhatsApp call audience (POST /api/chat/rules/:id/call-result). */
    last_call_outcome: {
      type: String,
      enum: ["", "answered", "no_answer", "busy", "failed"],
      default: "",
    },
    last_call_at: { type: Date, default: null },
    call_history: {
      type: [
        {
          outcome: { type: String, default: "" },
          phone: { type: String, default: "" },
          durationSec: { type: Number, default: null },
          note: { type: String, default: "" },
          rule_id: { type: mongoose.Schema.Types.ObjectId, ref: "wa_rule", default: null },
          by: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },

    tags: {
      type: [String],
      enum: {
        values: ORDER_TAG_VALUES,
        message: "{VALUE} is not a valid order tag",
      },
      default: [],
    },
    /** Trax replacement booking form (orig CN, weight, pieces, remarks). */
    replacement_fields: {
      orig_tracking_number: { type: String, default: "" },
      estimated_weight: { type: Number, default: null },
      pieces: { type: Number, default: null },
      replacement_remarks: { type: String, default: "" },
      open_shipment: { type: Number, default: null },
      replacement_item_image: { type: String, default: "" },
    },
    /** Set when the `packed` tag is added. Removing the tag leaves this time in place. */
    packed_timestamp: {
      type: Date,
      default: null,
      field_name: "Packed Timestamp",
    },
    /** Set when the order is marked delivered. */
    delivered_timestamp: {
      type: Date,
      default: null,
      field_name: "Delivered Timestamp",
    },
    /** Set when the order is marked returned. */
    returned_timestamp: {
      type: Date,
      default: null,
      field_name: "Returned Timestamp",
    },
    /** Set when the `return_received` tag is added. Removing the tag leaves this time in place. */
    returned_received_timestamp: {
      type: Date,
      default: null,
      field_name: "Returned Received Timestamp",
    },
    /** User who marked return received. */
    return_received_by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "user",
      default: null,
      field_name: "Return Received By",
    },
    order_status: {
      type: String,
      enum: {
        values: ORDER_STATUS_VALUES,
        message: "{VALUE} is not a valid order_status",
      },
      default: "placed",
    },
    order_website_status: {
      type: String,
      enum: {
        values: ORDER_WEBSITE_STATUS_VALUES,
        message: "{VALUE} is not a valid order_website_status",
      },
      default: "pending",
      field_name: "Website Order Status",
    },
    transaction_number: {
      type: String,
      field_name: "Transaction Number",
    },
    // default fields
    company_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "company",
      field_name: "Company",
      required: true,
    },
    branch_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "branch",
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
      enum: ["active", "inactive", "fetched_from_order"],
      default: "active",
    },
    deletedAt: {
      type: Date,
      default: null,
      field_name: "Deleted At",
    },
  },
  { timestamps: true, shardKey: { company_id: 1, _id: 1 } },
);

modelSchema.statics.classifyOrderStatus = function (status) {
  const s = status == null ? "" : String(status);
  if (ORDER_STATUS_GROUPS.terminal.has(s)) return "terminal";
  if (ORDER_STATUS_GROUPS.fulfillment.has(s)) return "fulfillment";
  if (ORDER_STATUS_GROUPS.open.has(s)) return "open";
  if (ORDER_STATUS_GROUPS.draftLike.has(s)) return "draftLike";
  return "unknown";
};

// Unique order_no per tenant among non-deleted rows (allocator still skips past soft-deleted numbers).
modelSchema.index(
  { company_id: 1, order_no: 1 },
  {
    unique: true,
    partialFilterExpression: {
      deletedAt: null,
      company_id: { $exists: true },
    },
  },
);

/**
 * Prevent duplicate Shopify/Woo imports of the same remote order
 * (`description` like `shopify:order:123`). Partial so POS-only rows
 * without an external ref are unaffected.
 */
modelSchema.index(
  { company_id: 1, description: 1 },
  {
    unique: true,
    name: "company_external_order_ref_unique",
    partialFilterExpression: {
      deletedAt: null,
      description: { $type: "string", $gt: "" },
    },
  },
);

/**
 * Secondary guard when description is missing/mismatched but
 * integration_order_id is set (e.g. Shopify #1013).
 */
modelSchema.index(
  { company_id: 1, integration_id: 1, integration_order_id: 1 },
  {
    unique: true,
    name: "company_integration_order_id_unique",
    partialFilterExpression: {
      deletedAt: null,
      integration_id: { $exists: true, $type: "objectId" },
      integration_order_id: { $type: "string", $gt: "" },
    },
  },
);

/**
 * One order per POS idempotency key per tenant. Not limited to non-deleted rows, so a
 * late retry of a sale that was since deleted does not bring it back. Rows without a key
 * (older orders, shop/integration imports) are unaffected.
 */
modelSchema.index(
  { company_id: 1, client_order_id: 1 },
  {
    unique: true,
    name: "company_client_order_id_unique",
    partialFilterExpression: {
      client_order_id: { $type: "string", $gt: "" },
    },
  },
);

/** Tenant order lists and status dashboards (partialFilter: active sales rows). */
modelSchema.index(
  { company_id: 1, order_status: 1, createdAt: -1 },
  {
    name: "company_order_status_created_1",
    partialFilterExpression: {
      deletedAt: null,
      status: "active",
      company_id: { $exists: true },
    },
  },
);

/** Admin analytics: date-range scan then group by company/day. */
modelSchema.index(
  { createdAt: -1, company_id: 1 },
  {
    name: "created_company_analytics_1",
    partialFilterExpression: { deletedAt: null },
  },
);

modelSchema.pre("validate", function (next) {
  this.name = trimOrEmpty(this.name);
  this.email = trimOrEmpty(this.email);
  this.phone = trimOrEmpty(this.phone);

  const hasEmail = this.email.length > 0;
  if (hasEmail && !isPlausibleEmail(this.email)) {
    this.invalidate("email", "Invalid email format");
  }
  // Walk-in / anonymous POS: customer_id, email, and phone may all be empty (no "at least one" hard rule).

  this.lines_subtotal = roundMoney2(
    Math.max(0, toMoneyNumber(this.lines_subtotal, 0)),
  );
  this.discount = roundMoney2(Math.max(0, toMoneyNumber(this.discount, 0)));
  this.shipment = roundMoney2(Math.max(0, toMoneyNumber(this.shipment, 0)));
  this.service_charges = roundMoney2(
    Math.max(0, toMoneyNumber(this.service_charges, 0)),
  );
  this.total_amount = computeTotalAmount(
    this.lines_subtotal,
    this.discount,
    this.shipment,
    this.service_charges,
  );

  this.amount_received = roundMoney2(
    Math.max(0, toMoneyNumber(this.amount_received, 0)),
  );
  this.change_given = deriveChangeGiven(
    this.amount_received,
    this.total_amount,
  );
  next();
});

modelSchema.pre("validate", async function (next) {
  try {
    const msg = await assertCustomerUserMatchesOrderCompany(
      this.customer_id,
      this.company_id,
    );
    if (msg) {
      this.invalidate("customer_id", msg);
      return next();
    }
    next();
  } catch (err) {
    next(err);
  }
});

/** Trim string contact/address fields on partial updates (findByIdAndUpdate bypasses document pre-validate). */
modelSchema.pre(["findOneAndUpdate", "findByIdAndUpdate"], function (next) {
  const raw = this.getUpdate();
  if (!raw || Array.isArray(raw)) return next();
  const trimKeys = [
    "name",
    "email",
    "phone",
    "address",
    "city",
    "state",
    "zip",
    "country",
  ];
  const trimObj = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const k of trimKeys) {
      if (obj[k] == null) continue;
      if (typeof obj[k] === "string") obj[k] = trimOrEmpty(obj[k]);
      else if (typeof obj[k] === "number" || typeof obj[k] === "boolean") {
        obj[k] = String(obj[k]).trim();
      }
    }
  };
  if (raw.$set && typeof raw.$set === "object") trimObj(raw.$set);
  trimObj(raw);
  next();
});

modelSchema.pre(
  ["findOneAndUpdate", "findByIdAndUpdate"],
  async function (next) {
    try {
      const raw = this.getUpdate();
      if (!raw || Array.isArray(raw)) return next();
      const filter = this.getFilter();
      if (!filter || !(filter._id ?? filter.id)) return next();

      const plain =
        raw.$set && typeof raw.$set === "object" ?
          { ...raw.$set }
        : Object.fromEntries(
            Object.entries(raw).filter(([k]) => !k.startsWith("$")),
          );

      const touchesCustomer = Object.prototype.hasOwnProperty.call(
        plain,
        "customer_id",
      );
      const touchesCompany = Object.prototype.hasOwnProperty.call(
        plain,
        "company_id",
      );
      const unsetCustomer =
        raw.$unset &&
        typeof raw.$unset === "object" &&
        Object.prototype.hasOwnProperty.call(raw.$unset, "customer_id");

      if (touchesCustomer || touchesCompany || unsetCustomer) {
        const existing = await this.model
          .findOne(filter)
          .select("customer_id company_id")
          .lean();
        if (!existing) return next();

        let customerAfter = existing.customer_id;
        if (unsetCustomer) customerAfter = null;
        else if (touchesCustomer) customerAfter = plain.customer_id;

        let companyAfter = existing.company_id;
        if (touchesCompany) companyAfter = plain.company_id;

        const msg = await assertCustomerUserMatchesOrderCompany(
          customerAfter,
          companyAfter,
        );
        if (msg) return next(new Error(msg));
      }
      next();
    } catch (err) {
      next(err);
    }
  },
);

/**
 * findByIdAndUpdate uses this path; runValidators alone does not run document `pre('validate')`.
 * Recompute total_amount, amount_received rounding, and server-derived change_given when any
 * header money field is in the update payload.
 */
modelSchema.pre(
  ["findOneAndUpdate", "findByIdAndUpdate"],
  async function (next) {
    try {
      const raw = this.getUpdate();
      if (!raw || Array.isArray(raw)) return next();

      const filter = this.getFilter();
      if (!filter || !(filter._id ?? filter.id)) return next();

      const plain =
        raw.$set && typeof raw.$set === "object" ?
          { ...raw.$set }
        : Object.fromEntries(
            Object.entries(raw).filter(([k]) => !k.startsWith("$")),
          );

      const moneyKeys = [
        "lines_subtotal",
        "discount",
        "shipment",
        "service_charges",
        "total_amount",
        "amount_received",
        "change_given",
      ];
      if (
        !moneyKeys.some((k) => Object.prototype.hasOwnProperty.call(plain, k))
      )
        return next();

      const existing = await this.model
        .findOne(filter)
        .select(
          "lines_subtotal discount shipment service_charges amount_received",
        )
        .lean();
      if (!existing) return next();

      const lines_subtotal = roundMoney2(
        Math.max(
          0,
          plain.lines_subtotal !== undefined ?
            toMoneyNumber(plain.lines_subtotal, 0)
          : toMoneyNumber(existing.lines_subtotal, 0),
        ),
      );
      const discount = roundMoney2(
        Math.max(
          0,
          plain.discount !== undefined ?
            toMoneyNumber(plain.discount, 0)
          : toMoneyNumber(existing.discount, 0),
        ),
      );
      const shipment = roundMoney2(
        Math.max(
          0,
          plain.shipment !== undefined ?
            toMoneyNumber(plain.shipment, 0)
          : toMoneyNumber(existing.shipment, 0),
        ),
      );
      const service_charges = roundMoney2(
        Math.max(
          0,
          plain.service_charges !== undefined ?
            toMoneyNumber(plain.service_charges, 0)
          : toMoneyNumber(existing.service_charges, 0),
        ),
      );
      const total_amount = computeTotalAmount(
        lines_subtotal,
        discount,
        shipment,
        service_charges,
      );

      const amount_received = roundMoney2(
        Math.max(
          0,
          plain.amount_received !== undefined ?
            toMoneyNumber(plain.amount_received, 0)
          : toMoneyNumber(existing.amount_received, 0),
        ),
      );
      const change_given = deriveChangeGiven(amount_received, total_amount);

      if (raw.$set && typeof raw.$set === "object") {
        this.setUpdate({
          ...raw,
          $set: {
            ...raw.$set,
            lines_subtotal,
            discount,
            shipment,
            service_charges,
            total_amount,
            amount_received,
            change_given,
          },
        });
      } else {
        const operators = Object.fromEntries(
          Object.entries(raw).filter(([k]) => k.startsWith("$")),
        );
        const top = Object.fromEntries(
          Object.entries(raw).filter(([k]) => !k.startsWith("$")),
        );
        this.setUpdate({
          ...operators,
          $set: {
            ...top,
            lines_subtotal,
            discount,
            shipment,
            service_charges,
            total_amount,
            amount_received,
            change_given,
          },
        });
      }
      next();
    } catch (err) {
      next(err);
    }
  },
);

// Pre-save hook to auto-generate order_no if not provided
modelSchema.pre("save", async function (next) {
  if (!this.isNew) {
    return next(); // Only generate for new documents
  }

  if (!this.order_no || this.order_no.trim() === "") {
    try {
      const Order = this.constructor;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = await allocateOrderNoForCompany(this.company_id);
        // Treat soft-deleted numbers as taken so ORD-008 deleted → next is ORD-009
        const exists = await Order.exists({
          company_id: this.company_id,
          order_no: candidate,
        });
        if (!exists) {
          this.order_no = candidate;
          break;
        }
      }
      if (!this.order_no || !this.order_no.trim()) {
        return next(new Error("Could not allocate unique order_no"));
      }
    } catch (error) {
      return next(error);
    }
  }
  next();
});

/**
 * Recompute lines_subtotal from persisted order lines and total_amount from discount/shipment/service_charges.
 * Call after line inserts/replaces (optionally inside a Mongo session).
 */
modelSchema.statics.syncHeaderTotalsFromLineItems = async function (
  orderId,
  options = {},
) {
  const session = options.session;
  const idStr = String(orderId ?? "").trim();
  if (!mongoose.Types.ObjectId.isValid(idStr)) return null;
  const oid = new mongoose.Types.ObjectId(idStr);

  const Item = mongoose.model("order_item");
  let agg = Item.aggregate([
    {
      $match: {
        order_id: oid,
        status: "active",
        deletedAt: null,
      },
    },
    { $group: { _id: null, sum: { $sum: "$subtotal" } } },
  ]);
  if (session) agg = agg.session(session);
  const rows = await agg;
  const lines_subtotal = roundMoney2(Math.max(0, Number(rows[0]?.sum) || 0));

  let q = this.findById(oid).select("discount shipment service_charges");
  if (session) q = q.session(session);
  const ord = await q.lean();
  if (!ord) return null;

  const discount = roundMoney2(Math.max(0, toMoneyNumber(ord.discount, 0)));
  const shipment = roundMoney2(Math.max(0, toMoneyNumber(ord.shipment, 0)));
  const service_charges = roundMoney2(
    Math.max(0, toMoneyNumber(ord.service_charges, 0)),
  );
  const total_amount = computeTotalAmount(
    lines_subtotal,
    discount,
    shipment,
    service_charges,
  );

  return this.findByIdAndUpdate(
    oid,
    { $set: { lines_subtotal, total_amount } },
    { new: true, session, runValidators: true },
  );
};

// Email Marketing triggers: order_created / tag_added / order_status_changed.
require("../utils/emailTriggerHooks").attachOrderHooks(modelSchema);

const MODEL = mongoose.model("order", modelSchema);

MODEL.ORDER_STATUS_VALUES = ORDER_STATUS_VALUES;
MODEL.ORDER_TAG_VALUES = ORDER_TAG_VALUES;
MODEL.ORDER_WEBSITE_STATUS_VALUES = ORDER_WEBSITE_STATUS_VALUES;
MODEL.ORDER_STATUS_GROUPS = ORDER_STATUS_GROUPS;
MODEL.ORDER_STATUS_STOCK = ORDER_STATUS_STOCK;
MODEL.getOrderStatusStockEffect = getOrderStatusStockEffect;
MODEL.getOrderStatusStockAction = getOrderStatusStockAction;

const CRITICAL_STATUS_KEYS = new Set([
  "return",
  "returned",
  "pending",
  "cancelled",
  "canceled",
  "cancel_by_customer",
  "failed",
]);

/** True for order or tracking status return, pending, or cancelled. */
MODEL.isCriticalStatus = function isCriticalStatus(value) {
  const key = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return CRITICAL_STATUS_KEYS.has(key);
};

/**
 * Courier's own status (exact_courier_status).
 * Flagship stores RETURN_IN_TRANSIT / CANCELLED, not the POS order_status.
 */
MODEL.isCriticalExactCourierStatus = function isCriticalExactCourierStatus(value) {
  const key = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!key) return false;
  if (CRITICAL_STATUS_KEYS.has(key)) return true;
  if (
    key.includes("return") ||
    key.includes("pending") ||
    key.includes("cancel") ||
    key.includes("fail")
  ) {
    return true;
  }
  return false;
};

/** Critical only when a live tracking id exists and exact_courier_status is return, pending, cancelled, or failed. */
MODEL.shouldMarkCritical = function shouldMarkCritical(order) {
  const trackingId = String(
    order?.courier_tracking_number || order?.tracking_number || "",
  ).trim();
  if (!trackingId) return false;
  const trackingText = String(order?.tracking_status || "").trim().toLowerCase();
  if (/cancel/.test(trackingText)) return true;
  return MODEL.isCriticalExactCourierStatus(order?.exact_courier_status);
};

/**
 * Soft-delete older duplicate imported orders so unique indexes can build.
 * Keeps the best row per key (prefer more advanced OMS status, then newest).
 * @param {import('mongodb').Collection} coll
 */
async function softDeleteDuplicateImportedOrders(coll) {
  const now = new Date();
  let softDeleted = 0;

  const STATUS_RANK = {
    delivered: 100,
    completed: 100,
    in_transit: 80,
    shipped: 80,
    dispatched: 75,
    packed: 70,
    processing: 60,
    active: 60,
    confirmed: 50,
    placed: 40,
    pending: 20,
    pending_payment: 20,
    draft: 10,
    on_hold: 15,
    products_skipped: 15,
    failed: 5,
    cancelled: 0,
    cancel_by_customer: 0,
    duplicate: 0,
    return: 0,
    return_received: 0,
    shipment_cancel: 20,
  };

  function rankStatus(status) {
    return (
      STATUS_RANK[
        String(status || "")
          .trim()
          .toLowerCase()
      ] ?? 30
    );
  }

  function pickKeeper(rows) {
    return [...(rows || [])].sort((a, b) => {
      const statusDiff =
        rankStatus(b.order_status) - rankStatus(a.order_status);
      if (statusDiff !== 0) return statusDiff;
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return String(b.id).localeCompare(String(a.id));
    })[0];
  }

  async function softDeleteLosers(groups) {
    for (const group of groups) {
      const rows = group.ids || [];
      if (rows.length < 2) continue;
      const keeper = pickKeeper(rows);
      if (!keeper?.id) continue;
      const losers = rows
        .filter((row) => String(row.id) !== String(keeper.id))
        .map((row) => row.id);
      if (!losers.length) continue;
      const result = await coll.updateMany(
        { _id: { $in: losers }, deletedAt: null },
        {
          $set: {
            deletedAt: now,
            status: "inactive",
            updatedAt: now,
          },
        },
      );
      softDeleted += result.modifiedCount || 0;
    }
  }

  const byDescription = await coll
    .aggregate([
      {
        $match: {
          deletedAt: null,
          description: { $type: "string", $gt: "" },
        },
      },
      {
        $group: {
          _id: { company_id: "$company_id", description: "$description" },
          ids: {
            $push: {
              id: "$_id",
              createdAt: "$createdAt",
              order_status: "$order_status",
            },
          },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();
  await softDeleteLosers(byDescription);

  const byIntegration = await coll
    .aggregate([
      {
        $match: {
          deletedAt: null,
          integration_id: { $exists: true, $ne: null },
          integration_order_id: { $type: "string", $gt: "" },
        },
      },
      {
        $group: {
          _id: {
            company_id: "$company_id",
            integration_id: "$integration_id",
            integration_order_id: "$integration_order_id",
          },
          ids: {
            $push: {
              id: "$_id",
              createdAt: "$createdAt",
              order_status: "$order_status",
            },
          },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();
  await softDeleteLosers(byIntegration);

  return softDeleted;
}

/**
 * Drop legacy global unique index on `order_no` only. Numbering is per-tenant via
 * `company_id_1_order_no_1` (partial); the old index blocked the same ORD-#### across companies.
 * Also dedupes imported Shopify/Woo refs then syncs unique import indexes.
 */
async function dropObsoleteOrderNoUniqueIndex() {
  try {
    const db = mongoose.connection.db;
    if (!db) return;
    const coll = db.collection("orders");
    const indexes = await coll.indexes();
    for (const idx of indexes) {
      const k = idx.key || {};
      if (idx.unique && Object.keys(k).length === 1 && k.order_no === 1) {
        await coll.dropIndex(idx.name);
        console.log(
          "[order] Dropped obsolete global order_no unique index:",
          idx.name,
        );
      }
    }

    const softDeleted = await softDeleteDuplicateImportedOrders(coll);
    if (softDeleted > 0) {
      console.log(
        `[order] Soft-deleted ${softDeleted} duplicate imported order(s) before unique index sync`,
      );
    }

    const { dropped, created } = await MODEL.syncIndexes();
    if (dropped?.length || created?.length) {
      console.log("[order] syncIndexes:", { dropped, created });
    }
  } catch (err) {
    console.warn("[order] index migration:", err.message);
  }
}

if (mongoose.connection.readyState === 1) {
  void dropObsoleteOrderNoUniqueIndex();
} else {
  mongoose.connection.once("connected", dropObsoleteOrderNoUniqueIndex);
}

module.exports = MODEL;
module.exports.ORDER_STATUS_VALUES = ORDER_STATUS_VALUES;
module.exports.ORDER_WEBSITE_STATUS_VALUES = ORDER_WEBSITE_STATUS_VALUES;
module.exports.mapPosOrderStatusToWebsiteStatus =
  mapPosOrderStatusToWebsiteStatus;
module.exports.ORDER_STATUS_GROUPS = ORDER_STATUS_GROUPS;
module.exports.ORDER_STATUS_STOCK = ORDER_STATUS_STOCK;
module.exports.getOrderStatusStockEffect = getOrderStatusStockEffect;
module.exports.getOrderStatusStockAction = getOrderStatusStockAction;
