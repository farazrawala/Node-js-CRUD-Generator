const mongoose = require("mongoose");
const ProcessModel = require("../models/process");
const Category = require("../models/category");
const Brand = require("../models/brands");
const Product = require("../models/product");
const Order = require("../models/order");
const Company = require("../models/company");
const User = require("../models/user");
const WarehouseInventory = require("../models/warehouse_inventory");
const { createApplicationLog } = require("./applicationLogs");
const { applyOrderOutboundLines } = require("../controllers/order");
const {
  allowAddToCartWhenStockInsufficient,
} = require("./companyProductSettings");
const SyncCategory = require("../models/sync_category");
const SyncBrand = require("../models/sync_brand");
const SyncProduct = require("../models/sync_product");
const { coalesceObjectId } = require("./modelHelper");
const { invalidateModuleListCaches } = require("./redisCache");
const { recordOrderStatusUpdate } = require("./orderStatusHistory");
const { releaseProcessFromQueue } = require("./processQueue");
const {
  findIntegrationIfActive,
  logIntegrationInactiveSkip,
} = require("./integrationActiveGuard");

/**
 * Stock qty to push during sync_product.
 * Uses the greater of:
 *   - sum of active warehouse_inventory.quantity
 *   - product.origin_qty
 *
 * @param {Array<string|import("mongoose").Types.ObjectId>} productIds
 * @param {string|import("mongoose").Types.ObjectId|null} companyId
 * @returns {Promise<Map<string, {
 *   quantity: number,
 *   source: "origin_qty" | "warehouse_inventory.quantity",
 *   origin_qty: number,
 *   warehouse_qty: number,
 * }>>}
 */
async function resolveSyncStockTotals(productIds, companyId, integrationId = null) {
  const stockMap = await resolveLiveSyncStockTotals(productIds, companyId);
  const integId = coalesceObjectId(integrationId);
  if (!integId || !stockMap.size) return stockMap;
  try {
    await applyFakeStockOverrides(stockMap, integId, companyId);
  } catch (error) {
    console.warn("Failed to apply fake stock for product sync:", error?.message);
  }
  return stockMap;
}

/**
 * sync_product.fake_stock: push a fixed quantity to this store instead of live
 * stock. A variation without its own mapping row inherits its parent's setting.
 */
async function applyFakeStockOverrides(stockMap, integrationId, companyId) {
  const ids = [...stockMap.keys()].map((id) => coalesceObjectId(id)).filter(Boolean);
  const products = await Product.find({ _id: { $in: ids } })
    .select("_id parent_product_id")
    .lean();
  const parentOf = new Map(
    products
      .filter((p) => p.parent_product_id)
      .map((p) => [String(p._id), String(p.parent_product_id)]),
  );
  const lookupIds = [...new Set([...ids.map(String), ...parentOf.values()])];
  const filter = {
    integration_id: integrationId,
    product_id: { $in: lookupIds },
    deletedAt: null,
  };
  const scopedCompanyId = coalesceObjectId(companyId);
  if (scopedCompanyId) filter.company_id = scopedCompanyId;
  const rows = await SyncProduct.find(filter)
    .select("product_id fake_stock fake_stock_qty")
    .lean();
  const rowByProduct = new Map(rows.map((r) => [String(r.product_id), r]));
  for (const [id, entry] of stockMap) {
    const row = rowByProduct.get(id) || rowByProduct.get(parentOf.get(id));
    if (!row?.fake_stock) continue;
    const qty = Math.max(0, Number(row.fake_stock_qty) || 0);
    stockMap.set(id, { ...entry, quantity: qty, source: "fake_stock" });
  }
}

async function resolveLiveSyncStockTotals(productIds, companyId) {
  const ids = (Array.isArray(productIds) ? productIds : [])
    .map((id) => coalesceObjectId(id))
    .filter(Boolean);
  if (!ids.length) {
    return new Map();
  }

  const matchFilter = {
    product_id: { $in: ids },
    status: "active",
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  };
  const scopedCompanyId = coalesceObjectId(companyId);
  if (scopedCompanyId) {
    matchFilter.company_id = scopedCompanyId;
  }

  const warehouseByProduct = new Map();
  try {
    const grouped = await WarehouseInventory.aggregate([
      { $match: matchFilter },
      { $group: { _id: "$product_id", total: { $sum: "$quantity" } } },
    ]);
    for (const row of grouped) {
      warehouseByProduct.set(String(row._id), Number(row.total) || 0);
    }
  } catch (error) {
    console.warn(
      "Failed to aggregate warehouse inventory for product sync:",
      error?.message,
    );
  }

  const stockMap = new Map();
  try {
    const products = await Product.find({
      _id: { $in: ids },
      deletedAt: null,
    })
      .select("_id origin_qty")
      .lean();

    const seen = new Set();
    for (const row of products) {
      const id = String(row._id);
      seen.add(id);
      const warehouseQty = Number(warehouseByProduct.get(id)) || 0;
      const originQty = Number(row.origin_qty) || 0;
      const useOrigin = originQty >= warehouseQty && originQty > 0;
      stockMap.set(id, {
        quantity: useOrigin ? originQty : warehouseQty,
        source: useOrigin ? "origin_qty" : "warehouse_inventory.quantity",
        origin_qty: originQty,
        warehouse_qty: warehouseQty,
      });
    }

    for (const id of ids) {
      const key = String(id);
      if (seen.has(key)) continue;
      const warehouseQty = Number(warehouseByProduct.get(key)) || 0;
      stockMap.set(key, {
        quantity: warehouseQty,
        source: "warehouse_inventory.quantity",
        origin_qty: 0,
        warehouse_qty: warehouseQty,
      });
    }
  } catch (error) {
    console.warn(
      "Failed to apply origin_qty vs warehouse stock for product sync:",
      error?.message,
    );
    for (const id of ids) {
      const key = String(id);
      if (stockMap.has(key)) continue;
      const warehouseQty = Number(warehouseByProduct.get(key)) || 0;
      stockMap.set(key, {
        quantity: warehouseQty,
        source: "warehouse_inventory.quantity",
        origin_qty: 0,
        warehouse_qty: warehouseQty,
      });
    }
  }

  return stockMap;
}

function syncStockQuantity(stockMap, productId) {
  const row = stockMap?.get(String(productId));
  if (row == null) return 0;
  if (typeof row === "number") return Number(row) || 0;
  return Number(row.quantity) || 0;
}

const SYNC_QTY_FIELD_LABELS = {
  origin_qty: "Origin Quantity",
  "warehouse_inventory.quantity": "Warehouse Quantity",
  fake_stock: "Fake Stock",
};

function syncQtyFieldLabel(source) {
  return SYNC_QTY_FIELD_LABELS[source] || source || "none";
}

/**
 * Compact remark: `qty field: Origin Quantity (1487, 1992)`.
 */
function formatSyncStockFieldRemark(stockMap, productIds) {
  const ids = (Array.isArray(productIds) ? productIds : [productIds])
    .map((id) => String(id || ""))
    .filter(Boolean);
  const rows = ids
    .map((id) => stockMap?.get(id) || stockMap?.get(String(id)))
    .filter((row) => row && typeof row === "object");
  if (!rows.length) {
    return "qty field: none";
  }
  const sources = [...new Set(rows.map((row) => row.source))];
  if (sources.length === 1) {
    const qtys = rows.map((row) => row.quantity).join(", ");
    return `qty field: ${syncQtyFieldLabel(sources[0])} (${qtys})`;
  }
  return `qty field: ${rows
    .map((row) => `${syncQtyFieldLabel(row.source)}=${row.quantity}`)
    .join("; ")}`;
}

/** Same default as POS add-customer UI. */
const POS_DEFAULT_CUSTOMER_PASSWORD = "123456";

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function digitsOnlyPhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

/**
 * POS customer email: trimmed input, or "" when none was collected
 * (never generate a placeholder from the phone number).
 */
function resolvePosCustomerEmail(email) {
  return String(email || "").trim().toLowerCase();
}

/** User.phone is a digit string (max 13); never store as Number. */
function phoneToStoredValue(phone) {
  const digits = digitsOnlyPhone(phone).slice(0, 13);
  return digits || undefined;
}

/** Phone variants for match (exact, with/without country code, last 10 digits). */
function phoneMatchCandidates(phone) {
  const digits = digitsOnlyPhone(phone);
  if (!digits) return [];
  const variants = new Set([digits, digits.slice(0, 13)]);
  if (digits.startsWith("0") && digits.length > 1) {
    variants.add(digits.slice(1));
  }
  if (digits.startsWith("92") && digits.length > 2) {
    variants.add(digits.slice(2));
    variants.add(`0${digits.slice(2)}`);
  }
  if (digits.length === 10) {
    variants.add(`92${digits}`);
    variants.add(`0${digits}`);
  }
  if (digits.length === 11 && digits.startsWith("0")) {
    variants.add(`92${digits.slice(1)}`);
  }
  return [...variants].filter((v) => v && v.length >= 7).slice(0, 12);
}

/**
 * Map remote store shipping/billing into POS order address fields.
 * Prefers shipping address; falls back to billing.
 * Street stays in `address`; city/state/zip/country are separate columns.
 *
 * @param {object} remoteOrder
 * @param {"shopify"|"woocommerce"} store
 * @returns {{ address: string, city: string, state: string, zip: string, country: string }}
 */
function mapRemoteOrderAddressFields(remoteOrder, store) {
  const storeKey = String(store || "").toLowerCase();
  let street1 = "";
  let street2 = "";
  let city = "";
  let state = "";
  let zip = "";
  let country = "";

  if (storeKey === "shopify") {
    const shipping = remoteOrder?.shipping_address || {};
    const billing = remoteOrder?.billing_address || {};
    const src =
      shipping.address1 || shipping.city || shipping.zip ? shipping : billing;
    street1 = String(src.address1 || "").trim();
    street2 = String(src.address2 || "").trim();
    city = String(src.city || "").trim();
    state = String(src.province || src.province_code || "").trim();
    zip = String(src.zip || "").trim();
    country = String(src.country || src.country_code || "").trim();
  } else if (storeKey === "daraz") {
    const shipping = remoteOrder?.address_shipping || remoteOrder?.shipping || {};
    const billing = remoteOrder?.address_billing || remoteOrder?.billing || {};
    const src =
      shipping.address1 || shipping.address_1 || shipping.city ?
        shipping
      : billing;
    street1 = String(src.address1 || src.address_1 || "").trim();
    street2 = String(src.address2 || src.address_2 || "").trim();
    city = String(src.city || "").trim();
    state = String(
      src.address5 || src.state || src.province || "",
    ).trim();
    zip = String(src.post_code || src.postcode || src.zip || "").trim();
    country = String(src.country || "PK").trim();
  } else {
    // WooCommerce (and default)
    const shipping = remoteOrder?.shipping || {};
    const billing = remoteOrder?.billing || {};
    const src =
      shipping.address_1 || shipping.city || shipping.postcode ?
        shipping
      : billing;
    street1 = String(src.address_1 || "").trim();
    street2 = String(src.address_2 || "").trim();
    city = String(src.city || "").trim();
    state = String(src.state || "").trim();
    zip = String(src.postcode || "").trim();
    country = String(src.country || "").trim();
  }

  const address = [street1, street2].filter(Boolean).join(", ");
  return { address, city, state, zip, country };
}

/**
 * Local address completeness check (same spirit as OMS validate-address tagging).
 * Incomplete when score &lt; 70, invalid, or house/building number is missing.
 */
function isIncompleteOrderAddress(addressFields = {}) {
  const address = String(addressFields?.address ?? "").trim();
  const city = String(addressFields?.city ?? "").trim();
  const zip = String(addressFields?.zip ?? "").trim();
  const country = String(addressFields?.country ?? "").trim();

  // Fast path: empty / landmark-only shipping lines are always incomplete.
  if (!address) return true;
  if (
    /^\s*near\b/i.test(address) &&
    !/\d/.test(address) &&
    !/\b(?:house|hous|plot|flat|flt|apt|apartment|unit|suite)\b/i.test(address)
  ) {
    return true;
  }

  try {
    const {
      validateOrderAddressFields,
    } = require("../validators/addressValidator");
    const result = validateOrderAddressFields({
      address,
      city,
      state: addressFields.state,
      zip,
      country,
    });
    if (!result) return true;
    if (Number(result.score) < 70) return true;
    if (result.isValid === false) return true;
    if (
      Array.isArray(result.missingFields) &&
      result.missingFields.includes("house")
    ) {
      return true;
    }
    return false;
  } catch (err) {
    console.warn(
      "[order-import] address completeness check failed:",
      err?.message || err,
    );
    // Fail closed — still tag so ops can review rather than silently skipping.
    return true;
  }
}

/**
 * Add `incomplete_address` tag when shipping address looks incomplete.
 * Does not remove the tag (manual / validate-address flow owns removal).
 */
async function applyIncompleteAddressTagIfNeeded(orderId, addressFields) {
  const oid = coalesceObjectId(orderId);
  if (!oid) return false;
  if (!isIncompleteOrderAddress(addressFields)) return false;

  const OrderModel = require("../models/order");
  if (
    !Array.isArray(OrderModel.ORDER_TAG_VALUES) ||
    !OrderModel.ORDER_TAG_VALUES.includes("incomplete_address")
  ) {
    return false;
  }

  await OrderModel.updateOne(
    { _id: oid },
    { $addToSet: { tags: "incomplete_address" } },
  );
  return true;
}

