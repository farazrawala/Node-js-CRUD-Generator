const mongoose = require("mongoose");

const modelSchema = new mongoose.Schema(
  {
    integration_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "integration",
      field_name: "Integration",
    },
    product_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "product",
      field_name: "Product",
    },
    category_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "category",
      field_name: "Category",
    },
    brand_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "brands",
      field_name: "Brand",
    },
    order_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "order",
      field_name: "Order",
    },
    /**
     * Queue job type. Worker runs execute-process for each row.
     * fetch_* / pull_* = store → POS. sync_* / push_* = POS → store.
     */
    action: {
      type: String,
      required: true,
      enum: [
        // Products
        "fetch_products", // Alias of fetch_product: import product page(s) from the store.
        "fetch_product", // Import product(s) from the store into POS.
        "sync_product", // Push one POS product to the store.
        "delete_product", // Delete the linked product on the store.

        // Categories
        "fetch_category", // Import categories from the store into POS.
        "sync_category", // Push one POS category to the store.
        "delete_category", // Delete the linked category on the store.

        // Brands
        "fetch_brand", // Import brands from the store into POS.
        "sync_brand", // Push one POS brand to the store.
        "delete_brand", // Delete the linked brand on the store.

        // Orders
        "fetch_order", // Import order page(s) from the store into POS.
        "fetch_latest_order", // Recurring pull of recent store orders (uses next_run_at).
        "pull_order", // Refresh an existing POS order from the store.
        "push_order", // Push one POS order (status/fields) back to the store.
        "push_order_tracking", // Push shipment / tracking status for one order to the store.
        "delete_order", // Delete the linked order on the store.
        "fetch_courier_status", // Live-fetch courier tracking for one order and update OMS status fields.

        // BigCommerce product reset (two-step)
        "queue_bigcommerce_product_reset", // Enqueue reset work for a BigCommerce product.
        "apply_bigcommerce_product_reset", // Apply the queued BigCommerce product reset.
      ],
      field_name: "Action",
    },
    count: {
      type: Number,
      field_name: "Count",
      default: 0,
    },
    page: {
      type: Number,
      field_name: "Price",
      default: 1,
    },
    offset: {
      type: Number,
      default: 0,
      field_name: "Offset",
    },
    limit: {
      type: Number,
      field_name: "Limit",
      default: 1,
    },
    priority: {
      type: Number,
      field_name: "Priority",
      default: 100,
    },
    remarks: {
      type: String,
      field_name: "Remarks",
    },
    hits: {
      type: Number,
      field_name: "Hits",
      default: 0,
    },
    // Repeating jobs (fetch_latest_order): the queue worker skips the row until this time.
    next_run_at: {
      type: Date,
      default: null,
      field_name: "Next Run At",
    },
    progress: {
      type: String,
      required: true,
      enum: ["not_started", "started", "completed", "failed","added_new"],
      default: "not_started",
      field_name: "Progress",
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
      enum: ["active", "inactive", "completed", "failed", "pending"],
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

/**
 * On insert: if the same product_id + action already has progress not_started,
 * mark those rows as added_new (superseded) then allow the new insert.
 */
modelSchema.pre("save", async function markSupersededNotStarted() {
  if (!this.isNew || !this.product_id) {
    return;
  }

  const filter = {
    product_id: this.product_id,
    action: this.action,
    progress: "not_started",
    deletedAt: null,
  };
  if (this.company_id) {
    filter.company_id = this.company_id;
  }
  if (this._id) {
    filter._id = { $ne: this._id };
  }

  const existing = await this.constructor
    .find(filter)
    .select("_id company_id")
    .lean();

  if (!existing.length) {
    return;
  }

  await this.constructor.updateMany(
    { _id: { $in: existing.map((row) => row._id) } },
    { $set: { progress: "added_new" } },
  );

  try {
    const { releaseProcessFromQueue } = require("../utils/processQueue");
    await Promise.all(
      existing.map((row) => releaseProcessFromQueue(row).catch(() => false)),
    );
  } catch (err) {
    console.warn(
      "[process] release superseded not_started:",
      err?.message || err,
    );
  }
});

modelSchema.post("save", function onProcessSaved(doc) {
  const { syncProcessQueueOnSave } = require("../utils/processQueue");
  syncProcessQueueOnSave(doc).catch((err) => {
    console.warn("[process-queue] sync on save:", err?.message || err);
  });
  if (doc?.company_id) {
    scheduleCompanyProcessPrune(doc.company_id);
  }
});

modelSchema.index(
  { company_id: 1, deletedAt: 1, progress: 1, createdAt: 1 },
  { name: "company_process_prune" },
);

const MODEL = mongoose.model("process", modelSchema);

/** Visible process rows kept per company (oldest finished rows are soft-deleted). */
const PROCESS_ROWS_PER_COMPANY = Math.max(
  1,
  Number(process.env.PROCESS_ROWS_PER_COMPANY) || 1000,
);

const FINISHED_PROGRESS = ["completed", "failed", "added_new"];
const pruneInFlight = new Map();
const pruneTimers = new Map();

/**
 * Soft-delete oldest finished process rows so a company stays at most `keep`
 * visible rows. Active queue rows (not_started / started) are left alone.
 * @param {import("mongoose").Types.ObjectId|string} companyId
 * @param {{ keep?: number }} [options]
 */
async function pruneCompanyProcessLimit(companyId, options = {}) {
  const keep = Math.max(1, Number(options.keep) || PROCESS_ROWS_PER_COMPANY);
  if (!companyId) return { pruned: 0, keep };

  const key = String(companyId);
  if (pruneInFlight.has(key)) return pruneInFlight.get(key);

  const run = (async () => {
    try {
      const filter = { company_id: companyId, deletedAt: null };
      const total = await MODEL.countDocuments(filter);
      if (total <= keep) return { pruned: 0, keep, total };

      const excess = total - keep;
      const victims = await MODEL.find({
        ...filter,
        progress: { $in: FINISHED_PROGRESS },
      })
        .sort({ createdAt: 1, _id: 1 })
        .limit(excess)
        .select("_id")
        .lean();

      if (!victims.length) return { pruned: 0, keep, total };

      const ids = victims.map((row) => row._id);
      await MODEL.updateMany(
        { _id: { $in: ids } },
        { $set: { deletedAt: new Date(), status: "inactive" } },
      );
      return { pruned: ids.length, keep, total };
    } finally {
      pruneInFlight.delete(key);
    }
  })();

  pruneInFlight.set(key, run);
  return run;
}

/** Debounce prune so bulk creates only clean up once per company. */
function scheduleCompanyProcessPrune(companyId, delayMs = 2000) {
  if (!companyId) return;
  const key = String(companyId);
  if (pruneTimers.has(key)) return;
  const timer = setTimeout(() => {
    pruneTimers.delete(key);
    pruneCompanyProcessLimit(companyId).catch((err) => {
      console.warn(
        "[process] company row prune failed:",
        err?.message || err,
      );
    });
  }, Math.max(0, Number(delayMs) || 0));
  pruneTimers.set(key, timer);
}

MODEL.pruneCompanyProcessLimit = pruneCompanyProcessLimit;
MODEL.scheduleCompanyProcessPrune = scheduleCompanyProcessPrune;
MODEL.PROCESS_ROWS_PER_COMPANY = PROCESS_ROWS_PER_COMPANY;

module.exports = MODEL;