/** Shopify `note` / WooCommerce `customer_note` for the POS invoice Note field. */
function remoteOrderCustomerNote(remoteOrder, store) {
  if (!remoteOrder || typeof remoteOrder !== "object") return "";
  const storeKey = String(store || "").toLowerCase();
  const candidates =
    storeKey === "shopify" ?
      [
        remoteOrder.note,
        remoteOrder.customer_note,
        remoteOrder.order_note,
        remoteOrder.notes,
      ]
    : [
        remoteOrder.customer_note,
        remoteOrder.note,
        remoteOrder.order_note,
        remoteOrder.notes,
        remoteOrder.remarks,
        remoteOrder.buyer_note,
      ];
  for (const value of candidates) {
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

/**
 * Customer name, email and phone from a Shopify order. Draft orders often have
 * no billing/shipping address, so fall back to the customer record and its
 * default address.
 */
function shopifyOrderContact(remoteOrder) {
  const billing = remoteOrder?.billing_address || {};
  const shipping = remoteOrder?.shipping_address || {};
  const customer = remoteOrder?.customer || {};
  const defaultAddress = customer.default_address || {};
  const firstFilled = (...values) => {
    for (const value of values) {
      const text = String(value ?? "").trim();
      if (text) return text;
    }
    return "";
  };
  const fullName = (row) =>
    firstFilled(
      [row.first_name, row.last_name].filter(Boolean).join(" "),
      row.name,
    );

  return {
    name: firstFilled(
      fullName(billing),
      fullName(shipping),
      fullName(customer),
      fullName(defaultAddress),
    ),
    email: firstFilled(
      remoteOrder?.email,
      remoteOrder?.contact_email,
      customer.email,
      billing.email,
      shipping.email,
    ),
    phone: firstFilled(
      billing.phone,
      shipping.phone,
      customer.phone,
      remoteOrder?.phone,
      defaultAddress.phone,
    ),
  };
}

async function findPosCustomerByPhone(company_id, phone) {
  const phoneCandidates = phoneMatchCandidates(phone);
  if (!phoneCandidates.length) return null;

  const last10 = digitsOnlyPhone(phone).slice(-10);
  const phoneOr = [{ phone: { $in: phoneCandidates } }];
  if (last10.length >= 7) {
    phoneOr.push({
      phone: { $regex: `${escapeRegex(last10)}$` },
    });
  }
  return User.findOne({
    company_id,
    deletedAt: null,
    role: "CUSTOMER",
    $or: phoneOr,
  })
    .select("_id")
    .lean();
}

/**
 * Find or create a POS customer for an imported online order.
 * 1) Order has a phone: match a CUSTOMER by phone, else create a new one.
 *    Email is not used to match here; a shared address (info@...) would
 *    attach the order to someone else.
 * 2) No phone: match a CUSTOMER by email, else create a new one.
 * Returns user `_id` or null (order import continues without customer_id).
 */
async function findOrCreatePosCustomerFromBilling({
  name,
  email,
  phone,
  companyId,
  createdBy,
}) {
  const company_id = coalesceObjectId(companyId);
  if (!company_id) return null;

  const phoneDigits = phoneToStoredValue(phone);
  const phoneCandidates = phoneMatchCandidates(phone);
  let resolvedEmail = resolvePosCustomerEmail(email);
  const displayName =
    String(name || "").trim() ||
    resolvedEmail.split("@")[0] ||
    phoneDigits ||
    "Online customer";
  const actor = coalesceObjectId(createdBy);

  if (phoneCandidates.length) {
    const byPhone = await findPosCustomerByPhone(company_id, phone);
    if (byPhone?._id) return byPhone._id;
  } else if (resolvedEmail) {
    const existing = await User.findOne({
      company_id,
      email: resolvedEmail,
      deletedAt: null,
      role: "CUSTOMER",
    })
      .select("_id")
      .lean();
    if (existing?._id) return existing._id;
  }

  // Emails are unique across all users (deleted ones too): when another
  // account has it, create the customer without email.
  if (resolvedEmail) {
    const emailTaken = await User.findOne({ email: resolvedEmail })
      .select("_id")
      .lean();
    if (emailTaken?._id) resolvedEmail = "";
  }

  // 3) Create
  try {
    const payload = {
      name: displayName,
      password: POS_DEFAULT_CUSTOMER_PASSWORD,
      role: ["CUSTOMER"],
      company_id,
      status: "active",
    };
    if (resolvedEmail) payload.email = resolvedEmail;
    if (phoneDigits) payload.phone = phoneDigits;
    if (actor) payload.created_by = actor;

    const created = await User.create(payload);
    return created._id;
  } catch (err) {
    if (err?.code === 11000) {
      // Race: same rule as above — phone when there is one, else email
      if (phoneCandidates.length) {
        const byPhone = await findPosCustomerByPhone(company_id, phone);
        if (byPhone?._id) return byPhone._id;
      } else if (resolvedEmail) {
        const again = await User.findOne({
          company_id,
          email: resolvedEmail,
          deletedAt: null,
          role: "CUSTOMER",
        })
          .select("_id")
          .lean();
        if (again?._id) return again._id;
      }

      // Last resort: create again without email (email clash, never a placeholder)
      try {
        const created = await User.create({
          name: displayName,
          password: POS_DEFAULT_CUSTOMER_PASSWORD,
          role: ["CUSTOMER"],
          company_id,
          status: "active",
          ...(phoneDigits ? { phone: phoneDigits } : {}),
          ...(actor ? { created_by: actor } : {}),
        });
        return created._id;
      } catch (retryErr) {
        console.error(
          "[fetch_order] Failed to create POS customer (retry):",
          retryErr?.message || retryErr,
        );
        return null;
      }
    }
    console.error(
      "[fetch_order] Failed to create POS customer:",
      err?.message || err,
      err?.errors ? JSON.stringify(err.errors) : "",
    );
    return null;
  }
}

function categorySlugFromName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function resolveCompanyId(process) {
  return coalesceObjectId(process?.company_id?._id || process?.company_id);
}

/** Company `default_cash_account` for fetched/pulled POS “Receive in account”. */
async function resolveCompanyDefaultCashAccountId(companyId) {
  const cid = coalesceObjectId(companyId);
  if (!cid) return null;
  const company = await Company.findOne({
    _id: cid,
    status: "active",
    deletedAt: null,
  })
    .select("default_cash_account")
    .lean();
  return coalesceObjectId(company?.default_cash_account);
}

/** Company Shopify payment receive-in defaults (COD / bank / paid online / cash). */
async function resolveCompanyShopifyPaymentAccounts(companyId) {
  const cid = coalesceObjectId(companyId);
  if (!cid) {
    return {
      cash: null,
      cod: null,
      bank_transfer: null,
      paid_online: null,
    };
  }
  const company = await Company.findOne({
    _id: cid,
    status: "active",
    deletedAt: null,
  })
    .select(
      "default_cash_account default_cod_account default_cod_account_id default_bank_transfer default_paid_online",
    )
    .lean();
  return {
    cash: coalesceObjectId(company?.default_cash_account),
    cod:
      coalesceObjectId(company?.default_cod_account) ||
      coalesceObjectId(company?.default_cod_account_id),
    bank_transfer: coalesceObjectId(company?.default_bank_transfer),
    paid_online: coalesceObjectId(company?.default_paid_online),
  };
}

/** Company `default_cod_account` / `default_cod_account_id` for Shopify Cash on Delivery orders. */
async function resolveCompanyDefaultCodAccountId(companyId) {
  const accounts = await resolveCompanyShopifyPaymentAccounts(companyId);
  return accounts.cod;
}

function normalizeShopifyPaymentGatewayToken(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_\-()/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Shopify REST/GraphQL gateway labels on a remote order. */
function shopifyPaymentGatewayNames(remoteOrder) {
  const raw =
    remoteOrder?.payment_gateway_names ||
    remoteOrder?.paymentGatewayNames ||
    remoteOrder?.payment_gateways ||
    [];
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeShopifyPaymentGatewayToken).filter(Boolean);
}

/**
 * Classify Shopify checkout payment for POS account selection.
 * @returns {"cash_on_delivery"|"bank_transfer"|"paid_online"|"unknown"}
 */
function classifyShopifyPaymentMethod(remoteOrder) {
  const gateways = shopifyPaymentGatewayNames(remoteOrder);
  const fin = String(remoteOrder?.financial_status || "")
    .trim()
    .toLowerCase();

  const isCod = gateways.some(
    (g) =>
      g === "cod" ||
      g.includes("cash on delivery") ||
      /(^|\s)cod(\s|$)/.test(g),
  );
  if (isCod) return "cash_on_delivery";

  const isBank = gateways.some(
    (g) =>
      g.includes("bank transfer") ||
      g.includes("bank deposit") ||
      g.includes("wire transfer") ||
      g.includes("money order") ||
      g === "manual",
  );
  if (isBank) return "bank_transfer";

  const isOnlineGateway = gateways.some(
    (g) =>
      g.includes("shopify payments") ||
      g.includes("stripe") ||
      g.includes("paypal") ||
      g.includes("jazzcash") ||
      g.includes("easypaisa") ||
      g.includes("credit card") ||
      g.includes("debit card") ||
      g.includes("bogus"),
  );
  if (isOnlineGateway || fin === "paid" || fin === "partially_paid") {
    return "paid_online";
  }

  return "unknown";
}

/**
 * POS receive-in account for a Shopify order:
 * COD → `default_cod_account` (falls back to `default_cod_account_id`)
 * bank transfer → `default_bank_transfer`
 * paid online → `default_paid_online`
 * fallback → `default_cash_account`
 */
async function resolveShopifyPosPaymentAccountId(companyId, remoteOrder) {
  const payment_method = classifyShopifyPaymentMethod(remoteOrder);
  const accounts = await resolveCompanyShopifyPaymentAccounts(companyId);
  if (payment_method === "cash_on_delivery" && accounts.cod) {
    return { accountId: accounts.cod, payment_method };
  }
  if (payment_method === "bank_transfer" && accounts.bank_transfer) {
    return { accountId: accounts.bank_transfer, payment_method };
  }
  if (payment_method === "paid_online" && accounts.paid_online) {
    return { accountId: accounts.paid_online, payment_method };
  }
  return { accountId: accounts.cash, payment_method };
}

function resolveIntegrationId(process) {
  return coalesceObjectId(
    process?.integration_id?._id || process?.integration_id,
  );
}

/**
 * Map POS category ↔ store category (website id stored in refference_id).
 */
async function upsertSyncCategoryMapping({
  categoryId,
  integrationId,
  companyId,
  referenceId,
  createdBy,
}) {
  const category_id = coalesceObjectId(categoryId);
  const integration_id = coalesceObjectId(integrationId);
  const company_id = coalesceObjectId(companyId);
  const refference_id = String(referenceId ?? "").trim();

  if (!category_id || !integration_id || !company_id || !refference_id) {
    return null;
  }

  const actor = coalesceObjectId(createdBy);
  const filter = {
    category_id,
    integration_id,
    company_id,
    deletedAt: null,
  };

  const existing = await SyncCategory.findOne(filter).lean();
  if (existing) {
    if (String(existing.refference_id) === refference_id) {
      return existing;
    }
    return SyncCategory.findByIdAndUpdate(
      existing._id,
      {
        refference_id,
        status: "active",
        updated_by: actor,
      },
      { new: true },
    ).lean();
  }

  return SyncCategory.create({
    category_id,
    integration_id,
    company_id,
    refference_id,
    status: "active",
    created_by: actor,
  });
}

/** Map POS brand ↔ store brand (website id in refference_id). */
async function upsertSyncBrandMapping({
  brandId,
  integrationId,
  companyId,
  referenceId,
  createdBy,
}) {
  const brand_id = coalesceObjectId(brandId);
  const integration_id = coalesceObjectId(integrationId);
  const company_id = coalesceObjectId(companyId);
  const refference_id = String(referenceId ?? "").trim();

  if (!brand_id || !integration_id || !company_id || !refference_id) {
    return null;
  }

  const actor = coalesceObjectId(createdBy);
  const filter = {
    brand_id,
    integration_id,
    company_id,
    deletedAt: null,
  };

  const existing = await SyncBrand.findOne(filter).lean();
  if (existing) {
    if (String(existing.refference_id) === refference_id) {
      return existing;
    }
    return SyncBrand.findByIdAndUpdate(
      existing._id,
      {
        refference_id,
        status: "active",
        updated_by: actor,
      },
      { new: true },
    ).lean();
  }

  return SyncBrand.create({
    brand_id,
    integration_id,
    company_id,
    refference_id,
    status: "active",
    created_by: actor,
  });
}

/** Map POS product ↔ store product (website id in refference_id). */
function normalizeSyncProductType(value) {
  return String(value ?? "").trim().toLowerCase() === "variable" ?
      "Variable"
    : "Single";
}

async function upsertSyncProductMapping({
  productId,
  integrationId,
  companyId,
  referenceId,
  createdBy,
  productType,
  req = null,
}) {
  const product_id = coalesceObjectId(productId);
  const integration_id = coalesceObjectId(integrationId);
  const company_id = coalesceObjectId(companyId);
  const refference_id = String(referenceId ?? "").trim();

  if (!product_id || !integration_id || !company_id || !refference_id) {
    return null;
  }

  const activeIntegration = await findIntegrationIfActive(
    integration_id,
    company_id,
  );
  if (!activeIntegration) {
    await logIntegrationInactiveSkip(req, {
      action: "sync_product_mapping",
      integrationId: integration_id,
      companyId: company_id,
      productId: product_id,
      createdBy,
      message:
        "Skipped sync_product mapping create/update: integration is inactive",
      extra: {
        source: "upsertSyncProductMapping",
        refference_id,
      },
    });
    return null;
  }

  // Fall back to the POS product's own type when the caller doesn't supply one,
  // so the mapping row always reflects the current product_type.
  let resolvedType = productType;
  if (resolvedType == null) {
    const productDoc = await Product.findById(product_id)
      .select("product_type")
      .lean();
    resolvedType = productDoc?.product_type;
  }
  const product_type = normalizeSyncProductType(resolvedType);

  const actor = coalesceObjectId(createdBy);
  const filter = {
    product_id,
    integration_id,
    company_id,
    deletedAt: null,
  };

  const existing = await SyncProduct.findOne(filter).lean();
  if (existing) {
    if (
      String(existing.refference_id) === refference_id &&
      existing.product_type === product_type
    ) {
      return existing;
    }
    const updated = await SyncProduct.findByIdAndUpdate(
      existing._id,
      {
        refference_id,
        product_type,
        status: "active",
        updated_by: actor,
      },
      { new: true },
    ).lean();
    await invalidateModuleListCaches(company_id, "sync_product");
    return updated;
  }

  const created = await SyncProduct.create({
    product_id,
    integration_id,
    company_id,
    refference_id,
    product_type,
    status: "active",
    created_by: actor,
  });
  // Worker writes bypass the generic controller, so clear the cached
  // sync_product/get-all responses here or the product list stays stale.
  await invalidateModuleListCaches(company_id, "sync_product");
  return created;
}

/**
 * POS ids for a variable family: the Variable parent plus every child.
 * A Single product with no variable parent returns only itself.
 */
async function resolveVariableFamilyProductIds(productId, companyId) {
  const product_id = coalesceObjectId(productId);
  if (!product_id) return [];

  const productFilter = { _id: product_id, deletedAt: null };
  const company_id = coalesceObjectId(companyId);
  if (company_id) productFilter.company_id = company_id;

  const product = await Product.findOne(productFilter)
    .select("product_type parent_product_id")
    .lean();
  if (!product) return [product_id];

  const type = String(product.product_type || "")
    .trim()
    .toLowerCase();
  const parentRef = coalesceObjectId(product.parent_product_id);
  const isSelfParent =
    parentRef && String(parentRef) === String(product_id);

  let rootId = product_id;
  if (parentRef && !isSelfParent) {
    const parentFilter = { _id: parentRef, deletedAt: null };
    if (company_id) parentFilter.company_id = company_id;
    const parent = await Product.findOne(parentFilter)
      .select("product_type")
      .lean();
    if (
      parent &&
      String(parent.product_type || "")
        .trim()
        .toLowerCase() === "variable"
    ) {
      rootId = parentRef;
    } else {
      return [product_id];
    }
  } else if (type !== "variable") {
    return [product_id];
  }

  const childFilter = {
    parent_product_id: rootId,
    deletedAt: null,
    _id: { $ne: rootId },
  };
  if (company_id) childFilter.company_id = company_id;

  const children = await Product.find(childFilter).select("_id").lean();
  return [rootId, ...children.map((row) => row._id)].filter(Boolean);
}

/**
 * Soft-unlink a POS product from a store integration (does not delete the
 * remote Shopify/WooCommerce product). Cancels queued sync_product jobs so
 * they cannot recreate the mapping.
 *
 * Variable products unlink the parent mapping and every child variation
 * mapping for the same store.
 */
async function unlinkSyncProductMapping({
  mappingId,
  productId,
  integrationId,
  companyId,
  updatedBy,
} = {}) {
  const mapping_id = coalesceObjectId(mappingId);
  const product_id = coalesceObjectId(productId);
  const integration_id = coalesceObjectId(integrationId);
  const company_id = coalesceObjectId(companyId);
  const actor = coalesceObjectId(updatedBy);

  if (!mapping_id && (!product_id || !integration_id)) {
    return {
      ok: false,
      status: 400,
      error: "product_id and integration_id are required (or pass mapping _id)",
    };
  }

  const filter = { deletedAt: null };
  if (mapping_id) filter._id = mapping_id;
  if (product_id) filter.product_id = product_id;
  if (integration_id) filter.integration_id = integration_id;
  if (company_id) filter.company_id = company_id;

  const existing = await SyncProduct.findOne(filter);
  if (!existing) {
    return {
      ok: false,
      status: 404,
      error: "Store mapping not found",
    };
  }

  const familyIds = await resolveVariableFamilyProductIds(
    existing.product_id,
    existing.company_id || company_id,
  );
  const productIdsToUnlink = familyIds.length
    ? familyIds
    : [existing.product_id];

  const now = new Date();
  const update = {
    deletedAt: now,
    status: "inactive",
  };
  if (actor) update.updated_by = actor;

  const mappingFilter = {
    deletedAt: null,
    product_id: { $in: productIdsToUnlink },
    integration_id: existing.integration_id,
  };
  if (existing.company_id) {
    mappingFilter.company_id = existing.company_id;
  }

  const mappingResult = await SyncProduct.updateMany(mappingFilter, {
    $set: update,
  });
  const mapping = await SyncProduct.findById(existing._id).lean();

  const pendingFilter = {
    product_id: { $in: productIdsToUnlink },
    integration_id: existing.integration_id,
    action: "sync_product",
    progress: "not_started",
    deletedAt: null,
  };
  if (existing.company_id) {
    pendingFilter.company_id = existing.company_id;
  }

  const pending = await ProcessModel.find(pendingFilter)
    .select("_id company_id")
    .lean();
  let cancelled_processes = 0;
  if (pending.length) {
    await ProcessModel.updateMany(
      { _id: { $in: pending.map((row) => row._id) } },
      {
        $set: {
          status: "inactive",
          progress: "added_new",
          remarks: "Cancelled: product unlinked from store",
          ...(actor ? { updated_by: actor } : {}),
        },
      },
    );
    await Promise.all(
      pending.map((row) => releaseProcessFromQueue(row).catch(() => false)),
    );
    cancelled_processes = pending.length;
  }

  return {
    ok: true,
    mapping,
    cancelled_processes,
    unlinked_count:
      mappingResult.modifiedCount ?? mappingResult.nModified ?? 0,
    unlinked_product_ids: productIdsToUnlink.map(String),
  };
}

async function findPosProductBySyncReference(
  integrationId,
  companyId,
  referenceId,
) {
  const integration_id = coalesceObjectId(integrationId);
  const company_id = coalesceObjectId(companyId);
  const refference_id = String(referenceId ?? "").trim();

  if (!integration_id || !company_id || !refference_id) {
    return null;
  }

  const row = await SyncProduct.findOne({
    integration_id,
    company_id,
    refference_id,
    status: "active",
    deletedAt: null,
  }).lean();

  if (!row?.product_id) {
    return null;
  }

  return Product.findOne({
    _id: coalesceObjectId(row.product_id),
    deletedAt: null,
  }).lean();
}

function orderExternalRef(platform, remoteId) {
  const id = String(remoteId ?? "").trim();
  if (!id) {
    return "";
  }
  return `${platform}:order:${id}`;
}

function resolveIntegrationOrderId(store, remoteOrder, remoteId) {
  if (store === "woocommerce") {
    const orderNo = remoteOrder?.number;
    if (orderNo != null && String(orderNo).trim() !== "") {
      return String(orderNo).trim();
    }
  }
  if (store === "shopify") {
    const orderNo = remoteOrder?.order_number ?? remoteOrder?.name;
    if (orderNo != null && String(orderNo).trim() !== "") {
      return String(orderNo).trim();
    }
  }
  if (store === "daraz") {
    const orderNo = remoteOrder?.order_number ?? remoteOrder?.order_id;
    if (orderNo != null && String(orderNo).trim() !== "") {
      return String(orderNo).trim();
    }
  }
  return remoteId != null ? String(remoteId).trim() : "";
}

async function findExistingOrderByExternalRef(
  companyId,
  externalRef,
  integrationId,
) {
  const company_id = coalesceObjectId(companyId);
  const integration_id = coalesceObjectId(integrationId);
  const description = String(externalRef ?? "").trim();
  if (!company_id || !description) {
    return null;
  }

  const filter = {
    company_id,
    description,
    deletedAt: null,
  };
  if (integration_id) {
    filter.integration_id = integration_id;
  }

  return Order.findOne(filter).lean();
}

async function findExistingImportedOrder(
  companyId,
  { externalRef, integrationId, integrationOrderId },
) {
  const byRef = await findExistingOrderByExternalRef(
    companyId,
    externalRef,
    integrationId,
  );
  if (byRef) {
    return byRef;
  }

  const company_id = coalesceObjectId(companyId);
  const integration_id = coalesceObjectId(integrationId);
  const integration_order_id = String(integrationOrderId ?? "").trim();
  if (!company_id || !integration_id || !integration_order_id) {
    return null;
  }

  return Order.findOne({
    company_id,
    integration_id,
    integration_order_id,
    deletedAt: null,
  }).lean();
}

/** Mongo duplicate-key (E11000) — used when unique import indexes race. */
function isMongoDuplicateKeyError(err) {
  if (!err || typeof err !== "object") return false;
  const code = Number(err.code);
  if (code === 11000 || code === 11001) return true;
  const msg = String(err.message || "");
  return /E11000|duplicate key/i.test(msg);
}

/**
 * Create an imported POS order, or return the existing row when a concurrent
 * import hits the unique external-ref / integration_order_id index.
 * @returns {Promise<{ order: object, created: boolean }>}
 */
async function createImportedPosOrderOrGetExisting(orderPayload) {
  try {
    const order = await Order.create(orderPayload);
    return { order, created: true };
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) {
      throw err;
    }
    const existing = await findExistingImportedOrder(orderPayload.company_id, {
      externalRef: orderPayload.description,
      integrationId: orderPayload.integration_id,
      integrationOrderId: orderPayload.integration_order_id,
    });
    if (!existing) {
      throw err;
    }
    return { order: existing, created: false };
  }
}

async function resolvePosProductForRemoteLine({
  integrationId,
  companyId,
  remoteProductId,
  remoteVariantId,
  sku,
  name,
  store,
}) {
  const integration_id = coalesceObjectId(integrationId);
  const company_id = coalesceObjectId(companyId);
  const storeKey = String(store || "").trim().toLowerCase();
  const productId =
    remoteProductId != null && remoteProductId !== "" ?
      String(remoteProductId).trim()
    : "";
  const variantId =
    remoteVariantId != null && remoteVariantId !== "" ?
      String(remoteVariantId).trim()
    : "";

  if (integration_id && (productId || variantId)) {
    if (productId && variantId) {
      const byComposite = await findPosProductBySyncReference(
        integration_id,
        company_id,
        `${productId}:${variantId}`,
      );
      if (byComposite) {
        return byComposite;
      }
    }

    if (variantId && (storeKey === "shopify" || storeKey === "woocommerce" || storeKey === "daraz")) {
      const byVariant = await findPosProductBySyncReference(
        integration_id,
        company_id,
        variantId,
      );
      if (byVariant) {
        return byVariant;
      }
    }

    if (productId) {
      const byProduct = await findPosProductBySyncReference(
        integration_id,
        company_id,
        productId,
      );
      if (byProduct) {
        return byProduct;
      }
    }
  }

  // Shopify and Daraz lines are identified by store product/variant ids.
  // SKU is not unique across colors on some stores, so it must not choose
  // the POS product.
  if (sku && storeKey !== "shopify" && storeKey !== "daraz") {
    const trimmedSku = String(sku).trim();
    const bySku = await findExistingProductBySku(trimmedSku, company_id);
    if (bySku) {
      return bySku;
    }
  }

  if (name) {
    return findExistingProductByName(name, company_id);
  }

  return null;
}

function resolveRemoteLineVariantId(line, store) {
  const storeKey = String(store || "").trim().toLowerCase();
  if (storeKey === "woocommerce") {
    return line?.variation_id;
  }
  if (storeKey === "daraz") {
    return line?.sku_id || line?.SkuId || line?.variation_id;
  }
  return line?.variant_id;
}

async function buildPosOrderLineItemsFromRemote(remoteOrder, store, ctx) {
  const { process, stats } = ctx;
  const companyId = ctx.companyId || resolveCompanyId(process);
  const integrationId = resolveIntegrationId(process);
  const storeKey = String(store || "").trim().toLowerCase();
  const lineItems =
    Array.isArray(remoteOrder?.line_items) ? remoteOrder.line_items : [];
  const orderItemsPayload = [];
  let linesSubtotal = 0;
  let linesSkipped = 0;
  let remoteBillableLines = 0;

  for (const line of lineItems) {
    const qty = Number(line?.quantity) || 0;
    const price = Number(line?.price) || 0;
    if (qty <= 0) {
      continue;
    }
    remoteBillableLines += 1;

    let product = await resolvePosProductForRemoteLine({
      integrationId,
      companyId,
      remoteProductId: line?.product_id,
      remoteVariantId: resolveRemoteLineVariantId(line, storeKey),
      sku: line?.sku,
      name: line?.name,
      store: storeKey,
    });

    // Store-specific fallback, e.g. Shopify creates the POS variation when the
    // line only matched its variable parent.
    if (typeof ctx.resolveMissingLineProduct === "function") {
      const replacement = await ctx.resolveMissingLineProduct(line, product);
      if (replacement?._id) {
        product = replacement;
      }
    }

    if (!product?._id) {
      linesSkipped += 1;
      if (stats) {
        stats.lines_skipped += 1;
      }
      continue;
    }

    const subtotal = Math.round(price * qty * 100) / 100;
    linesSubtotal += subtotal;
    orderItemsPayload.push({
      product_id: product._id,
      name: String(
        line?.name || product.product_name || product.name || "Item",
      ).trim(),
      price,
      qty,
      subtotal,
      company_id: companyId,
      origin_company_id:
        coalesceObjectId(product.fetch_from_company_id) || companyId,
      created_by: coalesceObjectId(
        process?.created_by?._id || process?.created_by,
      ),
      status: "active",
    });
  }

  if (linesSubtotal === 0) {
    linesSubtotal = fallbackRemoteOrderLinesSubtotal(remoteOrder, storeKey);
  }

  return {
    orderItemsPayload,
    linesSubtotal,
    linesSkipped,
    remoteBillableLines,
  };
}

async function backfillPosOrderLinesIfEmpty(existing, remoteOrder, store, ctx) {
  const OrderItem = require("../models/order_item");
  const existingCount = await OrderItem.countDocuments({
    order_id: existing._id,
    status: "active",
    deletedAt: null,
  });
  if (existingCount > 0) {
    return null;
  }

  const built = await buildPosOrderLineItemsFromRemote(remoteOrder, store, ctx);
  const { orderItemsPayload, linesSkipped, remoteBillableLines } = built;
  if (!orderItemsPayload.length) {
    return {
      lines_inserted: 0,
      lines_skipped: linesSkipped,
      remote_billable_lines: remoteBillableLines,
      backfilled: false,
    };
  }

  const { process, stats, req } = ctx;
  const companyId = existing.company_id || ctx.companyId || resolveCompanyId(process);
  const createdBy = coalesceObjectId(
    process?.created_by?._id || process?.created_by || existing?.created_by,
  );
  for (const item of orderItemsPayload) {
    await OrderItem.create({
      ...item,
      order_id: existing._id,
      company_id: companyId,
      created_by: item.created_by || createdBy,
    });
    if (stats) {
      stats.lines_inserted += 1;
    }
  }

  const nextStatus = resolveFetchOrderImportStatus({
    linesSkipped,
    linesInserted: orderItemsPayload.length,
    remoteBillableLines,
    remoteOrder,
    store,
  });
  const patch = {
    lines_subtotal: built.linesSubtotal,
    order_status: nextStatus,
  };
  await Order.updateOne({ _id: existing._id }, { $set: patch });

  if (nextStatus !== String(existing.order_status || "").trim()) {
    const storeKey = String(store || "").trim().toLowerCase();
    await recordOrderStatusUpdate({
      orderId: existing._id,
      orderStatus: nextStatus,
      companyId,
      userId: process?.created_by?._id || process?.created_by,
      source:
        storeKey === "shopify"
          ? "shopify"
          : storeKey === "woocommerce" || storeKey === "woo"
            ? "woocommerce"
            : storeKey === "daraz"
              ? "daraz"
              : "import",
    });
  }

  await Order.syncHeaderTotalsFromLineItems(existing._id);

  try {
    await applyFetchOrderOutboundInventory({
      req,
      process,
      companyId,
      order: { ...existing, ...patch, _id: existing._id },
      lines: orderItemsPayload.map((item) => ({
        product_id: item.product_id,
        qty: item.qty,
        price: item.price,
      })),
      store,
      stats,
    });
  } catch (err) {
    console.warn(
      "[fetch_order] backfill inventory skipped:",
      err?.message || err,
    );
  }

  return {
    lines_inserted: orderItemsPayload.length,
    lines_skipped: linesSkipped,
    remote_billable_lines: remoteBillableLines,
    backfilled: true,
    order_status: nextStatus,
  };
}

/** Daraz PK statuses → POS `order_status`. */
function mapDarazOrderStatus(status) {
  const map = {
    unpaid: "pending_payment",
    pending: "placed",
    packed: "processing",
    ready_to_ship: "processing",
    shipped: "shipped",
    delivered: "delivered",
    canceled: "cancelled",
    cancelled: "cancelled",
    returned: "refunded",
    failed: "failed",
  };
  const key = String(status || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return map[key] || "placed";
}

/** WooCommerce `status` → POS `order_status` (see ORDER_STATUS_VALUES in models/order.js). */
function mapWooOrderStatus(status) {
  const map = {
    pending: "pending_payment",
    processing: "processing",
    "on-hold": "on_hold",
    completed: "completed",
    cancelled: "cancelled",
    refunded: "refunded",
    failed: "failed",
    trash: "cancelled",
  };
  return map[String(status || "").toLowerCase()] || "placed";
}

/** POS order_status when importing from store: skipped/missing lines → products_skipped. */
function resolveFetchOrderImportStatus({
  linesSkipped = 0,
  linesInserted = 0,
  remoteBillableLines = 0,
  remoteOrder,
  store,
} = {}) {
  if (Number(linesSkipped) > 0) {
    return "products_skipped";
  }
  if (Number(linesInserted) === 0 && Number(remoteBillableLines) > 0) {
    return "products_skipped";
  }
  if (
    Number(linesInserted) === 0 &&
    remoteOrder &&
    fallbackRemoteOrderLinesSubtotal(remoteOrder, store) > 0
  ) {
    return "products_skipped";
  }
  return "placed";
}

/** When no POS line items were built, preserve store subtotal on the order header. */
function fallbackRemoteOrderLinesSubtotal(remoteOrder, store) {
  const round2 = (n) => Math.round(n * 100) / 100;
  const storeKey = String(store || "").toLowerCase();

  if (storeKey === "shopify") {
    const subtotal = Number(remoteOrder?.subtotal_price);
    if (Number.isFinite(subtotal) && subtotal >= 0) {
      return round2(subtotal);
    }
  } else {
    const subtotal = Number(remoteOrder?.subtotal);
    if (Number.isFinite(subtotal) && subtotal >= 0) {
      return round2(subtotal);
    }
  }

  const total = Number(remoteOrder?.total);
  if (!Number.isFinite(total) || total < 0) {
    return 0;
  }

  const shipping =
    storeKey === "shopify" ?
      Number(remoteOrder?.total_shipping_price_set?.shop_money?.amount) ||
      Number(remoteOrder?.total_shipping_price_set?.presentment_money?.amount) ||
      0
    : Number(remoteOrder?.shipping_total) || 0;
  const discount =
    storeKey === "shopify" ?
      Number(remoteOrder?.total_discounts) || 0
    : Number(remoteOrder?.discount_total) || 0;

  return round2(Math.max(0, total - shipping + discount));
}

function mapShopifyOrderStatus(
  financialStatus,
  fulfillmentStatus,
  shipmentStatus,
) {
  const fin = String(financialStatus || "").toLowerCase();
  const fulf = String(fulfillmentStatus || "").toLowerCase();
  const ship = String(shipmentStatus || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  if (fin === "refunded" || fin === "partially_refunded") {
    return "cancelled";
  }
  if (fin === "voided") {
    return "cancelled";
  }

  // Fulfillment wins over unpaid/pending payment (common for COD).
  if (ship === "delivered") {
    return "delivered";
  }
  if (fulf === "fulfilled" || fulf === "partial") {
    // Booking pushes a Shopify fulfillment immediately. That must not mark
    // the POS order packed; only real courier movement upgrades status.
    if (ship === "out_for_delivery" || ship === "in_transit") {
      return "in_transit";
    }
  }

  if (fin === "paid") {
    return "confirmed";
  }
  if (fin === "pending" || fin === "authorized") {
    return "pending";
  }
  return "placed";
}

/** Higher = more advanced fulfillment. Used to avoid pull downgrades. */
const POS_ORDER_STATUS_RANK = Object.freeze({
  draft: 0,
  pending: 1,
  on_hold: 1,
  placed: 2,
  confirmed: 3,
  processing: 3,
  active: 3,
  packed: 4,
  dispatched: 5,
  in_transit: 5,
  // Legacy / invalid values previously written by older Shopify mappers
  completed: 6,
  delivered: 6,
  // Courier shipment cancelled in OMS. The store still shows the old fulfillment,
  // so a pull must not move the order back to packed / in_transit / delivered.
  shipment_cancel: 7,
  cancelled: 90,
  cancel_by_customer: 90,
  failed: 90,
  duplicate: 90,
});

const POS_WEBSITE_STATUS_RANK = Object.freeze({
  pending: 1,
  confirmed: 2,
  processing: 2,
  "on-hold": 1,
  // Legacy raw Shopify financial_status persisted as website status
  paid: 2,
  shipped: 4,
  delivered: 5,
  cancelled: 90,
  refunded: 90,
  voided: 90,
  failed: 90,
  completed: 5,
});

function shouldApplyRemoteStatus(previous, next, rankMap) {
  const prev = String(previous || "")
    .trim()
    .toLowerCase();
  const nxt = String(next || "")
    .trim()
    .toLowerCase();
  if (!nxt || nxt === prev) return false;
  const prevRank = rankMap[prev];
  const nextRank = rankMap[nxt];
  // Unknown previous (e.g. legacy "completed"/"paid") → always allow remap
  if (prevRank == null) return true;
  if (nextRank == null) return true;
  // Allow moving into cancelled/failed; block fulfillment regress (e.g. delivered→pending).
  if (nextRank >= 90) return true;
  if (prevRank >= 4 && nextRank < prevRank) return false;
  return true;
}

/**
 * Raw store status for `order.order_website_status`.
 * WooCommerce → `status`; Shopify → fulfillment/shipment first, then payment.
 */
function resolveOrderWebsiteStatus(remoteOrder, store) {
  const Order = require("../models/order");
  const allowed = new Set(
    Order.ORDER_WEBSITE_STATUS_VALUES || [
      "pending",
      "confirmed",
      "shipped",
      "delivered",
      "cancelled",
      "refunded",
    ],
  );
  const storeKey = String(store || "").toLowerCase();
  let raw = "";
  if (storeKey === "shopify") {
    const fin = String(remoteOrder?.financial_status || "")
      .trim()
      .toLowerCase();
    const fulf = String(remoteOrder?.fulfillment_status || "")
      .trim()
      .toLowerCase();
    const tracking = extractShopifyFulfillmentTracking(remoteOrder);
    const ship = String(tracking?.shipment_status || "")
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");

    if (fin === "refunded" || fin === "partially_refunded") {
      raw = "refunded";
    } else if (fin === "voided") {
      raw = "cancelled";
    } else if (ship === "delivered") {
      raw = "delivered";
    } else if (
      ship === "out_for_delivery" ||
      ship === "in_transit"
    ) {
      raw = "shipped";
    } else if (fulf === "fulfilled" || fulf === "partial") {
      // Fulfilled after OMS booking ≠ packed or shipped; wait for transit.
      raw = fin === "paid" || fin === "partially_paid" ? "confirmed" : "pending";
    } else if (fin === "paid" || fin === "partially_paid") {
      raw = "confirmed";
    } else {
      raw = "pending";
    }
  } else if (storeKey === "daraz") {
    const statuses = Array.isArray(remoteOrder?.statuses)
      ? remoteOrder.statuses
      : [];
    const rawStatus = String(
      statuses[0] || remoteOrder?.status || "",
    )
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    if (rawStatus === "delivered") raw = "delivered";
    else if (rawStatus === "shipped" || rawStatus === "ready_to_ship") {
      raw = "shipped";
    } else if (rawStatus === "canceled" || rawStatus === "cancelled") {
      raw = "cancelled";
    } else if (
      rawStatus === "returned" ||
      rawStatus === "shipped_back" ||
      rawStatus === "shipped_back_success"
    ) {
      raw = "return";
    } else if (rawStatus === "failed" || rawStatus === "failed_delivery") {
      raw = "failed";
    } else if (rawStatus === "packed" || rawStatus === "pending") raw = "confirmed";
    else raw = "pending";
  } else {
    raw = remoteOrder?.status || "";
  }
  const normalized = String(raw || "")
    .trim()
    .toLowerCase();
  if (normalized && allowed.has(normalized)) {
    return normalized;
  }
  return "pending";
}

/** Parse `description` like `shopify:order:123` → `{ store, remoteId }`. */
function parseOrderExternalRef(description) {
  const raw = String(description ?? "").trim();
  const match = raw.match(/^(shopify|woocommerce|daraz):order:(.+)$/i);
  if (!match) {
    return null;
  }
  return {
    store: match[1].toLowerCase(),
    remoteId: match[2].trim(),
  };
}

function resolveRemoteOrderIdFromPosOrder(order, store) {
  const parsed = parseOrderExternalRef(order?.description);
  if (parsed?.remoteId) {
    return parsed.remoteId;
  }
  const integrationOrderId = String(order?.integration_order_id ?? "").trim();
  if (integrationOrderId) {
    return integrationOrderId;
  }
  return "";
}

function buildPosOrderHeaderFromRemote(remoteOrder, store, ctx) {
  const { companyId, process, integrationId } = ctx;
  const storeKey = String(store || "").toLowerCase();
  const remoteId =
    storeKey === "shopify" ? remoteOrder?.id : remoteOrder?.id;
  const integrationOrderId = resolveIntegrationOrderId(
    storeKey,
    remoteOrder,
    remoteId,
  );

  let resolvedName = "";
  let customerEmail = "";
  let customerPhone = "";

  if (storeKey === "shopify") {
    const contact = shopifyOrderContact(remoteOrder);
    resolvedName = contact.name;
    customerEmail = contact.email;
    customerPhone = contact.phone;
  } else {
    const billing = remoteOrder?.billing || {};
    const shipping = remoteOrder?.shipping || {};
    const customerName = [billing.first_name, billing.last_name]
      .filter(Boolean)
      .join(" ")
      .trim();
    const shippingName = [shipping.first_name, shipping.last_name]
      .filter(Boolean)
      .join(" ")
      .trim();
    resolvedName = customerName || shippingName;
    customerEmail = billing.email || shipping.email || "";
    customerPhone = billing.phone || shipping.phone || "";
  }

  const addressFields = mapRemoteOrderAddressFields(remoteOrder, storeKey);
  const discount =
    storeKey === "shopify" ?
      Number(remoteOrder?.total_discounts) || 0
    : Number(remoteOrder?.discount_total) || 0;
  const shipment =
    storeKey === "shopify" ?
      Number(remoteOrder?.total_shipping_price_set?.shop_money?.amount) ||
      Number(remoteOrder?.total_shipping_price_set?.presentment_money?.amount) ||
      0
    : Number(remoteOrder?.shipping_total) || 0;
  const amountReceived =
    storeKey === "shopify" ?
      Number(remoteOrder?.total_price) || 0
    : Number(remoteOrder?.total) || 0;

  let linesSubtotal = 0;
  const lineItems =
    Array.isArray(remoteOrder?.line_items) ? remoteOrder.line_items : [];
  for (const line of lineItems) {
    const qty = Number(line?.quantity) || 0;
    const price = Number(line?.price) || 0;
    if (qty > 0) {
      linesSubtotal += Math.round(price * qty * 100) / 100;
    }
  }
  if (linesSubtotal === 0) {
    linesSubtotal = fallbackRemoteOrderLinesSubtotal(remoteOrder, storeKey);
  }

  const shopifyTracking =
    storeKey === "shopify" ?
      extractShopifyFulfillmentTracking(remoteOrder)
    : null;
  const orderStatus =
    storeKey === "shopify" ?
      mapShopifyOrderStatus(
        remoteOrder?.financial_status,
        remoteOrder?.fulfillment_status,
        shopifyTracking?.shipment_status,
      )
    : mapWooOrderStatus(remoteOrder?.status);

  return {
    name:
      resolvedName ||
      `${storeKey === "shopify" ? "Shopify" : "WooCommerce"} #${integrationOrderId || remoteId}`,
    email: customerEmail,
    phone: customerPhone,
    address: addressFields.address,
    city: addressFields.city,
    state: addressFields.state,
    zip: addressFields.zip,
    country: addressFields.country,
    integration_order_id: integrationOrderId,
    note: remoteOrderCustomerNote(remoteOrder, storeKey),
    discount,
    shipment,
    lines_subtotal: linesSubtotal,
    amount_received: amountReceived,
    order_status: orderStatus,
    order_website_status: resolveOrderWebsiteStatus(remoteOrder, storeKey),
    integration_id: coalesceObjectId(integrationId),
    company_id: coalesceObjectId(companyId),
    customerResolve: {
      name: resolvedName,
      email: customerEmail,
      phone: customerPhone,
      companyId,
      createdBy: process?.created_by?._id || process?.created_by,
    },
  };
}

/**
 * Apply store order header fields onto an existing POS order (pull_order).
 * Does not replace line items or re-run inventory.
 */
async function updatePosOrderFromRemote(existing, remoteOrder, store, ctx) {
  const header = buildPosOrderHeaderFromRemote(remoteOrder, store, ctx);
  const patch = {
    name: header.name,
    email: header.email,
    phone: header.phone,
    address: header.address,
    city: header.city,
    state: header.state,
    zip: header.zip,
    country: header.country,
    integration_order_id: header.integration_order_id,
    discount: header.discount,
    shipment: header.shipment,
    lines_subtotal: header.lines_subtotal,
    amount_received: header.amount_received,
  };

  const pulledNote = remoteOrderCustomerNote(remoteOrder, store) || header.note;
  if (pulledNote) {
    patch.note = pulledNote;
  }

  const previousStatus = String(existing?.order_status || "").trim();
  if (
    shouldApplyRemoteStatus(
      previousStatus,
      header.order_status,
      POS_ORDER_STATUS_RANK,
    )
  ) {
    patch.order_status = header.order_status;
  }

  const previousWebsite = String(existing?.order_website_status || "").trim();
  if (
    shouldApplyRemoteStatus(
      previousWebsite,
      header.order_website_status,
      POS_WEBSITE_STATUS_RANK,
    )
  ) {
    patch.order_website_status = header.order_website_status;
  }

  if (!existing?.customer_id && header.customerResolve) {
    const customerId = await findOrCreatePosCustomerFromBilling(
      header.customerResolve,
    );
    if (customerId) {
      patch.customer_id = customerId;
    }
  }

  if (!coalesceObjectId(existing?.payment_method_accounts_id)) {
    if (String(store || "").toLowerCase() === "shopify") {
      const { accountId } = await resolveShopifyPosPaymentAccountId(
        header.company_id,
        remoteOrder,
      );
      if (accountId) {
        patch.payment_method_accounts_id = accountId;
      }
    } else {
      const cashAccountId = await resolveCompanyDefaultCashAccountId(
        header.company_id,
      );
      if (cashAccountId) {
        patch.payment_method_accounts_id = cashAccountId;
      }
    }
  }

  let appliedShopifyTracking = null;
  if (String(store || "").toLowerCase() === "shopify") {
    let remoteTracking = extractShopifyFulfillmentTracking(remoteOrder);
    // The shipment was cancelled in OMS but the store still lists its fulfillment:
    // do not bring that CN (or its status) back onto the order.
    if (
      remoteTracking?.tracking_number &&
      (await isCancelledPosShipmentCn(existing._id, remoteTracking.tracking_number))
    ) {
      remoteTracking = null;
    }
    const trackingFields = buildPosTrackingFieldsFromShopify(remoteTracking);
    delete trackingFields.tracking_status;
    const existingCn = String(existing?.courier_tracking_number || "").trim();
    // Courier tracking_status is written only by the courier sync, never by a Shopify update.
    if (trackingFields.courier_tracking_number && !existingCn) {
      Object.assign(patch, trackingFields);
      appliedShopifyTracking = remoteTracking;
    } else if (trackingFields.courier_tracking_number && existingCn) {
      if (!(await hasPosBookedCourierShipment(existing._id))) {
        if (trackingFields.tracking_details) {
          patch.tracking_details = trackingFields.tracking_details;
        }
        appliedShopifyTracking = remoteTracking;
      }
    }

    if (
      remoteTracking?.courier_name &&
      !coalesceObjectId(existing?.courier_id)
    ) {
      const courierId = await resolveCompanyCourierId(
        existing?.company_id || header.company_id,
        remoteTracking.courier_name,
        ctx?.process?.created_by?._id || ctx?.process?.created_by,
      );
      if (courierId) patch.courier_id = courierId;
    }
  }

  await Order.updateOne({ _id: existing._id }, { $set: patch });
  if (pulledNote) {
    await Order.collection.updateOne(
      { _id: existing._id },
      { $set: { note: pulledNote } },
    );
  }

  if (appliedShopifyTracking) {
    await upsertImportedCourierShipmentFromTracking({
      companyId: existing.company_id || header.company_id,
      orderId: existing._id,
      tracking: appliedShopifyTracking,
      createdBy: ctx?.process?.created_by?._id || ctx?.process?.created_by,
    });
  }

  // incomplete_address is decided once at import. A later Shopify pull must
  // not put the tag back after someone removed it in OMS.

  if (patch.order_status && patch.order_status !== previousStatus) {
    const storeKey = String(store || "").trim().toLowerCase();
    await recordOrderStatusUpdate({
      orderId: existing._id,
      orderStatus: patch.order_status,
      companyId: header.company_id,
      userId: header.customerResolve?.createdBy,
      source:
        storeKey === "shopify"
          ? "shopify"
          : storeKey === "woocommerce" || storeKey === "woo"
            ? "woocommerce"
            : storeKey === "daraz"
              ? "daraz"
              : "system",
    });
  }

  return { updated: true, orderId: existing._id };
}

/**
 * POS order_status → Shopify fulfillment sync action for push_order.
 * Shopify does not mirror OMS statuses on the order resource; use Fulfillment Orders API.
 */
function mapPosOrderStatusToShopifyFulfillmentAction(posStatus) {
  const s = String(posStatus || "").trim().toLowerCase();
  if (s === "cancelled" || s === "cancel_by_customer" || s === "duplicate") {
    return "cancel";
  }
  if (s === "return" || s === "return_received") {
    // A courier return is not a Shopify refund. Do not mark the order refunded.
    return "none";
  }
  if (s === "on_hold") {
    return "hold";
  }
  if (s === "shipment_cancel") {
    // Courier booking cancelled in OMS → cancel that fulfillment on Shopify.
    return "cancel_fulfillment";
  }
  if (s === "delivered" || s === "completed") {
    return "deliver";
  }
  if (["packed", "dispatched", "in_transit", "shipped"].includes(s)) {
    return "ship_with_tracking";
  }
  if (
    ["processing", "confirmed", "placed", "active"].includes(s)
  ) {
    return "release_hold";
  }
  return "none";
}

/**
 * OMS courier tracking_status → Shopify fulfillment event status
 * (drives badges like Confirmed, In transit, Out for delivery, Delivered).
 */
function mapTrackingStatusToShopifyFulfillmentEvent(trackingStatus, orderStatus) {
  const raw = String(trackingStatus || "").trim();
  const s = raw.toLowerCase().replace(/[\s-]+/g, "_");

  const direct = {
    unbooked: "confirmed",
    booked: "confirmed",
    picked: "picked_up",
    in_transit: "in_transit",
    dispatched: "in_transit",
    out_for_delivery: "out_for_delivery",
    delivered: "delivered",
    completed: "delivered",
    returned: "failure",
    cancelled: "failure",
    failed: "failure",
    exception: "failure",
    arrived: "in_transit",
  };
  if (direct[s]) {
    return direct[s];
  }

  if (/unbooked|pending/.test(s)) return "confirmed";
  if (/pickup\s*request\s*not\s*send|consignment\s*booked/.test(s)) {
    return "confirmed";
  }
  if (/booked|created|consignment/.test(s)) return "confirmed";
  // "Pickup Request not Send" must not match /pick/ as picked_up.
  if (/picked[\s_-]*up|pickup|collected/.test(s) && !/request/.test(s)) {
    return "picked_up";
  }
  // Before /deliver/: "Shipment - Delivery Unsuccessful" is not a delivery.
  if (/unsuccessful|undeliver|attempt/.test(s)) return "attempted_delivery";
  if (/fail|exception/.test(s)) return "failure";
  if (/out.*delivery/.test(s)) return "out_for_delivery";
  if (/deliver/.test(s)) return "delivered";
  if (/transit|dispatch|depart/.test(s)) return "in_transit";

  const order = String(orderStatus || "").trim().toLowerCase();
  if (["in_transit", "shipped"].includes(order)) return "in_transit";
  if (["delivered", "completed"].includes(order)) return "delivered";
  if (["packed"].includes(order) && raw) return "confirmed";

  return raw ? "confirmed" : null;
}

/**
 * Shopify fulfillment `shipment_status` → POS `tracking_status`.
 * @param {string} shipmentStatus
 * @returns {string}
 */
function mapShopifyShipmentStatusToPosTrackingStatus(shipmentStatus) {
  const s = String(shipmentStatus || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const map = {
    label_printed: "booked",
    label_purchased: "booked",
    attempted_delivery: "attempted_delivery",
    ready_for_pickup: "booked",
    confirmed: "booked",
    in_transit: "in_transit",
    out_for_delivery: "out_for_delivery",
    delivered: "delivered",
    failure: "failed",
  };
  return map[s] || (s ? s : "");
}

/**
 * Read tracking from Shopify order fulfillments (nested on REST order payload).
 * Prefers the latest non-cancelled fulfillment that has a tracking number.
 *
 * @param {object} remoteOrder
 * @param {object[]} [fulfillments] optional prefetched fulfillments
 * @returns {{ tracking_number: string, courier_name: string, tracking_url: string, tracking_status: string, shipment_status: string } | null}
 */
function extractShopifyFulfillmentTracking(remoteOrder, fulfillments) {
  const list = Array.isArray(fulfillments)
    ? fulfillments
    : Array.isArray(remoteOrder?.fulfillments)
      ? remoteOrder.fulfillments
      : [];
  if (!list.length) return null;

  const ranked = [...list]
    .map((f, index) => ({ f, index }))
    .filter(({ f }) => {
      const status = String(f?.status || "").trim().toLowerCase();
      return status !== "cancelled" && status !== "error";
    })
    .sort((a, b) => {
      const ta = new Date(a.f?.updated_at || a.f?.created_at || 0).getTime();
      const tb = new Date(b.f?.updated_at || b.f?.created_at || 0).getTime();
      if (tb !== ta) return tb - ta;
      return b.index - a.index;
    });

  for (const { f } of ranked) {
    const infoRows = [
      ...(Array.isArray(f?.tracking_info) ? f.tracking_info : []),
      ...(f?.tracking_info && !Array.isArray(f.tracking_info) && typeof f.tracking_info === "object"
        ? [f.tracking_info]
        : []),
      ...(Array.isArray(f?.trackingInfo) ? f.trackingInfo : []),
    ];
    const info = infoRows.find((row) =>
      String(row?.number || row?.tracking_number || "").trim(),
    );
    const numbers = Array.isArray(f?.tracking_numbers)
      ? f.tracking_numbers
      : [];
    const number = String(
      f?.tracking_number ||
        numbers.find((n) => String(n || "").trim()) ||
        info?.number ||
        info?.tracking_number ||
        "",
    ).trim();
    if (!number) continue;

    const urls = Array.isArray(f?.tracking_urls) ? f.tracking_urls : [];
    const tracking_url = String(
      f?.tracking_url ||
        urls.find((u) => String(u || "").trim()) ||
        info?.url ||
        "",
    ).trim();
    const courier_name = String(
      f?.tracking_company || info?.company || "",
    ).trim();
    const shipment_status = String(f?.shipment_status || "").trim();
    const fulfillmentStatus = String(f?.status || "").trim().toLowerCase();
    const tracking_status =
      mapShopifyShipmentStatusToPosTrackingStatus(shipment_status) ||
      (fulfillmentStatus === "success" ? "in_transit" : "");

    return {
      tracking_number: number,
      courier_name,
      tracking_url,
      tracking_status,
      shipment_status,
    };
  }

  return null;
}

/**
 * Build POS order $set fields from Shopify fulfillment tracking.
 * @param {object|null} tracking
 * @returns {object}
 */
/**
 * Match a Shopify courier label to this company's courier row.
 * Inserts a basic row (name + type, no API keys) when one does not exist yet.
 */
async function resolveCompanyCourierId(companyId, courierName, createdBy) {
  const company = coalesceObjectId(companyId);
  const { planImportedCourier } = require("../src/couriers/constants");
  const plan = planImportedCourier(courierName);
  if (!company || !plan?.type) return null;
  const Courier = require("../models/courier");
  const query = { company_id: company, type: plan.type };
  if (plan.type === "other") query.name = plan.name;
  let row = await Courier.findOne(query).select("_id").lean();
  if (!row?._id && plan.type === "other") {
    const candidates = await Courier.find({ company_id: company, type: "other" })
      .select("_id name")
      .lean();
    row =
      candidates.find(
        (item) =>
          String(item?.name || "").trim().toLowerCase() ===
          plan.name.toLowerCase(),
      ) || null;
  }
  if (row?._id) return row._id;
  const created = await Courier.create({
    type: plan.type,
    name: plan.name,
    company_id: company,
    url: "",
    login: "",
    password: "",
    status: "inactive",
    created_by: coalesceObjectId(createdBy) || undefined,
  });
  return created?._id || null;
}

function buildPosTrackingFieldsFromShopify(tracking) {
  if (!tracking?.tracking_number) return {};
  const fields = {
    courier_tracking_number: String(tracking.tracking_number).trim(),
  };
  if (tracking.tracking_status) {
    fields.tracking_status = String(tracking.tracking_status).trim();
  }
  const detailParts = [
    tracking.courier_name ? `Courier: ${tracking.courier_name}` : null,
    tracking.tracking_url ? `URL: ${tracking.tracking_url}` : null,
    tracking.shipment_status
      ? `Shopify: ${tracking.shipment_status}`
      : null,
  ].filter(Boolean);
  if (detailParts.length) {
    fields.tracking_details = detailParts.join(" | ").slice(0, 500);
  }
  return fields;
}

/**
 * True when the order has a courier shipment booked from POS (not one created
 * by importing Shopify tracking). Those are tracked live from the courier API.
 */
async function hasPosBookedCourierShipment(orderId) {
  if (!orderId) return false;
  let CourierShipment;
  try {
    CourierShipment = require("../src/models/courier_shipment.model");
  } catch {
    return false;
  }
  const row = await CourierShipment.exists({
    order_id: orderId,
    deletedAt: null,
    tracking_number: { $nin: [null, ""] },
  });
  return Boolean(row);
}

/** True when this CN belongs to a shipment of the order that was cancelled in OMS. */
async function isCancelledPosShipmentCn(orderId, trackingNumber) {
  const cn = String(trackingNumber || "").trim();
  if (!orderId || !cn) return false;
  let CourierShipment;
  try {
    CourierShipment = require("../src/models/courier_shipment.model");
  } catch {
    return false;
  }
  const row = await CourierShipment.exists({
    order_id: orderId,
    deletedAt: null,
    tracking_number: cn,
    shipment_status: "Cancelled",
  });
  return Boolean(row);
}

/**
 * Ensure list UI can show Shopify-imported tracking (reads courier_shipments).
 */
async function upsertImportedCourierShipmentFromTracking({
  companyId,
  orderId,
  tracking,
  createdBy,
}) {
  if (!tracking?.tracking_number || !companyId || !orderId) return null;

  let CourierShipment;
  try {
    CourierShipment = require("../src/models/courier_shipment.model");
  } catch {
    return null;
  }

  const {
    UNIFIED_STATUSES,
    planImportedCourier,
  } = require("../src/couriers/constants");

  const plan = planImportedCourier(tracking.courier_name);
  if (!plan?.provider) return null;
  const courier = plan.provider;

  const statusKey = String(tracking.tracking_status || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const statusMap = {
    booked: UNIFIED_STATUSES.BOOKED,
    confirmed: UNIFIED_STATUSES.BOOKED,
    in_transit: UNIFIED_STATUSES.IN_TRANSIT,
    out_for_delivery: UNIFIED_STATUSES.OUT_FOR_DELIVERY,
    delivered: UNIFIED_STATUSES.DELIVERED,
    failed: UNIFIED_STATUSES.FAILED,
  };
  const shipment_status =
    statusMap[statusKey] || UNIFIED_STATUSES.BOOKED;
  const tracking_number = String(tracking.tracking_number).trim();
  const label_url = String(tracking.tracking_url || "").trim() || null;

  const existing = await CourierShipment.findOne({
    order_id: orderId,
    tracking_number,
    deletedAt: null,
  }).lean();

  if (existing?._id) {
    await CourierShipment.updateOne(
      { _id: existing._id },
      {
        $set: {
          shipment_status,
          ...(label_url ? { label_url } : {}),
          courier,
          last_tracking_sync: new Date(),
        },
      },
    );
    return existing._id;
  }

  const created = await CourierShipment.create({
    company_id: companyId,
    order_id: orderId,
    courier,
    tracking_number,
    shipment_status,
    label_url,
    api_request: {
      source: "shopify_import",
      courier_company: tracking.courier_name || null,
    },
    created_by: createdBy || undefined,
    last_tracking_sync: new Date(),
  });
  return created?._id || null;
}

/** POS order_status → WooCommerce order status. */
function mapPosOrderStatusToWoo(posStatus) {
  const map = {
    pending: "pending",
    on_hold: "on-hold",
    processing: "processing",
    confirmed: "processing",
    placed: "processing",
    active: "processing",
    packed: "processing",
    dispatched: "processing",
    in_transit: "processing",
    delivered: "completed",
    completed: "completed",
    cancelled: "cancelled",
    cancel_by_customer: "cancelled",
    failed: "failed",
    refunded: "refunded",
    return: "refunded",
    // WooCommerce has no "return" status; keep refunded for the store API only.
    return_received: "refunded",
    shipment_cancel: "processing",
    duplicate: "cancelled",
    draft: "pending",
  };
  return map[String(posStatus || "").trim().toLowerCase()] || "processing";
}

const POS_ORDER_TRACKING_META_KEYS = Object.freeze({
  courier_name: "pos_courier_name",
  tracking_number: "pos_tracking_number",
  tracking_status: "pos_tracking_status",
});

const { normalizeProviderKey } = require("../src/couriers/constants");

function formatCourierDisplayName(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return normalizeProviderKey(raw) || raw;
}

/** Public tracking page URL for known Pakistani couriers (Shopify tracking_info.url). */
function buildCourierTrackingUrl(courierName, trackingNumber) {
  const id = String(trackingNumber || "").trim();
  if (!id) return "";
  const key = String(courierName || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
  if (key === "tcs") {
    return `https://www.tcsexpress.com/track/?consignmentNo=${encodeURIComponent(id)}`;
  }
  if (key === "leopard" || key === "leopards" || key === "lcs") {
    return `https://www.leopardscourier.com/tracking/?cn=${encodeURIComponent(id)}`;
  }
  if (key === "blueex") {
    return `https://www.blue-ex.com/tracking?cn=${encodeURIComponent(id)}`;
  }
  if (key === "m&p" || key === "mnp" || key === "mp") {
    return `https://www.mulphilog.com/tracking/${encodeURIComponent(id)}`;
  }
  if (key === "callcourier") {
    return `https://callcourier.com.pk/tracking/?tc=${encodeURIComponent(id)}`;
  }
  if (key === "trax") {
    return `https://sonic.pk/tracking?tracking_number=${encodeURIComponent(id)}`;
  }
  if (key === "postex" || key === "post-ex" || key === "postex.pk") {
    return `https://postex.pk/tracking?cn=${encodeURIComponent(id)}`;
  }
  return "";
}

function pickShipmentCourierCompany(shipment) {
  const req = shipment?.api_request;
  if (!req || typeof req !== "object") return "";
  return String(req.courierCompany || req.courier_company || "").trim();
}

/**
 * Resolve courier / tracking fields from a POS order for store push.
 * Prefers the booked carrier (e.g. Leopard via Flagship) over integration name.
 */
async function resolvePosOrderTrackingForPush(posOrder) {
  const orderId = coalesceObjectId(posOrder?._id);
  let courierName = "";

  if (orderId) {
    try {
      const CourierShipment = require("../src/models/courier_shipment.model");
      const shipment = await CourierShipment.findOne({
        order_id: orderId,
        deletedAt: null,
        tracking_number: { $nin: [null, ""] },
        shipment_status: { $nin: ["Cancelled", "Failed"] },
      })
        .sort({ created_at: -1 })
        .select("api_request courier")
        .lean();

      const carrier = pickShipmentCourierCompany(shipment);
      if (carrier) {
        courierName = formatCourierDisplayName(carrier);
      } else if (shipment?.courier) {
        courierName = formatCourierDisplayName(shipment.courier);
      }
    } catch {
      /* courier shipment model optional in some deployments */
    }
  }

  const embeddedCourier = posOrder?.courier_id;
  if (!courierName && embeddedCourier && typeof embeddedCourier === "object") {
    courierName = formatCourierDisplayName(
      embeddedCourier.type || embeddedCourier.name,
    );
  }

  if (!courierName) {
    const courierId = coalesceObjectId(posOrder?.courier_id);
    if (courierId) {
      const Courier = require("../models/courier");
      const courier = await Courier.findOne({
        _id: courierId,
        deletedAt: null,
      })
        .select("name type")
        .lean();
      courierName = formatCourierDisplayName(courier?.type || courier?.name);
    }
  }

  const tracking_number = String(posOrder?.courier_tracking_number || "").trim();
  const tracking_status = String(posOrder?.tracking_status || "").trim();

  return {
    courier_name: courierName,
    tracking_number,
    tracking_status,
    tracking_url: buildCourierTrackingUrl(courierName, tracking_number),
  };
}

function buildPosOrderTrackingMetaEntries(tracking) {
  return [
    {
      key: POS_ORDER_TRACKING_META_KEYS.courier_name,
      value: tracking?.courier_name || "",
    },
    {
      key: POS_ORDER_TRACKING_META_KEYS.tracking_number,
      value: tracking?.tracking_number || "",
    },
    {
      key: POS_ORDER_TRACKING_META_KEYS.tracking_status,
      value: tracking?.tracking_status || "",
    },
  ];
}

/** Merge WooCommerce order meta_data by key (updates existing rows by id). */
function mergeWooOrderMetaData(existingMeta, updates) {
  const merged = new Map();
  for (const row of Array.isArray(existingMeta) ? existingMeta : []) {
    const key = String(row?.key || "").trim();
    if (!key) {
      continue;
    }
    merged.set(key, { ...row, key });
  }

  for (const update of updates || []) {
    const key = String(update?.key || "").trim();
    if (!key) {
      continue;
    }
    const previous = merged.get(key);
    const value = String(update?.value ?? "");
    if (previous?.id) {
      merged.set(key, { id: previous.id, key, value });
    } else {
      merged.set(key, { key, value });
    }
  }

  return [...merged.values()];
}

function buildShopifyTrackingNote(tracking) {
  const lines = ["[POS Tracking]"];
  if (tracking?.courier_name) {
    lines.push(`Courier: ${tracking.courier_name}`);
  }
  if (tracking?.tracking_number) {
    lines.push(`Tracking: ${tracking.tracking_number}`);
  }
  if (tracking?.tracking_status) {
    lines.push(`Status: ${tracking.tracking_status}`);
  }
  lines.push(`Updated: ${new Date().toISOString()}`);
  return lines.join("\n");
}

function createPullOrderStats() {
  return {
    ...createFetchOrderStats(),
    updated: 0,
  };
}

function formatPullOrderBatchRemarks({
  fetched,
  inserted,
  updated,
  skipped,
  lines_inserted,
  lines_skipped,
  skipped_orders = [],
  tracking_notes = [],
  isComplete,
  page,
}) {
  const summary =
    isComplete ?
      `Order pull completed: batch fetched ${fetched}, updated ${updated}, inserted ${inserted}, skipped ${skipped}, lines inserted ${lines_inserted}, lines skipped ${lines_skipped}.`
    : `Pull batch: fetched ${fetched}, updated ${updated}, inserted ${inserted}, skipped ${skipped}, lines inserted ${lines_inserted}, lines skipped ${lines_skipped}. Call execute-process again for page ${page + 1}.`;

  const trackingLine = Array.isArray(tracking_notes) && tracking_notes.length
    ? ` Tracking: ${tracking_notes.join(" | ")}.`
    : "";

  if (!skipped_orders.length) {
    return `${summary}${trackingLine}`;
  }

  const reasons = skipped_orders.map(humanizeOrderSkipReason).join(" | ");
  return `${summary} Skip reasons: ${reasons}${trackingLine}`;
}

async function finishPullOrderBatch(req, res, process, batchResult) {
  const { limit, page, hits, count } = resolveBatchPagination(process);
  const {
    fetched,
    inserted,
    updated = 0,
    skipped,
    isComplete,
    nextOffset,
    remarks,
    lines_inserted = 0,
    lines_skipped = 0,
    skipped_orders = [],
  } = batchResult;

  const newHits = hits + 1;
  const newCount = count + inserted + updated + skipped;
  const update = {
    hits: newHits,
    count: newCount,
    page: isComplete ? page : page + 1,
    progress: isComplete ? "completed" : "started",
    status: isComplete ? "completed" : "active",
    remarks,
  };

  if (nextOffset !== undefined) {
    update.offset = nextOffset;
  }

  await ProcessModel.findByIdAndUpdate(process._id, update);
  if (isComplete) {
    await releaseProcessFromQueue(process);
  }

  return res.status(200).json({
    success: true,
    message: remarks,
    data: {
      process_id: process._id,
      page: update.page,
      hits: newHits,
      count: newCount,
      progress: update.progress,
      status: update.status,
      batch: {
        fetched,
        inserted,
        updated,
        skipped,
        limit,
        lines_inserted,
        lines_skipped,
        skipped_orders,
      },
    },
  });
}

function createFetchOrderStats() {
  return {
    inserted: 0,
    skipped: 0,
    lines_inserted: 0,
    lines_skipped: 0,
    inventory_applied: 0,
    inventory_stock_awaiting: 0,
    skipped_orders: [],
  };
}

async function resolveCompanyForFetchOrderInventory(companyId) {
  const cid = coalesceObjectId(companyId);
  if (!cid) {
    return null;
  }

  return Company.findOne({
    _id: cid,
    status: "active",
    deletedAt: null,
  })
    .select("warehouse_id product_settings")
    .lean();
}

function buildFetchOrderInventoryReq(req, company, process) {
  const base = req || {};
  const user = base.user && typeof base.user === "object" ? { ...base.user } : {};
  user.company_id = company;
  if (!user._id && process?.created_by) {
    user._id = coalesceObjectId(process.created_by?._id || process.created_by);
  }
  return { ...base, user };
}

function isFetchOrderInventoryInsufficientError(err) {
  const msg = String(err?.message || "");
  const payload = err?.clientPayload || err?.clientErrorPayload || {};
  const details = String(payload.details || payload.error || "");
  const combined = `${msg} ${details}`.toLowerCase();
  return (
    combined.includes("insufficient warehouse inventory") ||
    combined.includes("insufficient stock") ||
    combined.includes("no warehouse with sufficient stock") ||
    combined.includes("cannot oversell") ||
    combined.includes("no warehouse for oversell") ||
    combined.includes("no warehouse available to absorb")
  );
}

/** Order kept, stock not deducted: log why. The stock_awaiting tag is manual only. */
async function markFetchOrderStockAwaiting({
  req,
  process,
  companyId,
  order,
  store,
  stats,
  reason,
  error,
}) {
  if (stats) {
    stats.inventory_stock_awaiting = (stats.inventory_stock_awaiting || 0) + 1;
  }

  if (req) {
    void createApplicationLog(
      req,
      {
        action: `Fetch order inventory skipped :: ${order.order_no || order._id}`,
        url: fetchOrderLogUrl(req),
        tags: fetchOrderStoreTags(store, "inventory_skipped"),
        description: {
          process_id: process?._id ? String(process._id) : null,
          store: store ?? null,
          pos_order_id: String(order._id),
          pos_order_no: order.order_no ?? null,
          error,
          message: `Order imported but stock not deducted (${order.order_no || order._id}): ${error}`,
        },
        reference_id: order._id,
        reference_type: "order",
        company_id: companyId,
        created_by: process?.created_by?._id || process?.created_by,
      },
      { silent: true },
    );
  }

  return { applied: false, reason, error };
}

/**
 * Deduct warehouse stock + insert outbound inventory_movements for a fetched website order.
 * Mirrors `order_save` step 5 via `applyOrderOutboundLines`.
 */
async function applyFetchOrderOutboundInventory({
  req,
  process,
  companyId,
  order,
  lines,
  store,
  stats = null,
}) {
  if (!order?._id || !Array.isArray(lines) || lines.length === 0) {
    return { applied: false, reason: "no_lines" };
  }

  const company = await resolveCompanyForFetchOrderInventory(companyId);
  if (!company) {
    return { applied: false, reason: "no_company" };
  }

  // Products the import created start inactive, and stock can't move for an
  // inactive product (applyOrderOutboundLines rejects it).
  const lineProductIds = [
    ...new Set(lines.map((line) => coalesceObjectId(line.product_id)).filter(Boolean)),
  ];
  const inactiveProducts = await Product.find({
    _id: { $in: lineProductIds },
    status: { $ne: "active" },
  })
    .select("product_name")
    .lean();
  if (inactiveProducts.length) {
    const names = inactiveProducts.map((row) => row.product_name).join(", ");
    return markFetchOrderStockAwaiting({
      req,
      process,
      companyId,
      order,
      store,
      stats,
      reason: "inactive_product",
      error: `Inactive product(s): ${names}`,
    });
  }

  const inventoryReq = buildFetchOrderInventoryReq(req, company, process);
  const companyIdOid = coalesceObjectId(companyId);
  const companyIdForMovementOid =
    (
      companyIdOid &&
      mongoose.Types.ObjectId.isValid(String(companyIdOid))
    ) ?
      new mongoose.Types.ObjectId(String(companyIdOid))
    : null;

  try {
    const stockUpdates = await applyOrderOutboundLines({
      lines,
      orderId: order._id,
      orderNo: order.order_no,
      companyId: companyIdOid,
      companyIdOid: companyIdForMovementOid,
      req: inventoryReq,
      mongoSession: null,
      logUrl: fetchOrderLogUrl(req),
      allowInsufficientStock: allowAddToCartWhenStockInsufficient(company),
    });

    if (stats) {
      stats.inventory_applied = (stats.inventory_applied || 0) + 1;
    }

    return { applied: true, stock_updates: stockUpdates };
  } catch (err) {
    if (!isFetchOrderInventoryInsufficientError(err)) {
      throw err;
    }

    return markFetchOrderStockAwaiting({
      req,
      process,
      companyId,
      order,
      store,
      stats,
      reason: "insufficient_stock",
      error: err?.message || String(err),
    });
  }
}

function recordOrderSkip(stats, entry, logCtx = {}) {
  const skipEntry = {
    store: entry.store,
    remote_id: entry.remote_id ?? null,
    order_number: entry.order_number ?? null,
    reason: entry.reason,
    detail: entry.detail ?? null,
    unmatched_lines: entry.unmatched_lines ?? null,
  };
  stats.skipped += 1;
  stats.skipped_orders.push(skipEntry);

  if (logCtx.req) {
    if (skipEntry.reason === "import_error") {
      void logFetchOrderFailed(logCtx.req, {
        process: logCtx.process,
        companyId: logCtx.companyId,
        store: skipEntry.store,
        remoteId: skipEntry.remote_id,
        orderNumber: skipEntry.order_number,
        errorMessage: skipEntry.detail,
      });
    } else {
      void logFetchOrderSkipped(logCtx.req, {
        process: logCtx.process,
        companyId: logCtx.companyId,
        skipEntry,
      });
    }
  }
}

function humanizeOrderSkipReason(entry) {
  const label =
    entry.order_number != null && entry.order_number !== "" ?
      `${entry.store} #${entry.order_number}`
    : `${entry.store} id ${entry.remote_id ?? "?"}`;

  switch (entry.reason) {
    case "already_imported":
      return `${label}: already imported${entry.detail ? ` (${entry.detail})` : ""}`;
    case "missing_remote_id":
      return `${label}: missing store order ID`;
    case "no_line_items":
      return `${label}: order has no line items`;
    case "no_matching_products": {
      const lineDetail =
        Array.isArray(entry.unmatched_lines) && entry.unmatched_lines.length > 0 ?
          ` — unmatched: ${entry.unmatched_lines
            .map(
              (line) =>
                `"${line.name || "item"}" (product_id=${line.product_id ?? "n/a"}, sku=${line.sku || "n/a"})`,
            )
            .join("; ")}`
        : "";
      return `${label}: no POS products matched${lineDetail}`;
    }
    case "import_error":
      return `${label}: import failed — ${entry.detail || "unknown error"}`;
    default:
      return `${label}: ${entry.reason}${entry.detail ? ` — ${entry.detail}` : ""}`;
  }
}

function formatFetchOrderBatchRemarks({
  fetched,
  inserted,
  skipped,
  lines_inserted,
  lines_skipped,
  skipped_orders = [],
  isComplete,
  page,
  inventory_applied = 0,
  inventory_stock_awaiting = 0,
}) {
  const inventoryNote =
    inventory_applied || inventory_stock_awaiting ?
      ` Inventory deducted ${inventory_applied}, stock awaiting ${inventory_stock_awaiting}.`
    : "";

  const summary =
    isComplete ?
      `Order import completed: batch fetched ${fetched}, inserted ${inserted}, skipped ${skipped}, lines inserted ${lines_inserted}, lines skipped ${lines_skipped}.${inventoryNote}`
    : `Batch complete: fetched ${fetched}, inserted ${inserted}, skipped ${skipped}, lines inserted ${lines_inserted}, lines skipped ${lines_skipped}.${inventoryNote} Call execute-process again for page ${page + 1}.`;

  if (!skipped_orders.length) {
    return summary;
  }

  const reasons = skipped_orders.map(humanizeOrderSkipReason).join(" | ");
  return `${summary} Skip reasons: ${reasons}`;
}

/** One-shot poll of newest store orders (only missing rows are inserted). */
function formatFetchLatestOrderRemarks({
  fetched,
  inserted,
  skipped,
  lines_inserted,
  lines_skipped,
  skipped_orders = [],
  limit,
}) {
  const summary = `Latest order poll: checked ${fetched} newest (limit ${limit}), inserted ${inserted}, already in POS ${skipped}, lines inserted ${lines_inserted}, lines skipped ${lines_skipped}.`;

  if (!skipped_orders.length) {
    return summary;
  }

  const errors = skipped_orders.filter((e) => e.reason === "import_error");
  if (!errors.length) {
    return summary;
  }

  const reasons = errors.map(humanizeOrderSkipReason).join(" | ");
  return `${summary} Errors: ${reasons}`;
}

function fetchOrderLogUrl(req) {
  return req?.originalUrl || req?.path || req?.url || "/api/process/execute-process";
}

function fetchOrderStoreTags(store, outcome) {
  const normalized = String(store || "").trim().toLowerCase();
  const tags = ["fetch_order"];
  if (normalized) {
    tags.push(normalized);
    if (outcome) {
      tags.push(`${outcome}_${normalized}`);
    }
  }
  return tags;
}

function formatFetchOrderRemoteLabel(store, remoteId, orderNumber) {
  const normalized = String(store || "").trim().toLowerCase();
  if (orderNumber != null && orderNumber !== "") {
    return `${normalized} #${orderNumber}`;
  }
  return `${normalized} id ${remoteId ?? "?"}`;
}

async function logFetchOrderImported(
  req,
  { process, companyId, store, remoteId, orderNumber, posOrderId, posOrderNo, lineCount },
) {
  const label = formatFetchOrderRemoteLabel(store, remoteId, orderNumber);
  await createApplicationLog(
    req,
    {
      action: `Fetch order imported :: ${label}`,
      url: fetchOrderLogUrl(req),
      tags: fetchOrderStoreTags(store, "imported"),
      description: {
        process_id: process?._id ? String(process._id) : null,
        store,
        remote_id: remoteId ?? null,
        order_number: orderNumber ?? null,
        integration_order_id: orderNumber ?? null,
        pos_order_id: posOrderId ? String(posOrderId) : null,
        pos_order_no: posOrderNo ?? null,
        lines_inserted: lineCount ?? 0,
        message: `Imported ${label} as POS ${posOrderNo || posOrderId}`,
      },
      reference_id: posOrderId,
      reference_type: "order",
      company_id: companyId,
      created_by: process?.created_by?._id || process?.created_by,
    },
    { silent: true },
  );
}

async function logFetchOrderSkipped(
  req,
  { process, companyId, skipEntry },
) {
  const label = formatFetchOrderRemoteLabel(
    skipEntry?.store,
    skipEntry?.remote_id,
    skipEntry?.order_number,
  );
  await createApplicationLog(
    req,
    {
      action: `Fetch order skipped :: ${label}`,
      url: fetchOrderLogUrl(req),
      tags: fetchOrderStoreTags(skipEntry?.store, "skipped"),
      description: {
        process_id: process?._id ? String(process._id) : null,
        store: skipEntry?.store ?? null,
        remote_id: skipEntry?.remote_id ?? null,
        order_number: skipEntry?.order_number ?? null,
        reason: skipEntry?.reason ?? null,
        detail: skipEntry?.detail ?? null,
        unmatched_lines: skipEntry?.unmatched_lines ?? null,
        message: humanizeOrderSkipReason(skipEntry),
      },
      reference_id: process?._id,
      reference_type: "process",
      company_id: companyId,
      created_by: process?.created_by?._id || process?.created_by,
    },
    { silent: true },
  );
}

async function logFetchOrderFailed(
  req,
  { process, companyId, store, remoteId, orderNumber, errorMessage },
) {
  const label = formatFetchOrderRemoteLabel(store, remoteId, orderNumber);
  await createApplicationLog(
    req,
    {
      action: `Fetch order failed :: ${label}`,
      url: fetchOrderLogUrl(req),
      tags: fetchOrderStoreTags(store, "failed"),
      description: {
        process_id: process?._id ? String(process._id) : null,
        store,
        remote_id: remoteId ?? null,
        order_number: orderNumber ?? null,
        error: errorMessage || "unknown error",
        message: `Import failed for ${label}: ${errorMessage || "unknown error"}`,
      },
      reference_id: process?._id,
      reference_type: "process",
      company_id: companyId,
      created_by: process?.created_by?._id || process?.created_by,
    },
    { silent: true },
  );
}

async function logFetchOrderBatchFailed(
  req,
  { process, companyId, store, errorMessage },
) {
  await createApplicationLog(
    req,
    {
      action: `Fetch order batch failed :: ${store || "store"}`,
      url: fetchOrderLogUrl(req),
      tags: fetchOrderStoreTags(store, "failed"),
      description: {
        process_id: process?._id ? String(process._id) : null,
        store: store ?? null,
        error: errorMessage || "unknown error",
        message: `Order fetch batch failed: ${errorMessage || "unknown error"}`,
      },
      reference_id: process?._id,
      reference_type: "process",
      company_id: companyId,
      created_by: process?.created_by?._id || process?.created_by,
    },
    { silent: true },
  );
}

async function findExistingBrandByName(name, companyId) {
  const trimmed = String(name || "").trim();
  if (!trimmed) {
    return null;
  }

  const filter = {
    deletedAt: null,
    name: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") },
  };

  const companyCriteria = buildCompanyIdCriteria(companyId);
  if (companyCriteria) {
    filter.$and = [companyCriteria];
  }

  return Brand.findOne(filter).lean();
}

async function findExistingBrandBySlug(slug, companyId) {
  const trimmed = String(slug || "").trim();
  if (!trimmed) {
    return null;
  }

  const filter = {
    deletedAt: null,
    slug: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") },
  };

  const companyCriteria = buildCompanyIdCriteria(companyId);
  if (companyCriteria) {
    filter.$and = [companyCriteria];
  }

  return Brand.findOne(filter).lean();
}

async function findExistingBrand(name, slug, companyId) {
  const byName = await findExistingBrandByName(name, companyId);
  if (byName) {
    return byName;
  }
  if (slug) {
    return findExistingBrandBySlug(slug, companyId);
  }
  return null;
}

async function findExistingProductBySku(sku, companyId) {
  const trimmed = String(sku || "").trim();
  if (!trimmed) {
    return null;
  }

  const filter = {
    deletedAt: null,
    $or: [
      { sku: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") } },
      { product_code: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") } },
    ],
  };

  const companyCriteria = buildCompanyIdCriteria(companyId);
  if (companyCriteria) {
    filter.$and = [companyCriteria];
  }

  return Product.findOne(filter).lean();
}

async function findExistingProductByName(name, companyId) {
  const trimmed = String(name || "").trim();
  if (!trimmed) {
    return null;
  }

  const filter = {
    deletedAt: null,
    product_name: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") },
  };

  const companyCriteria = buildCompanyIdCriteria(companyId);
  if (companyCriteria) {
    filter.$and = [companyCriteria];
  }

  return Product.findOne(filter).lean();
}

async function findExistingProduct(sku, name, companyId) {
  if (sku) {
    const bySku = await findExistingProductBySku(sku, companyId);
    if (bySku) {
      return bySku;
    }
  }
  if (name) {
    return findExistingProductByName(name, companyId);
  }
  return null;
}

function resolveBatchPagination(process) {
  const limit = Math.max(1, Math.min(Number(process.limit) || 5, 100));
  const page = Math.max(1, Number(process.page) || 1);
  const hits = Number(process.hits) || 0;
  const count = Number(process.count) || 0;
  const progress = process.progress || "not_started";
  const offset = Number(process.offset) || 0;
  return { limit, page, hits, count, progress, offset };
}

const FETCH_LATEST_ORDER_DEFAULT_LIMIT = 20;

/** Batch size for `fetch_latest_order` (default 20, minimum 20, max 100). */
function resolveLatestOrderBatchLimit(process) {
  const raw = Number(process?.limit);
  const limit =
    raw > 0 ? raw : FETCH_LATEST_ORDER_DEFAULT_LIMIT;
  return Math.max(
    FETCH_LATEST_ORDER_DEFAULT_LIMIT,
    Math.min(limit, 100),
  );
}

/** Wait between `fetch_latest_order` runs: FETCH_LATEST_ORDER_INTERVAL_MS, default 2 minutes. */
function resolveLatestOrderIntervalMs() {
  const raw = Number(process.env.FETCH_LATEST_ORDER_INTERVAL_MS);
  return raw > 0 ? raw : 2 * 60 * 1000;
}

function normalizeProcessStoreType(storeType) {
  return String(storeType || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

function resolveDarazProcessHandler(action) {
  const mapped =
    action === "fetch_products" ? "fetch_product" : String(action || "").trim();
  if (!mapped) return null;
  try {
    const darazProcess = require("../controllers/darazProcess");
    return typeof darazProcess[mapped] === "function" ?
        darazProcess[mapped]
      : null;
  } catch (err) {
    console.error(
      "[process] failed to load darazProcess handler:",
      err?.message || err,
    );
    return null;
  }
}

function dispatchByStoreType(req, res, process, handlers) {
  const storeType = normalizeProcessStoreType(
    process.integration_id?.store_type,
  );
  let handler =
    handlers?.[storeType] ||
    (storeType === "daraz" ?
      resolveDarazProcessHandler(process.action)
    : null);

  if (typeof handler === "function") {
    return handler(req, res, process);
  }

  return res.status(400).json({
    success: false,
    message: `Unsupported or missing store type for this action: ${storeType || "unknown"}`,
  });
}

function buildCompanyIdCriteria(companyId) {
  if (!companyId) {
    return null;
  }
  const objectId = coalesceObjectId(companyId);
  const asString = String(objectId);
  return {
    $or: [{ company_id: objectId }, { company_id: asString }],
  };
}

async function findExistingCategoryByName(name, companyId) {
  const trimmed = String(name || "").trim();
  if (!trimmed) {
    return null;
  }

  const filter = {
    deletedAt: null,
    name: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") },
  };

  const companyCriteria = buildCompanyIdCriteria(companyId);
  if (companyCriteria) {
    filter.$and = [companyCriteria];
  }

  return Category.findOne(filter).lean();
}

async function findExistingCategoryBySlug(slug, companyId) {
  const trimmed = String(slug || "").trim();
  if (!trimmed) {
    return null;
  }

  const filter = {
    deletedAt: null,
    slug: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") },
  };

  const companyCriteria = buildCompanyIdCriteria(companyId);
  if (companyCriteria) {
    filter.$and = [companyCriteria];
  }

  return Category.findOne(filter).lean();
}

async function findExistingCategory(name, slug, companyId) {
  const byName = await findExistingCategoryByName(name, companyId);
  if (byName) {
    return byName;
  }
  if (slug) {
    return findExistingCategoryBySlug(slug, companyId);
  }
  return null;
}

/**
 * Resolve POS parent_id from WooCommerce category.parent (remote id).
 * Uses wooToLocalCategoryIds first, then name/slug lookup against POS.
 */
async function resolveWooCommerceParentId(
  remote,
  companyId,
  client,
  remoteById,
  wooToLocalCategoryIds,
) {
  const wooParentId = Number(remote?.parent) || 0;
  if (!wooParentId) {
    return null;
  }

  if (wooToLocalCategoryIds.has(wooParentId)) {
    return wooToLocalCategoryIds.get(wooParentId);
  }

  let parentRemote = remoteById.get(wooParentId);
  if (!parentRemote) {
    try {
      const parentResponse = await client.get(
        `products/categories/${wooParentId}`,
      );
      parentRemote = parentResponse?.data;
      if (parentRemote?.id != null) {
        remoteById.set(Number(parentRemote.id), parentRemote);
      }
    } catch (error) {
      console.warn(
        `WooCommerce parent category ${wooParentId} not found:`,
        error?.response?.data || error.message,
      );
      return null;
    }
  }

  const parentName = String(parentRemote?.name || "").trim();
  const parentSlug =
    String(parentRemote?.slug || "").trim() ||
    categorySlugFromName(parentName);

  const parentCategory = await findExistingCategory(
    parentName,
    parentSlug,
    companyId,
  );

  if (parentCategory?._id) {
    wooToLocalCategoryIds.set(wooParentId, parentCategory._id);
    return parentCategory._id;
  }

  return null;
}

/** Import parents before children when both are in the same API page. */
function sortWooCategoriesForImport(categories) {
  const byId = new Map(
    categories.map((cat) => [Number(cat.id), cat]),
  );

  const depth = (cat, seen = new Set()) => {
    const parentId = Number(cat?.parent) || 0;
    if (!parentId) {
      return 0;
    }
    const catId = Number(cat.id);
    if (seen.has(catId)) {
      return 0;
    }
    seen.add(catId);
    const parent = byId.get(parentId);
    return parent ? 1 + depth(parent, seen) : 1;
  };

  return [...categories].sort(
    (a, b) => depth(a) - depth(b) || Number(a.id) - Number(b.id),
  );
}

async function finishFetchCategoryBatch(req, res, process, batchResult) {
  const { limit, page, hits, count } = resolveBatchPagination(process);
  const {
    fetched,
    inserted,
    skipped,
    isComplete,
    nextOffset,
    remarks,
    parent_found = 0,
    parent_inserted = 0,
    parent_linked = 0,
    parent_unresolved = 0,
    parent_linked_categories = [],
    sync_category_mapped = 0,
  } = batchResult;

  const newHits = hits + 1;
  const newCount = count + inserted + skipped;
  const update = {
    hits: newHits,
    count: newCount,
    page: isComplete ? page : page + 1,
    progress: isComplete ? "completed" : "started",
    status: isComplete ? "completed" : "active",
    remarks,
  };

  if (nextOffset !== undefined) {
    update.offset = nextOffset;
  }

  await ProcessModel.findByIdAndUpdate(process._id, update);
  if (isComplete) {
    await releaseProcessFromQueue(process);
  }

  return res.status(200).json({
    success: true,
    message: remarks,
    data: {
      process_id: process._id,
      page: update.page,
      hits: newHits,
      count: newCount,
      progress: update.progress,
      status: update.status,
      batch: {
        fetched,
        inserted,
        skipped,
        limit,
        parent_found,
        parent_inserted,
        parent_linked,
        parent_unresolved,
        parent_linked_categories,
        sync_category_mapped,
      },
    },
  });
}

async function failFetchCategoryBatch(process, res, errorMessage, errorDetail) {
  const message = formatProcessRemarks(errorMessage, "Process batch failed.");
  const detail = formatProcessRemarks(errorDetail, message);
  await ProcessModel.findByIdAndUpdate(process._id, {
    progress: "failed",
    status: "failed",
    remarks: message,
  });
  await releaseProcessFromQueue(process);

  return res.status(500).json({
    success: false,
    message,
    error: detail,
  });
}

async function finishFetchBrandBatch(req, res, process, batchResult) {
  const { limit, page, hits, count } = resolveBatchPagination(process);
  const {
    fetched,
    inserted,
    skipped,
    isComplete,
    nextOffset,
    remarks,
    parent_found = 0,
    parent_inserted = 0,
    parent_linked = 0,
    parent_unresolved = 0,
    parent_linked_brands = [],
    sync_brand_mapped = 0,
  } = batchResult;

  const newHits = hits + 1;
  const newCount = count + inserted + skipped;
  const update = {
    hits: newHits,
    count: newCount,
    page: isComplete ? page : page + 1,
    progress: isComplete ? "completed" : "started",
    status: isComplete ? "completed" : "active",
    remarks,
  };

  if (nextOffset !== undefined) {
    update.offset = nextOffset;
  }

  await ProcessModel.findByIdAndUpdate(process._id, update);
  if (isComplete) {
    await releaseProcessFromQueue(process);
  }

  return res.status(200).json({
    success: true,
    message: remarks,
    data: {
      process_id: process._id,
      page: update.page,
      hits: newHits,
      count: newCount,
      progress: update.progress,
      status: update.status,
      batch: {
        fetched,
        inserted,
        skipped,
        limit,
        parent_found,
        parent_inserted,
        parent_linked,
        parent_unresolved,
        parent_linked_brands,
        sync_brand_mapped,
      },
    },
  });
}

const failFetchBrandBatch = failFetchCategoryBatch;

async function finishFetchProductBatch(req, res, process, batchResult) {
  const { limit, page, hits, count } = resolveBatchPagination(process);
  const {
    fetched,
    inserted,
    updated = 0,
    skipped,
    isComplete,
    nextOffset,
    remarks,
    categories_found = 0,
    categories_inserted = 0,
    products_category_linked = 0,
    variations_fetched = 0,
    variations_inserted = 0,
    variations_updated = 0,
  } = batchResult;

  const newHits = hits + 1;
  const newCount = count + inserted + updated + skipped;
  const update = {
    hits: newHits,
    count: newCount,
    page: isComplete ? page : page + 1,
    progress: isComplete ? "completed" : "started",
    status: isComplete ? "completed" : "active",
    remarks,
  };

  if (nextOffset !== undefined) {
    update.offset = nextOffset;
  }

  await ProcessModel.findByIdAndUpdate(process._id, update);
  if (isComplete) {
    await releaseProcessFromQueue(process);
  }

  return res.status(200).json({
    success: true,
    message: remarks,
    data: {
      process_id: process._id,
      page: update.page,
      hits: newHits,
      count: newCount,
      progress: update.progress,
      status: update.status,
      batch: {
        fetched,
        inserted,
        updated,
        skipped,
        limit,
        categories_found,
        categories_inserted,
        products_category_linked,
        variations_fetched,
        variations_inserted,
        variations_updated,
      },
    },
  });
}

const failFetchProductBatch = failFetchCategoryBatch;

async function finishFetchOrderBatch(req, res, process, batchResult) {
  const { limit, page, hits, count } = resolveBatchPagination(process);
  const {
    fetched,
    inserted,
    skipped,
    isComplete,
    nextOffset,
    remarks,
    lines_inserted = 0,
    lines_skipped = 0,
    skipped_orders = [],
  } = batchResult;

  const newHits = hits + 1;
  const newCount = count + inserted + skipped;
  const update = {
    hits: newHits,
    count: newCount,
    page: isComplete ? page : page + 1,
    progress: isComplete ? "completed" : "started",
    status: isComplete ? "completed" : "active",
    remarks,
  };

  if (nextOffset !== undefined) {
    update.offset = nextOffset;
  }

  await ProcessModel.findByIdAndUpdate(process._id, update);
  if (isComplete) {
    await releaseProcessFromQueue(process);
  }

  return res.status(200).json({
    success: true,
    message: remarks,
    data: {
      process_id: process._id,
      page: update.page,
      hits: newHits,
      count: newCount,
      progress: update.progress,
      status: update.status,
      batch: {
        fetched,
        inserted,
        skipped,
        limit,
        lines_inserted,
        lines_skipped,
        skipped_orders,
      },
    },
  });
}

const failFetchOrderBatch = failFetchCategoryBatch;
const failPullOrderBatch = failFetchOrderBatch;

/** Single poll — keep process active for recurring cron / queue runs. */
async function finishFetchLatestOrderBatch(req, res, process, batchResult) {
  const { limit, hits, count } = resolveBatchPagination(process);
  const {
    fetched,
    inserted,
    skipped,
    remarks,
    lines_inserted = 0,
    lines_skipped = 0,
    skipped_orders = [],
  } = batchResult;

  const newHits = hits + 1;
  const newCount = count + inserted;
  const nextRunAt = new Date(Date.now() + resolveLatestOrderIntervalMs());

  await ProcessModel.findByIdAndUpdate(process._id, {
    hits: newHits,
    count: newCount,
    page: 1,
    progress: "not_started",
    status: "active",
    next_run_at: nextRunAt,
    remarks,
  });
  // Still active, so left in the queue the worker would rerun it straight away.
  // It is picked up from the database again once next_run_at passes.
  await releaseProcessFromQueue(process);

  return res.status(200).json({
    success: true,
    message: remarks,
    data: {
      process_id: process._id,
      page: 1,
      hits: newHits,
      count: newCount,
      progress: "not_started",
      status: "active",
      next_run_at: nextRunAt,
      batch: {
        fetched,
        inserted,
        skipped,
        limit,
        lines_inserted,
        lines_skipped,
        skipped_orders,
      },
    },
  });
}

function formatProcessRemarks(value, fallback = "") {
  if (value == null || value === "") return fallback;
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    if (value.errors != null) {
      return typeof value.errors === "string" ?
          value.errors
        : JSON.stringify(value.errors);
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

const PROCESS_REMARKS_MAX_LENGTH = 4000;

function truncateProcessRemarks(text) {
  const value = String(text || "").trim();
  if (value.length <= PROCESS_REMARKS_MAX_LENGTH) {
    return value;
  }
  return `${value.slice(0, PROCESS_REMARKS_MAX_LENGTH - 20)}…[truncated]`;
}

/**
 * Extract a human-readable error from axios errors, API JSON bodies, or Error objects.
 */
function extractProcessErrorMessage(source) {
  if (source == null) {
    return "Unknown process error";
  }
  if (typeof source === "string") {
    return source.trim() || "Unknown process error";
  }

  const responseData = source.response?.data;
  if (responseData != null) {
    if (typeof responseData === "string" && responseData.trim()) {
      return responseData.trim();
    }
    if (typeof responseData.message === "string" && responseData.message.trim()) {
      return responseData.message.trim();
    }
    if (typeof responseData.error === "string" && responseData.error.trim()) {
      return responseData.error.trim();
    }
    if (responseData.errors != null) {
      return formatProcessRemarks(responseData.errors);
    }
    try {
      return JSON.stringify(responseData);
    } catch {
      return String(responseData);
    }
  }

  if (typeof source.message === "string" && source.message.trim()) {
    const genericAxios = /^Request failed with status code \d+$/i.test(
      source.message,
    );
    if (!genericAxios || !source.response) {
      return source.message.trim();
    }
  }

  if (source.error != null) {
    return formatProcessRemarks(source.error);
  }

  if (source instanceof Error) {
    return source.message || "Unknown process error";
  }

  try {
    return JSON.stringify(source);
  } catch {
    return String(source);
  }
}

function buildProcessFailureRemarks(process, exactError) {
  const action = String(process?.action || "process").trim();
  const productName =
    process?.product_id?.product_name ||
    process?.product_id?.name ||
    process?.product_id?.sku ||
    "";
  const categoryName = process?.category_id?.name || "";
  const brandName = process?.brand_id?.name || "";

  let subject = "";
  if (productName) {
    subject = productName;
  } else if (categoryName) {
    subject = categoryName;
  } else if (brandName) {
    subject = brandName;
  }

  const prefix = subject ? `${action} (${subject}): ` : `${action}: `;
  return truncateProcessRemarks(`${prefix}${exactError}`);
}

function buildProcessFailureLogDescription(process, remarks) {
  const lines = [remarks];
  if (process?._id) {
    lines.push(`process_id: ${process._id}`);
  }
  if (process?.action) {
    lines.push(`action: ${process.action}`);
  }
  const integrationName =
    process?.integration_id?.name ||
    process?.integration_id?.store_type ||
    process?.integration_id;
  if (integrationName) {
    lines.push(`integration: ${integrationName}`);
  }
  return lines.join("\n");
}

/**
 * Mark process failed, store exact error in remarks, and write a logs row.
 */
async function recordProcessFailure(req, process, errorSource, options = {}) {
  if (!process?._id) {
    return null;
  }

  const exactError = extractProcessErrorMessage(errorSource);
  const remarks = buildProcessFailureRemarks(process, exactError);

  await markProcessOutcome(process._id, "failed", remarks);

  try {
    const { logControllerError } = require("./logControllerError");
    await logControllerError(req, buildProcessFailureLogDescription(process, remarks), {
      action: `PROCESS ${String(process.action || "job").toUpperCase()} FAILED`,
      tags: ["process", "error", String(process.action || "process")],
      fallbackUrl:
        options.fallbackUrl ||
        `/api/process/execute-process/${process._id}`,
      fallbackCompanyId: resolveCompanyId(process),
    });
  } catch (logErr) {
    console.warn("[process] failure log:", logErr?.message || logErr);
  }

  return { remarks, exactError };
}

/**
 * Intercept res.status/json so failed handler responses update remarks + logs.
 */
function attachProcessFailureHooks(req, res, process) {
  if (!process?._id || res._processFailureHooksAttached) {
    return;
  }
  res._processFailureHooksAttached = true;

  let pendingStatus = Number(res.statusCode) || 200;
  const originalStatus = res.status.bind(res);
  const originalJson = res.json.bind(res);

  res.status = function processStatus(code) {
    pendingStatus = Number(code) || 200;
    return originalStatus(code);
  };

  res.json = function processJson(payload) {
    const isFailure =
      pendingStatus >= 400 ||
      (payload && typeof payload === "object" && payload.success === false);

    if (isFailure) {
      recordProcessFailure(req, process, payload || { message: `HTTP ${pendingStatus}` }, {
        fallbackUrl: req.originalUrl || req.path || undefined,
      }).catch((err) => {
        console.warn("[process] record failure:", err?.message || err);
      });
    }

    return originalJson(payload);
  };
}

async function markProcessOutcome(processId, status, remarks) {
  const update = { status, remarks: formatProcessRemarks(remarks) };
  if (status === "completed") {
    update.progress = "completed";
  } else if (status === "failed") {
    update.progress = "failed";
  } else if (status === "active") {
    update.progress = "started";
  }

  const doc = await ProcessModel.findByIdAndUpdate(
    processId,
    update,
    { new: true },
  ).lean();
  if (
    doc &&
    (["completed", "failed", "inactive"].includes(status) ||
      ["completed", "failed"].includes(doc.progress))
  ) {
    await releaseProcessFromQueue(doc);
  }
}

module.exports = {
  categorySlugFromName,
  resolveCompanyId,
  resolveCompanyDefaultCashAccountId,
  resolveCompanyDefaultCodAccountId,
  classifyShopifyPaymentMethod,
  resolveShopifyPosPaymentAccountId,
  resolveIntegrationId,
  resolveSyncStockTotals,
  syncStockQuantity,
  formatSyncStockFieldRemark,
  upsertSyncCategoryMapping,
  upsertSyncBrandMapping,
  upsertSyncProductMapping,
  unlinkSyncProductMapping,
  findPosProductBySyncReference,
  orderExternalRef,
  resolveIntegrationOrderId,
  findExistingOrderByExternalRef,
  findExistingImportedOrder,
  isMongoDuplicateKeyError,
  createImportedPosOrderOrGetExisting,
  resolvePosProductForRemoteLine,
  buildPosOrderLineItemsFromRemote,
  backfillPosOrderLinesIfEmpty,
  resolveFetchOrderImportStatus,
  mapWooOrderStatus,
  mapDarazOrderStatus,
  mapShopifyOrderStatus,
  resolveOrderWebsiteStatus,
  parseOrderExternalRef,
  resolveRemoteOrderIdFromPosOrder,
  buildPosOrderHeaderFromRemote,
  updatePosOrderFromRemote,
  mapPosOrderStatusToWoo,
  mapPosOrderStatusToShopifyFulfillmentAction,
  mapTrackingStatusToShopifyFulfillmentEvent,
  mapShopifyShipmentStatusToPosTrackingStatus,
  extractShopifyFulfillmentTracking,
  resolveCompanyCourierId,
  buildPosTrackingFieldsFromShopify,
  upsertImportedCourierShipmentFromTracking,
  resolvePosOrderTrackingForPush,
  buildPosOrderTrackingMetaEntries,
  mergeWooOrderMetaData,
  buildShopifyTrackingNote,
  buildCourierTrackingUrl,
  POS_ORDER_TRACKING_META_KEYS,
  fallbackRemoteOrderLinesSubtotal,
  createFetchOrderStats,
  createPullOrderStats,
  recordOrderSkip,
  formatFetchOrderBatchRemarks,
  formatFetchLatestOrderRemarks,
  formatPullOrderBatchRemarks,
  logFetchOrderImported,
  logFetchOrderSkipped,
  logFetchOrderFailed,
  logFetchOrderBatchFailed,
  resolveBatchPagination,
  resolveLatestOrderBatchLimit,
  FETCH_LATEST_ORDER_DEFAULT_LIMIT,
  dispatchByStoreType,
  findExistingCategoryByName,
  findExistingCategoryBySlug,
  findExistingCategory,
  findExistingBrandByName,
  findExistingBrandBySlug,
  findExistingBrand,
  findExistingProductBySku,
  findExistingProductByName,
  findExistingProduct,
  resolveWooCommerceParentId,
  sortWooCategoriesForImport,
  finishFetchCategoryBatch,
  finishFetchBrandBatch,
  finishFetchProductBatch,
  finishFetchOrderBatch,
  finishFetchLatestOrderBatch,
  finishPullOrderBatch,
  failFetchCategoryBatch,
  failFetchBrandBatch,
  failFetchProductBatch,
  failFetchOrderBatch,
  failPullOrderBatch,
  markProcessOutcome,
  formatProcessRemarks,
  extractProcessErrorMessage,
  recordProcessFailure,
  attachProcessFailureHooks,
  coalesceObjectId,
  findOrCreatePosCustomerFromBilling,
  shopifyOrderContact,
  mapRemoteOrderAddressFields,
  isIncompleteOrderAddress,
  applyIncompleteAddressTagIfNeeded,
  remoteOrderCustomerNote,
  resolvePosCustomerEmail,
  applyFetchOrderOutboundInventory,
};
