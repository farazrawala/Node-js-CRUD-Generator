const mongoose = require("mongoose");
const Order = require("../models/order");
const OrderItem = require("../models/order_item");
const OrderNotes = require("../models/order_notes");
const Product = require("../models/product");
const WarehouseInventory = require("../models/warehouse_inventory");
const InventoryMovements = require("../models/inventory_movements");
const Transaction = require("../models/transaction");
const {
  handleGenericCreate,
  handleGenericUpdate,
  handleGenericGetAll,
  coalesceObjectId,
  buildPopulateFromQuery,
} = require("../utils/modelHelper");
const {
  logControllerError,
  logRollbackFailure,
  serializeErrorForLog,
} = require("../utils/logControllerError");
const { createApplicationLog } = require("../utils/applicationLogs");
const { generateTransactionNumber } = require("../utils/transactionNumber");
const {
  buildOrderStatusFilter,
  buildTrackingStatusFilter,
  buildExactCourierStatusFilter,
  findStuckInTransitOrderIds,
  isReturnFamilyStatusKey,
  isStoredInTransitTrackingStatus,
  isStoredReturnInTransitTrackingStatus,
} = require("../src/utils/orderTrackingStatus");
const {
  createTransactionsFromItems: transactionBulkCreate,
} = require("./transaction");
const {
  isMongoTransactionUnsupportedError,
} = require("../utils/mongoTransactionSupport");
const {
  recordOrderStatusUpdate,
  recordOrderStatusUpdates,
} = require("../utils/orderStatusHistory");
const {
  insertInventoryMovementRecord,
  insertInventoryMovementRecordsBulk,
} = require("./inventory_movements");
const {
  evaluateProductStockAlert,
  productNotFoundForCompanyResult,
} = require("./alerts");
const {
  normalizePopulatedCompanyForClient,
} = require("../utils/userCompanyPopulate");
const {
  allowAddToCartWhenStockInsufficient,
} = require("../utils/companyProductSettings");
const {
  parseWhatsappLocalSettings,
  shouldQueueWhatsappForOrder,
  buildWhatsappOrderMessage,
} = require("../utils/companyWhatsappSettings");
const {
  parseSmsLocalSettings,
  shouldQueueSmsForOrder,
  buildSmsOrderMessage,
} = require("../utils/companySmsSettings");
const {
  dropIncompleteAddressWhenConfirmedByCall,
} = require("../utils/orderTags");
const {
  buildNotConfirmRangeClauses,
  buildNotConfirmConditionQueries,
} = require("../utils/notConfirmTagRules");
const WhatsappMessage = require("../models/whatsapp_message");
const SmsMessage = require("../models/sms_message");
const User = require("../models/user");
const Company = require("../models/company");
const { findUserRefSearchClauses } = require("../utils/userRefSearch");
const Account = require("../models/account");
const {
  resolveReportPeriodRange,
  periodResponse: reportPeriodResponse,
} = require("../utils/reportPeriodRange");
const { resolveReportCreatedAtFilter } = require("../utils/reportHeaderTotals");
const {
  requireArAccount,
  aggregateArGlBalance,
  aggregateArPeriodMovement,
} = require("../utils/receivablesReport");
const { profitByOrderItem } = require("./order_item");
const { invalidateModuleListCaches } = require("../utils/redisCache");

let CourierShipmentModel = null;
function getCourierShipmentModel() {
  if (CourierShipmentModel) return CourierShipmentModel;
  try {
    CourierShipmentModel = require("../src/models/courier_shipment.model");
  } catch {
    CourierShipmentModel = null;
  }
  return CourierShipmentModel;
}

let CourierTrackingModel = null;
function getCourierTrackingModel() {
  if (CourierTrackingModel) return CourierTrackingModel;
  try {
    CourierTrackingModel = require("../src/models/courier_tracking.model");
  } catch {
    CourierTrackingModel = null;
  }
  return CourierTrackingModel;
}

/** Public track page for known Pakistani couriers (UI link when API has no tracking_url). */
function buildPublicCourierTrackingUrl(provider, trackingId) {
  const id = trackingId != null ? String(trackingId).trim() : "";
  if (!id) return "";
  const key = String(provider || "")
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
  if (
    key === "flagship" ||
    key === "flaship" ||
    key === "flag-ship" ||
    key === "flash-ip"
  ) {
    return `https://partners.flaship.pk`;
  }
  return "";
}

/** Courier scan time. Skips the row we insert at booking time ("Shipment booked"). */
function courierScanInstant(event) {
  if (String(event?.description || "").trim().toLowerCase() === "shipment booked") {
    return null;
  }
  const parsed = event?.event_time ? new Date(event.event_time) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
}

/**
 * Attach latest courier shipment tracking_id / tracking_url onto order list rows.
 * @param {Array<object>} orders
 * @returns {Promise<Array<object>>}
 */
async function attachCourierTrackingToOrders(orders) {
  const CourierShipment = getCourierShipmentModel();
  if (!CourierShipment || !Array.isArray(orders) || orders.length === 0) {
    return orders;
  }

  const orderIds = orders.map((o) => o?._id).filter(Boolean);
  if (orderIds.length === 0) return orders;

  const shipments = await CourierShipment.find({
    order_id: { $in: orderIds },
    deletedAt: null,
    tracking_number: { $nin: [null, ""] },
    shipment_status: { $nin: ["Cancelled", "Failed"] },
  })
    .sort({ created_at: -1 })
    .select(
      "order_id tracking_number courier label_url shipment_status api_request cod_amount",
    )
    .lean();

  const byOrderId = new Map();
  for (const shipment of shipments) {
    const key = String(shipment.order_id);
    if (byOrderId.has(key)) continue;
    byOrderId.set(key, shipment);
  }

  // CNs cancelled with the courier: the order may still carry one in
  // courier_tracking_number (cancelled before the cancel flow cleared it).
  const cancelledShipments = await CourierShipment.find({
    order_id: { $in: orderIds },
    deletedAt: null,
    tracking_number: { $nin: [null, ""] },
    shipment_status: "Cancelled",
  })
    .select("order_id tracking_number")
    .lean();
  const cancelledCnKeys = new Set(
    cancelledShipments.map(
      (shipment) =>
        `${String(shipment.order_id)}:${String(shipment.tracking_number).trim()}`,
    ),
  );

  const CourierTracking = getCourierTrackingModel();
  const courierClockByShipment = new Map();
  const inTransitSinceByShipment = new Map();
  if (CourierTracking) {
    const scanEvents = await CourierTracking.aggregate([
      {
        $match: {
          shipment_id: { $in: shipments.map((shipment) => shipment._id) },
          event_time: { $ne: null },
          description: { $not: /^shipment booked$/i },
        },
      },
      {
        $group: {
          _id: "$shipment_id",
          booked: { $min: "$event_time" },
          last: { $max: "$event_time" },
        },
      },
    ]);
    for (const event of scanEvents) {
      const key = String(event._id);
      courierClockByShipment.set(key, {
        booked: event.booked || null,
        last: event.last || null,
      });
    }
    const inTransitEvents = await CourierTracking.aggregate([
      {
        $match: {
          shipment_id: { $in: shipments.map((shipment) => shipment._id) },
          status: "In Transit",
          event_time: { $ne: null },
        },
      },
      {
        $group: {
          _id: "$shipment_id",
          since: { $min: "$event_time" },
        },
      },
    ]);
    for (const event of inTransitEvents) {
      if (event.since) {
        inTransitSinceByShipment.set(String(event._id), event.since);
      }
    }
  }

  return orders.map((order) => {
    const shipment = byOrderId.get(String(order._id));
    if (shipment) {
      const courierClock = courierClockByShipment.get(String(shipment._id));
      const inTransitSince = inTransitSinceByShipment.get(String(shipment._id));
      const inTransitDays = inTransitSince
        ? Math.max(
            0,
            Math.floor((Date.now() - new Date(inTransitSince).getTime()) / 86400000),
          )
        : null;
      const tracking_id = shipment.tracking_number || null;
      const tracking_url =
        shipment.label_url ||
        buildPublicCourierTrackingUrl(shipment.courier, tracking_id) ||
        null;
      const apiRequest =
        shipment.api_request && typeof shipment.api_request === "object" ?
          shipment.api_request
        : null;
      const courier_company =
        apiRequest ?
          String(
            apiRequest.courierCompany || apiRequest.courier_company || "",
          ).trim() || null
        : null;
      return {
        ...order,
        tracking_id,
        tracking_number: tracking_id,
        tracking_url,
        in_transit_since: inTransitSince || null,
        in_transit_days: inTransitDays,
        booked_at: courierClock?.booked || null,
        courier_last_event_at: courierClock?.last || null,
        courier_provider: shipment.courier || null,
        courier_company,
        courier_shipment: {
          tracking_number: tracking_id,
          courier: shipment.courier || null,
          courier_company,
          label_url: shipment.label_url || null,
          shipment_status: shipment.shipment_status || null,
          booked_at: courierClock?.booked || null,
          courier_last_event_at: courierClock?.last || null,
          cod_amount:
            shipment.cod_amount != null && shipment.cod_amount !== ""
              ? Number(shipment.cod_amount)
              : null,
        },
      };
    }

    // Fallback: CN imported from Shopify/Woo onto the order (no courier_shipment yet).
    const tracking_id =
      String(order.courier_tracking_number || "").trim() || null;
    if (!tracking_id) return order;
    if (cancelledCnKeys.has(`${String(order._id)}:${tracking_id}`)) {
      // Blank it in the row too — the list reads courier_tracking_number as a CN.
      return { ...order, courier_tracking_number: "" };
    }

    const details = String(order.tracking_details || "");
    const courierMatch = details.match(/Courier:\s*([^|]+)/i);
    const urlMatch = details.match(/URL:\s*(\S+)/i);
    const courierName =
      (courierMatch && String(courierMatch[1] || "").trim()) || null;
    const tracking_url =
      (urlMatch && String(urlMatch[1] || "").trim()) ||
      buildPublicCourierTrackingUrl(courierName, tracking_id) ||
      null;

    return {
      ...order,
      tracking_id,
      tracking_number: tracking_id,
      tracking_url,
      courier_provider: courierName,
      courier_company: courierName,
      courier_shipment: {
        tracking_number: tracking_id,
        courier: courierName,
        courier_company: courierName,
        label_url: tracking_url,
        shipment_status: order.tracking_status || null,
      },
    };
  });
}

const ORDER_TRANSACTION_ERROR_LOG = {
  action: "POST ORDER TRANSACTION ERROR",
  tags: ["api", "order", "transaction", "error"],
  fallbackUrl: "/api/order/save",
};

/** HTTP JSON shape for a failed `handleGenericCreate` (keeps `details`, `type`, validation keys). */
function clientPayloadFromGenericCreateFailure(response, fallbackError) {
  if (response?.success && response?.data) return null;
  if (!response) {
    return {
      success: false,
      status: 500,
      error: fallbackError || "Request failed",
    };
  }
  const status = response.status || 400;
  const out = {
    success: false,
    status,
    error: response.error || fallbackError || "Request failed",
  };
  if (response.message != null) out.message = response.message;
  if (response.details != null) out.details = response.details;
  if (response.type != null) out.type = response.type;
  if (response.missing != null) out.missing = response.missing;
  if (response.required != null) out.required = response.required;
  if (response.received != null) out.received = response.received;
  if (response.qty_needed != null) out.qty_needed = response.qty_needed;
  if (response.product_id != null) out.product_id = response.product_id;
  if (response.product_name != null) out.product_name = response.product_name;
  if (response.sku != null) out.sku = response.sku;
  if (response.product_code != null) out.product_code = response.product_code;
  if (response.line_number != null) out.line_number = response.line_number;
  if (Array.isArray(response.products)) out.products = response.products;
  if (response.company_id != null) out.company_id = response.company_id;
  if (response.preferred_warehouse_id != null) {
    out.preferred_warehouse_id = response.preferred_warehouse_id;
  }
  if (response.warehouse_id != null) out.warehouse_id = response.warehouse_id;
  if (response.available_qty != null)
    out.available_qty = response.available_qty;
  if (Array.isArray(response.warehouses)) out.warehouses = response.warehouses;
  if (Array.isArray(response.insufficient_warehouses)) {
    out.insufficient_warehouses = response.insufficient_warehouses;
  }
  return out;
}

/** Log line / `Error.message` when converting a generic-create failure into a thrown error. */
function logMessageFromGenericCreateFailure(response, fallbackError) {
  const r = response || {};
  let detailStr = "";
  if (typeof r.details === "string") {
    detailStr = r.details.trim();
  } else if (Array.isArray(r.details) && r.details.length) {
    detailStr = r.details.join("; ");
  } else if (r.details != null && typeof r.details === "object") {
    try {
      detailStr = JSON.stringify(r.details);
    } catch {
      detailStr = String(r.details);
    }
  }
  const headline = r.error || r.message || fallbackError || "Request failed";
  return detailStr && headline !== detailStr ?
      `${headline}: ${detailStr}`
    : detailStr || headline;
}

function tryParseJsonClientPayload(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(s.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && parsed.status) return parsed;
  } catch (_) {
    /* not JSON */
  }
  return null;
}

/**
 * Mongo `withTransaction` wraps thrown errors and drops custom fields like
 * `clientErrorPayload`. Recover the API body from the cause chain or JSON
 * `Error.message` so the client still gets product name / line number.
 */
function extractClientErrorPayload(err) {
  let e = err;
  for (let i = 0; e && i < 12; i++) {
    if (e.clientErrorPayload && typeof e.clientErrorPayload === "object") {
      return e.clientErrorPayload;
    }
    if (e.clientPayload && typeof e.clientPayload === "object") {
      return e.clientPayload;
    }
    const fromMsg = tryParseJsonClientPayload(e.message);
    if (fromMsg) return fromMsg;
    const next = e.cause || e.reason || e.originalError;
    if (!next || next === e) break;
    e = next;
  }
  return null;
}

function throwWithClientErrorPayload(payload) {
  const body =
    payload && typeof payload === "object" ?
      payload
    : {
        success: false,
        status: 500,
        error: "Request failed",
        message: String(payload || "Request failed"),
      };
  const human = String(body.message || body.error || "Request failed");
  let encoded = "";
  try {
    encoded = JSON.stringify(body);
  } catch {
    encoded = "";
  }
  // Human text survives Mongo transaction wrapping; JSON lets the HTTP catch
  // rebuild the structured body when `clientErrorPayload` is stripped.
  const err = new Error(encoded ? `${human}\n${encoded}` : human);
  err.clientErrorPayload = body;
  throw err;
}

function throwOrderCreateFromGenericFailure(response, fallbackError) {
  const payload = clientPayloadFromGenericCreateFailure(
    response,
    fallbackError,
  ) || {
    success: false,
    status: 500,
    error: fallbackError || "Request failed",
    message: logMessageFromGenericCreateFailure(response, fallbackError),
  };
  if (payload.message == null) {
    payload.message = logMessageFromGenericCreateFailure(
      response,
      fallbackError,
    );
  }
  throwWithClientErrorPayload(payload);
}

function isStrictObjectId(value) {
  const s = value != null ? String(value).trim() : "";
  return /^[a-fA-F0-9]{24}$/.test(s);
}

function firstCartLineNumberByProductId(lines) {
  const map = new Map();
  (lines || []).forEach((line, i) => {
    const id = String(line?.product_id ?? "").trim();
    if (id && !map.has(id)) map.set(id, i + 1);
  });
  return map;
}

function lineProductLabel(line, fallbackId = "") {
  const raw = line?.product_id;
  if (raw && typeof raw === "object") {
    const nested = String(raw.product_name || raw.name || "").trim();
    if (nested) return nested;
  }
  const fromLine = String(line?.product_name || line?.name || "").trim();
  if (fromLine) return fromLine;
  const id = String(fallbackId || raw || "").trim();
  if (id && !isStrictObjectId(id)) return id;
  return id || "unknown product";
}

function normalizeLineProductRef(line) {
  const raw = line?.product_id;
  let id = "";
  let name = String(line?.product_name || line?.name || "").trim();
  const sku = String(line?.sku || line?.product_code || "").trim();
  if (raw && typeof raw === "object") {
    id = String(raw._id || raw.id || "").trim();
    if (!name) name = String(raw.product_name || raw.name || "").trim();
  } else if (raw != null) {
    id = String(raw).trim();
  }
  if (!isStrictObjectId(id) && id && !name) name = id;
  return { id, name, sku };
}

function productIsUsableForCompany(
  product,
  companyStr,
  { allowInactive = false } = {},
) {
  if (!product) return false;
  if (product.deletedAt) return false;
  const status = String(product.status || "").trim().toLowerCase();
  // Product edit treats a missing status as Active. Only an explicit inactive
  // value blocks a sale. OMS duplicate may opt in to inactive SKUs.
  if (status === "inactive" || status === "disabled" || status === "deleted") {
    if (!(allowInactive && status === "inactive")) return false;
  }
  return companyIdString(product.company_id) === companyStr;
}

function productIsInactiveOrDeleted(product) {
  if (!product) return true;
  if (product.deletedAt) return true;
  const status = String(product.status || "").trim().toLowerCase();
  return status === "inactive" || status === "disabled" || status === "deleted";
}

/**
 * Drop cart lines whose product is missing, deleted, or inactive.
 * Wrong-company and ambiguous names stay on the order and still fail validation.
 * Mutates `lines` in place.
 */
async function dropInactiveOrDeletedCartLines({
  lines,
  companyId,
  session = null,
  allowInactive = false,
} = {}) {
  const companyStr = companyIdString(companyId);
  const refs = (lines || []).map((line) => ({
    line,
    ...normalizeLineProductRef(line),
  }));
  const objectIds = [
    ...new Set(refs.map((r) => r.id).filter((id) => isStrictObjectId(id))),
  ];
  let byIdQuery =
    objectIds.length ?
      Product.find({ _id: { $in: objectIds } }).select(
        "product_name status deletedAt company_id",
      )
    : null;
  if (session && byIdQuery) byIdQuery = byIdQuery.session(session);
  const byIdRows = byIdQuery ? await byIdQuery.lean() : [];
  const anyById = new Map(byIdRows.map((p) => [String(p._id), p]));

  const kept = [];
  const removed = [];
  for (const ref of refs) {
    // Name-based ids are resolved later. Only drop a line when the ObjectId
    // is missing from the catalog, or the saved product is inactive/deleted.
    if (!isStrictObjectId(ref.id)) {
      kept.push(ref.line);
      continue;
    }
    const product = anyById.get(ref.id) || null;
    const sameCompany =
      product && companyIdString(product.company_id) === companyStr;
    const drop =
      !product ||
      (sameCompany &&
        (allowInactive ?
          Boolean(product.deletedAt)
        : productIsInactiveOrDeleted(product)));
    if (drop) {
      removed.push({
        product_id: ref.id || null,
        product_name:
          String(product?.product_name || ref.name || ref.id || "").trim() ||
          "Product",
      });
      continue;
    }
    kept.push(ref.line);
  }

  if (Array.isArray(lines)) {
    lines.splice(0, lines.length, ...kept);
  }
  return removed;
}

function throwIfNoSellableLines(lines, removed) {
  if (lines.length > 0) return;
  const names = (removed || [])
    .map((row) => row.product_name)
    .filter(Boolean)
    .slice(0, 3);
  const message = names.length
    ? `Removed inactive or deleted products: ${names.join(", ")}. Add another product before saving.`
    : "Order lines required";
  throwWithClientErrorPayload({
    success: false,
    status: 400,
    error: "Order lines required",
    message,
    details: message,
    type: "validation",
    removed_products: removed || [],
  });
}

function pickProductMatch(candidates, companyStr, { allowInactive = false } = {}) {
  const inCompany = (candidates || []).filter(
    (p) => companyIdString(p.company_id) === companyStr,
  );
  const usable = inCompany.filter((p) =>
    productIsUsableForCompany(p, companyStr, { allowInactive }),
  );
  if (usable.length === 1) return { product: usable[0], ambiguous: false };
  if (usable.length > 1) return { product: usable[0], ambiguous: true };
  if (inCompany.length) return { product: inCompany[0], ambiguous: false };
  if (candidates?.length) return { product: candidates[0], ambiguous: false };
  return { product: null, ambiguous: false };
}

function truthyRequestFlag(body, key) {
  const value = body?.[key];
  if (value === true || value === 1) return true;
  const raw = String(value ?? "")
    .trim()
    .toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

function productFailureClientRow(f) {
  return {
    product_id: f.product_id || null,
    product_name: f.product_name || null,
    sku: f.sku || null,
    product_code: f.product_code || null,
    line_number: f.line_number || null,
    message: f.message || null,
  };
}

/** Removed or later-inactivated SKUs must not block restoring their stock. */
function isStaleProductAlertFailure(alertResult) {
  if (!alertResult || alertResult.success) return false;
  if (alertResult.type === "not_found") return true;
  const msg = String(alertResult.message || alertResult.details || "");
  return /its status is ["']?(inactive|disabled|deleted)["']?/i.test(msg);
}

function throwStockAlertFailure(alertResult, extra = {}) {
  const msg =
    alertResult?.message ||
    alertResult?.error ||
    "Product stock alert check failed";
  const status = Number(alertResult?.status) || 404;
  const payload = {
    success: false,
    status,
    error: alertResult?.error || "Product not found",
    message: msg,
    details: alertResult?.details || msg,
    type: alertResult?.type || "not_found",
    product_id: alertResult?.product_id || extra.product_id || null,
    product_name: alertResult?.product_name || extra.product_name || null,
    sku: alertResult?.sku || extra.sku || null,
    product_code: alertResult?.product_code || extra.product_code || null,
    ...extra,
  };
  if (!Array.isArray(payload.products)) {
    payload.products = [productFailureClientRow(payload)];
  }
  throwWithClientErrorPayload(payload);
}

function throwFailedProductLookups(failedAlerts) {
  if (!failedAlerts?.length) return;
  if (failedAlerts.length === 1) {
    throwStockAlertFailure(failedAlerts[0], {
      line_number: failedAlerts[0].line_number,
    });
  }
  const msg = `${failedAlerts.length} products were not found for this company. ${failedAlerts
    .map((f) => f.message)
    .join("; ")}`;
  throwWithClientErrorPayload({
    success: false,
    status: 404,
    error: `Product not found: ${failedAlerts
      .map((f) => f.product_name || f.product_id)
      .join(", ")}`,
    message: msg,
    details: msg,
    type: "not_found",
    product_id: failedAlerts[0].product_id,
    product_name: failedAlerts[0].product_name,
    sku: failedAlerts[0].sku,
    product_code: failedAlerts[0].product_code,
    line_number: failedAlerts[0].line_number,
    products: failedAlerts.map(productFailureClientRow),
  });
}

function companyIdString(value) {
  const oid = coalesceObjectId(value);
  return oid != null ? String(oid) : "";
}

/**
 * Fail fast with name/SKU/line for any cart product that is missing, deleted,
 * inactive, or on another company — before warehouse/GL work.
 */
/**
 * Fail fast with name/SKU/line for any cart product that is missing, deleted,
 * inactive, or on another company. POS often sends product_name as product_id;
 * resolve those to real `_id`s before warehouse/GL work.
 */
async function assertCartProductsBelongToCompany({
  lines,
  companyId,
  session = null,
  allowInactiveProducts = false,
} = {}) {
  const companyStr = companyIdString(companyId);
  if (!companyStr || !isStrictObjectId(companyStr)) {
    throwWithClientErrorPayload({
      success: false,
      status: 400,
      error: "company_id is required",
      message: "Company context is required to validate order products",
      details: "Company context is required to validate order products",
      type: "validation",
    });
  }

  const refs = (lines || []).map((line, i) => ({
    line,
    lineNumber: i + 1,
    ...normalizeLineProductRef(line),
  }));

  const objectIds = [
    ...new Set(refs.map((r) => r.id).filter((id) => isStrictObjectId(id))),
  ];
  const nameKeys = [
    ...new Set(
      refs
        .filter((r) => !isStrictObjectId(r.id))
        .flatMap((r) => [r.name, r.sku, r.id].filter(Boolean)),
    ),
  ];

  const productSelect =
    "product_name product_code sku status deletedAt company_id";
  let byIdQuery =
    objectIds.length ?
      Product.find({ _id: { $in: objectIds } }).select(productSelect)
    : null;
  let byNameQuery =
    nameKeys.length ?
      Product.find({
        $or: [
          { product_name: { $in: nameKeys } },
          { sku: { $in: nameKeys } },
          { product_code: { $in: nameKeys } },
        ],
      }).select(productSelect)
    : null;
  if (session) {
    if (byIdQuery) byIdQuery = byIdQuery.session(session);
    if (byNameQuery) byNameQuery = byNameQuery.session(session);
  }
  const [byIdRows, byNameRows] = await Promise.all([
    byIdQuery ? byIdQuery.lean() : Promise.resolve([]),
    byNameQuery ? byNameQuery.lean() : Promise.resolve([]),
  ]);

  const anyById = new Map(byIdRows.map((p) => [String(p._id), p]));
  const byName = new Map();
  const addNameMatch = (key, product) => {
    const k = String(key || "").trim();
    if (!k) return;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(product);
  };
  for (const product of byNameRows) {
    addNameMatch(product.product_name, product);
    addNameMatch(product.sku, product);
    addNameMatch(product.product_code, product);
  }

  const failedAlerts = [];
  for (const ref of refs) {
    const label = lineProductLabel(ref.line, ref.id || ref.name);
    let anyProduct = isStrictObjectId(ref.id) ? anyById.get(ref.id) || null : null;
    let ambiguous = false;
    if (!anyProduct) {
      const key = ref.name || ref.sku || ref.id;
      const picked = pickProductMatch(byName.get(key) || [], companyStr, {
        allowInactive: allowInactiveProducts,
      });
      anyProduct = picked.product;
      ambiguous = picked.ambiguous;
    }

    if (ambiguous) {
      failedAlerts.push({
        success: false,
        status: 400,
        error: `Multiple products named "${label}"`,
        message: `Cart line ${ref.lineNumber} (${label}): multiple products match this name for this company`,
        details: `Cart line ${ref.lineNumber} (${label}): multiple products match this name for this company`,
        type: "validation",
        product_id: anyProduct ? String(anyProduct._id) : ref.id || null,
        product_name: label,
        line_number: ref.lineNumber,
      });
      continue;
    }

    if (
      !productIsUsableForCompany(anyProduct, companyStr, {
        allowInactive: allowInactiveProducts,
      })
    ) {
      const result = productNotFoundForCompanyResult(
        isStrictObjectId(ref.id) ? ref.id : String(anyProduct?._id || ""),
        anyProduct,
        { fallbackName: label },
      );
      failedAlerts.push({
        ...result,
        message: `Cart line ${ref.lineNumber} (${label}): ${result.message}`,
        details: `Cart line ${ref.lineNumber} (${label}): ${result.details || result.message}`,
        line_number: ref.lineNumber,
        product_name: result.product_name || label,
      });
      continue;
    }

    ref.line.product_id = String(anyProduct._id);
    if (!ref.line.product_name) {
      ref.line.product_name = String(anyProduct.product_name || label).trim();
    }
  }
  throwFailedProductLookups(failedAlerts);
}

function indexedContainerLength(v) {
  if (v == null) return 0;
  if (Array.isArray(v)) return v.length;
  if (typeof v === "object") {
    const nums = Object.keys(v)
      .map((k) => parseInt(k, 10))
      .filter((n) => !Number.isNaN(n));
    if (nums.length === 0) return 0;
    return Math.max(...nums) + 1;
  }
  return 0;
}

function indexedContainerGet(v, i) {
  if (v == null) return undefined;
  if (Array.isArray(v)) return v[i];
  if (typeof v === "object") return v[i] ?? v[String(i)];
  return undefined;
}

/** Flat keys: product_id[0], qty[0], price[0], … (raw multipart without parseNested, etc.) */
function parseOrderLineItemsFromFlatKeys(body) {
  const byIndex = new Map();
  if (!body || typeof body !== "object") return [];
  for (const key of Object.keys(body)) {
    let m = key.match(/^product_id\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).product_id = body[key];
      continue;
    }
    m = key.match(/^product_name\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).product_name = body[key];
      continue;
    }
    m = key.match(/^name\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).name = body[key];
      continue;
    }
    m = key.match(/^qty\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).qty = body[key];
      continue;
    }
    m = key.match(/^price\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).price = body[key];
      continue;
    }
    m = key.match(/^warehouse_id\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).warehouse_id = body[key];
      continue;
    }
    m = key.match(/^order_item_description\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).order_item_description = body[key];
      continue;
    }
    m = key.match(/^kitchen_note\[(\d+)\]$/);
    if (m) {
      const i = parseInt(m[1], 10);
      if (!byIndex.has(i)) byIndex.set(i, {});
      byIndex.get(i).kitchen_note = body[key];
      continue;
    }
  }
  const sorted = [...byIndex.keys()].sort((a, b) => a - b);
  const lines = [];
  for (const i of sorted) {
    const row = byIndex.get(i);
    const qtyRaw = row.qty;
    const qtyNum = parseFloat(String(qtyRaw ?? "").trim());
    const priceNum = parseFloat(String(row.price ?? "").trim());
    const subtotal =
      Number.isFinite(qtyNum) && Number.isFinite(priceNum) ?
        qtyNum * priceNum
      : NaN;
    lines.push({
      product_id: row.product_id,
      product_name: row.product_name || row.name,
      warehouse_id: row.warehouse_id,
      order_item_description: row.order_item_description,
      kitchen_note: row.kitchen_note,
      qtyRaw,
      qty: qtyNum,
      price: priceNum,
      subtotal,
    });
  }
  return lines.filter(
    (l) =>
      l.product_id &&
      String(l.product_id).trim() !== "" &&
      Number.isFinite(l.subtotal),
  );
}

/**
 * Parallel containers from express-fileupload parseNested or qs (urlencoded):
 * body.product_id = [id0, id1], body.qty = [...], body.price = [...]
 */
function parseOrderLineItemsFromIndexedContainers(body) {
  if (!body || typeof body !== "object") return [];
  const p = body.product_id;
  const q = body.qty;
  const pr = body.price;
  const w = body.warehouse_id;
  const pn = body.product_name || body.name;
  const desc = body.order_item_description;
  const notes = body.kitchen_note;
  const len = Math.max(
    indexedContainerLength(p),
    indexedContainerLength(q),
    indexedContainerLength(pr),
    indexedContainerLength(w),
    indexedContainerLength(pn),
  );
  if (len === 0) return [];

  const lines = [];
  for (let i = 0; i < len; i++) {
    const product_id = indexedContainerGet(p, i);
    const qtyRaw = indexedContainerGet(q, i);
    const priceRaw = indexedContainerGet(pr, i);
    const warehouse_id = indexedContainerGet(w, i);
    const product_name = indexedContainerGet(pn, i);
    const order_item_description = indexedContainerGet(desc, i);
    const kitchen_note = indexedContainerGet(notes, i);
    const qtyNum = parseFloat(String(qtyRaw ?? "").trim());
    const priceNum = parseFloat(String(priceRaw ?? "").trim());
    const subtotal =
      Number.isFinite(qtyNum) && Number.isFinite(priceNum) ?
        qtyNum * priceNum
      : NaN;
    lines.push({
      product_id,
      product_name,
      warehouse_id,
      order_item_description,
      kitchen_note,
      qtyRaw,
      qty: qtyNum,
      price: priceNum,
      subtotal,
    });
  }
  return lines.filter(
    (l) =>
      l.product_id &&
      String(l.product_id).trim() !== "" &&
      Number.isFinite(l.subtotal),
  );
}

/** Form keys: product_id[0], qty[0], price[0], … or nested arrays from parseNested / qs */
function parseOrderLineItems(body) {
  const fromFlat = parseOrderLineItemsFromFlatKeys(body);
  if (fromFlat.length > 0) return fromFlat;
  return parseOrderLineItemsFromIndexedContainers(body);
}

function stripLineItemKeys(body) {
  const out = {};
  for (const k of Object.keys(body)) {
    if (/^(product_id|qty|price|warehouse_id|order_item_description|kitchen_note)\[\d+\]$/.test(k)) continue;
    out[k] = body[k];
  }
  if (Array.isArray(out.product_id)) delete out.product_id;
  if (Array.isArray(out.qty)) delete out.qty;
  if (Array.isArray(out.price)) delete out.price;
  if (Array.isArray(out.warehouse_id)) delete out.warehouse_id;
  if (out.order_item_description != null && typeof out.order_item_description === "object") {
    delete out.order_item_description;
  }
  if (out.kitchen_note != null && typeof out.kitchen_note === "object") {
    delete out.kitchen_note;
  }
  return out;
}

function roundMoney2(n) {
  const x = typeof n === "number" ? n : Number(String(n ?? "").trim());
  if (!Number.isFinite(x)) return 0;
  return Math.round(x * 100) / 100;
}

/** Sum of parsed POS line subtotals (matches persisted order_item.subtotal). */
function sumParsedLinesSubtotal(lines) {
  return roundMoney2(
    lines.reduce(
      (sum, l) => sum + (Number.isFinite(l.subtotal) ? l.subtotal : 0),
      0,
    ),
  );
}

/** Company default store from populated `req.user.company_id.warehouse_id`. */
function resolveDefaultWarehouseId(req) {
  const company = req.user?.company_id;
  if (!company || typeof company !== "object") return "";
  const oid = coalesceObjectId(company.warehouse_id);
  if (oid != null && mongoose.Types.ObjectId.isValid(String(oid))) {
    return String(oid);
  }
  return "";
}

/** Per-line warehouse, else company default store (POS). */
function resolveOrderLineWarehouseId(line, req) {
  const fromLine =
    line.warehouse_id != null ? String(line.warehouse_id).trim() : "";
  if (fromLine && mongoose.Types.ObjectId.isValid(fromLine)) return fromLine;
  return resolveDefaultWarehouseId(req);
}

/** Sum `warehouse_inventory.quantity` for one product (all warehouses, tenant-scoped). */
async function sumWarehouseInventoryQtyForProduct(
  productId,
  companyId,
  mongoSession = null,
) {
  const pid = coalesceObjectId(productId);
  const cid = coalesceObjectId(companyId);
  if (!pid || !cid) return 0;

  let agg = WarehouseInventory.aggregate([
    {
      $match: {
        product_id: pid,
        company_id: cid,
        status: "active",
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
    },
    { $group: { _id: null, total: { $sum: "$quantity" } } },
  ]);
  if (mongoSession) agg = agg.session(mongoSession);
  const rows = await agg;
  return Math.round((rows[0]?.total || 0) * 100) / 100;
}

/**
 * Pick a warehouse with enough on-hand for this line (`warehouse_inventory.quantity`).
 * Prefers line/default warehouse when sufficient; otherwise highest available qty that can fulfill the sale.
 * When `allowInsufficientStock` is true, returns preferred / best available / fallback instead of throwing.
 */
async function resolveWarehouseForOutboundLine({
  productId,
  companyId,
  qtyNeeded,
  preferredWarehouseId,
  mongoSession = null,
  allowInsufficientStock = false,
  fallbackWarehouseId = null,
}) {
  const qty = Number(qtyNeeded);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error("Invalid quantity for warehouse resolution");
  }
  const pidRaw = coalesceObjectId(productId);
  const cidRaw = coalesceObjectId(companyId);
  const pid =
    pidRaw && mongoose.Types.ObjectId.isValid(String(pidRaw)) ?
      new mongoose.Types.ObjectId(String(pidRaw))
    : null;
  const cid =
    cidRaw && mongoose.Types.ObjectId.isValid(String(cidRaw)) ?
      new mongoose.Types.ObjectId(String(cidRaw))
    : null;
  if (!pid || !cid) {
    const err = new Error(
      "product_id and company_id are required to resolve warehouse stock",
    );
    err.clientPayload = {
      success: false,
      status: 400,
      error: "Warehouse stock check failed",
      details: err.message,
      type: "validation",
    };
    throw err;
  }

  const avail = new Map();
  let whQuery = WarehouseInventory.find({
    product_id: pid,
    company_id: cid,
    status: "active",
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  }).select("warehouse_id quantity");
  if (mongoSession) whQuery = whQuery.session(mongoSession);
  const whRows = await whQuery.lean();
  for (const row of whRows) {
    const wid = String(row.warehouse_id);
    const onHand = Math.max(0, Number(row.quantity) || 0);
    avail.set(wid, onHand);
  }

  const prefOid = coalesceObjectId(preferredWarehouseId);
  const pref =
    prefOid && mongoose.Types.ObjectId.isValid(String(prefOid)) ?
      String(prefOid)
    : null;

  if (pref && !avail.has(pref)) {
    avail.set(pref, 0);
  }

  if (pref && (avail.get(pref) || 0) >= qty) {
    return pref;
  }

  const candidates = [...avail.entries()]
    .filter(([, onHand]) => onHand >= qty)
    .sort((a, b) => b[1] - a[1]);

  if (candidates.length > 0) {
    return candidates[0][0];
  }

  if (allowInsufficientStock) {
    if (pref) return pref;
    const bestAvailable = [...avail.entries()].sort((a, b) => b[1] - a[1]);
    if (bestAvailable.length > 0) return bestAvailable[0][0];
    const fallbackOid = coalesceObjectId(fallbackWarehouseId);
    if (fallbackOid && mongoose.Types.ObjectId.isValid(String(fallbackOid))) {
      return String(fallbackOid);
    }
  }

  const warehouseStock = [...avail.entries()]
    .map(([warehouse_id, available_qty]) => ({
      warehouse_id,
      available_qty,
      qty_needed: qty,
      sufficient: available_qty >= qty,
      short_by: Math.max(0, qty - available_qty),
    }))
    .sort((a, b) => b.available_qty - a.available_qty);

  const insufficientWarehouses = warehouseStock.filter((w) => !w.sufficient);

  const warehouseSummary =
    warehouseStock.length === 0 ?
      "No warehouse_inventory on-hand for this product in any warehouse."
    : insufficientWarehouses
        .map(
          (w) =>
            `warehouse ${w.warehouse_id}: available ${w.available_qty}, need ${qty} (short by ${w.short_by})`,
        )
        .join("; ");

  const err = new Error(
    `Insufficient stock for product ${String(pid)}: need ${qty}. ${warehouseSummary}`,
  );
  err.clientPayload = {
    success: false,
    status: 400,
    error: "Insufficient stock",
    details: `No warehouse has at least ${qty} units in warehouse_inventory for product ${String(pid)} and company ${String(cid)}. ${warehouseSummary}`,
    type: "validation",
    qty_needed: qty,
    product_id: String(pid),
    company_id: String(cid),
    preferred_warehouse_id: pref,
    warehouses: warehouseStock,
    insufficient_warehouses: insufficientWarehouses,
  };
  throw err;
}

function orderSessionOpts(mongoSession) {
  return mongoSession ? { session: mongoSession } : {};
}

/** Company `default_account_receivable_account` from populated `req.user` or a company doc. */
function companyDefaultAccountReceivable(userOrCompany) {
  if (!userOrCompany) return null;
  if (
    userOrCompany.company_id != null &&
    typeof userOrCompany.company_id === "object"
  ) {
    const fromPopulated = coalesceObjectId(
      userOrCompany.company_id.default_account_receivable_account,
    );
    if (fromPopulated) return fromPopulated;
  }
  return coalesceObjectId(userOrCompany.default_account_receivable_account);
}

/**
 * Customer's A/R balance (debit − credit on the company receivable account, same basis as
 * the receivables report). Called before a sale posts its GL lines → "previous balance".
 */
async function customerReceivableBalance(user, customerId) {
  const customerOid = coalesceObjectId(customerId);
  const arAccountId = companyDefaultAccountReceivable(user);
  const companyOid = coalesceObjectId(user?.company_id);
  if (
    !(customerOid instanceof mongoose.Types.ObjectId) ||
    !(arAccountId instanceof mongoose.Types.ObjectId) ||
    !(companyOid instanceof mongoose.Types.ObjectId)
  ) {
    return 0;
  }
  const [row] = await Transaction.aggregate([
    {
      $match: {
        company_id: companyOid,
        account_id: arAccountId,
        reference_user_id: customerOid,
        status: "active",
        deletedAt: null,
      },
    },
    {
      $group: {
        _id: null,
        balance: {
          $sum: {
            $cond: [
              { $eq: ["$type", "debit"] },
              "$amount",
              { $multiply: ["$amount", -1] },
            ],
          },
        },
      },
    },
  ]);
  return roundMoney2(Number(row?.balance) || 0);
}

/**
 * Counts of earlier orders for the same phone, keyed by order_status.
 * @returns {Promise<Record<string, number>>}
 */
async function previousOrdersByPhone(user, phone) {
  const companyOid = coalesceObjectId(user?.company_id);
  const raw = String(phone || "").trim();
  const digits = raw.replace(/\D/g, "");
  if (!(companyOid instanceof mongoose.Types.ObjectId) || digits.length < 10) {
    return {};
  }

  const last10 = digits.slice(-10);
  const variants = new Set([
    raw,
    digits,
    `0${last10}`,
    `92${last10}`,
    `+92${last10}`,
  ]);

  const rows = await Order.aggregate([
    {
      $match: {
        company_id: companyOid,
        deletedAt: null,
        phone: { $in: [...variants] },
      },
    },
    { $group: { _id: "$order_status", count: { $sum: 1 } } },
  ]);

  const counts = {};
  for (const row of rows) {
    const status = String(row?._id || "").trim();
    const count = Number(row?.count) || 0;
    if (status && count > 0) counts[status] = count;
  }
  return counts;
}

/**
 * Resolve Mode-of-Payment account: `posPayMethod` → `payment_method_accounts_id` →
 * company `default_account_receivable_account`. Writes the result onto the body.
 */
function resolveOrderPaymentMethodAccount(body, user) {
  const b = body || {};
  const chosen =
    coalesceObjectId(b.posPayMethod) ||
    coalesceObjectId(b.payment_method_accounts_id) ||
    companyDefaultAccountReceivable(user);
  if (chosen) {
    b.payment_method_accounts_id = chosen;
    if (!coalesceObjectId(b.posPayMethod)) {
      b.posPayMethod = chosen;
    }
  }
  return chosen;
}

/**
 * Orders from fetch/import (or drafts) may lack `transaction_number`.
 * GL bulk insert requires it — generate and persist when missing.
 * @returns {Promise<string>}
 */
async function ensureOrderTransactionNumber(
  orderLike,
  { session = null } = {},
) {
  const existing = String(orderLike?.transaction_number ?? "").trim();
  if (existing) return existing;

  const txnNo = generateTransactionNumber();
  const oid = coalesceObjectId(orderLike?._id);
  if (oid && mongoose.Types.ObjectId.isValid(String(oid))) {
    let q = Order.findByIdAndUpdate(
      oid,
      { $set: { transaction_number: txnNo } },
      { new: false },
    );
    if (session) q = q.session(session);
    await q;
  }
  if (orderLike && typeof orderLike === "object") {
    orderLike.transaction_number = txnNo;
  }
  return txnNo;
}

/** Soft-delete active GL rows for one `transaction_number` (order update / line replace). */
async function softDeleteActiveGlByTransactionNumber({
  transactionNumber,
  mongoSession = null,
  userId = null,
}) {
  const txnNo = String(transactionNumber ?? "").trim();
  if (!txnNo) {
    return { modifiedCount: 0, matchedCount: 0 };
  }

  const $set = {
    deletedAt: new Date(),
    status: "inactive",
  };
  const userIdStr = String(userId ?? "").trim();
  if (userId != null && mongoose.Types.ObjectId.isValid(userIdStr)) {
    $set.updated_by =
      userId instanceof mongoose.Types.ObjectId ?
        userId
      : new mongoose.Types.ObjectId(userIdStr);
  }

  return Transaction.updateMany(
    {
      transaction_number: txnNo,
      status: "active",
      $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    },
    { $set },
    orderSessionOpts(mongoSession),
  );
}

/** GL line description with order number when available. */
function orderGlDescription(label, orderNo) {
  const no = String(orderNo ?? "").trim();
  return no ? `${label} (${no})` : label;
}

/** Service charges credit (sales account); no line when the order has none. */
function orderServiceChargeGlLines(req, record, transaction_number, extra = {}) {
  const amount = Math.round((Number(record?.service_charges) || 0) * 100) / 100;
  if (!(amount > 0)) return [];
  return [
    {
      account_id: req.user.company_id.default_sales_account,
      type: "credit",
      amount,
      reference_user_id: record?.customer_id,
      transaction_number,
      description: orderGlDescription("Service Charges", record?.order_no),
      reference_id: {
        module: "order",
        ref_id: record._id,
      },
      ...extra,
    },
  ];
}

function salesWarehouseInventoryLogContext(orderId, orderNo) {
  return {
    reference_type: "sales",
    reference_id: orderId,
    reference_no: orderNo,
  };
}

/** Four GL postings for an order — same row order as `order_save` / `afterCreate`. */
async function rebuildOrderGlTransactions({
  record,
  orderReq,
  lines,
  mongoSession = null,
  postUpdateTransactions = null,
}) {
  const transaction_number = await ensureOrderTransactionNumber(record, {
    session: mongoSession,
  });
  const orderTotal =
    lines.length > 0 ?
      Number(
        lines
          .reduce(
            (sum, l) => sum + (Number.isFinite(l.subtotal) ? l.subtotal : 0),
            0,
          )
          .toFixed(2),
      )
    : Number(record?.lines_subtotal ?? orderReq.body?.lines_subtotal ?? 0);

  const receivedAmount = Math.max(
    0,
    Math.round((Number(record?.amount_received) || 0) * 100) / 100,
  );
  const totalAmountDue =
    Number.isFinite(Number(record?.total_amount)) ?
      Number(record.total_amount)
    : Math.round(
        ((Number(orderTotal) || 0) -
          (Number(record?.discount) || 0) +
          (Number(record?.shipment) || 0) +
          (Number(record?.service_charges) || 0)) *
          100,
      ) / 100;
  const remainingAmountDue = Math.max(
    0,
    Math.round((totalAmountDue - receivedAmount) * 100) / 100,
  );

  const { created, failed } = await transactionBulkCreate(
    orderReq,
    [
      {
        account_id: orderReq.user.company_id.default_sales_account,
        type: "credit",
        amount: orderTotal,
        reference_user_id: record?.customer_id,
        transaction_number,
        description: orderGlDescription("Sale Order", record?.order_no),
        reference_id: {
          module: "order",
          ref_id: record._id,
        },
        ...(record?.createdAt ? { createdAt: record.createdAt } : {}),
      },
      {
        account_id: orderReq.user.company_id.default_shipping_account,
        type: "credit",
        amount: record?.shipment,
        reference_user_id: record?.customer_id,
        transaction_number,
        description: orderGlDescription("Sale Order", record?.order_no),
        reference_id: {
          module: "order",
          ref_id: record._id,
        },
        ...(record?.createdAt ? { createdAt: record.createdAt } : {}),
      },
      ...orderServiceChargeGlLines(
        orderReq,
        record,
        transaction_number,
        record?.createdAt ? { createdAt: record.createdAt } : {},
      ),
      {
        account_id: orderReq.user.company_id.default_sales_discount_account,
        type: "debit",
        amount: record?.discount,
        reference_user_id: record?.customer_id,
        transaction_number,
        description: orderGlDescription("Sale Discount", record?.order_no),
        reference_id: {
          module: "order",
          ref_id: record._id,
        },
        ...(record?.createdAt ? { createdAt: record.createdAt } : {}),
      },
      {
        account_id:
          orderReq.body?.posPayMethod ??
          orderReq.body?.payment_method_accounts_id ??
          record?.payment_method_accounts_id ??
          companyDefaultAccountReceivable(orderReq.user),
        type: "debit",
        amount: record?.amount_received,
        reference_user_id: record?.customer_id,
        transaction_number,
        description: orderGlDescription(
          "Mode of Payment" + "-" + remainingAmountDue,
          record?.order_no,
        ),
        reference_id: {
          module: "order",
          ref_id: record._id,
        },
        ...(record?.createdAt ? { createdAt: record.createdAt } : {}),
      },
    ],
    { stopOnError: true, session: mongoSession },
  );

  if (postUpdateTransactions) {
    postUpdateTransactions.created = created;
    postUpdateTransactions.failed = failed;
  }

  if (failed.length) {
    const msg = `Post-order transaction bulk insert failed: ${JSON.stringify(
      failed,
    )}`;
    console.error("⚠️ Post-order transaction bulk insert failed:", failed);
    await logControllerError(orderReq, msg, ORDER_TRANSACTION_ERROR_LOG);
    const glErr = new Error(msg);
    glErr.statusCode = 400;
    glErr.responseType = "transaction_bulk";
    glErr.details = failed;
    throw glErr;
  }

  if (created[0]?.data?._id) {
    console.log(
      "✅ Transaction(s) created:",
      created.map((c) => c.data._id),
    );
  }

  return { created, failed };
}

/**
 * Soft-delete / remove prior order-linked rows in one call.
 * Header-only update: `{ gl: true }`. Line replace: `{ gl: true, lineItems: true }`.
 * `inventory_movements` are never soft-deleted; use reversal inserts on delete/update instead.
 */
async function softDeleteActiveOrderRelatedRecords({
  orderId,
  transactionNumber,
  companyId,
  mongoSession = null,
  userId = null,
  options = {},
} = {}) {
  const { gl = false, lineItems: deleteLineItems = false } = options;

  const result = {
    transactions: { modifiedCount: 0, matchedCount: 0 },
    lineItems: { deletedCount: 0 },
  };

  const txnNo = String(transactionNumber ?? "").trim();
  if (gl && txnNo) {
    result.transactions = await softDeleteActiveGlByTransactionNumber({
      transactionNumber: txnNo,
      mongoSession,
      userId,
    });
    if (result.transactions.modifiedCount > 0) {
      console.log(
        "✅ Transaction rows soft-deleted:",
        result.transactions.modifiedCount,
      );
    }
  }

  if (deleteLineItems) {
    const orderIdStr = String(orderId ?? "").trim();
    if (!mongoose.Types.ObjectId.isValid(orderIdStr)) {
      throw new Error("Valid order id is required to delete order line items");
    }
    result.lineItems = await OrderItem.deleteMany(
      { order_id: orderId },
      orderSessionOpts(mongoSession),
    );
    if (result.lineItems.deletedCount > 0) {
      console.log(
        "✅ Order line items removed:",
        result.lineItems.deletedCount,
      );
    }
  }

  return result;
}

function warehouseStockKey(productId, warehouseId) {
  return `${String(productId).trim()}:${String(warehouseId).trim()}`;
}

/** Sum outbound qty per `product_id:warehouse_id` from prior order `out` movements. */
function buildOutboundQtyMapFromMovements(movements) {
  const map = new Map();
  for (const mov of movements || []) {
    const qty = Number(mov.quantity);
    const wid = mov.warehouse_id != null ? String(mov.warehouse_id).trim() : "";
    const pid = mov.product_id != null ? String(mov.product_id).trim() : "";
    if (
      !pid ||
      !wid ||
      !mongoose.Types.ObjectId.isValid(pid) ||
      !mongoose.Types.ObjectId.isValid(wid) ||
      !Number.isFinite(qty) ||
      qty <= 0
    ) {
      continue;
    }
    const key = warehouseStockKey(pid, wid);
    map.set(key, roundMoney2((map.get(key) || 0) + qty));
  }
  return map;
}

/** Prefer warehouse from prior order movement for this product (highest prior outbound qty). */
function findPriorWarehouseForProduct(oldMap, productIdStr) {
  const pid = String(productIdStr).trim();
  let bestWid = null;
  let bestQty = 0;
  for (const [key, qty] of oldMap.entries()) {
    const [mapPid, mapWid] = key.split(":");
    if (mapPid !== pid) continue;
    if (qty > bestQty) {
      bestQty = qty;
      bestWid = mapWid;
    }
  }
  return bestWid;
}

/** Current order-line outbound qty per product/warehouse (movements used only for warehouse lookup). */
function buildOrderLineRestoreQtyMap({
  existingOrderItems,
  movementWarehouseMap,
  defaultWarehouseId,
}) {
  const restoreMap = new Map();

  for (const item of existingOrderItems || []) {
    const pid = item.product_id != null ? String(item.product_id).trim() : "";
    const qty = Number(item.qty);
    if (
      !pid ||
      !mongoose.Types.ObjectId.isValid(pid) ||
      !Number.isFinite(qty) ||
      qty <= 0
    ) {
      continue;
    }
    const wid =
      findPriorWarehouseForProduct(movementWarehouseMap, pid) ||
      ((
        defaultWarehouseId &&
        mongoose.Types.ObjectId.isValid(String(defaultWarehouseId))
      ) ?
        String(defaultWarehouseId).trim()
      : null);
    if (!wid) continue;
    const key = warehouseStockKey(pid, wid);
    restoreMap.set(key, roundMoney2((restoreMap.get(key) || 0) + qty));
  }

  if (restoreMap.size === 0) {
    for (const [key, qty] of movementWarehouseMap.entries()) {
      restoreMap.set(key, qty);
    }
  }

  return restoreMap;
}

async function insertOrderReferencedInventoryMovement({
  req,
  productIdStr,
  warehouseIdStr,
  quantity,
  unitCost,
  movementType,
  orderId,
  orderNo = null,
  companyId,
  companyIdOid,
  mongoSession = null,
  referenceName = "Order",
}) {
  const lineQtyNum = Number(quantity);
  if (!Number.isFinite(lineQtyNum) || lineQtyNum <= 0) {
    return;
  }

  const bodyBeforeInventoryMovement = req.body;
  const hadRouteParamId = Object.prototype.hasOwnProperty.call(
    req.params,
    "id",
  );
  const savedRouteParamId = hadRouteParamId ? req.params.id : undefined;

  req.body = {
    product_id: productIdStr,
    warehouse_id: warehouseIdStr,
    quantity: lineQtyNum,
    movement_type: movementType,
    unit_cost: unitCost,
    total_cost: Math.round(lineQtyNum * unitCost * 100) / 100,
    reference_type: "order",
    reference_id: orderId,
    reference_name: orderGlDescription(referenceName, orderNo),
    company_id: companyIdOid || companyId,
    status: "active",
  };

  try {
    await insertInventoryMovementRecord(req, mongoSession);
  } catch (inventoryMovementErr) {
    if (inventoryMovementErr.clientPayload) {
      throwOrderCreateFromGenericFailure(
        inventoryMovementErr.clientPayload,
        "Inventory movement for order failed",
      );
    }
    throw inventoryMovementErr;
  } finally {
    req.body = bodyBeforeInventoryMovement;
    if (hadRouteParamId) {
      req.params.id = savedRouteParamId;
    } else {
      delete req.params.id;
    }
  }
}

/**
 * Line replace inventory: warehouse delta (old − new qty per product/warehouse), then delta movement insert.
 * Example: old 40 → new 39 adds +1 to warehouse and one `in` movement for 1; original `out` rows stay active.
 */
async function applyOrderLineReplaceInventory({
  oldOutMovements,
  existingOrderItems,
  newLines,
  orderId,
  orderNo = null,
  companyId,
  companyIdOid,
  req,
  mongoSession = null,
  logUrl = "/api/order/order_update",
  allowInsufficientStock = false,
}) {
  const inventoryLogContext = salesWarehouseInventoryLogContext(
    orderId,
    orderNo,
  );
  await assertCartProductsBelongToCompany({
    lines: newLines,
    companyId: companyIdOid || companyId,
    session: mongoSession,
    // Invoice edits may keep inactive products on the order.
    allowInactiveProducts: true,
  });
  const movementWarehouseMap =
    buildOutboundQtyMapFromMovements(oldOutMovements);
  const oldMap = buildOrderLineRestoreQtyMap({
    existingOrderItems,
    movementWarehouseMap,
    defaultWarehouseId: resolveDefaultWarehouseId(req),
  });

  const newMap = new Map();
  const resolvedNewLines = [];

  for (const line of newLines) {
    const unitCost = Number(line.price);
    const lineQtyNum = Number(line.qty);
    if (
      !Number.isFinite(unitCost) ||
      unitCost < 0 ||
      !Number.isFinite(lineQtyNum) ||
      lineQtyNum <= 0
    ) {
      throw new Error(
        "Each order line needs a finite unit price (price) and positive quantity for inventory movement",
      );
    }

    const productIdStr = String(line.product_id).trim();
    if (!productIdStr || !mongoose.Types.ObjectId.isValid(productIdStr)) {
      throw new Error("Each order line needs a valid product_id");
    }

    let warehouseIdStr =
      findPriorWarehouseForProduct(movementWarehouseMap, productIdStr) ||
      resolveOrderLineWarehouseId(line, req) ||
      null;

    if (
      !warehouseIdStr ||
      !mongoose.Types.ObjectId.isValid(String(warehouseIdStr).trim())
    ) {
      try {
        warehouseIdStr = await resolveWarehouseForOutboundLine({
          productId: line.product_id,
          companyId: companyIdOid || companyId,
          qtyNeeded: lineQtyNum,
          preferredWarehouseId:
            resolveOrderLineWarehouseId(line, req) || undefined,
          mongoSession,
          allowInsufficientStock,
          fallbackWarehouseId: resolveDefaultWarehouseId(req) || undefined,
        });
      } catch (warehouseResolveErr) {
        if (warehouseResolveErr.clientPayload) {
          throwOrderCreateFromGenericFailure(
            warehouseResolveErr.clientPayload,
            "No warehouse with sufficient stock for order line",
          );
        }
        throw warehouseResolveErr;
      }
    }

    warehouseIdStr = String(warehouseIdStr).trim();
    const key = warehouseStockKey(productIdStr, warehouseIdStr);
    newMap.set(key, roundMoney2((newMap.get(key) || 0) + lineQtyNum));
    resolvedNewLines.push({
      line,
      productIdStr,
      warehouseIdStr,
      lineQtyNum,
      unitCost,
    });
  }

  const productStockUpdates = [];
  const allKeys = new Set([...oldMap.keys(), ...newMap.keys()]);
  const priceByProduct = new Map();
  for (const { productIdStr, unitCost } of resolvedNewLines) {
    priceByProduct.set(productIdStr, unitCost);
  }
  for (const item of existingOrderItems || []) {
    const pid = item.product_id != null ? String(item.product_id).trim() : "";
    if (!pid || priceByProduct.has(pid)) continue;
    const p = Number(item.price);
    if (Number.isFinite(p) && p >= 0) {
      priceByProduct.set(pid, p);
    }
  }

  for (const key of allKeys) {
    const oldQty = oldMap.get(key) || 0;
    const newQty = newMap.get(key) || 0;
    const delta = roundMoney2(oldQty - newQty);
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.0001) continue;

    const [productIdStr, warehouseIdStr] = key.split(":");
    try {
      if (delta < 0) {
        const { stockChanges } =
          await WarehouseInventory.applySplitWarehouseOutbound({
            productId: productIdStr,
            companyId: companyIdOid || companyId,
            qtyNeeded: Math.abs(delta),
            preferredWarehouseId: warehouseIdStr,
            userId: req.user?._id,
            session: mongoSession,
            req,
            logContext: inventoryLogContext,
            allowNegative: allowInsufficientStock,
            fallbackWarehouseId: warehouseIdStr,
          });
        for (const whChange of stockChanges) {
          productStockUpdates.push({
            ...whChange,
            source: "warehouse_inventory",
            qty_delta_reason: "order_line_replace",
            old_outbound_qty: oldQty,
            new_outbound_qty: newQty,
          });
        }
      } else {
        const whChange = await WarehouseInventory.applyQuantityDelta({
          productId: productIdStr,
          warehouseId: warehouseIdStr,
          companyId: companyIdOid || companyId,
          qtyDelta: delta,
          userId: req.user?._id,
          session: mongoSession,
          req,
          logContext: inventoryLogContext,
        });
        if (whChange) {
          productStockUpdates.push({
            ...whChange,
            source: "warehouse_inventory",
            qty_delta_reason: "order_line_replace",
            old_outbound_qty: oldQty,
            new_outbound_qty: newQty,
          });
        }
      }
    } catch (whErr) {
      const whMsg = String(
        whErr?.message || "Warehouse inventory update failed",
      );
      throwWithClientErrorPayload({
        success: false,
        status: 400,
        error: "Insufficient warehouse inventory",
        message: whMsg,
        details: whMsg,
        type: "validation",
        product_id: productIdStr,
        warehouse_id: warehouseIdStr,
        old_outbound_qty: oldQty,
        new_outbound_qty: newQty,
        qty_delta: delta,
      });
    }

    const unitCost = Number(priceByProduct.get(productIdStr));
    if (!Number.isFinite(unitCost) || unitCost < 0) {
      throw new Error(
        `Each order line needs a finite unit price (price) for inventory movement (product ${productIdStr})`,
      );
    }

    await insertOrderReferencedInventoryMovement({
      req,
      productIdStr,
      warehouseIdStr,
      quantity: Math.abs(delta),
      unitCost,
      movementType: delta > 0 ? "in" : "out",
      orderId,
      orderNo,
      companyId,
      companyIdOid,
      mongoSession,
      referenceName: delta > 0 ? "Order Update Restore" : "Order",
    });
  }

  const productIdsForAlert = new Set();
  const newProductIdsForAlert = new Set();
  for (const key of allKeys) {
    productIdsForAlert.add(key.split(":")[0]);
  }
  for (const key of newMap.keys()) {
    newProductIdsForAlert.add(key.split(":")[0]);
  }
  for (const productIdStr of productIdsForAlert) {
    const onHandAfter = await sumWarehouseInventoryQtyForProduct(
      productIdStr,
      companyIdOid || companyId,
      mongoSession,
    );
    const alertResult = await evaluateProductStockAlert({
      req,
      productId: productIdStr,
      companyId: companyIdOid || companyId,
      onHand: onHandAfter,
      pathQty: onHandAfter,
      session: mongoSession,
      logUrl,
    });
    if (!alertResult.success) {
      // The line being replaced can already be inactive or deleted. Restoring
      // its stock must still succeed so the new variation can be saved.
      if (
        !newProductIdsForAlert.has(productIdStr) &&
        isStaleProductAlertFailure(alertResult)
      ) {
        continue;
      }
      // Inactive products kept on an edited invoice: stock alerts only look
      // up active products, so skip that lookup failure.
      if (
        alertResult.type === "not_found" ||
        /its status is ["']?inactive["']?/i.test(
          String(alertResult.message || alertResult.details || ""),
        )
      ) {
        continue;
      }
      throwStockAlertFailure(alertResult);
    }
  }

  return productStockUpdates;
}

/**
 * Line replace teardown: snapshot prior `out` movements, soft-delete GL + remove line items.
 * Original `inventory_movements` rows stay active.
 */
async function teardownOrderForLineReplace({
  orderId,
  transactionNumber,
  companyId,
  mongoSession = null,
  userId = null,
}) {
  const orderIdStr = String(orderId ?? "").trim();
  if (!mongoose.Types.ObjectId.isValid(orderIdStr)) {
    throw new Error("Valid order id is required for line replace teardown");
  }

  let movQuery = InventoryMovements.find({
    reference_type: "order",
    reference_id: orderId,
    movement_type: "out",
    status: "active",
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  }).select("product_id warehouse_id quantity");
  if (mongoSession) movQuery = movQuery.session(mongoSession);
  const oldOutMovements = await movQuery.lean();

  const { transactions, lineItems } = await softDeleteActiveOrderRelatedRecords(
    {
      orderId,
      transactionNumber,
      companyId,
      mongoSession,
      userId,
      options: {
        gl: true,
        lineItems: true,
      },
    },
  );

  return {
    oldOutMovements,
    transactions,
    lineItems,
  };
}

/**
 * Per cart line: resolve warehouse, outbound `warehouse_inventory`, collect `out` movements.
 * Movements are insertMany'd once; stock alerts run once per distinct product (not per line).
 * Application logs are skipped on this hot path to keep POS Payment responsive.
 */
async function applyOrderOutboundLines({
  lines,
  orderId,
  orderNo = null,
  companyId,
  companyIdOid,
  req,
  mongoSession = null,
  logUrl = "/api/order/order_save",
  allowInsufficientStock = false,
  allowInactiveProducts = false,
}) {
  const inventoryLogContext = {
    ...salesWarehouseInventoryLogContext(orderId, orderNo),
    skipLog: true,
  };
  const productStockUpdates = [];
  const movementDocs = [];
  const productsTouched = new Set();
  const companyIdForDocs = companyIdOid || companyId;
  const createdBy = coalesceObjectId(req.user?._id);
  const referenceName = orderGlDescription("Order", orderNo);

  await assertCartProductsBelongToCompany({
    lines,
    companyId: companyIdForDocs,
    session: mongoSession,
    allowInactiveProducts,
  });

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const lineNumber = lineIndex + 1;
    const unitCost = Number(line.price);
    const lineQtyNum = Number(line.qty);
    if (
      !Number.isFinite(unitCost) ||
      unitCost < 0 ||
      !Number.isFinite(lineQtyNum) ||
      lineQtyNum <= 0
    ) {
      throw new Error(
        `Cart line ${lineNumber}: each order line needs a finite unit price (price) and positive quantity for inventory movement`,
      );
    }

    const productIdStr = String(line.product_id).trim();
    if (!productIdStr || !mongoose.Types.ObjectId.isValid(productIdStr)) {
      throw new Error(
        `Cart line ${lineNumber}: each order line needs a valid product_id`,
      );
    }

    const preferredWarehouseId = resolveOrderLineWarehouseId(line, req);
    const productName = lineProductLabel(line, productIdStr);
    const productLabel = `cart line ${lineNumber}: ${productName}`;
    const withProductName = (msg) =>
      String(msg).split(`product ${productIdStr}`).join(productName);

    let allocations;
    let stockChanges;
    try {
      ({ allocations, stockChanges } =
        await WarehouseInventory.applySplitWarehouseOutbound({
          productId: productIdStr,
          companyId: companyIdForDocs,
          qtyNeeded: lineQtyNum,
          preferredWarehouseId:
            (
              preferredWarehouseId &&
              mongoose.Types.ObjectId.isValid(preferredWarehouseId)
            ) ?
              preferredWarehouseId
            : null,
          userId: req.user?._id,
          session: mongoSession,
          req,
          logContext: inventoryLogContext,
          allowNegative: allowInsufficientStock,
          fallbackWarehouseId: resolveDefaultWarehouseId(req),
        }));
    } catch (warehouseResolveErr) {
      if (warehouseResolveErr.clientPayload) {
        const payload = {
          ...warehouseResolveErr.clientPayload,
          product_id:
            warehouseResolveErr.clientPayload.product_id || productIdStr,
          line_number: lineNumber,
        };
        payload.product_name = payload.product_name || productName;
        const existingMsg = withProductName(
          payload.message || payload.error || "",
        );
        if (existingMsg) {
          payload.message =
            existingMsg.includes(productName) ?
              existingMsg
            : `${existingMsg} (${productLabel})`;
          payload.details = payload.details
            ? `${withProductName(payload.details)} (cart line ${lineNumber})`
            : payload.message;
        }
        throwOrderCreateFromGenericFailure(
          payload,
          "No warehouse with sufficient stock for order line",
        );
      }
      const whMsg = withProductName(
        warehouseResolveErr.message || "Warehouse inventory update failed",
      );
      const labeled =
        whMsg.includes(productName) ?
          `${whMsg} (cart line ${lineNumber})`
        : `${whMsg} (${productLabel})`;
      throwWithClientErrorPayload({
        success: false,
        status: 400,
        error: "Warehouse inventory update failed",
        message: labeled,
        details: labeled,
        type: "validation",
        product_id: productIdStr,
        product_name: productName,
        line_number: lineNumber,
      });
    }

    for (const whChange of stockChanges) {
      productStockUpdates.push(whChange);
    }

    productsTouched.add(productIdStr);

    for (const alloc of allocations) {
      const allocQty = Number(alloc.quantity);
      const totalCostMovement = Math.round(allocQty * unitCost * 100) / 100;
      movementDocs.push({
        product_id: new mongoose.Types.ObjectId(productIdStr),
        warehouse_id: new mongoose.Types.ObjectId(String(alloc.warehouse_id)),
        quantity: allocQty,
        movement_type: "out",
        unit_cost: unitCost,
        total_cost: totalCostMovement,
        reference_type: "order",
        reference_id: orderId,
        reference_name: referenceName,
        company_id: companyIdForDocs,
        status: "active",
        deletedAt: null,
        ...(createdBy ? { created_by: createdBy } : {}),
      });
    }
  }

  if (movementDocs.length) {
    try {
      await insertInventoryMovementRecordsBulk(movementDocs, mongoSession);
    } catch (inventoryMovementErr) {
      if (inventoryMovementErr.clientPayload) {
        throwOrderCreateFromGenericFailure(
          inventoryMovementErr.clientPayload,
          "Inventory movement for order failed",
        );
      }
      throw inventoryMovementErr;
    }
  }

  // One alert check per distinct SKU (not per cart line). Same Mongo session
  // must not be used concurrently, so keep these sequential inside a txn.
  const alertResults = [];
  for (const productIdStr of productsTouched) {
    const onHandAfterOutbound = await sumWarehouseInventoryQtyForProduct(
      productIdStr,
      companyIdForDocs,
      mongoSession,
    );
    alertResults.push(
      await evaluateProductStockAlert({
        req,
        productId: productIdStr,
        companyId: companyIdForDocs,
        onHand: onHandAfterOutbound,
        pathQty: onHandAfterOutbound,
        session: mongoSession,
        logUrl,
        skipLog: true,
      }),
    );
  }
  const lineNumberByProductId = firstCartLineNumberByProductId(lines);
  const failedAlerts = [];
  for (const alertResult of alertResults) {
    if (alertResult.success) continue;
    // Stock alerts only look up active products. When inactive cart SKUs are
    // explicitly allowed (OMS status transition / duplicate), skip those
    // not-found failures so stock deduction is not rolled back.
    if (
      allowInactiveProducts &&
      (alertResult.type === "not_found" ||
        /its status is ["']?inactive["']?/i.test(
          String(alertResult.message || alertResult.details || ""),
        ))
    ) {
      continue;
    }
    const lineNumber = lineNumberByProductId.get(
      String(alertResult.product_id || ""),
    );
    const linePrefix = lineNumber ? `Cart line ${lineNumber}: ` : "";
    const baseMsg =
      alertResult.message ||
      alertResult.error ||
      "Product stock alert check failed";
    failedAlerts.push({
      ...alertResult,
      message: `${linePrefix}${baseMsg}`,
      details: `${linePrefix}${alertResult.details || baseMsg}`,
      line_number: lineNumber || null,
    });
  }
  throwFailedProductLookups(failedAlerts);

  return productStockUpdates;
}

/**
 * User-facing inventory movement label for stock restore on status change.
 * Delete keeps its own default "Order Delete" at the delete call site.
 */
function orderStatusRestoreReferenceName(toStatus) {
  const s = String(toStatus || "").trim();
  switch (s) {
    case "on_hold":
      return "Order On Hold";
    case "pending":
      return "Order Pending";
    case "cancelled":
    case "cancel_by_customer":
      return "Order Cancel";
    case "failed":
      return "Order Failed";
    case "duplicate":
      return "Order Duplicate";
    case "draft":
      return "Order Draft";
    case "return":
    case "return_received":
      return "Order Return";
    case "shipment_cancel":
      return "Shipment Cancel";
    case "refunded":
      return "Order Refund";
    default:
      return "Order Status Restore";
  }
}

/**
 * Delete / void order: restore warehouse qty and insert reversal `in` movements from current order lines.
 * Movements are used only for warehouse lookup; qty comes from `existingOrderItems`, not summed movement rows.
 * Also used by status transitions that restore stock (OUT→IN); pass status-specific referenceName.
 */
async function applyOrderDeleteInventoryRestore({
  oldOutMovements,
  existingOrderItems,
  orderId,
  orderNo = null,
  companyId,
  companyIdOid,
  req,
  mongoSession = null,
  logUrl = "/api/order/order_delete",
  referenceName = "Order Delete",
  qtyDeltaReason = "order_delete_restore",
}) {
  const inventoryLogContext = salesWarehouseInventoryLogContext(
    orderId,
    orderNo,
  );
  const movementWarehouseMap =
    buildOutboundQtyMapFromMovements(oldOutMovements);
  const restoreMap = buildOrderLineRestoreQtyMap({
    existingOrderItems,
    movementWarehouseMap,
    defaultWarehouseId: resolveDefaultWarehouseId(req),
  });

  const priceByProduct = new Map();
  for (const item of existingOrderItems || []) {
    const pid = item.product_id != null ? String(item.product_id).trim() : "";
    if (!pid || priceByProduct.has(pid)) continue;
    const p = Number(item.price);
    if (Number.isFinite(p) && p >= 0) {
      priceByProduct.set(pid, p);
    }
  }

  const productStockUpdates = [];
  let reversalMovementsInserted = 0;

  for (const [key, lineQtyNum] of restoreMap.entries()) {
    const [productIdStr, warehouseIdStr] = key.split(":");
    const unitCost = Number(priceByProduct.get(productIdStr));
    if (!Number.isFinite(unitCost) || unitCost < 0) {
      throw new Error(
        `Each order line needs a finite unit price (price) for inventory reversal (product ${productIdStr})`,
      );
    }

    try {
      const whChange = await WarehouseInventory.applyQuantityDelta({
        productId: productIdStr,
        warehouseId: warehouseIdStr,
        companyId: companyIdOid || companyId,
        qtyDelta: lineQtyNum,
        userId: req.user?._id,
        session: mongoSession,
        req,
        logContext: inventoryLogContext,
      });
      if (whChange) {
        productStockUpdates.push({
          ...whChange,
          source: "warehouse_inventory",
          qty_delta_reason: qtyDeltaReason,
        });
      }
    } catch (whErr) {
      const whMsg = String(
        whErr?.message || "Warehouse inventory restore failed",
      );
      throwWithClientErrorPayload({
        success: false,
        status: 400,
        error: "Warehouse inventory restore failed",
        message: whMsg,
        details: whMsg,
        type: "validation",
        product_id: productIdStr,
        warehouse_id: warehouseIdStr,
        qty_restore: lineQtyNum,
      });
    }

    await insertOrderReferencedInventoryMovement({
      req,
      productIdStr,
      warehouseIdStr,
      quantity: lineQtyNum,
      unitCost,
      movementType: "in",
      orderId,
      orderNo,
      companyId,
      companyIdOid,
      mongoSession,
      referenceName,
    });
    reversalMovementsInserted += 1;

    const onHandAfter = await sumWarehouseInventoryQtyForProduct(
      productIdStr,
      companyIdOid || companyId,
      mongoSession,
    );
    const alertResult = await evaluateProductStockAlert({
      req,
      productId: productIdStr,
      companyId: companyIdOid || companyId,
      onHand: onHandAfter,
      pathQty: onHandAfter,
      session: mongoSession,
      logUrl,
    });
    if (!alertResult.success) {
      // Stock alerts only look up active products. Order delete / status restore
      // must still reverse inventory when cart SKUs were later marked inactive.
      if (
        alertResult.type === "not_found" ||
        /its status is ["']?inactive["']?/i.test(
          String(alertResult.message || alertResult.details || ""),
        )
      ) {
        continue;
      }
      throwStockAlertFailure(alertResult);
    }
  }

  return { productStockUpdates, reversalMovementsInserted };
}

function normalizeOrderNumericFields(obj) {
  const out = { ...obj };
  for (const key of [
    "discount",
    "shipment",
    "service_charges",
    "lines_subtotal",
    "amount_received",
    "change_given",
  ]) {
    if (!(key in out)) continue;
    const v = out[key];
    if (v === "" || v === null || v === undefined) {
      delete out[key];
      continue;
    }
    const n = typeof v === "number" ? v : Number(String(v).trim());
    if (Number.isFinite(n)) out[key] = n;
    else delete out[key];
  }
  return out;
}

/** Coerce POS address fields to trimmed strings (zip often arrives as a number). */
function normalizeOrderAddressFields(obj) {
  const out = { ...obj };
  for (const key of ["address", "city", "state", "zip", "country"]) {
    if (!(key in out)) continue;
    const v = out[key];
    if (v === null || v === undefined) {
      delete out[key];
      continue;
    }
    out[key] = String(v).trim();
  }
  return out;
}

/**
 * Header-only updates that only touch contact/address must not tear down GL.
 * Rebuild GL only when money / payment fields change.
 */
function orderUpdateTouchesFinancialFields(body) {
  if (!body || typeof body !== "object") return false;
  const keys = [
    "discount",
    "discount_percentage",
    "shipment",
    "service_charges",
    "lines_subtotal",
    "total_amount",
    "amount_received",
    "change_given",
    "payment_method_accounts_id",
    "posPayMethod",
    "payment_method_id",
  ];
  return keys.some((k) => Object.prototype.hasOwnProperty.call(body, k));
}

/** Unit cost snapshot for the line: `wholesale_price` from product at time of sale. */
function costPriceAtSaleFromProduct(product) {
  if (!product || typeof product !== "object") return 0;
  const wp = Number(product.wholesale_price);
  if (Number.isFinite(wp) && wp >= 0) {
    return Math.round(wp * 100) / 100;
  }
  return 0;
}

/**
 * Me-too / partner catalog: persist the source company on the line.
 * Own-catalog products fall back to the selling `company_id` (`origin_company_id` is required).
 */
function originCompanyIdFromProduct(product, fallbackCompanyId, productById) {
  const fromSelf = coalesceObjectId(product?.fetch_from_company_id);
  if (fromSelf) return fromSelf;
  const parentId = product?.parent_product_id;
  const parent =
    parentId && productById ? productById.get(String(parentId)) : null;
  return (
    coalesceObjectId(parent?.fetch_from_company_id) ||
    coalesceObjectId(fallbackCompanyId)
  );
}

async function buildOrderItemDocuments(orderId, orderSnapshot, lines, req) {
  const orderObjectId =
    orderId instanceof mongoose.Types.ObjectId ?
      orderId
    : new mongoose.Types.ObjectId(String(orderId));
  const companyId =
    coalesceObjectId(orderSnapshot.company_id) ||
    coalesceObjectId(req.user?.company_id);
  const createdBy = req.user?._id;
  if (!createdBy) {
    return {
      error: {
        success: false,
        status: 401,
        error: "Authentication required",
        details: "created_by is required for order items",
        type: "unauthorized",
      },
    };
  }
  if (!companyId) {
    return {
      error: {
        success: false,
        status: 400,
        error: "company_id required",
        details: "Order or user must have company_id to create line items",
        type: "validation",
      },
    };
  }
  const productIds = [
    ...new Set(
      lines
        .map((l) => String(l.product_id ?? "").trim())
        .filter((id) => mongoose.Types.ObjectId.isValid(id)),
    ),
  ];
  const products =
    productIds.length === 0 ?
      []
    : await Product.find({ _id: { $in: productIds } })
        .select(
          "product_name wholesale_price fetch_from_company_id parent_product_id",
        )
        .lean();
  const productById = new Map(products.map((p) => [String(p._id), p]));
  const parentIds = [
    ...new Set(
      products
        .map((p) => String(p.parent_product_id ?? "").trim())
        .filter(
          (id) =>
            mongoose.Types.ObjectId.isValid(id) && !productById.has(id),
        ),
    ),
  ];
  if (parentIds.length) {
    const parents = await Product.find({ _id: { $in: parentIds } })
      .select("fetch_from_company_id")
      .lean();
    for (const parent of parents) {
      productById.set(String(parent._id), parent);
    }
  }

  const docs = [];
  for (const line of lines) {
    const pid = String(line.product_id ?? "").trim();
    const product =
      mongoose.Types.ObjectId.isValid(pid) ? productById.get(pid) : null;
    const name =
      product && String(product.product_name || "").trim() ?
        String(product.product_name).trim()
      : "Item";
    const cost_price_at_sale = costPriceAtSaleFromProduct(product);
    const origin_company_id = originCompanyIdFromProduct(
      product,
      companyId,
      productById,
    );

    docs.push({
      order_id: orderObjectId,
      product_id: pid,
      name,
      order_item_description: String(line.order_item_description ?? "")
        .trim()
        .slice(0, 2000),
      kitchen_note: String(line.kitchen_note ?? "")
        .trim()
        .slice(0, 1000),
      qty: String(line.qtyRaw ?? line.qty).trim(),
      price: Number(line.price),
      subtotal: Number(line.subtotal),
      cost_price_at_sale,
      profit: Number(line.subtotal) - Number(cost_price_at_sale * line.qty),
      company_id: companyId,
      origin_company_id,
      branch_id: coalesceObjectId(orderSnapshot.branch_id) || undefined,
      created_by: createdBy,
      status: "active",
      deletedAt: null,
    });
  }
  return { docs };
}

function shapeOrderWithItems(orderPlain, items) {
  const order_items_total = items.reduce((sum, item) => {
    const sub = Number(item.subtotal);
    return sum + (Number.isFinite(sub) ? sub : 0);
  }, 0);
  return {
    ...orderPlain,
    order_items: items,
    no_of_items: items.length,
    order_items_total,
  };
}

/** Unique product ObjectId strings from order line rows or `built.docs`. */
function collectUniqueProductIdsFromLineRows(rows) {
  const seen = new Set();
  const ids = [];
  for (const row of rows || []) {
    const id = coalesceObjectId(row?.product_id);
    const str = id != null ? String(id) : "";
    if (str && mongoose.Types.ObjectId.isValid(str) && !seen.has(str)) {
      seen.add(str);
      ids.push(str);
    }
  }
  return ids;
}

/**
 * Read `product.stock`, subtract sold qty, persist on `product` (before outbound movement).
 * @param {{ productId: unknown, lineQty: unknown, companyId: unknown, req?: import("express").Request, mongoSession?: object | null }} params
 */
async function decrementProductStockForOrderLine({
  productId,
  lineQty,
  companyId,
  req = null,
  mongoSession = null,
}) {
  const pid = coalesceObjectId(productId);
  const cid = coalesceObjectId(companyId);
  if (!pid || !mongoose.Types.ObjectId.isValid(String(pid))) {
    throw new Error("Valid product_id is required to update product stock");
  }
  if (!cid || !mongoose.Types.ObjectId.isValid(String(cid))) {
    throw new Error("company_id is required to update product stock");
  }

  const qtyToRemove = Number(lineQty);
  if (!Number.isFinite(qtyToRemove) || qtyToRemove <= 0) {
    throw new Error(
      "Each order line needs a positive quantity to update product stock",
    );
  }

  let productQuery = Product.findOne({
    _id: pid,
    company_id: cid,
    status: "active",
    deletedAt: null,
  }).select("stock product_name");
  if (mongoSession) {
    productQuery = productQuery.session(mongoSession);
  }
  const productDoc = await productQuery.lean();
  if (!productDoc) {
    throw new Error(`Product not found for stock update (id ${String(pid)})`);
  }

  const previousStock = Number(productDoc.stock) || 0;
  if (previousStock < qtyToRemove) {
    const msg = `Insufficient product stock: need ${qtyToRemove}, available ${previousStock}`;
    const err = new Error(msg);
    err.statusCode = 400;
    err.clientErrorPayload = {
      success: false,
      status: 400,
      error: "Insufficient product stock",
      message: msg,
      details: msg,
      type: "validation",
      product_id: String(pid),
      previous_stock: previousStock,
      qty_needed: qtyToRemove,
    };
    throw err;
  }

  const nextStock = Math.round((previousStock - qtyToRemove) * 100) / 100;
  const updateOpts = mongoSession ? { session: mongoSession } : {};
  const updated = await Product.findOneAndUpdate(
    { _id: pid, company_id: cid, status: "active", deletedAt: null },
    { $set: { stock: nextStock } },
    { new: true, ...updateOpts },
  ).lean();

  if (!updated) {
    throw new Error(`Failed to update product stock (id ${String(pid)})`);
  }

  const productName =
    productDoc.product_name != null ?
      String(productDoc.product_name).trim()
    : "";
  const nameLabel = productName || `id ${String(pid)}`;
  const description =
    `Product "${nameLabel}" stock updated from ${previousStock} to ${nextStock} ` +
    `(${qtyToRemove} qty sold on order).`;

  if (req) {
    await createApplicationLog(
      req,
      {
        action: "Product stock updated (order)",
        url: req.originalUrl || req.path || "/api/order/order_save",
        tags: ["product", "stock", "order", "sale"],
        description: {
          product_id: String(pid),
          product_name: productName || null,
          qty_sold: qtyToRemove,
          previous_stock: previousStock,
          stock: nextStock,
          message: description,
        },
        reference_id: pid,
        reference_type: "product",
        company_id: cid,
      },
      { session: mongoSession, silent: true },
    );
  }

  return {
    product_id: pid,
    product_name: productDoc.product_name,
    previous_stock: previousStock,
    stock: nextStock,
    qty_removed: qtyToRemove,
  };
}

/** GET /order/profit-by-order-item — alias for {@link profitByOrderItem}. */
async function findProfitByOrderItem(req, res) {
  return profitByOrderItem(req, res);
}

/** Default reporting window when GET /order/sales omits `from` and `to` (multi-tenant safety). */
const FIND_SALES_DEFAULT_RANGE_DAYS = 365;

/** Max inclusive span for GET /order/sales-day-wise (`from`–`to`). */
const SALES_DAYWISE_MAX_RANGE_DAYS = 366;

/** Max inclusive span (calendar months) for GET /order/sales-month-wise. */
const SALES_MONTHWISE_MAX_MONTHS = 36;

/**
 * GET sum of `total_amount` from `order` for the authenticated user's `company_id` only.
 * Query: `order_status`, optional `from` / `to` on `createdAt`.
 * If both dates are omitted, only the last {@link FIND_SALES_DEFAULT_RANGE_DAYS} days are included.
 */
async function findSales(req, res) {
  try {
    const rawCompany = req.user?.company_id;
    const companyId =
      rawCompany && typeof rawCompany === "object" && rawCompany._id ?
        rawCompany._id
      : rawCompany;
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Authentication with company context is required",
      });
    }

    const companyObjectId = coalesceObjectId(companyId);
    if (
      !companyObjectId ||
      !mongoose.Types.ObjectId.isValid(String(companyObjectId))
    ) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Invalid company context",
      });
    }

    const cid = new mongoose.Types.ObjectId(String(companyObjectId));
    const match = {
      company_id: cid,
      status: "active",
      deletedAt: null,
    };

    const rawOrderStatus = req.query?.order_status;
    if (rawOrderStatus != null && String(rawOrderStatus).trim() !== "") {
      match.order_status = String(rawOrderStatus).trim();
    }

    const rawFrom =
      req.query?.from ?? req.query?.startDate ?? req.query?.start_date;
    const rawTo = req.query?.to ?? req.query?.endDate ?? req.query?.end_date;
    const hasFrom = rawFrom != null && String(rawFrom).trim() !== "";
    const hasTo = rawTo != null && String(rawTo).trim() !== "";

    if (!hasFrom && !hasTo) {
      const toDate = new Date();
      const fromDate = new Date(toDate);
      fromDate.setDate(fromDate.getDate() - FIND_SALES_DEFAULT_RANGE_DAYS);
      match.createdAt = { $gte: fromDate, $lte: toDate };
    } else {
      match.createdAt = {};
      if (hasFrom) {
        const fromDate = new Date(String(rawFrom).trim());
        if (Number.isNaN(fromDate.getTime())) {
          return res.status(400).json({
            success: false,
            status: 400,
            error: "Invalid from date",
          });
        }
        match.createdAt.$gte = fromDate;
      }
      if (hasTo) {
        const toDate = new Date(String(rawTo).trim());
        if (Number.isNaN(toDate.getTime())) {
          return res.status(400).json({
            success: false,
            status: 400,
            error: "Invalid to date",
          });
        }
        match.createdAt.$lte = toDate;
      }
    }

    /*
     * Summary-only $group (scalars). Do not $push order _id values: MongoDB caps each
     * aggregation result document at 16MB BSON; large tenants would fail or OOM when
     * every matching _id is accumulated in one array. Use paginated Order.find() if
     * clients need id lists.
     */
    const rows = await Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          total_amount: { $sum: { $ifNull: ["$total_amount", 0] } },
          order_count: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          total_amount: { $round: ["$total_amount", 2] },
          order_count: 1,
        },
      },
    ]);

    const total_amount = rows[0]?.total_amount ?? 0;
    const order_count = rows[0]?.order_count ?? 0;

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: String(cid),
      total_amount,
      order_count,
    });
  } catch (error) {
    console.error("❌ findSales:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}
// async function orderCreate(req, res) {
//   const response = await handleGenericCreate(req, "order", {
//     afterCreate: async (record, req) => {
//       console.log("✅ Record created successfully:", record);
//     },
//   });
//   return res.status(response.status).json(response);
// }

/**
 * Order list fields that exist on the Order document and are safe to `$sort` on.
 * Frontend aliases (`order_items_total`) map to stored fields (`total_amount`).
 * Computed-only columns (`no_of_items`) are omitted — caller falls back to default.
 */
const ORDER_LIST_SORT_FIELDS = new Set([
  "order_no",
  "integration_order_id",
  "name",
  "email",
  "phone",
  "order_status",
  "order_website_status",
  "order_type",
  "total_amount",
  "lines_subtotal",
  "createdAt",
  "updatedAt",
  "deletedAt",
]);

const ORDER_LIST_SORT_ALIASES = {
  order_items_total: "total_amount",
};

/**
 * Resolve `?sortBy=&sortOrder=` for get-order-by-order-item (and deleted twin).
 * Unknown / computed fields fall back to the default (createdAt desc).
 * @param {Record<string, unknown>} query
 * @param {Record<string, number>} fallback
 */
/** Orders whose last_tracking_sync is at least this many hours old. */
function buildStaleTrackingSyncFilter(query = {}) {
  const raw = query?.last_tracking_sync_older_than_hours;
  if (raw == null || String(raw).trim() === "") return {};
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) return {};
  const includeNeverSynced = ["1", "true", "yes"].includes(
    String(query?.include_never_synced || "").trim().toLowerCase(),
  );
  const before = new Date(Date.now() - hours * 60 * 60 * 1000);
  if (!includeNeverSynced) {
    return { last_tracking_sync: { $ne: null, $lte: before } };
  }
  return {
    $or: [
      { last_tracking_sync: null },
      { last_tracking_sync: { $lte: before } },
    ],
  };
}

/** Orders whose last_tracking_sync is newer than this many hours. */
function buildRecentTrackingSyncFilter(query = {}) {
  const raw = query?.last_tracking_sync_within_hours;
  if (raw == null || String(raw).trim() === "") return {};
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) return {};
  const after = new Date(Date.now() - hours * 60 * 60 * 1000);
  return { last_tracking_sync: { $gt: after } };
}

/** Drop orders that have no courier tracking number. */
function buildRequireTrackingNumberFilter(query = {}) {
  const on = ["1", "true", "yes"].includes(
    String(query?.require_tracking_number || "").trim().toLowerCase(),
  );
  if (!on) return {};
  return { courier_tracking_number: { $exists: true, $nin: [null, ""] } };
}

/**
 * `?no_label_print=1`: orders that have a courier assigned but no shipping
 * label printed yet (print_history empty; legacy print_times 0 or missing).
 */
function buildNoLabelPrintFilter(query = {}) {
  const on = ["1", "true", "yes"].includes(
    String(query?.no_label_print || "").trim().toLowerCase(),
  );
  if (!on) return {};
  return {
    courier_id: { $exists: true, $ne: null },
    "print_history.0": { $exists: false },
    print_times: { $in: [0, null] },
  };
}

/**
 * `?payment_not_received=1`: courier-delivered orders that are not tagged
 * `payment_received` yet (settlement still outstanding).
 */
function buildPaymentNotReceivedFilter(query = {}) {
  const on = ["1", "true", "yes"].includes(
    String(query?.payment_not_received || "").trim().toLowerCase(),
  );
  if (!on) return {};
  return {
    ...buildExactCourierStatusFilter("delivered"),
    tags: { $nin: ["payment_received"] },
  };
}

/**
 * `?not_confirmed_by_call=1`: pending orders without `confirmed_by_call`,
 * `confirmed_by_whatsapp`, `confirmed_by_whatsapp_ai`, `incomplete_address` or `not_answering`, leaving out
 * bank-transfer orders until they have `payment_received`, and orders that
 * already have a courier tracking number.
 * Saved notconfirm_tag_conditions order-number ranges also limit the list.
 */
async function buildNotConfirmedByCallFilter(query = {}, companyId) {
  const on = ["1", "true", "yes"].includes(
    String(query?.not_confirmed_by_call || "").trim().toLowerCase(),
  );
  if (!on) return {};
  const notConfirmedTags = {
    $nin: ["confirmed_by_call", "confirmed_by_whatsapp", "confirmed_by_whatsapp_ai", "not_answering"],
  };
  const filter = {
    tags: notConfirmedTags,
    order_status: /^pending$/i,
  };
  // Fixed: incomplete address and not answering always keep the order out of Processing.
  const clauses = [
    { tags: { $ne: "incomplete_address" } },
    { tags: { $ne: "not_answering" } },
    // Fixed: only orders that do not have a courier tracking number yet.
    {
      $or: [
        { courier_tracking_number: { $exists: false } },
        { courier_tracking_number: null },
        { courier_tracking_number: /^\s*$/ },
      ],
    },
  ];
  const companyObjectId = coalesceObjectId(companyId);
  if (!companyObjectId) {
    filter.$and = clauses;
    return filter;
  }
  const company = await Company.findById(companyObjectId)
    .select("notconfirm_tag_conditions default_bank_transfer")
    .lean();
  // Fixed: bank-transfer orders wait for payment_received before they show.
  const bankTransferId = coalesceObjectId(company?.default_bank_transfer);
  if (bankTransferId) {
    clauses.push({
      $nor: [
        {
          payment_method_accounts_id: { $in: [bankTransferId, String(bankTransferId)] },
          tags: { $ne: "payment_received" },
        },
      ],
    });
  }
  const rules = company?.notconfirm_tag_conditions;
  clauses.push(...buildNotConfirmRangeClauses(rules));
  const { addQuery, removeQuery } = buildNotConfirmConditionQueries(rules);
  if (removeQuery) {
    // "Remove tag" rows: these orders count as not confirmed even with a confirmed tag.
    delete filter.tags;
    clauses.push({ $or: [{ tags: notConfirmedTags }, removeQuery] });
  }
  // "Add tag" rows: these orders count as confirmed, so keep them out.
  if (addQuery) clauses.push({ $nor: [addQuery] });
  filter.$and = clauses;
  return filter;
}

/** Courier sync queue: delivered orders do not need another tracking sync. */
function buildExcludeDeliveredFilter(query = {}) {
  const on = ["1", "true", "yes"].includes(
    String(query?.exclude_delivered || "").trim().toLowerCase(),
  );
  if (!on) return {};
  return {
    order_status: { $not: /^delivered$/i },
    order_website_status: { $not: /^delivered$/i },
    tracking_status: { $not: /^delivered$/i },
  };
}

/** `?tags=packed` or repeated `tags` / `tag` values. Match orders that have any listed tag. */
function buildOrderTagsFilter(query = {}) {
  const raw = [];
  for (const key of ["tags", "tag"]) {
    const value = query?.[key];
    if (value == null) continue;
    raw.push(...(Array.isArray(value) ? value : [value]));
  }
  const tags = [
    ...new Set(
      raw
        .flatMap((value) => String(value).split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (!tags.length) return {};
  if (tags.includes("incomplete_address")) {
    // Fixed rule: tagged pending orders, excluding confirmed_by_call / confirmed_by_whatsapp / confirmed_by_whatsapp_ai / not_answering.
    return {
      $and: [
        {
          // Both POS and web status must be pending (web status may be empty for POS-only orders).
          order_status: /^pending$/i,
          tags: {
            $in: tags,
            $nin: ["confirmed_by_call", "confirmed_by_whatsapp", "confirmed_by_whatsapp_ai", "not_answering"],
          },
        },
        {
          $or: [
            { order_website_status: { $exists: false } },
            { order_website_status: null },
            { order_website_status: /^\s*$/ },
            { order_website_status: /^pending$/i },
          ],
        },
      ],
    };
  }
  const confirmationTags = ["confirmed_by_email", "confirmed_by_sms", "confirmed_by_whatsapp", "confirmed_by_whatsapp_ai", "confirmed_by_call"];
  if (confirmationTags.every((t) => tags.includes(t))) {
    // OMS Confirmed tile: confirmed pending orders not yet given a courier tracking number.
    return {
      $and: [
        { tags: { $in: tags }, order_status: /^pending$/i },
        {
          $or: [
            { courier_tracking_number: { $exists: false } },
            { courier_tracking_number: null },
            { courier_tracking_number: /^\s*$/ },
          ],
        },
      ],
    };
  }
  if (tags.includes("ready_to_dispatch")) {
    // Fixed rule: only tagged orders whose POS status is pending.
    return { tags: { $in: tags }, order_status: /^pending$/i };
  }
  if (tags.includes("not_answering")) {
    // Fixed rule: only tagged orders whose POS and web status are both pending.
    return {
      $and: [
        { tags: { $in: tags }, order_status: /^pending$/i },
        {
          $or: [
            { order_website_status: { $exists: false } },
            { order_website_status: null },
            { order_website_status: /^\s*$/ },
            { order_website_status: /^pending$/i },
          ],
        },
      ],
    };
  }
  return { tags: { $in: tags } };
}

function buildOrderListSortFromQuery(query = {}, fallback = { createdAt: -1 }) {
  const raw = typeof query.sortBy === "string" ? query.sortBy.trim() : "";
  if (!raw) return fallback;

  const mapped = ORDER_LIST_SORT_ALIASES[raw] || raw;
  if (!ORDER_LIST_SORT_FIELDS.has(mapped)) return fallback;

  const sortOrderRaw =
    typeof query.sortOrder === "string" ?
      query.sortOrder.trim().toLowerCase()
    : "";
  const direction = sortOrderRaw === "asc" || sortOrderRaw === "1" ? 1 : -1;
  return { [mapped]: direction };
}

/**
 * OMS displays store refs as shp-1960 / wp-1960 / drz-1960 / #1960, but orders
 * store the bare integration_order_id. Map the display form back before search.
 */
function normalizeOrderListSearchTerm(search) {
  const t = String(search || "").trim();
  if (!t) return t;
  const prefixed = t.match(/^(?:shp|wp|drz)[-:\s]+(.+)$/i);
  if (prefixed) {
    const bare = String(prefixed[1] || "").replace(/^#/, "").trim();
    return bare || t;
  }
  if (t.startsWith("#") && t.length > 1) {
    const bare = t.slice(1).trim();
    return bare || t;
  }
  return t;
}

function escapeOrderListRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * OMS list query filters the generic getter does not apply on its own:
 * `integration_id`, `order_type`, and `order_website_status`.
 * @param {Record<string, unknown>} query
 * @returns {{ filter: Record<string, unknown>, error: { status: number, body: object } | null }}
 */
function buildOrderListScopeFilter(query = {}) {
  const filter = {};
  const rawIntegration = String(query.integration_id ?? query.integrationId ?? "").trim();
  if (rawIntegration) {
    const integrationOid = coalesceObjectId(rawIntegration);
    if (
      !(integrationOid instanceof mongoose.Types.ObjectId) ||
      !mongoose.Types.ObjectId.isValid(String(integrationOid))
    ) {
      return {
        filter: {},
        error: {
          status: 400,
          body: {
            success: false,
            status: 400,
            error: "Invalid integration_id",
            message: "Use a valid store id for integration_id",
          },
        },
      };
    }
    filter.integration_id = integrationOid;
  }

  const orderType = String(query.order_type ?? query.orderType ?? "")
    .trim()
    .toLowerCase();
  if (orderType) filter.order_type = orderType;

  const websiteStatus = String(
    query.order_website_status ?? query.websiteStatus ?? query.orderWebsiteStatus ?? "",
  ).trim();
  if (websiteStatus) {
    filter.order_website_status = new RegExp(`^${escapeOrderListRegex(websiteStatus)}$`, "i");
  }

  return { filter, error: null };
}

/** Company-wide status totals used by the OMS dashboard tiles. */
async function loadOrderDashboardCounts(companyId, extraFilter = {}) {
  const companyObjectId =
    companyId instanceof mongoose.Types.ObjectId
      ? companyId
      : mongoose.Types.ObjectId.isValid(String(companyId))
        ? new mongoose.Types.ObjectId(String(companyId))
        : companyId;
  const match = {
    status: "active",
    deletedAt: null,
    company_id: companyObjectId,
    ...extraFilter,
  };
  const [trackingStatusRows, orderStatusRows, returnCount, inTransitCount, returnInTransitCount] =
    await Promise.all([
      Order.aggregate([{ $match: match }, { $group: { _id: "$tracking_status", count: { $sum: 1 } } }]),
      Order.aggregate([{ $match: match }, { $group: { _id: "$order_status", count: { $sum: 1 } } }]),
      Order.countDocuments({ ...match, ...buildOrderStatusFilter("return") }),
      Order.countDocuments({ ...match, ...buildTrackingStatusFilter("In Transit") }),
      Order.countDocuments({ ...match, ...buildTrackingStatusFilter("Return in Transit") }),
    ]);
  const order_status_counts = orderStatusRows.reduce((counts, row) => {
    if (typeof row._id === "string" && row._id.trim()) {
      counts[row._id] = row.count;
    }
    return counts;
  }, {});
  for (const key of Object.keys(order_status_counts)) {
    if (isReturnFamilyStatusKey(key)) delete order_status_counts[key];
  }
  order_status_counts.return = returnCount;
  const tracking_status_counts = trackingStatusRows.reduce((counts, row) => {
    if (typeof row._id === "string" && row._id.trim()) {
      if (
        !isStoredInTransitTrackingStatus(row._id) &&
        !isStoredReturnInTransitTrackingStatus(row._id)
      ) {
        counts[row._id] = row.count;
      }
    }
    return counts;
  }, {});
  tracking_status_counts["In Transit"] = inTransitCount;
  tracking_status_counts["Return in Transit"] = returnInTransitCount;
  return { tracking_status_counts, order_status_counts };
}

/**
 * Shared list: active orders + line items (same response as get-order-by-order-item).
 * Query: optional `startDate` / `endDate` (or `from` / `to`, `start_date` / `end_date`) on order `createdAt`.
 * Optional `sortBy` / `sortOrder` (whitelisted Order fields; default createdAt desc).
 * Optional `integration_id`, `order_type`, and `order_website_status` narrow the list.
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @param {Record<string, unknown>} [extraFilter]
 */
async function getOrdersWithItems(
  req,
  res,
  extraFilter = {},
  { deletedOnly = false } = {},
) {
  if (req.query && req.query.search != null) {
    req.query.search = normalizeOrderListSearchTerm(req.query.search);
  }

  const dateResolved = resolveReportCreatedAtFilter(req.query || {}, false);
  if (dateResolved.error) {
    return res.status(dateResolved.error.status).json(dateResolved.error.body);
  }

  const scopeResolved = buildOrderListScopeFilter(req.query || {});
  if (scopeResolved.error) {
    return res.status(scopeResolved.error.status).json(scopeResolved.error.body);
  }

  const createdAtFilter = { ...(dateResolved.createdAt || {}) };
  const rawCreatedAfter = req.query?.createdAfter;
  if (rawCreatedAfter != null && String(rawCreatedAfter).trim()) {
    const createdAfter = new Date(String(rawCreatedAfter).trim());
    if (Number.isNaN(createdAfter.getTime())) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Invalid createdAfter timestamp",
        message: "Use a valid ISO timestamp for createdAfter",
      });
    }
    if (
      !createdAtFilter.$gte ||
      createdAtFilter.$gte.getTime() < createdAfter.getTime()
    ) {
      createdAtFilter.$gte = createdAfter;
    }
  }

  let stuckInTransitOrderIds = null;
  const rawStuckInTransitDays = req.query?.stuck_in_transit_days;
  if (rawStuckInTransitDays != null && String(rawStuckInTransitDays).trim()) {
    const days = Number(rawStuckInTransitDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Invalid stuck_in_transit_days value",
        message: "Use a whole number between 1 and 365",
      });
    }

    const companyId = req.user?.company_id;
    const companyObjectId =
      companyId instanceof mongoose.Types.ObjectId
        ? companyId
        : mongoose.Types.ObjectId.isValid(String(companyId))
          ? new mongoose.Types.ObjectId(String(companyId))
          : companyId;
    const CourierTracking = getCourierTrackingModel();
    const CourierShipment = getCourierShipmentModel();
    if (!CourierTracking || !CourierShipment) {
      throw new Error("Courier tracking models are unavailable");
    }
    stuckInTransitOrderIds = await findStuckInTransitOrderIds({
      CourierTracking,
      CourierShipment,
      companyId: companyObjectId,
      days,
    });
  }

  const filter = {
    ...(deletedOnly ?
      { deletedAt: { $exists: true, $ne: null } }
    : { status: "active", deletedAt: null }),
    company_id: req.user?.company_id,
    ...extraFilter,
    ...scopeResolved.filter,
    ...buildOrderStatusFilter(req.query?.order_status),
    ...(typeof req.query?.tracking_status === "string"
      ? buildTrackingStatusFilter(req.query.tracking_status)
      : {}),
    ...(typeof req.query?.exact_courier_status === "string"
      ? buildExactCourierStatusFilter(req.query.exact_courier_status)
      : {}),
    ...(stuckInTransitOrderIds
      ? {
          $and: [
            { _id: { $in: stuckInTransitOrderIds } },
            { order_status: /^in[\s_-]*transit$/i },
          ],
        }
      : {}),
    ...(Object.keys(createdAtFilter).length ? { createdAt: createdAtFilter } : {}),
    ...buildStaleTrackingSyncFilter(req.query),
    ...buildRecentTrackingSyncFilter(req.query),
    ...buildRequireTrackingNumberFilter(req.query),
    ...buildExcludeDeliveredFilter(req.query),
    ...buildNoLabelPrintFilter(req.query),
    ...buildPaymentNotReceivedFilter(req.query),
  };
  const { $and: tagClauses, ...tagFilterRest } = buildOrderTagsFilter(req.query);
  Object.assign(filter, tagFilterRest);
  if (Array.isArray(tagClauses) && tagClauses.length) {
    filter.$and = [...(filter.$and || []), ...tagClauses];
  }
  const notConfirmedByCallFilter = await buildNotConfirmedByCallFilter(
    req.query,
    req.user?.company_id,
  );
  const { $and: notConfirmedRangeClauses, ...notConfirmedByCallRest } =
    notConfirmedByCallFilter;
  Object.assign(filter, notConfirmedByCallRest);
  if (Array.isArray(notConfirmedRangeClauses) && notConfirmedRangeClauses.length) {
    filter.$and = [...(filter.$and || []), ...notConfirmedRangeClauses];
  }
  const populate = buildPopulateFromQuery(req.query || {}, "order");
  if (
    !populate.some(
      (p) => (typeof p === "string" ? p : p?.path) === "integration_id",
    )
  ) {
    populate.push("integration_id");
  }

  const defaultSort =
    deletedOnly ? { deletedAt: -1, createdAt: -1 } : { createdAt: -1 };
  const sort = buildOrderListSortFromQuery(req.query || {}, defaultSort);

  // POS orders often store only `customer_id`, so also match the linked customer's name/phone/email.
  // Honor the OMS Fields picker: skip customer matches when those fields are unchecked.
  const selectedSearchFields = String(req.query?.searchFields || "")
    .split(",")
    .map((field) => field.trim())
    .filter(Boolean);
  const customerFieldsSelected =
    selectedSearchFields.length === 0 ||
    selectedSearchFields.some((field) => field === "name" || field === "phone" || field === "email");
  const searchExtraOrClauses = customerFieldsSelected
    ? await findUserRefSearchClauses(
        req.query?.search,
        req.user?.company_id,
        "customer_id",
      )
    : [];

  const includeTrackingStatusCounts =
    !deletedOnly && String(req.query?.includeTrackingStatusCounts).toLowerCase() === "true";
  const countsOnly = ["1", "true"].includes(
    String(req.query?.countsOnly || "").trim().toLowerCase(),
  );
  const skipLineItems = ["1", "true"].includes(
    String(req.query?.skipLineItems || "").trim().toLowerCase(),
  );

  if (countsOnly && !String(req.query?.search || "").trim()) {
    const total = await Order.countDocuments(filter);
    const dashboardCounts = includeTrackingStatusCounts
      ? await loadOrderDashboardCounts(req.user?.company_id, extraFilter)
      : {};
    return res.status(200).json({
      success: true,
      status: 200,
      data: [],
      pagination: {
        total,
        count: 0,
        skip: req.query.skip ? parseInt(req.query.skip, 10) : 0,
        limit: req.query.limit ? parseInt(req.query.limit, 10) : 1,
      },
      ...dashboardCounts,
    });
  }

  const response = await handleGenericGetAll(req, "order", {
    filter,
    excludeFields: [],
    sort,
    populate,
    limit: req.query.limit ? parseInt(req.query.limit, 10) : null,
    skip: req.query.skip ? parseInt(req.query.skip, 10) : 0,
    searchExtraOrClauses,
  });

  if (!response.success || !Array.isArray(response.data)) {
    return res.status(response.status).json(response);
  }

  const dashboardCounts = includeTrackingStatusCounts
    ? await loadOrderDashboardCounts(req.user?.company_id, extraFilter)
    : {};
  const trackingStatusCounts = dashboardCounts.tracking_status_counts;
  const orderStatusCounts = dashboardCounts.order_status_counts;

  const orderIds = response.data.map((o) => o._id).filter(Boolean);
  if (orderIds.length === 0) {
    return res.status(response.status).json({
      ...response,
      ...(trackingStatusCounts ? { tracking_status_counts: trackingStatusCounts } : {}),
      ...(orderStatusCounts ? { order_status_counts: orderStatusCounts } : {}),
    });
  }

  const itemFilter = {
    order_id: { $in: orderIds },
    ...(deletedOnly ?
      { deletedAt: { $exists: true, $ne: null } }
    : { status: "active", deletedAt: null }),
  };
  const items = skipLineItems
    ? []
    : await OrderItem.find(itemFilter)
        .select("order_id product_id name qty price subtotal")
        .populate({ path: "product_id", select: "product_name name sku" })
        .sort({ createdAt: 1 })
        .lean();

  const itemsByOrderId = new Map();
  for (const id of orderIds) {
    itemsByOrderId.set(String(id), []);
  }
  for (const item of items) {
    const key = String(item.order_id);
    if (!itemsByOrderId.has(key)) {
      itemsByOrderId.set(key, []);
    }
    itemsByOrderId.get(key).push(item);
  }

  // print_history.printed_by is a bare user id; swap in { _id, name } for the list popup.
  const printerIds = new Set();
  for (const order of response.data) {
    for (const entry of Array.isArray(order.print_history) ? order.print_history : []) {
      const by = entry?.printed_by;
      if (by && mongoose.Types.ObjectId.isValid(String(by))) printerIds.add(String(by));
    }
  }
  const printerById = new Map();
  if (printerIds.size) {
    const printers = await User.find({ _id: { $in: [...printerIds] } })
      .select("name email")
      .lean();
    for (const u of printers) printerById.set(String(u._id), u);
  }

  const data = await attachCourierTrackingToOrders(
    response.data.map((order) => {
      if (printerById.size && Array.isArray(order.print_history)) {
        order = {
          ...order,
          print_history: order.print_history.map((entry) => {
            const user = entry?.printed_by ? printerById.get(String(entry.printed_by)) : null;
            return user
              ? { ...entry, printed_by: { _id: user._id, name: user.name, email: user.email } }
              : entry;
          }),
        };
      }
      const order_items = itemsByOrderId.get(String(order._id)) || [];
      const order_items_total = order_items.reduce((sum, item) => {
        const sub = Number(item.subtotal);
        return sum + (Number.isFinite(sub) ? sub : 0);
      }, 0);
      return {
        ...order,
        order_items,
        no_of_items: order_items.length,
        order_items_total,
      };
    }),
  );

  return res.status(response.status).json({
    ...response,
    data,
    ...(trackingStatusCounts ? { tracking_status_counts: trackingStatusCounts } : {}),
    ...(orderStatusCounts ? { order_status_counts: orderStatusCounts } : {}),
  });
}

/** GET /api/order/get-order-by-order-item */
async function getOrderByorderItem(req, res) {
  return getOrdersWithItems(req, res);
}

/** GET /api/order/get-online-order-by-order-item — same as above, `order_type != "offline"` (online, bigcommerce, website, shop, …). */
async function getOnlineOrders(req, res) {
  return getOrdersWithItems(req, res, { order_type: { $ne: "offline" } });
}

const DUPLICATE_WINDOW_DEFAULT_SECONDS = 120;
const DUPLICATE_SCAN_DEFAULT_DAYS = 30;
const DUPLICATE_SCAN_MAX_DAYS = 93;

/**
 * GET /api/order/suspected-duplicates — read-only.
 * Query: `startDate` / `endDate` (YYYY-MM-DD, business timezone; default last 30 days, max 93),
 * `window_seconds` (5–3600, default 120).
 *
 * Groups non-deleted orders that share customer, cashier (`created_by`), total and identical
 * lines (product + qty + price), each created within `window_seconds` of the previous one.
 * Typical cause: double-tapped Pay or a save resent after a lost response. A real repeat sale
 * looks the same, so these are suspects for a person to check, not automatic duplicates.
 */
async function getSuspectedDuplicateOrders(req, res) {
  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId) {
    return res.status(400).json({ success: false, status: 400, error: "Company not found for this user" });
  }

  const dateResolved = resolveReportCreatedAtFilter(req.query || {}, DUPLICATE_SCAN_DEFAULT_DAYS);
  if (dateResolved.error) {
    return res.status(dateResolved.error.status).json(dateResolved.error.body);
  }
  const range = dateResolved.createdAt || {};
  const fromMs = range.$gte ? new Date(range.$gte).getTime() : null;
  const toMs = range.$lte ? new Date(range.$lte).getTime() : Date.now();
  if (fromMs == null || toMs - fromMs > DUPLICATE_SCAN_MAX_DAYS * 86400000) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: `Pick a date range of at most ${DUPLICATE_SCAN_MAX_DAYS} days`,
    });
  }

  const rawWindow = Number(req.query?.window_seconds);
  const windowSeconds = Number.isFinite(rawWindow)
    ? Math.min(3600, Math.max(5, Math.round(rawWindow)))
    : DUPLICATE_WINDOW_DEFAULT_SECONDS;

  try {
    const orders = await Order.find({
      company_id: companyId,
      deletedAt: null,
      createdAt: range,
    })
      .select(
        "order_no customer_id name phone created_by total_amount amount_received order_status order_type synced_offline createdAt",
      )
      .sort({ createdAt: 1 })
      .lean();

    const orderIds = orders.map((o) => o._id);
    const items = orderIds.length
      ? await OrderItem.find({
          order_id: { $in: orderIds },
          status: "active",
          deletedAt: null,
        })
          .select("order_id product_id qty price")
          .lean()
      : [];
    const itemsByOrder = new Map();
    for (const item of items) {
      const key = String(item.order_id);
      if (!itemsByOrder.has(key)) itemsByOrder.set(key, []);
      itemsByOrder.get(key).push(item);
    }

    const money = (n) => (Number(n) || 0).toFixed(2);
    const lineSignature = (list) =>
      list
        .map((i) => `${String(i.product_id)}:${Number(i.qty) || 0}:${money(i.price)}`)
        .sort()
        .join(",");

    // Cluster per (customer, cashier, total, lines): consecutive orders within the window.
    const lastClusterByKey = new Map();
    const clusters = [];
    for (const order of orders) {
      const lines = itemsByOrder.get(String(order._id)) || [];
      if (!lines.length) continue;
      const customerKey = order.customer_id
        ? String(order.customer_id)
        : `${String(order.name || "").trim().toLowerCase()}|${String(order.phone || "").trim()}`;
      const key = [customerKey, String(order.created_by || ""), money(order.total_amount), lineSignature(lines)].join("|");
      const at = new Date(order.createdAt).getTime();
      const current = lastClusterByKey.get(key);
      if (current && at - current.lastAt <= windowSeconds * 1000) {
        current.orders.push({ order, gapSeconds: Math.round((at - current.lastAt) / 1000) });
        current.lastAt = at;
      } else {
        const next = { orders: [{ order, gapSeconds: null }], lastAt: at };
        lastClusterByKey.set(key, next);
        clusters.push(next);
      }
    }
    const suspect = clusters.filter((c) => c.orders.length > 1);

    // Names for display: customers + cashiers (users), products.
    const userIds = new Set();
    const productIds = new Set();
    for (const c of suspect) {
      for (const { order } of c.orders) {
        if (order.customer_id) userIds.add(String(order.customer_id));
        if (order.created_by) userIds.add(String(order.created_by));
        for (const i of itemsByOrder.get(String(order._id)) || []) productIds.add(String(i.product_id));
      }
    }
    const [users, products] = await Promise.all([
      userIds.size ? User.find({ _id: { $in: [...userIds] } }).select("name phone").lean() : [],
      productIds.size ? Product.find({ _id: { $in: [...productIds] } }).select("product_name").lean() : [],
    ]);
    const userById = new Map(users.map((u) => [String(u._id), u]));
    const productById = new Map(products.map((p) => [String(p._id), p]));

    const groups = suspect
      .map((c) => {
        const first = c.orders[0].order;
        const customer = first.customer_id ? userById.get(String(first.customer_id)) : null;
        const cashier = first.created_by ? userById.get(String(first.created_by)) : null;
        const lines = (itemsByOrder.get(String(first._id)) || []).map((i) => ({
          product_id: i.product_id,
          product_name: productById.get(String(i.product_id))?.product_name || "Unknown product",
          qty: i.qty,
          price: i.price,
        }));
        const total = Number(first.total_amount) || 0;
        return {
          customer: {
            _id: first.customer_id || null,
            name: customer?.name || first.name || "",
            phone: customer?.phone || first.phone || "",
          },
          created_by: cashier ? { _id: cashier._id, name: cashier.name } : null,
          total_amount: total,
          lines,
          extra_orders: c.orders.length - 1,
          extra_amount: Math.round(total * (c.orders.length - 1) * 100) / 100,
          orders: c.orders.map(({ order, gapSeconds }) => ({
            _id: order._id,
            order_no: order.order_no,
            createdAt: order.createdAt,
            gap_seconds: gapSeconds,
            total_amount: order.total_amount,
            amount_received: order.amount_received,
            order_status: order.order_status,
            order_type: order.order_type,
            synced_offline: order.synced_offline,
          })),
        };
      })
      .sort(
        (a, b) =>
          new Date(b.orders[b.orders.length - 1].createdAt) -
          new Date(a.orders[a.orders.length - 1].createdAt),
      );

    return res.status(200).json({
      success: true,
      status: 200,
      data: groups,
      summary: {
        groups: groups.length,
        extra_orders: groups.reduce((s, g) => s + g.extra_orders, 0),
        extra_amount: Math.round(groups.reduce((s, g) => s + g.extra_amount, 0) * 100) / 100,
        orders_scanned: orders.length,
        window_seconds: windowSeconds,
        from: range.$gte,
        to: range.$lte || new Date(toMs),
      },
    });
  } catch (error) {
    await logControllerError(req, error, {
      action: "ORDER SUSPECTED DUPLICATES",
      tags: ["order", "duplicates", "error"],
      fallbackUrl: "/api/order/suspected-duplicates",
    });
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Could not scan for duplicate orders",
    });
  }
}

/**
 * GET /api/order/get-deleted-order-by-order-item
 * Aliases: /order/get-deleted, /orders/get-deleted
 *
 * Same as get-order-by-order-item, but soft-deleted orders + line items only.
 */
async function getDeletedOrders(req, res) {
  return getOrdersWithItems(req, res, {}, { deletedOnly: true });
}

/**
 * Resolve company doc for messaging settings.
 * Prefer a fresh DB load so PATCH company settings apply without re-login.
 */
async function resolveCompanyForOrderMessaging(req, order) {
  const companyId =
    coalesceObjectId(order?.company_id) ||
    coalesceObjectId(req.user?.company_id);
  if (companyId) {
    const fresh = await Company.findById(companyId).lean();
    if (fresh) return fresh;
  }
  return req.user?.company_id && typeof req.user.company_id === "object" ?
      req.user.company_id
    : null;
}

/** Resolve store/integration display name for SMS/WhatsApp `{integration_name}`. */
async function resolveIntegrationNameForOrder(order) {
  if (order?.integration_name != null && String(order.integration_name).trim()) {
    return String(order.integration_name).trim();
  }
  if (
    order?.integration_id &&
    typeof order.integration_id === "object" &&
    order.integration_id.name
  ) {
    return String(order.integration_id.name).trim();
  }
  const integrationId = coalesceObjectId(order?.integration_id);
  if (!integrationId) return "";
  try {
    const Integration = require("../models/integration");
    const row = await Integration.findById(integrationId).select("name").lean();
    return row?.name != null ? String(row.name).trim() : "";
  } catch (_) {
    return "";
  }
}

/**
 * When company SMS settings allow it, queue an `sms_message`
 * for the order phone (status: on_hold).
 *
 * Uses `sms_local_settings` (`send_sms_on_order_message` and optional
 * `send_sms_greater_than` / `send_sms_greater_than_amount`).
 * Errors are logged and do not fail order_save.
 */
async function maybeQueueSmsOnOrderSave(req, order) {
  try {
    const company = await resolveCompanyForOrderMessaging(req, order);
    if (!shouldQueueSmsForOrder(company, order)) {
      return null;
    }

    let phone = order?.phone != null ? String(order.phone).trim() : "";
    let orderForTemplate = order;
    const orderName = String(order?.name || order?.customer_name || "").trim();
    if ((!phone || !orderName) && order?.customer_id) {
      const customer = await User.findById(order.customer_id)
        .select("name phone")
        .lean();
      if (!phone) {
        phone = customer?.phone != null ? String(customer.phone).trim() : "";
      }
      if (!orderName && customer?.name) {
        orderForTemplate = { ...order, name: customer.name };
      }
    }

    if (!phone) {
      console.warn(
        "[order_save] sms skipped: no phone on order/customer",
        order?._id,
      );
      return null;
    }

    const settings = parseSmsLocalSettings(company);
    const integration_name = await resolveIntegrationNameForOrder(order);
    const message = buildSmsOrderMessage(settings, orderForTemplate, {
      req,
      integration_name,
    });
    if (!String(message || "").trim()) {
      console.warn(
        "[order_save] sms skipped: empty message template",
        order?._id,
      );
      return null;
    }

    const companyId =
      coalesceObjectId(order?.company_id) ||
      coalesceObjectId(req.user?.company_id);

    const row = await SmsMessage.create({
      number: phone,
      message,
      status: "on_hold",
      company_id: companyId,
      created_by: coalesceObjectId(req.user?._id),
    });

    console.log(
      "[order_save] sms_message queued:",
      row._id,
      "number:",
      row.number,
    );
    return row;
  } catch (err) {
    console.error(
      "[order_save] sms_message insert failed:",
      err?.message || err,
    );
    try {
      await logControllerError(
        req,
        `sms_message insert failed after order_save: ${err?.message || err} (order_id=${order?._id || ""})`,
        {
          action: "SMS QUEUE ERROR",
          tags: ["api", "error", "sms"],
          fallbackUrl: "/api/order/order_save",
        },
      );
    } catch (_) {
      /* ignore */
    }
    return null;
  }
}

/**
 * When company whatsapp_local_settings allow it, queue a `whatsapp_message`
 * for the order phone (status: not_started).
 *
 * Uses `send_whatsapp_on_order_message` and optional
 * `send_whatsapp_greater_than` / `send_whatsapp_greater_than_amount`.
 * Errors are logged and do not fail order_save.
 */
async function maybeQueueWhatsappOnOrderSave(req, order) {
  try {
    const company = await resolveCompanyForOrderMessaging(req, order);

    if (!shouldQueueWhatsappForOrder(company, order)) {
      return null;
    }

    let phone = order?.phone != null ? String(order.phone).trim() : "";
    let orderForTemplate = order;
    const orderName = String(order?.name || order?.customer_name || "").trim();
    if ((!phone || !orderName) && order?.customer_id) {
      const customer = await User.findById(order.customer_id)
        .select("name phone")
        .lean();
      if (!phone) {
        phone = customer?.phone != null ? String(customer.phone).trim() : "";
      }
      if (!orderName && customer?.name) {
        orderForTemplate = { ...order, name: customer.name };
      }
    }

    if (!phone) {
      console.warn(
        "[order_save] whatsapp skipped: no phone on order/customer",
        order?._id,
      );
      return null;
    }

    const settings = parseWhatsappLocalSettings(company);
    const integration_name = await resolveIntegrationNameForOrder(order);
    const message = buildWhatsappOrderMessage(settings, orderForTemplate, {
      req,
      integration_name,
    });

    const companyId =
      coalesceObjectId(order?.company_id) ||
      coalesceObjectId(req.user?.company_id);

    const row = await WhatsappMessage.create({
      number: phone,
      message,
      status: "not_started",
      company_id: companyId,
      created_by: coalesceObjectId(req.user?._id),
    });

    try {
      const { createChatForWhatsappMessage } = require("./whatsapp_message");
      await createChatForWhatsappMessage(row, {
        created_by: req.user?._id,
        company_id: companyId,
      });
    } catch (chatErr) {
      console.error(
        "[order_save] chat insert after whatsapp_message failed:",
        chatErr?.message || chatErr,
      );
    }

    console.log(
      "[order_save] whatsapp_message queued:",
      row._id,
      "number:",
      row.number,
    );
    return row;
  } catch (err) {
    console.error(
      "[order_save] whatsapp_message insert failed:",
      err?.message || err,
    );
    try {
      await logControllerError(
        req,
        `whatsapp_message insert failed after order_save: ${err?.message || err} (order_id=${order?._id || ""})`,
        {
          action: "WHATSAPP QUEUE ERROR",
          tags: ["api", "error", "whatsapp"],
          fallbackUrl: "/api/order/order_save",
        },
      );
    } catch (_) {
      /* ignore */
    }
    return null;
  }
}

/** POS idempotency key from the request body (`client_order_id`), or "" when absent/invalid. */
function pickClientOrderId(body) {
  const key = String(body?.client_order_id ?? "").trim();
  return key.length > 0 && key.length <= 64 ? key : "";
}

/** Order already saved under this POS idempotency key (deleted rows included), or null. */
async function findOrderByClientOrderId(req, clientOrderId) {
  const companyId = coalesceObjectId(req.user?.company_id);
  if (!clientOrderId || !companyId) return null;
  return Order.findOne({
    company_id: companyId,
    client_order_id: clientOrderId,
  }).lean();
}

/** 200 reply for a retried upload: the existing order, nothing written. */
async function sendExistingClientOrder(res, existing) {
  const items = await OrderItem.find({
    order_id: existing._id,
    status: "active",
    deletedAt: null,
  })
    .sort({ createdAt: 1 })
    .lean();
  return res.status(200).json({
    success: true,
    status: 200,
    message: "Order already saved",
    duplicate: true,
    data: shapeOrderWithItems(existing, items),
    product_stock_updates: [],
    vendor_order: null,
  });
}

/**
 * POST /api/order/order_save — create order, GL, line items, outbound inventory, header sync.
 *
 * Flow: (1) pre-txn prep + line validation, (2–6) txn body (order → GL → items → stock/movements → header sync),
 * (7) Mongo transaction wrapper (standalone retry without session), (8) failure logs, (9) success response reload.
 *
 * Collections (Mongo) — op = insert | update | delete | read; scope = one | many
 * Cost (relative): **low** | **medium** | **high** (ledger aggregate / movement scan).
 *
 * | Step | When              | Collection              | Op                 | One or many  | Cost   | Notes |
 * |------|-------------------|-------------------------|--------------------|--------------|--------|-------|
 * |    1 | Pre-txn           | —                       | —                  | —            | low    | `parseOrderLineItems`, normalize header, `lines_subtotal`, `transaction_number` |
 * |    2 | In txn            | order                   | insert             | one          | low    | `handleGenericCreate` (model assigns `order_no` when missing) |
 * |    3 | In txn            | transaction             | insert             | many (4)     | medium | `transactionBulkCreate` in `afterCreate` — sales, shipping, discount, payment |
 * |    4 | In txn            | order_item              | insert             | many (L)     | medium | `buildOrderItemDocuments` + `insertMany` |
 * |    5 | In txn            | warehouse_inventory, inventory_movements | read / update / insertMany | L + 1 bulk | medium | Per line outbound; one movement insertMany; alerts once per distinct SKU |
 * |    6 | In txn            | order                   | update             | one          | low    | `Order.syncHeaderTotalsFromLineItems` |
 * |    7 | Txn wrap          | —                       | —                  | —            | low    | `withTransaction` or standalone retry (`mongoTransactionSupport`) |
 * |    8 | On failure        | logs                    | insert             | one          | low    | `logRollbackFailure` (`ORDER CREATE ROLLBACK`) |
 * |    9 | Post-txn success  | order                   | read               | one          | low    | `findById` + `shapeOrderWithItems` for 201 response |
 *
 * L = line count. Requires at least one valid line (step 1 validation).
 *
 * Idempotent on `client_order_id` (POS offline queue): a retry of a sale that already
 * saved returns that order with 200 + `duplicate: true` instead of creating another.
 */
async function order_save(req, res) {
  // step 0 — POS retry of an already-saved sale (e.g. response lost on a flaky connection)
  const clientOrderId = pickClientOrderId(req.body);
  if (clientOrderId) {
    const existing = await findOrderByClientOrderId(req, clientOrderId);
    if (existing) return sendExistingClientOrder(res, existing);
  }

  // step 1 start — parse lines + normalize header for `handleGenericCreate`
  const lines = parseOrderLineItems(req.body);
  if (lines.length === 0) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Order lines required",
      details:
        "Send at least one valid line with product_id[n], qty[n], and price[n] (e.g. product_id[0], qty[0], price[0]). Optional warehouse_id[n] per line; when omitted, the company default warehouse is used for stock (out).",
      type: "validation",
    });
  }

  const allowInactiveProducts = truthyRequestFlag(
    req.body,
    "allow_inactive_products",
  );

  try {
    if (!allowInactiveProducts) {
      const removed = await dropInactiveOrDeletedCartLines({
        lines,
        companyId: req.user?.company_id,
      });
      throwIfNoSellableLines(lines, removed);
      if (removed.length) req.removedUnavailableProducts = removed;
    }
    await assertCartProductsBelongToCompany({
      lines,
      companyId: req.user?.company_id,
      allowInactiveProducts,
    });
  } catch (preErr) {
    const p = extractClientErrorPayload(preErr);
    if (p) {
      return res.status(Number(p.status) || 404).json(p);
    }
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Order lines invalid",
      message: preErr.message,
      details: preErr.message,
      type: "validation",
    });
  }

  const originalBody = req.body;
  req.body = normalizeOrderNumericFields(stripLineItemKeys(originalBody));
  delete req.body._id;
  // Unique per company (partial index). Model pre-save assigns next `ORD-####` when absent.
  delete req.body.order_no;
  // Not persisted on the order document — only used for cart product validation.
  delete req.body.allow_inactive_products;
  // OMS Add order always sends a store (`integration_id`). Those belong on OMS
  // (`order_type != offline`), not Sales POS. POS checkout does not send a store.
  if (req.body.integration_id) {
    const type = String(req.body.order_type || "").trim().toLowerCase();
    if (!type || type === "offline") {
      req.body.order_type = "website";
    }
  }
  if (clientOrderId) req.body.client_order_id = clientOrderId;
  else delete req.body.client_order_id;
  req.body.lines_subtotal = sumParsedLinesSubtotal(lines);

  // Lifecycle default: placed (stock OUT). Ignore legacy "active" confused with record status.
  // OMS Add order (store + website) stays pending until Shopify/Woo create succeeds.
  const rawLifecycle = String(req.body.order_status || "").trim();
  if (!rawLifecycle || rawLifecycle === "active") {
    req.body.order_status = req.body.integration_id ? "pending" : "placed";
  }
  if (req.body.integration_id && !String(req.body.order_website_status || "").trim()) {
    req.body.order_website_status = "pending";
  }

  const transaction_number = generateTransactionNumber();
  resolveOrderPaymentMethodAccount(req.body, req.user);
  req.body.transaction_number = transaction_number;

  // POS offline queue sends `synced_offline=true` (multipart → string) for sales saved without internet.
  req.body.synced_offline = ["true", "1"].includes(
    String(req.body.synced_offline ?? "").trim().toLowerCase(),
  );

  // Snapshot the customer's balance before this sale posts (printed as "Previous Balance").
  try {
    req.body.previous_balance = await customerReceivableBalance(
      req.user,
      req.body.customer_id,
    );
  } catch (balErr) {
    console.warn("[order_save] previous_balance lookup failed", balErr?.message);
    req.body.previous_balance = 0;
  }

  // Earlier orders on the same phone, grouped by order_status.
  try {
    req.body.phone_order_counts = await previousOrdersByPhone(
      req.user,
      req.body.phone,
    );
  } catch (phoneErr) {
    console.warn("[order_save] phone_order_counts lookup failed", phoneErr?.message);
    req.body.phone_order_counts = {};
  }
  // step 1 end

  // Outer state survives txn attempt / standalone retry (see `orderSaveExecutionMode` in rollback logs).
  let mongooseClientSession = null;
  let response = null;
  let insertedItemsPlain = [];
  /** Per-line `warehouse_inventory` outbound audit (API `product_stock_updates`). */
  let productStockUpdates = [];
  let txnError = null;
  /** How `runOrderSaveBody` last ran; drives rollback/log diagnosis. */
  let orderSaveExecutionMode = "pending";

  /** @param {import("mongoose").ClientSession | null} mongoSession */
  const runOrderSaveBody = async (mongoSession) => {
    insertedItemsPlain = [];
    productStockUpdates = [];
    const lineItemSessionOpts = mongoSession ? { session: mongoSession } : {};
    orderSaveExecutionMode =
      mongoSession ? "mongodb_transaction" : "no_session";

    // console.log("req_order_save", req);
    // console.log("req_order_save_body", req.body);
    // return false; //amount_received
    // step 2 start — order insert
    const lines_subtotal = req.body.lines_subtotal;
    const discount = req.body.discount;
    const shipment = req.body.shipment;
    // console.log("lines_subtotal_order_save", lines_subtotal);
    // console.log("discount_order_save", discount);
    // console.log("shipment_order_save", shipment);
    // return false;

    response = await handleGenericCreate(req, "order", {
      ...(mongoSession ? { session: mongoSession } : {}),
      quiet: true,
      afterCreate: async (record, orderReq, sess) => {
        // step 3 start — transaction insert ×4 (GL)
        const orderTotal = Number(
          lines
            .reduce(
              (sum, l) => sum + (Number.isFinite(l.subtotal) ? l.subtotal : 0),
              0,
            )
            .toFixed(2),
        );

        // Cash received and unpaid balance (A/c Receivable) must be finite — the
        // `transaction.amount` field is required, so an undefined/empty client
        // `remaining_amount` would abort the whole order transaction. Derive both
        // from the saved record (model already rounds total_amount = subtotal −
        // discount + shipment + service_charges and clamps amount_received).
        const receivedAmount = Math.max(
          0,
          Math.round((Number(record?.amount_received) || 0) * 100) / 100,
        );
        const totalAmountDue =
          Number.isFinite(Number(record?.total_amount)) ?
            Number(record.total_amount)
          : Math.round(
              ((Number(lines_subtotal) || 0) -
                (Number(discount) || 0) +
                (Number(shipment) || 0) +
                (Number(record?.service_charges) || 0)) *
                100,
            ) / 100;
        const remainingAmountDue = Math.max(
          0,
          Math.round((totalAmountDue - receivedAmount) * 100) / 100,
        );

        // Four ledger lines; amounts come from the saved order + line subtotal sum. Same `transaction_number` on all.
        const { created, failed } = await transactionBulkCreate(
          orderReq,
          [
            {
              account_id: orderReq.user.company_id.default_sales_account,
              type: "credit",
              amount: orderTotal,
              reference_user_id: record?.customer_id,
              transaction_number,
              description: orderGlDescription("Sale Order", record?.order_no),
              reference_id: {
                module: "order",
                ref_id: record._id,
              },
            },
            {
              account_id: orderReq.user.company_id.default_shipping_account,
              type: "credit",
              amount: record?.shipment,
              reference_user_id: record?.customer_id,
              transaction_number,
              description: orderGlDescription("Sale Order", record?.order_no),
              reference_id: {
                module: "order",
                ref_id: record._id,
              },
            },
            ...orderServiceChargeGlLines(orderReq, record, transaction_number),
            {
              account_id:
                orderReq.user.company_id.default_sales_discount_account,
              type: "debit",
              amount: record?.discount,
              reference_user_id: record?.customer_id,
              transaction_number,
              description: orderGlDescription(
                "Sale Discount",
                record?.order_no,
              ),
              reference_id: {
                module: "order",
                ref_id: record._id,
              },
            },
            {
              // Debit cash/bank (or payment method account); falls back to A/R when unset.
              account_id:
                orderReq.body?.posPayMethod ??
                orderReq.body?.payment_method_accounts_id ??
                companyDefaultAccountReceivable(orderReq.user),
              type: "debit",
              // Cash actually settled = saved total − unpaid balance (never negative).
              amount: Math.max(
                0,
                Math.round((totalAmountDue - remainingAmountDue) * 100) / 100,
              ),
              reference_user_id: record?.customer_id,
              transaction_number,
              description: orderGlDescription(
                "Mode of Payment" + "-" + remainingAmountDue,
                record?.order_no,
              ),
              reference_id: {
                module: "order",
                ref_id: record._id,
              },
            },
            {
              //remaining amount.
              account_id:
                orderReq.user.company_id.default_account_receivable_account,
              type: "debit",
              amount: remainingAmountDue,
              reference_user_id: record?.customer_id,
              transaction_number,
              description: orderGlDescription(
                "A/c Receivable",
                record?.order_no,
              ),
              reference_id: {
                module: "order",
                ref_id: record._id,
              },
            },
          ],
          { stopOnError: true, session: sess },
        );
        if (failed.length) {
          const msg = `Post-order transaction bulk insert failed: ${JSON.stringify(
            failed,
          )}`;
          console.error(
            "⚠️ Post-order transaction bulk insert failed:",
            failed,
          );
          await logControllerError(req, msg, ORDER_TRANSACTION_ERROR_LOG);
          const glErr = new Error(msg);
          glErr.statusCode = 400;
          glErr.responseType = "transaction_bulk";
          glErr.details = failed;
          throw glErr;
        }
        if (created[0]?.data?._id) {
          console.log(
            "✅ Transaction(s) created:",
            created.map((c) => c.data._id),
          );
        }
        // step 3 end
      },
    });
    // step 2 end

    if (!response?.success || !response?.data) {
      throwOrderCreateFromGenericFailure(response, "Order create failed");
    }

    const orderId = response.data._id;

    // step 4 start — order_item insertMany
    const built = await buildOrderItemDocuments(
      orderId,
      response.data,
      lines,
      req,
    );
    if (built.error) {
      throw new Error(JSON.stringify(built.error));
    }

    const inserted = await OrderItem.insertMany(
      built.docs,
      lineItemSessionOpts,
    );
    insertedItemsPlain = inserted.map((d) => d.toObject({ flattenMaps: true }));
    // step 4 end

    // step 5 start — per line: warehouse_inventory outbound + inventory_movements insert (`out`)
    const companyIdForMovement =
      coalesceObjectId(response.data.company_id) ||
      coalesceObjectId(req.user?.company_id);
    const companyIdForMovementOid =
      (
        companyIdForMovement &&
        mongoose.Types.ObjectId.isValid(String(companyIdForMovement))
      ) ?
        new mongoose.Types.ObjectId(String(companyIdForMovement))
      : null;

    const outboundAudit = await applyOrderOutboundLines({
      lines,
      orderId: response.data._id,
      orderNo: response.data.order_no,
      companyId: companyIdForMovement,
      companyIdOid: companyIdForMovementOid,
      req,
      mongoSession,
      logUrl: req.originalUrl || req.path || "/api/order/order_save",
      allowInsufficientStock: allowAddToCartWhenStockInsufficient(
        req.user?.company_id,
      ),
      allowInactiveProducts,
    });
    productStockUpdates.push(...outboundAudit);
    // step 5 end

    // step 6 start — order header sync from line items
    await Order.syncHeaderTotalsFromLineItems(orderId, lineItemSessionOpts);
    // step 6 end

    // step 6b — initial order_status_updates history row
    const actorUserId = coalesceObjectId(req.user?._id);
    await recordOrderStatusUpdate({
      orderId,
      orderStatus:
        String(
          response.data.order_status || req.body.order_status || "",
        ).trim() || "placed",
      companyId: companyIdForMovement,
      userId: actorUserId,
      source: "oms",
      mongoSession,
    });
  };

  // step 7 start — MongoDB transaction wrapper (or standalone retry)
  try {
    mongooseClientSession = await mongoose.startSession();
    await mongooseClientSession.withTransaction(async () => {
      await runOrderSaveBody(mongooseClientSession);
    });
    orderSaveExecutionMode = "mongodb_transaction_committed";
  } catch (mongoTransactionError) {
    if (isMongoTransactionUnsupportedError(mongoTransactionError)) {
      if (mongooseClientSession) {
        try {
          mongooseClientSession.endSession();
        } catch (_) {
          /* ignore */
        }
        mongooseClientSession = null;
      }
      console.warn(
        "[order_save] MongoDB transactions unavailable (e.g. standalone mongod); continuing without session",
      );
      try {
        response = null;
        insertedItemsPlain = [];
        productStockUpdates = [];
        orderSaveExecutionMode = "standalone_no_transaction_retry";
        await runOrderSaveBody(null);
      } catch (nonSessionRetryError) {
        txnError = nonSessionRetryError;
        const errName = nonSessionRetryError?.name || "Error";
        const errMsg =
          nonSessionRetryError?.message != null ?
            String(nonSessionRetryError.message)
          : String(nonSessionRetryError);
        console.error(
          "[order_save] non-session retry failed —",
          errName + ":",
          errMsg,
        );
        try {
          console.error(
            "[order_save] serialized:",
            serializeErrorForLog(nonSessionRetryError),
          );
        } catch (serializeErr) {
          console.error(
            "[order_save] serializeErrorForLog failed:",
            serializeErr,
          );
        }
        if (nonSessionRetryError?.stack) {
          console.error("[order_save] stack:\n", nonSessionRetryError.stack);
        }
      }
    } else {
      txnError = mongoTransactionError;
      orderSaveExecutionMode = "mongodb_transaction_aborted";
      const errName = mongoTransactionError?.name || "Error";
      const errMsg =
        mongoTransactionError?.message != null ?
          String(mongoTransactionError.message)
        : String(mongoTransactionError);
      console.error(
        "[order_save] withTransaction failed —",
        errName + ":",
        errMsg,
      );
      try {
        console.error(
          "[order_save] serialized:",
          serializeErrorForLog(mongoTransactionError),
        );
      } catch (serializeErr) {
        console.error(
          "[order_save] serializeErrorForLog failed:",
          serializeErr,
        );
      }
      if (mongoTransactionError?.stack) {
        console.error("[order_save] stack:\n", mongoTransactionError.stack);
      }
    }
  } finally {
    if (mongooseClientSession) {
      try {
        mongooseClientSession.endSession();
      } catch (_) {
        /* ignore */
      }
    }
  }
  // step 7 end

  req.body = originalBody;

  // step 8 start — failure path (`logs` + client JSON)
  // Two uploads of the same POS sale racing: the unique index rejected this one, so reply
  // with the order the other request saved (order insert is the first write; nothing to undo).
  if (txnError && clientOrderId) {
    const ownOrderId = response?.data?._id ? String(response.data._id) : "";
    if (ownOrderId) {
      // Standalone mode can leave this request's partial order behind; free the key so the
      // POS retry saves a complete order instead of being handed the partial one.
      await Order.updateOne(
        { _id: ownOrderId },
        { $unset: { client_order_id: 1 } },
      ).catch(() => {});
    } else {
      const existing = await findOrderByClientOrderId(
        req,
        clientOrderId,
      ).catch(() => null);
      if (existing) return sendExistingClientOrder(res, existing);
    }
  }

  if (txnError) {
    console.error(
      "[order_save] failure (serializeErrorForLog):\n",
      serializeErrorForLog(txnError),
    );

    const bodyForLog =
      originalBody && typeof originalBody === "object" ? originalBody : {};
    const firstLine = lines[0] || {};
    await logRollbackFailure(req, txnError, {
      action: "ORDER CREATE ROLLBACK",
      tags: ["api", "order", "rollback", "create"],
      fallbackUrl: "/api/order/order_save",
      context: {
        execution_mode: orderSaveExecutionMode,
        rollback_note:
          (
            orderSaveExecutionMode === "mongodb_transaction_aborted" ||
            orderSaveExecutionMode === "mongodb_transaction"
          ) ?
            "MongoDB multi-document transaction aborted; no partial commit from this attempt."
          : orderSaveExecutionMode === "mongodb_transaction_committed" ?
            "Transaction committed but a later step failed (unexpected)."
          : "Standalone / no transaction: partial writes may exist if a step failed mid-flow; check order_item and transactions for orphans.",
        transaction_number,
        line_count: lines.length,
        customer_id:
          coalesceObjectId(bodyForLog.customer_id) ?? bodyForLog.customer_id,
        amount_received: bodyForLog.amount_received,
        posPayMethod:
          coalesceObjectId(bodyForLog.posPayMethod) ?? bodyForLog.posPayMethod,
        payment_method_id:
          coalesceObjectId(bodyForLog.payment_method_id) ??
          bodyForLog.payment_method_id,
        company_id:
          coalesceObjectId(req.user?.company_id) ?? req.user?.company_id,
        first_line_product_id: firstLine.product_id,
        first_line_product_name: lineProductLabel(
          firstLine,
          firstLine.product_id,
        ),
        first_line_qty: firstLine.qty,
        partial_order_id:
          response?.data?._id ? String(response.data._id) : null,
        api_client_error:
          extractClientErrorPayload(txnError) ??
          txnError.clientErrorPayload ??
          null,
        gl_or_bulk_details: txnError.details ?? null,
        error_message: String(txnError.message || ""),
      },
    });
    const clientPayload = extractClientErrorPayload(txnError);
    if (clientPayload) {
      return res.status(Number(clientPayload.status) || 400).json(clientPayload);
    }
    const msg = String(txnError.message || "");
    // GL bulk path prefixes the message with `Post-order transaction bulk insert failed`.
    const isGl = msg.includes("Post-order");
    const isBulk = txnError.responseType === "transaction_bulk";
    return res.status(isGl || isBulk ? 400 : 500).json({
      success: false,
      status: isGl || isBulk ? 400 : 500,
      error:
        isGl || isBulk ?
          "Order creation rolled back"
        : "Failed to create order",
      message: txnError.message,
      details: txnError.details ?? txnError.message,
      type: txnError.responseType || (isGl ? "transaction_bulk" : "internal"),
    });
  }
  // step 8 end (failure)

  if (!response || !response.success || !response.data) {
    return res
      .status(response && response.status ? response.status : 400)
      .json(response);
  }

  // step 9 start — order read (response reload)
  const orderId = response.data._id;
  const orderFresh = await Order.findById(orderId).lean();
  const data = shapeOrderWithItems(
    orderFresh || response.data,
    insertedItemsPlain,
  );

  // Queue SMS / WhatsApp without blocking the Payment 201 response.
  const orderForMessage = orderFresh || response.data;
  void maybeQueueSmsOnOrderSave(req, orderForMessage);
  void maybeQueueWhatsappOnOrderSave(req, orderForMessage);

  let vendorOrder = null;
  let pushOrderQueue = null;
  try {
    const { enqueuePushOrderJob } = require("../utils/orderPushQueue");
    pushOrderQueue = await enqueuePushOrderJob({
      order: orderForMessage,
      companyId:
        coalesceObjectId(orderForMessage?.company_id) ||
        coalesceObjectId(req.user?.company_id),
      createdBy: req.user?._id,
      remarks: "Auto push_order after OMS/POS order_save",
    });
  } catch (pushErr) {
    console.warn(
      "[order_save] push_order queue failed:",
      pushErr?.message || pushErr,
    );
  }
  try {
    const { syncBuyerOrderToVendor } = require("../utils/vendorOrderSync");
    vendorOrder = await syncBuyerOrderToVendor({
      buyerCompanyId:
        coalesceObjectId(orderFresh?.company_id) ||
        coalesceObjectId(req.user?.company_id),
      userId: req.user?._id,
      orderId,
      order: orderFresh || response.data,
      items: insertedItemsPlain,
      alreadyDeducted: true,
    });
  } catch (vendorErr) {
    console.warn(
      "[order_save] sync order to vendor failed:",
      vendorErr?.message || vendorErr,
    );
  }

  return res.status(201).json({
    success: true,
    status: 201,
    data,
    product_stock_updates: productStockUpdates,
    vendor_order: vendorOrder,
  });
  // step 9 end — 201 response
}

async function orderUpdateAuditSnapshot(req, order, lineItems) {
  const orderFields =
    typeof order?.toObject === "function" ?
      order.toObject({ depopulate: true })
    : { ...(order || {}) };
  const companyId = coalesceObjectId(order?.company_id || req.user?.company_id);
  const customerId = coalesceObjectId(order?.customer_id);
  const paymentAccountId = coalesceObjectId(order?.payment_method_accounts_id);

  const [customer, paymentAccount] = await Promise.all([
    customerId ?
      User.findOne({ _id: customerId, company_id: companyId })
        .select("name email phone role company_id")
        .lean()
    : null,
    paymentAccountId ?
      Account.findOne({ _id: paymentAccountId, company_id: companyId })
        .select("name account_number account_type company_id status")
        .lean()
    : null,
  ]);

  const products = (lineItems || []).map((line) => {
    const lineFields =
      typeof line?.toObject === "function" ?
        line.toObject({ depopulate: true })
      : { ...(line || {}) };
    const populatedProduct =
      (
        line?.product_id &&
        typeof line.product_id === "object" &&
        line.product_id._id
      ) ?
        line.product_id
      : null;
    const productId = coalesceObjectId(
      populatedProduct?._id || line?.product_id,
    );
    return {
      ...lineFields,
      product_id: productId || null,
      product_name:
        populatedProduct?.product_name || line?.product_name || null,
      product_code:
        populatedProduct?.product_code || line?.product_code || null,
      qty: Number(line?.qty) || 0,
      price: Number(line?.price) || 0,
      subtotal: Number(line?.subtotal) || 0,
    };
  });

  const totalAmount = Number(order?.total_amount) || 0;
  const amountReceived = Number(order?.amount_received) || 0;
  return {
    order_fields: orderFields,
    customer: {
      customer_id: customerId || null,
      name: customer?.name || order?.name || null,
      email: customer?.email || order?.email || null,
      phone: customer?.phone || order?.phone || null,
      role: customer?.role || [],
      company_id: customer?.company_id || companyId || null,
    },
    payment_details: {
      payment_method_accounts_id: paymentAccountId || null,
      payment_account: paymentAccount || null,
      lines_subtotal: Number(order?.lines_subtotal) || 0,
      discount: Number(order?.discount) || 0,
      discount_percentage: Number(order?.discount_percentage) || 0,
      shipment: Number(order?.shipment) || 0,
      service_charges: Number(order?.service_charges) || 0,
      total_amount: totalAmount,
      amount_received: amountReceived,
      remaining_amount:
        Math.round(Math.max(0, totalAmount - amountReceived) * 100) / 100,
      change_given: Number(order?.change_given) || 0,
      transaction_number: order?.transaction_number || null,
    },
    product_count: products.length,
    products,
  };
}

async function logOrderUpdated(req, before, after) {
  try {
    const order = after?.order_fields || {};
    await createApplicationLog(
      req,
      {
        action: "Order updated",
        url:
          req.originalUrl ||
          req.path ||
          `/api/order/order_update/${req.params?.id || ""}`,
        tags: ["order", "update", "before_after", "products"],
        description: {
          order_id: order._id || req.params?.id || null,
          order_no: order.order_no || null,
          before,
          after,
        },
        reference_id: order._id || req.params?.id,
        reference_type: "order",
        company_id: order.company_id || req.user?.company_id,
      },
      { silent: true },
    );
  } catch (error) {
    // An audit failure must not turn an already-committed update into a 500.
    console.error("[order] update success log failed:", error.message);
  }
}

/**
 * PUT/PATCH order — header update, GL rebuild, optional full line replace + warehouse inventory replay.
 *
 * Flow — **line replace** (steps 1–11, 13–16): prep → order update → teardown → GL rebuild → new lines + outbound.
 * **Header-only** (steps 1–3, 12, 13–16): prep → order update + GL soft-delete/rebuild in `afterUpdate` → header sync.
 *
 * Does not update `product.stock`; uses `warehouse_inventory` + `insertInventoryMovementRecord` (same as `order_save`).
 *
 * Collections (Mongo) — op = insert | update | delete | read; scope = one | many
 * Cost (relative): **low** | **medium** | **high** (movement scan on restore).
 *
 * | Step | When              | Collection              | Op                 | One or many  | Cost   | Notes |
 * |------|-------------------|-------------------------|--------------------|--------------|--------|-------|
 * |    1 | Pre-txn           | order_item              | read               | many         | low    | `parseOrderLineItems`, normalize header, `lines_subtotal` (body or DB items) |
 * |    2 | In txn — always   | order                   | update             | one          | low    | `handleGenericUpdate` |
 * |    3 | In txn — header-only | transaction          | update + insert    | many (4)     | medium | In `afterUpdate`: `softDeleteActiveOrderRelatedRecords` (GL) + `rebuildOrderGlTransactions` |
 * |    4 | In txn — lines    | order_item              | —                  | —            | low    | `buildOrderItemDocuments` |
 * |    5 | In txn — lines    | order_item              | read               | many         | low    | Snapshot existing lines before teardown |
 * |    6 | In txn — lines    | transaction, order_item | read / delete | many | medium | `teardownOrderForLineReplace` — snapshot movements (kept active), GL soft-delete, line `deleteMany` |
 * |    7 | In txn — lines    | transaction             | insert             | many (4)     | medium | `rebuildOrderGlTransactions` (after teardown) |
 * |    8 | In txn — lines    | order_item              | insert             | many (L)     | medium | `insertMany` |
 * |    9 | In txn — lines    | order                   | update             | one          | low    | `syncHeaderTotalsFromLineItems` |
 * |   10 | In txn — lines    | warehouse_inventory, inventory_movements | read / update / insert | one × L | medium | `applyOrderLineReplaceInventory` — warehouse delta (old − new qty), delta movement insert (`in`/`out`) |
 * |   11 | In txn — lines    | product, logs           | read               | one × P      | low    | Stock alerts for pro  ducts removed from cart |
 * |   12 | In txn — header-only | order                | update             | one          | low    | `syncHeaderTotalsFromLineItems` only |
 * |   13 | Txn wrap          | —                       | —                  | —            | low    | `withTransaction` or standalone retry |
 * |   14 | On failure        | logs                    | insert             | one          | low    | `logRollbackFailure` (`ORDER UPDATE ROLLBACK`) |
 * |   15 | Post-txn success  | order_item              | read               | many         | medium | Populate for response `data` |
 * |   16 | Post-txn success  | order                   | read               | one          | low    | Reload header for response |
 *
 * L = line count; P = products only on old lines; R = prior `out` movement rows restored.
 */
async function order_update(req, res) {
  // step 1 start — parse lines + normalize header for `handleGenericUpdate`
  const lines = parseOrderLineItems(req.body);
  if (lines.length > 0) {
    try {
      // Invoice edits may keep inactive products; only deleted ones are dropped.
      const removed = await dropInactiveOrDeletedCartLines({
        lines,
        companyId: req.user?.company_id,
        allowInactive: true,
      });
      throwIfNoSellableLines(lines, removed);
      if (removed.length) req.removedUnavailableProducts = removed;
      await assertCartProductsBelongToCompany({
        lines,
        companyId: req.user?.company_id,
        allowInactiveProducts: true,
      });
    } catch (preErr) {
      const p = extractClientErrorPayload(preErr);
      if (p) {
        return res.status(Number(p.status) || 404).json(p);
      }
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Order lines invalid",
        message: preErr.message,
        details: preErr.message,
        type: "validation",
      });
    }
  }
  const originalBody = req.body;
  const clientTouchedFinancial =
    orderUpdateTouchesFinancialFields(originalBody);
  req.body = normalizeOrderAddressFields(
    normalizeOrderNumericFields(stripLineItemKeys(originalBody)),
  );
  delete req.body._id;
  // Snapshot taken at create; never rewritten from the client.
  delete req.body.previous_balance;
  delete req.body.synced_offline;
  delete req.body.client_order_id;
  // Never blank an existing GL key from the client; generate later if still missing.
  if (!String(req.body.transaction_number ?? "").trim()) {
    delete req.body.transaction_number;
  }
  resolveOrderPaymentMethodAccount(req.body, req.user);

  const recordId = String(req.params?.id || "").trim();
  let beforeUpdateSnapshot = null;
  if (recordId && mongoose.Types.ObjectId.isValid(recordId)) {
    const companyId = coalesceObjectId(req.user?.company_id);
    const beforeOrder = await Order.findOne({
      _id: recordId,
      ...(companyId ? { company_id: companyId } : {}),
      status: "active",
      deletedAt: null,
    }).lean();

    if (beforeOrder) {
      const beforeItems = await OrderItem.find({
        order_id: recordId,
        ...(companyId ? { company_id: companyId } : {}),
        status: "active",
        deletedAt: null,
      })
        .populate("product_id", "product_name product_code")
        .sort({ createdAt: 1 })
        .lean();
      beforeUpdateSnapshot = await orderUpdateAuditSnapshot(
        req,
        beforeOrder,
        beforeItems,
      );
      const incomingOrderStatus = String(req.body?.order_status || "").trim();
      const previousStatus = String(beforeOrder.order_status || "").trim();
      if (incomingOrderStatus && incomingOrderStatus !== previousStatus) {
        const mappedWebsite = resolveWebsiteStatusForPosChange(
          req,
          incomingOrderStatus,
        );
        if (mappedWebsite) {
          req.body.order_website_status = mappedWebsite;
        }
      }
    }
  }

  if (lines.length > 0) {
    req.body.lines_subtotal = sumParsedLinesSubtotal(lines);
  } else if (recordId && mongoose.Types.ObjectId.isValid(recordId)) {
    const items = await OrderItem.find({
      order_id: recordId,
      status: "active",
      deletedAt: null,
    })
      .select("subtotal")
      .lean();
    req.body.lines_subtotal = roundMoney2(
      items.reduce((s, i) => s + (Number(i.subtotal) || 0), 0),
    );
  }
  // step 1 end

  /** GL bulk result from `afterUpdate` (exposed on success response). */
  const postUpdateTransactions = { created: [], failed: [] };

  let mongooseClientSession = null;
  let response = null;
  let txnError = null;
  let orderUpdateExecutionMode = "pending";
  /** Set when lines are replaced: product ids on old rows vs incoming `built.docs`. */
  let orderLineReplaceSnapshot = null;

  /** @param {import("mongoose").ClientSession | null} mongoSession */
  const runOrderUpdateBody = async (mongoSession) => {
    const sessOpts = mongoSession ? { session: mongoSession } : {};
    orderUpdateExecutionMode =
      mongoSession ? "mongodb_transaction" : "no_session";

    // step 2 start — order update (header)
    response = await handleGenericUpdate(req, "order", {
      ...(mongoSession ? { session: mongoSession } : {}),
      afterUpdate: async (record, orderReq, _existing, sess) => {
        // Header-only: rebuild GL only when the client sent financial fields
        // (not for address/contact-only saves). Payment-method defaults injected
        // server-side must not count as a client financial change.
        if (lines.length === 0 && clientTouchedFinancial) {
          // step 3 start — GL soft-delete + insert ×4
          await ensureOrderTransactionNumber(record, { session: sess });
          await softDeleteActiveOrderRelatedRecords({
            orderId: record._id,
            transactionNumber: record?.transaction_number,
            companyId: record?.company_id,
            mongoSession: sess,
            userId: orderReq.user?._id,
            options: { gl: true },
          });
          await rebuildOrderGlTransactions({
            record,
            orderReq,
            lines,
            mongoSession: sess,
            postUpdateTransactions,
          });
          // step 3 end
        }
      },
      filter: { status: "active", deletedAt: null },
    });
    // step 2 end

    if (!response?.success || !response?.data) {
      throwOrderCreateFromGenericFailure(response, "Order update failed");
    }

    const orderId = response.data._id;

    if (lines.length > 0) {
      // step 4 start — build order_item documents
      const built = await buildOrderItemDocuments(
        orderId,
        response.data,
        lines,
        req,
      );
      if (built.error) {
        throwOrderCreateFromGenericFailure(
          built.error,
          "Order line build failed",
        );
      }
      // step 4 end

      // step 5 start — snapshot existing lines before replace
      let existingItemsQuery = OrderItem.find({
        order_id: orderId,
        status: "active",
        deletedAt: null,
      }).select("product_id qty price subtotal");
      if (mongoSession) {
        existingItemsQuery = existingItemsQuery.session(mongoSession);
      }
      const existingOrderItems = await existingItemsQuery.lean();

      const previous_product_ids =
        collectUniqueProductIdsFromLineRows(existingOrderItems);
      const new_product_ids = collectUniqueProductIdsFromLineRows(built.docs);
      // step 5 end

      const companyIdForStock =
        coalesceObjectId(response?.data?.company_id) ||
        coalesceObjectId(req.user?.company_id);
      const companyIdForStockOid =
        (
          companyIdForStock &&
          mongoose.Types.ObjectId.isValid(String(companyIdForStock))
        ) ?
          new mongoose.Types.ObjectId(String(companyIdForStock))
        : null;

      // step 6 start — teardown: snapshot movements (kept active), soft-delete GL, remove line items
      const transaction_number = await ensureOrderTransactionNumber(
        response.data,
        { session: mongoSession },
      );
      const { oldOutMovements } = await teardownOrderForLineReplace({
        orderId,
        transactionNumber: transaction_number,
        companyId: companyIdForStock,
        mongoSession,
        userId: req.user?._id,
      });
      // step 6 end

      // step 7 start — transaction insert ×5 (GL after teardown)
      const updatedOrder = response.data;
      const lines_subtotal = req.body.lines_subtotal;
      const discount = updatedOrder?.discount ?? req.body.discount;
      const shipment = updatedOrder?.shipment ?? req.body.shipment;

      const orderTotal = Number(
        lines
          .reduce(
            (sum, l) => sum + (Number.isFinite(l.subtotal) ? l.subtotal : 0),
            0,
          )
          .toFixed(2),
      );

      const receivedAmount = Math.max(
        0,
        Math.round((Number(updatedOrder?.amount_received) || 0) * 100) / 100,
      );
      const totalAmountDue =
        Number.isFinite(Number(updatedOrder?.total_amount)) ?
          Number(updatedOrder.total_amount)
        : Math.round(
            ((Number(lines_subtotal) || 0) -
              (Number(discount) || 0) +
              (Number(shipment) || 0) +
              (Number(updatedOrder?.service_charges) || 0)) *
              100,
          ) / 100;
      const remainingAmountDue = Math.max(
        0,
        Math.round((totalAmountDue - receivedAmount) * 100) / 100,
      );

      const { created, failed } = await transactionBulkCreate(
        req,
        [
          {
            account_id: req.user.company_id.default_sales_account,
            type: "credit",
            amount: orderTotal,
            reference_user_id: updatedOrder?.customer_id,
            transaction_number,
            description: orderGlDescription(
              "Sale Order",
              updatedOrder?.order_no,
            ),
            reference_id: {
              module: "order",
              ref_id: updatedOrder._id,
            },
          },
          {
            account_id: req.user.company_id.default_shipping_account,
            type: "credit",
            amount: updatedOrder?.shipment,
            reference_user_id: updatedOrder?.customer_id,
            transaction_number,
            description: orderGlDescription(
              "Sale Order",
              updatedOrder?.order_no,
            ),
            reference_id: {
              module: "order",
              ref_id: updatedOrder._id,
            },
          },
          ...orderServiceChargeGlLines(req, updatedOrder, transaction_number),
          {
            account_id: req.user.company_id.default_sales_discount_account,
            type: "debit",
            amount: updatedOrder?.discount,
            reference_user_id: updatedOrder?.customer_id,
            transaction_number,
            description: orderGlDescription(
              "Sale Discount",
              updatedOrder?.order_no,
            ),
            reference_id: {
              module: "order",
              ref_id: updatedOrder._id,
            },
          },
          {
            // Debit cash/bank (or payment method account); falls back to A/R when unset.
            account_id:
              req.body?.posPayMethod ??
              req.body?.payment_method_accounts_id ??
              updatedOrder?.payment_method_accounts_id ??
              companyDefaultAccountReceivable(req.user),
            type: "debit",
            // Cash actually settled = saved total − unpaid balance (never negative).
            amount: Math.max(
              0,
              Math.round((totalAmountDue - remainingAmountDue) * 100) / 100,
            ),
            reference_user_id: updatedOrder?.customer_id,
            transaction_number,
            description: orderGlDescription(
              "Mode of Payment" + "-" + remainingAmountDue,
              updatedOrder?.order_no,
            ),
            reference_id: {
              module: "order",
              ref_id: updatedOrder._id,
            },
          },
          {
            // remaining amount.
            account_id: req.user.company_id.default_account_receivable_account,
            type: "debit",
            amount: remainingAmountDue,
            reference_user_id: updatedOrder?.customer_id,
            transaction_number,
            description: orderGlDescription(
              "A/c Receivable",
              updatedOrder?.order_no,
            ),
            reference_id: {
              module: "order",
              ref_id: updatedOrder._id,
            },
          },
        ],
        { stopOnError: true, session: mongoSession },
      );

      postUpdateTransactions.created = created;
      postUpdateTransactions.failed = failed;

      if (failed.length) {
        const msg = `Post-order transaction bulk insert failed: ${JSON.stringify(
          failed,
        )}`;
        console.error("⚠️ Post-order transaction bulk insert failed:", failed);
        await logControllerError(req, msg, ORDER_TRANSACTION_ERROR_LOG);
        const glErr = new Error(msg);
        glErr.statusCode = 400;
        glErr.responseType = "transaction_bulk";
        glErr.details = failed;
        throw glErr;
      }

      if (created[0]?.data?._id) {
        console.log(
          "✅ Transaction(s) created:",
          created.map((c) => c.data._id),
        );
      }
      // step 7 end

      // step 8 start — order_item insertMany
      await OrderItem.insertMany(built.docs, sessOpts);
      // step 8 end

      // step 9 start — order header sync from line items
      await Order.syncHeaderTotalsFromLineItems(orderId, sessOpts);
      // step 9 end

      // step 10 start — warehouse delta (old − new qty) + inventory_movements insert
      const warehouseInventoryUpdates = await applyOrderLineReplaceInventory({
        oldOutMovements,
        existingOrderItems,
        newLines: lines,
        orderId,
        orderNo: response.data.order_no,
        companyId: companyIdForStock,
        companyIdOid: companyIdForStockOid,
        req,
        mongoSession,
        logUrl: req.originalUrl || req.path || "/api/order/order_update",
        allowInsufficientStock: allowAddToCartWhenStockInsufficient(
          req.user?.company_id,
        ),
      });
      // step 10 end

      // step 11 start — stock alerts for products only on old lines (removed from new cart)
      const productIdsOnlyOnOldLines = previous_product_ids.filter(
        (pid) => !new_product_ids.includes(pid),
      );
      for (const pid of productIdsOnlyOnOldLines) {
        const onHand = await sumWarehouseInventoryQtyForProduct(
          pid,
          companyIdForStock,
          mongoSession,
        );
        const alertResult = await evaluateProductStockAlert({
          req,
          productId: String(pid),
          companyId: companyIdForStock,
          onHand,
          pathQty: onHand,
          session: mongoSession,
          logUrl: req.originalUrl || req.path || "/api/order/order_update",
        });
        if (!alertResult.success) {
          if (isStaleProductAlertFailure(alertResult)) {
            continue;
          }
          throwStockAlertFailure(alertResult);
        }
      }
      // step 11 end

      orderLineReplaceSnapshot = {
        previous_product_ids,
        new_product_ids,
        prior_outbound_movements: oldOutMovements.length,
        warehouse_inventory_updates: warehouseInventoryUpdates,
      };
    } else {
      // step 12 start — header-only: sync totals from persisted lines
      await Order.syncHeaderTotalsFromLineItems(orderId, sessOpts);
      // step 12 end
    }

    // step 12b — status history when order_status changed via order_update
    const previousStatus = String(
      beforeUpdateSnapshot?.order_fields?.order_status ?? "",
    ).trim();
    const nextStatus = String(
      response?.data?.order_status ?? req.body?.order_status ?? "",
    ).trim();
    const clientSentStatus =
      originalBody != null &&
      Object.prototype.hasOwnProperty.call(originalBody, "order_status");
    if (clientSentStatus && nextStatus && nextStatus !== previousStatus) {
      await recordOrderStatusUpdate({
        orderId,
        orderStatus: nextStatus,
        companyId:
          coalesceObjectId(response?.data?.company_id) ||
          coalesceObjectId(req.user?.company_id),
        userId: coalesceObjectId(req.user?._id),
        source: "oms",
        mongoSession,
      });
    }
    const normalizedNext = nextStatus
      .toLowerCase()
      .replace(/-/g, "_")
      .replace(/\s+/g, "_");
    const normalizedPrevious = previousStatus
      .toLowerCase()
      .replace(/-/g, "_")
      .replace(/\s+/g, "_");
    if (
      normalizedNext === "in_transit" ||
      normalizedPrevious === "in_transit"
    ) {
      await Order.updateOne(
        { _id: orderId },
        { $pullAll: { tags: ["stock_awaiting", "incomplete_address"] } },
        sessOpts,
      );
    }
    // Header-only: steps 1–3 + 12; line replace: steps 4–11.
  };

  // step 13 start — MongoDB transaction wrapper (or standalone retry)
  try {
    mongooseClientSession = await mongoose.startSession();
    await mongooseClientSession.withTransaction(async () => {
      await runOrderUpdateBody(mongooseClientSession);
    });
    orderUpdateExecutionMode = "mongodb_transaction_committed";
  } catch (mongoTransactionError) {
    // Same standalone retry pattern as `order_save`.
    if (isMongoTransactionUnsupportedError(mongoTransactionError)) {
      if (mongooseClientSession) {
        try {
          mongooseClientSession.endSession();
        } catch (_) {
          /* ignore */
        }
        mongooseClientSession = null;
      }
      console.warn(
        "[order_update] MongoDB transactions unavailable (e.g. standalone mongod); continuing without session",
      );
      try {
        response = null;
        postUpdateTransactions.created = [];
        postUpdateTransactions.failed = [];
        orderUpdateExecutionMode = "standalone_no_transaction_retry";
        await runOrderUpdateBody(null);
      } catch (nonSessionRetryError) {
        txnError = nonSessionRetryError;
        console.error(
          "[order_update] non-session retry failed:\n",
          serializeErrorForLog(nonSessionRetryError),
        );
      }
    } else {
      txnError = mongoTransactionError;
      orderUpdateExecutionMode = "mongodb_transaction_aborted";
      console.error(
        "[order_update] withTransaction failed:\n",
        serializeErrorForLog(mongoTransactionError),
      );
    }
  } finally {
    if (mongooseClientSession) {
      try {
        mongooseClientSession.endSession();
      } catch (_) {
        /* ignore */
      }
    }
  }
  // step 13 end

  req.body = originalBody;

  // step 14 start — failure path (`logs` + client JSON)
  if (txnError) {
    console.error(
      "[order_update] failure (serializeErrorForLog):\n",
      serializeErrorForLog(txnError),
    );

    const bodyForLog =
      originalBody && typeof originalBody === "object" ? originalBody : {};
    const firstLine = lines[0] || {};
    await logRollbackFailure(req, txnError, {
      action: "ORDER UPDATE ROLLBACK",
      tags: ["api", "order", "rollback", "update"],
      fallbackUrl: `/api/order/order_update/${recordId}`,
      context: {
        execution_mode: orderUpdateExecutionMode,
        rollback_note:
          (
            orderUpdateExecutionMode === "mongodb_transaction_aborted" ||
            orderUpdateExecutionMode === "mongodb_transaction"
          ) ?
            "MongoDB multi-document transaction aborted; no partial commit from this attempt."
          : orderUpdateExecutionMode === "mongodb_transaction_committed" ?
            "Transaction committed but a later step failed (unexpected)."
          : "Standalone / no transaction: partial writes may exist if a step failed mid-flow; check order_item and transactions for orphans.",
        order_id: recordId,
        line_count: lines.length,
        customer_id:
          coalesceObjectId(bodyForLog.customer_id) ?? bodyForLog.customer_id,
        amount_received: bodyForLog.amount_received,
        posPayMethod:
          coalesceObjectId(bodyForLog.posPayMethod) ?? bodyForLog.posPayMethod,
        payment_method_id:
          coalesceObjectId(bodyForLog.payment_method_id) ??
          bodyForLog.payment_method_id,
        company_id:
          coalesceObjectId(req.user?.company_id) ?? req.user?.company_id,
        first_line_product_id: firstLine.product_id,
        first_line_product_name: lineProductLabel(
          firstLine,
          firstLine.product_id,
        ),
        first_line_qty: firstLine.qty,
        partial_order_id:
          response?.data?._id ? String(response.data._id) : recordId || null,
        api_client_error:
          extractClientErrorPayload(txnError) ??
          txnError.clientErrorPayload ??
          null,
        gl_or_bulk_details: txnError.details ?? null,
        error_message: String(txnError.message || ""),
      },
    });
    const clientPayload = extractClientErrorPayload(txnError);
    if (clientPayload) {
      return res.status(Number(clientPayload.status) || 400).json(clientPayload);
    }
    const msg = String(txnError.message || "");
    const isGl = msg.includes("Post-order");
    const isBulk = txnError.responseType === "transaction_bulk";
    return res.status(isGl || isBulk ? 400 : 500).json({
      success: false,
      status: isGl || isBulk ? 400 : 500,
      error: "Order update rolled back",
      message: txnError.message,
      details: txnError.details ?? txnError.message,
      type: txnError.responseType || (isGl ? "transaction_bulk" : "internal"),
    });
  }
  // step 14 end (failure)

  if (!response || !response.success || !response.data) {
    return res
      .status(response && response.status ? response.status : 400)
      .json(response);
  }

  const orderId = response.data._id;

  // step 15 start — order_item read (response)
  const items = await OrderItem.find({
    order_id: orderId,
    status: "active",
    deletedAt: null,
  })
    .populate("product_id")
    .sort({ createdAt: 1 })
    .lean();
  // step 15 end

  // step 16 start — order read (response reload)
  const orderFresh = await Order.findById(orderId).lean();
  const data = shapeOrderWithItems(orderFresh || response.data, items);

  const afterUpdateSnapshot = await orderUpdateAuditSnapshot(
    req,
    orderFresh || response.data,
    items,
  );
  await logOrderUpdated(req, beforeUpdateSnapshot, afterUpdateSnapshot);

  let pushOrderQueue = null;
  let pushOrderTrackingQueue = null;
  try {
    const {
      enqueuePushOrderJob,
      maybeEnqueuePushOrderTrackingJob,
    } = require("../utils/orderPushQueue");

    if (coalesceObjectId(orderFresh?.integration_id)) {
      pushOrderQueue = await enqueuePushOrderJob({
        order: orderFresh,
        companyId: coalesceObjectId(req.user?.company_id),
        createdBy: req.user?._id,
        remarks: "Auto push_order after order update",
      });
    }

    pushOrderTrackingQueue = await maybeEnqueuePushOrderTrackingJob({
      beforeOrder: beforeUpdateSnapshot?.order_fields,
      afterOrder: orderFresh,
      companyId: coalesceObjectId(req.user?.company_id),
      createdBy: req.user?._id,
      remarks: "Auto push_order_tracking after order update",
    });
  } catch (pushErr) {
    console.error(
      "[order_update] website push queue failed:",
      pushErr?.message || pushErr,
    );
    const queueError = {
      queued: false,
      reason: "queue_error",
      error: pushErr?.message || String(pushErr),
    };
    if (!pushOrderQueue) {
      pushOrderQueue = queueError;
    }
    if (!pushOrderTrackingQueue) {
      pushOrderTrackingQueue = queueError;
    }
  }

  return res.status(200).json({
    success: true,
    status: 200,
    data,
    created: postUpdateTransactions.created,
    failed: postUpdateTransactions.failed,
    push_order: pushOrderQueue,
    push_order_tracking: pushOrderTrackingQueue,
    ...(orderLineReplaceSnapshot ?
      { line_replace: orderLineReplaceSnapshot }
    : {}),
  });
  // step 16 end — 200 response
}

async function getOrderByOrderNo(req, res) {
  const param = String(req.params.id || "").trim();
  if (!param) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Record ID is required",
      details: "Please provide id in the URL parameters",
      type: "missing_id",
    });
  }

  const filter = { status: "active", deletedAt: null };
  const popFields = buildPopulateFromQuery(req.query || {}, "order");
  if (
    !popFields.some(
      (p) =>
        (typeof p === "string" ? p : p?.path) === "payment_method_accounts_id",
    )
  ) {
    popFields.push("payment_method_accounts_id");
  }
  const findOneOrder = (extraFilter) => {
    let q = Order.findOne({ ...extraFilter, ...filter });
    for (const spec of popFields) {
      if (typeof spec === "string") {
        q = q.populate(spec);
      } else if (spec && typeof spec === "object" && spec.path) {
        q = q.populate(spec);
      }
    }
    return q;
  };

  let order = await findOneOrder({ order_no: param });
  if (!order && mongoose.Types.ObjectId.isValid(param)) {
    order = await findOneOrder({ _id: param });
  }

  if (!order) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      details: `order with order_no or id "${param}" not found`,
      type: "not_found",
    });
  }

  const items = await OrderItem.find({
    order_id: order._id,
    status: "active",
    deletedAt: null,
  })
    .populate("product_id")
    .sort({ createdAt: 1 })
    .lean();

  const order_items_total = items.reduce((sum, item) => {
    const sub = Number(item.subtotal);
    return sum + (Number.isFinite(sub) ? sub : 0);
  }, 0);

  const data = {
    ...order.toObject({ flattenMaps: true }),
    order_items: items,
    no_of_items: items.length,
    order_items_total,
  };

  if (data.customer_id?.password != null) {
    const { password: _pw, ...customerSafe } = data.customer_id;
    data.customer_id = customerSafe;
  }

  if (data.company_id && typeof data.company_id === "object") {
    normalizePopulatedCompanyForClient(data.company_id);
  }

  const [withTracking] = await attachCourierTrackingToOrders([data]);

  return res.status(200).json({
    success: true,
    status: 200,
    data: withTracking || data,
  });
}

async function invoiceUpdate(req, res) {
  if (req.body && typeof req.body === "object") {
    req.body = normalizeOrderAddressFields(
      normalizeOrderNumericFields(req.body),
    );
  }
  const response = await handleGenericUpdate(req, "order", {
    afterUpdate: async (record, req, existingUser) => {
      console.log("✅ Record updated successfully:", record);
    },
  });
  return res.status(response.status).json(response);
}

/** Inclusive start/end of a local calendar month (`month` = 0–11). */
function calendarMonthDateRange(year, month) {
  const fromDate = new Date(year, month, 1);
  const toDate = new Date(year, month + 1, 0, 23, 59, 59, 999);
  return { fromDate, toDate, year, month: month + 1 };
}

function currentMonthDateRange(refDate = new Date()) {
  const d = refDate instanceof Date ? refDate : new Date(refDate);
  return calendarMonthDateRange(d.getFullYear(), d.getMonth());
}

function lastMonthDateRange(refDate = new Date()) {
  const d = refDate instanceof Date ? refDate : new Date(refDate);
  const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  return calendarMonthDateRange(prev.getFullYear(), prev.getMonth());
}

/** Inclusive rolling window: today plus the previous 29 calendar days (30 days total). */
function last30DaysDateRange(refDate = new Date()) {
  const d = refDate instanceof Date ? refDate : new Date(refDate);
  const toDate = new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    23,
    59,
    59,
    999,
  );
  const fromDate = new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() - 29,
    0,
    0,
    0,
    0,
  );
  return { fromDate, toDate };
}

const ORDER_SALES_SUMMARY_GROUP = [
  {
    $group: {
      _id: null,
      total_amount: { $sum: { $ifNull: ["$total_amount", 0] } },
      order_count: { $sum: 1 },
    },
  },
  {
    $project: {
      _id: 0,
      total_amount: { $round: ["$total_amount", 2] },
      order_count: 1,
    },
  },
];

function salesSummaryFromAggregateRows(rows) {
  const row = rows?.[0];
  return {
    total_amount: row?.total_amount ?? 0,
    order_count: row?.order_count ?? 0,
  };
}

function periodPayload(label, range) {
  return {
    label,
    year: range.year,
    month: range.month,
    from: range.fromDate.toISOString(),
    to: range.toDate.toISOString(),
  };
}

function formatLocalDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function startOfLocalDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/**
 * @param {import("express").Request} req
 * @returns {{ fromDate: Date, toDate: Date, periodLabel: string } | { error: object }}
 */
function resolveOrderSalesDateRange(req) {
  const hasFrom =
    req.query?.from != null && String(req.query.from).trim() !== "";
  const hasTo = req.query?.to != null && String(req.query.to).trim() !== "";

  if (hasFrom || hasTo) {
    const fromDate = hasFrom ? new Date(String(req.query.from).trim()) : null;
    const toDate = hasTo ? new Date(String(req.query.to).trim()) : new Date();
    if (hasFrom && Number.isNaN(fromDate.getTime())) {
      return {
        error: {
          status: 400,
          body: { success: false, status: 400, error: "Invalid from date" },
        },
      };
    }
    if (hasTo && Number.isNaN(toDate.getTime())) {
      return {
        error: {
          status: 400,
          body: { success: false, status: 400, error: "Invalid to date" },
        },
      };
    }
    const rangeStart = startOfLocalDay(hasFrom ? fromDate : toDate);
    const rangeEnd = startOfLocalDay(toDate);
    if (rangeStart > rangeEnd) {
      return {
        error: {
          status: 400,
          body: {
            success: false,
            status: 400,
            error: "Invalid date range",
            message: "`from` must be on or before `to`",
          },
        },
      };
    }
    const spanDays =
      Math.floor((rangeEnd - rangeStart) / (24 * 60 * 60 * 1000)) + 1;
    if (spanDays > SALES_DAYWISE_MAX_RANGE_DAYS) {
      return {
        error: {
          status: 400,
          body: {
            success: false,
            status: 400,
            error: "Date range too large",
            message: `Maximum range is ${SALES_DAYWISE_MAX_RANGE_DAYS} days`,
          },
        },
      };
    }
    return {
      fromDate: hasFrom ? fromDate : rangeStart,
      toDate: hasTo ? toDate : new Date(rangeEnd.getTime() + 86400000 - 1),
      periodLabel: "custom",
    };
  }

  const period = String(req.query?.period || "current_month")
    .trim()
    .toLowerCase();
  if (period === "last_month") {
    const r = lastMonthDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "last_month",
    };
  }
  if (
    period === "last_30_days" ||
    period === "last30days" ||
    period === "30_days"
  ) {
    const r = last30DaysDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "last_30_days",
    };
  }
  const r = currentMonthDateRange();
  return {
    fromDate: r.fromDate,
    toDate: r.toDate,
    periodLabel: "current_month",
  };
}

/** Merge aggregation rows into every local calendar day (zeros for days with no orders). */
function buildDayWiseSalesSeries(fromDate, toDate, aggregatedRows) {
  const byDate = new Map(
    (aggregatedRows || []).map((row) => [
      String(row.date),
      {
        total_amount: Number(row.total_amount) || 0,
        order_count: Number(row.order_count) || 0,
      },
    ]),
  );

  const days = [];
  const cur = startOfLocalDay(fromDate);
  const end = startOfLocalDay(toDate);
  let total_amount = 0;
  let order_count = 0;

  while (cur <= end) {
    const key = formatLocalDateKey(cur);
    const row = byDate.get(key);
    const dayTotal = row?.total_amount ?? 0;
    const dayCount = row?.order_count ?? 0;
    total_amount += dayTotal;
    order_count += dayCount;
    days.push({
      date: key,
      total_amount: Math.round(dayTotal * 100) / 100,
      order_count: dayCount,
      average_order_value:
        dayCount > 0 ? Math.round((dayTotal / dayCount) * 100) / 100 : 0,
    });
    cur.setDate(cur.getDate() + 1);
  }

  return {
    days,
    summary: {
      total_amount: Math.round(total_amount * 100) / 100,
      order_count,
      average_order_value:
        order_count > 0 ?
          Math.round((total_amount / order_count) * 100) / 100
        : 0,
    },
  };
}

/**
 * GET daily sales totals for charts (`total_amount` + `order_count` per calendar day).
 * Query: optional `from` / `to`, or `period=current_month` (default) | `last_month` | `last_30_days`, optional `order_status`.
 * Response `days` includes every day in range (zero-filled) for graph axes.
 */
async function findSalesDayWise(req, res) {
  try {
    const rawCompany = req.user?.company_id;
    const companyId =
      rawCompany && typeof rawCompany === "object" && rawCompany._id ?
        rawCompany._id
      : rawCompany;
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Authentication with company context is required",
      });
    }

    const companyObjectId = coalesceObjectId(companyId);
    if (
      !companyObjectId ||
      !mongoose.Types.ObjectId.isValid(String(companyObjectId))
    ) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Invalid company context",
      });
    }

    const rangeResolved = resolveOrderSalesDateRange(req);
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const cid = new mongoose.Types.ObjectId(String(companyObjectId));
    const match = {
      company_id: cid,
      status: "active",
      deletedAt: null,
      createdAt: { $gte: fromDate, $lte: toDate },
    };

    const rawOrderStatus = req.query?.order_status;
    if (rawOrderStatus != null && String(rawOrderStatus).trim() !== "") {
      match.order_status = String(rawOrderStatus).trim();
    }

    const aggregatedRows = await Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: {
            $dateToString: {
              format: "%Y-%m-%d",
              date: "$createdAt",
              timezone: "Asia/Karachi",
            },
          },
          total_amount: { $sum: { $ifNull: ["$total_amount", 0] } },
          order_count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          date: "$_id",
          total_amount: { $round: ["$total_amount", 2] },
          order_count: 1,
        },
      },
    ]);

    const { days, summary } = buildDayWiseSalesSeries(
      fromDate,
      toDate,
      aggregatedRows,
    );

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: String(cid),
      period: {
        label: periodLabel,
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      summary,
      days,
    });
  } catch (error) {
    console.error("findSalesDayWise:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

/** GET last 30 calendar days of sales, one row per day (alias for `period=last_30_days`). */
async function findSalesLast30Days(req, res) {
  if (req.query?.period == null || String(req.query.period).trim() === "") {
    req.query.period = "last_30_days";
  }
  return findSalesDayWise(req, res);
}

function formatLocalMonthKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function startOfLocalMonth(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function endOfLocalMonth(d) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
}

function monthsBetweenInclusive(fromDate, toDate) {
  const start = startOfLocalMonth(fromDate);
  const end = startOfLocalMonth(toDate);
  return (
    (end.getFullYear() - start.getFullYear()) * 12 +
    (end.getMonth() - start.getMonth()) +
    1
  );
}

function currentYearDateRange(refDate = new Date()) {
  const d = refDate instanceof Date ? refDate : new Date(refDate);
  const year = d.getFullYear();
  return {
    fromDate: new Date(year, 0, 1),
    toDate: new Date(year, 11, 31, 23, 59, 59, 999),
  };
}

function lastYearDateRange(refDate = new Date()) {
  const d = refDate instanceof Date ? refDate : new Date(refDate);
  const year = d.getFullYear() - 1;
  return {
    fromDate: new Date(year, 0, 1),
    toDate: new Date(year, 11, 31, 23, 59, 59, 999),
  };
}

function last12MonthsDateRange(refDate = new Date()) {
  const d = refDate instanceof Date ? refDate : new Date(refDate);
  const toDate = endOfLocalMonth(d);
  const fromDate = startOfLocalMonth(
    new Date(d.getFullYear(), d.getMonth() - 11, 1),
  );
  return { fromDate, toDate };
}

/**
 * @param {import("express").Request} req
 * @returns {{ fromDate: Date, toDate: Date, periodLabel: string } | { error: object }}
 */
function resolveOrderSalesMonthRange(req) {
  const hasFrom =
    req.query?.from != null && String(req.query.from).trim() !== "";
  const hasTo = req.query?.to != null && String(req.query.to).trim() !== "";

  if (hasFrom || hasTo) {
    const fromDate = hasFrom ? new Date(String(req.query.from).trim()) : null;
    const toDate = hasTo ? new Date(String(req.query.to).trim()) : new Date();
    if (hasFrom && Number.isNaN(fromDate.getTime())) {
      return {
        error: {
          status: 400,
          body: { success: false, status: 400, error: "Invalid from date" },
        },
      };
    }
    if (hasTo && Number.isNaN(toDate.getTime())) {
      return {
        error: {
          status: 400,
          body: { success: false, status: 400, error: "Invalid to date" },
        },
      };
    }
    const rangeStart = startOfLocalMonth(hasFrom ? fromDate : toDate);
    const rangeEnd = endOfLocalMonth(toDate);
    if (rangeStart > rangeEnd) {
      return {
        error: {
          status: 400,
          body: {
            success: false,
            status: 400,
            error: "Invalid date range",
            message: "`from` must be on or before `to`",
          },
        },
      };
    }
    const spanMonths = monthsBetweenInclusive(rangeStart, rangeEnd);
    if (spanMonths > SALES_MONTHWISE_MAX_MONTHS) {
      return {
        error: {
          status: 400,
          body: {
            success: false,
            status: 400,
            error: "Date range too large",
            message: `Maximum range is ${SALES_MONTHWISE_MAX_MONTHS} months`,
          },
        },
      };
    }
    return {
      fromDate: hasFrom ? startOfLocalMonth(fromDate) : rangeStart,
      toDate: hasTo ? endOfLocalMonth(toDate) : rangeEnd,
      periodLabel: "custom",
    };
  }

  const period = String(req.query?.period || "current_year")
    .trim()
    .toLowerCase();
  if (
    period === "last_12_months" ||
    period === "last12months" ||
    period === "12_months"
  ) {
    const r = last12MonthsDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "last_12_months",
    };
  }
  if (period === "last_year") {
    const r = lastYearDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "last_year",
    };
  }
  if (period === "current_month") {
    const r = currentMonthDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "current_month",
    };
  }
  if (period === "last_month") {
    const r = lastMonthDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "last_month",
    };
  }
  const r = currentYearDateRange();
  return {
    fromDate: r.fromDate,
    toDate: r.toDate,
    periodLabel: "current_year",
  };
}

/** Merge aggregation rows into every local calendar month (zeros for months with no orders). */
function buildMonthWiseSalesSeries(fromDate, toDate, aggregatedRows) {
  const byMonth = new Map(
    (aggregatedRows || []).map((row) => [
      String(row.month),
      {
        total_amount: Number(row.total_amount) || 0,
        order_count: Number(row.order_count) || 0,
      },
    ]),
  );

  const months = [];
  const cur = startOfLocalMonth(fromDate);
  const end = startOfLocalMonth(toDate);
  let total_amount = 0;
  let order_count = 0;

  while (cur <= end) {
    const key = formatLocalMonthKey(cur);
    const row = byMonth.get(key);
    const monthTotal = row?.total_amount ?? 0;
    const monthCount = row?.order_count ?? 0;
    total_amount += monthTotal;
    order_count += monthCount;
    months.push({
      month: key,
      total_amount: Math.round(monthTotal * 100) / 100,
      order_count: monthCount,
      average_order_value:
        monthCount > 0 ? Math.round((monthTotal / monthCount) * 100) / 100 : 0,
    });
    cur.setMonth(cur.getMonth() + 1);
  }

  return {
    months,
    summary: {
      total_amount: Math.round(total_amount * 100) / 100,
      order_count,
      average_order_value:
        order_count > 0 ?
          Math.round((total_amount / order_count) * 100) / 100
        : 0,
    },
  };
}

/**
 * GET monthly sales totals for charts (`total_amount` + `order_count` per calendar month).
 * Query: optional `from` / `to`, or `period=current_year` (default) | `last_year` | `last_12_months` | `current_month` | `last_month`, optional `order_status`.
 * Response `months` includes every month in range (zero-filled) for graph axes.
 */
async function findSalesMonthWise(req, res) {
  try {
    const rawCompany = req.user?.company_id;
    const companyId =
      rawCompany && typeof rawCompany === "object" && rawCompany._id ?
        rawCompany._id
      : rawCompany;
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Authentication with company context is required",
      });
    }

    const companyObjectId = coalesceObjectId(companyId);
    if (
      !companyObjectId ||
      !mongoose.Types.ObjectId.isValid(String(companyObjectId))
    ) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Invalid company context",
      });
    }

    const rangeResolved = resolveOrderSalesMonthRange(req);
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const cid = new mongoose.Types.ObjectId(String(companyObjectId));
    const match = {
      company_id: cid,
      status: "active",
      deletedAt: null,
      createdAt: { $gte: fromDate, $lte: toDate },
    };

    const rawOrderStatus = req.query?.order_status;
    if (rawOrderStatus != null && String(rawOrderStatus).trim() !== "") {
      match.order_status = String(rawOrderStatus).trim();
    }

    const aggregatedRows = await Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: {
            $dateToString: { format: "%Y-%m", date: "$createdAt" },
          },
          total_amount: { $sum: { $ifNull: ["$total_amount", 0] } },
          order_count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          month: "$_id",
          total_amount: { $round: ["$total_amount", 2] },
          order_count: 1,
        },
      },
    ]);

    const { months, summary } = buildMonthWiseSalesSeries(
      fromDate,
      toDate,
      aggregatedRows,
    );

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: String(cid),
      period: {
        label: periodLabel,
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      summary,
      months,
    });
  } catch (error) {
    console.error("findSalesMonthWise:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

const TOP_SELLING_DEFAULT_LIMIT = 10;
const TOP_SELLING_MAX_LIMIT = 50;
const TOP_SELLING_DEFAULT_RANGE_DAYS = 90;

function resolveTopSellingDateRange(req) {
  const hasFrom =
    req.query?.from != null && String(req.query.from).trim() !== "";
  const hasTo = req.query?.to != null && String(req.query.to).trim() !== "";

  if (hasFrom || hasTo) {
    const fromDate = hasFrom ? new Date(String(req.query.from).trim()) : null;
    const toDate = hasTo ? new Date(String(req.query.to).trim()) : new Date();
    if (hasFrom && Number.isNaN(fromDate.getTime())) {
      return {
        error: {
          status: 400,
          body: { success: false, status: 400, error: "Invalid from date" },
        },
      };
    }
    if (hasTo && Number.isNaN(toDate.getTime())) {
      return {
        error: {
          status: 400,
          body: { success: false, status: 400, error: "Invalid to date" },
        },
      };
    }
    if (hasFrom && hasTo && fromDate > toDate) {
      return {
        error: {
          status: 400,
          body: {
            success: false,
            status: 400,
            error: "Invalid date range",
            message: "`from` must be on or before `to`",
          },
        },
      };
    }
    if (!hasFrom) {
      const start = new Date(toDate);
      start.setDate(start.getDate() - TOP_SELLING_DEFAULT_RANGE_DAYS);
      return {
        fromDate: start,
        toDate,
        periodLabel: "custom",
      };
    }
    return {
      fromDate,
      toDate: hasTo ? toDate : new Date(),
      periodLabel: "custom",
    };
  }

  const period = String(req.query?.period || "")
    .trim()
    .toLowerCase();
  if (
    period === "last_30_days" ||
    period === "last30days" ||
    period === "30_days"
  ) {
    const r = last30DaysDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "last_30_days",
    };
  }
  if (period === "last_month") {
    const r = lastMonthDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "last_month",
    };
  }
  if (period === "current_month") {
    const r = currentMonthDateRange();
    return {
      fromDate: r.fromDate,
      toDate: r.toDate,
      periodLabel: "current_month",
    };
  }

  const toDate = new Date();
  const fromDate = new Date(toDate);
  fromDate.setDate(fromDate.getDate() - TOP_SELLING_DEFAULT_RANGE_DAYS);
  return { fromDate, toDate, periodLabel: "last_90_days" };
}

/**
 * GET top-selling products for the authenticated company (from `order_item` lines).
 * Query: `limit` (default 10, max 50), `skip`, `sort_by=qty|revenue|profit` (default qty),
 * optional `from` / `to`, or `period=last_30_days|current_month|last_month`.
 */
async function findTopSellingProducts(req, res) {
  try {
    const rawCompany = req.user?.company_id;
    const companyId =
      rawCompany && typeof rawCompany === "object" && rawCompany._id ?
        rawCompany._id
      : rawCompany;
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Authentication with company context is required",
      });
    }

    const companyObjectId = coalesceObjectId(companyId);
    if (
      !companyObjectId ||
      !mongoose.Types.ObjectId.isValid(String(companyObjectId))
    ) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Invalid company context",
      });
    }

    const rangeResolved = resolveTopSellingDateRange(req);
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const cid = new mongoose.Types.ObjectId(String(companyObjectId));
    const skip = Math.max(0, parseInt(req.query?.skip, 10) || 0);
    const limitRaw = parseInt(req.query?.limit, 10);
    const limit =
      limitRaw > 0 ?
        Math.min(limitRaw, TOP_SELLING_MAX_LIMIT)
      : TOP_SELLING_DEFAULT_LIMIT;

    const sortBy = String(req.query?.sort_by || "qty")
      .trim()
      .toLowerCase();
    const sortField =
      sortBy === "revenue" ? "total_revenue"
      : sortBy === "profit" ? "total_profit"
      : "total_qty";

    const match = {
      company_id: cid,
      status: "active",
      deletedAt: null,
      createdAt: { $gte: fromDate, $lte: toDate },
    };

    const [countRows, rows] = await Promise.all([
      OrderItem.aggregate([
        { $match: match },
        { $group: { _id: "$product_id" } },
        { $count: "total" },
      ]),
      OrderItem.aggregate([
        { $match: match },
        {
          $group: {
            _id: "$product_id",
            product_name: { $first: "$name" },
            total_qty: { $sum: { $ifNull: ["$qty", 0] } },
            total_revenue: { $sum: { $ifNull: ["$subtotal", 0] } },
            total_profit: { $sum: { $ifNull: ["$profit", 0] } },
            line_count: { $sum: 1 },
          },
        },
        { $sort: { [sortField]: -1, product_name: 1 } },
        { $skip: skip },
        { $limit: limit },
        {
          $lookup: {
            from: "products",
            let: { lkId: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: { $eq: ["$_id", "$$lkId"] },
                  company_id: cid,
                  status: "active",
                  deletedAt: null,
                },
              },
              {
                $project: {
                  product_name: 1,
                  product_code: 1,
                  sku: 1,
                  barcode: 1,
                  product_image: 1,
                  product_price: 1,
                },
              },
            ],
            as: "product",
          },
        },
        {
          $project: {
            _id: 0,
            product_id: "$_id",
            product_name: {
              $ifNull: [
                { $arrayElemAt: ["$product.product_name", 0] },
                "$product_name",
              ],
            },
            product_code: { $arrayElemAt: ["$product.product_code", 0] },
            sku: { $arrayElemAt: ["$product.sku", 0] },
            barcode: { $arrayElemAt: ["$product.barcode", 0] },
            product_image: { $arrayElemAt: ["$product.product_image", 0] },
            product_price: { $arrayElemAt: ["$product.product_price", 0] },
            total_qty: 1,
            total_revenue: { $round: ["$total_revenue", 2] },
            total_profit: { $round: ["$total_profit", 2] },
            line_count: 1,
          },
        },
      ]),
    ]);

    const total = countRows[0]?.total ?? 0;

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: String(cid),
      period: {
        label: periodLabel,
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      sort_by:
        sortField === "total_revenue" ? "revenue"
        : sortField === "total_profit" ? "profit"
        : "qty",
      total,
      skip,
      limit,
      count: rows.length,
      data: rows,
    });
  } catch (error) {
    console.error("findTopSellingProducts:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

function formatHourLabel(hour) {
  const h = Number(hour);
  if (!Number.isFinite(h) || h < 0 || h > 23) {
    return String(hour);
  }
  const period = h < 12 ? "AM" : "PM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h).padStart(2, "0")}:00 · ${h12} ${period}`;
}

/** Merge hourly aggregation into 24 buckets (zero-filled) and compute peak hour. */
function buildPeakSalesHoursSeries(aggregatedRows, peakBy = "total_amount") {
  const byHour = new Map(
    (aggregatedRows || []).map((row) => [
      Number(row.hour),
      {
        total_amount: Number(row.total_amount) || 0,
        order_count: Number(row.order_count) || 0,
      },
    ]),
  );

  const hours = [];
  let peakHour = 0;
  let peakValue = -1;
  let total_amount = 0;
  let order_count = 0;

  for (let h = 0; h < 24; h++) {
    const row = byHour.get(h);
    const hourTotal = row?.total_amount ?? 0;
    const hourCount = row?.order_count ?? 0;
    total_amount += hourTotal;
    order_count += hourCount;
    const metric = peakBy === "order_count" ? hourCount : hourTotal;
    if (metric > peakValue) {
      peakValue = metric;
      peakHour = h;
    }
    hours.push({
      hour: h,
      hour_label: formatHourLabel(h),
      total_amount: Math.round(hourTotal * 100) / 100,
      order_count: hourCount,
    });
  }

  const peakRow = hours[peakHour];
  return {
    hours,
    summary: {
      total_amount: Math.round(total_amount * 100) / 100,
      order_count,
      peak_hour: peakHour,
      peak_hour_label: peakRow?.hour_label ?? formatHourLabel(peakHour),
      peak_total_amount: peakRow?.total_amount ?? 0,
      peak_order_count: peakRow?.order_count ?? 0,
      peak_by: peakBy === "order_count" ? "order_count" : "total_amount",
    },
  };
}

function resolveSalesTimezone(req) {
  const raw =
    req.query?.timezone ?? process.env.SALES_TIMEZONE ?? "Asia/Karachi";
  return String(raw || "UTC").trim() || "UTC";
}

/**
 * GET peak sales hours for charts — orders grouped by hour of day (0–23).
 * Query: `period`, `from` / `to`, optional `order_status`, `timezone` (default Asia/Karachi),
 * `peak_by=total_amount|order_count` (which metric picks the peak hour).
 */
async function findPeakSalesHours(req, res) {
  try {
    const rawCompany = req.user?.company_id;
    const companyId =
      rawCompany && typeof rawCompany === "object" && rawCompany._id ?
        rawCompany._id
      : rawCompany;
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Authentication with company context is required",
      });
    }

    const companyObjectId = coalesceObjectId(companyId);
    if (
      !companyObjectId ||
      !mongoose.Types.ObjectId.isValid(String(companyObjectId))
    ) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Invalid company context",
      });
    }

    const rangeResolved = resolveTopSellingDateRange(req);
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const timezone = resolveSalesTimezone(req);
    const peakBy = String(req.query?.peak_by || "total_amount")
      .trim()
      .toLowerCase();
    const peakMetric =
      peakBy === "order_count" ? "order_count" : "total_amount";

    const cid = new mongoose.Types.ObjectId(String(companyObjectId));
    const match = {
      company_id: cid,
      status: "active",
      deletedAt: null,
      createdAt: { $gte: fromDate, $lte: toDate },
    };

    const rawOrderStatus = req.query?.order_status;
    if (rawOrderStatus != null && String(rawOrderStatus).trim() !== "") {
      match.order_status = String(rawOrderStatus).trim();
    }

    let aggregatedRows;
    try {
      aggregatedRows = await Order.aggregate([
        { $match: match },
        {
          $group: {
            _id: {
              $hour: { date: "$createdAt", timezone },
            },
            total_amount: { $sum: { $ifNull: ["$total_amount", 0] } },
            order_count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
        {
          $project: {
            _id: 0,
            hour: "$_id",
            total_amount: { $round: ["$total_amount", 2] },
            order_count: 1,
          },
        },
      ]);
    } catch (aggErr) {
      const msg = String(aggErr?.message || aggErr);
      if (msg.includes("timezone") || msg.includes("TimeZone")) {
        return res.status(400).json({
          success: false,
          status: 400,
          error: "Invalid timezone",
          message: `Use a valid IANA timezone (e.g. Asia/Karachi). Received: ${timezone}`,
        });
      }
      throw aggErr;
    }

    const { hours, summary } = buildPeakSalesHoursSeries(
      aggregatedRows,
      peakMetric,
    );

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: String(cid),
      timezone,
      period: {
        label: periodLabel,
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      peak_by: peakMetric,
      summary,
      hours,
    });
  } catch (error) {
    console.error("findPeakSalesHours:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

function resolveOrderReportCompany(req) {
  const rawCompany = req.user?.company_id;
  const companyId =
    rawCompany && typeof rawCompany === "object" && rawCompany._id ?
      rawCompany._id
    : rawCompany;
  if (!companyId) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          success: false,
          status: 400,
          error: "company_id is required",
          message: "Authentication with company context is required",
        },
      },
    };
  }

  const companyObjectId = coalesceObjectId(companyId);
  if (
    !companyObjectId ||
    !mongoose.Types.ObjectId.isValid(String(companyObjectId))
  ) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          success: false,
          status: 400,
          error: "company_id is required",
          message: "Invalid company context",
        },
      },
    };
  }

  return {
    ok: true,
    cid: new mongoose.Types.ObjectId(String(companyObjectId)),
    companyId: String(companyObjectId),
  };
}

function applyOrderStatusToMatch(match, req) {
  const rawOrderStatus = req.query?.order_status;
  if (rawOrderStatus != null && String(rawOrderStatus).trim() !== "") {
    match.order_status = String(rawOrderStatus).trim();
  }
  return match;
}

/**
 * GET sales grouped by product category (from order line items).
 * Query: `period`, `from` / `to`, optional `order_status`, `limit` (default 100, max 500).
 */
async function findSalesByCategory(req, res) {
  try {
    const companyResolved = resolveOrderReportCompany(req);
    if (!companyResolved.ok) {
      return res
        .status(companyResolved.response.status)
        .json(companyResolved.response.body);
    }

    const rangeResolved = resolveTopSellingDateRange(req);
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const { cid, companyId } = companyResolved;
    const limitRaw = parseInt(req.query?.limit, 10);
    const limit = limitRaw > 0 ? Math.min(limitRaw, 500) : 100;

    const itemMatch = {
      company_id: cid,
      status: "active",
      deletedAt: null,
      createdAt: { $gte: fromDate, $lte: toDate },
    };

    const rows = await OrderItem.aggregate([
      { $match: itemMatch },
      {
        $lookup: {
          from: "products",
          let: { lkId: "$product_id" },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$_id", "$$lkId"] },
                company_id: cid,
                status: "active",
                deletedAt: null,
              },
            },
            { $project: { category_id: 1 } },
          ],
          as: "product",
        },
      },
      { $unwind: { path: "$product", preserveNullAndEmptyArrays: true } },
      {
        $unwind: {
          path: "$product.category_id",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $group: {
          _id: "$product.category_id",
          total_revenue: { $sum: { $ifNull: ["$subtotal", 0] } },
          total_qty: { $sum: { $ifNull: ["$qty", 0] } },
          line_count: { $sum: 1 },
        },
      },
      {
        $lookup: {
          from: "categories",
          let: { lkId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$_id", "$$lkId"] },
                company_id: cid,
                deletedAt: null,
              },
            },
            { $project: { name: 1, slug: 1 } },
          ],
          as: "category",
        },
      },
      {
        $project: {
          _id: 0,
          category_id: "$_id",
          category_name: {
            $ifNull: [{ $arrayElemAt: ["$category.name", 0] }, "Uncategorized"],
          },
          category_slug: { $arrayElemAt: ["$category.slug", 0] },
          total_revenue: { $round: ["$total_revenue", 2] },
          total_qty: 1,
          line_count: 1,
        },
      },
      { $sort: { total_revenue: -1 } },
      { $limit: limit },
    ]);

    const summary = rows.reduce(
      (acc, row) => {
        acc.total_revenue += Number(row.total_revenue) || 0;
        acc.total_qty += Number(row.total_qty) || 0;
        acc.line_count += Number(row.line_count) || 0;
        return acc;
      },
      {
        total_revenue: 0,
        total_qty: 0,
        line_count: 0,
        category_count: rows.length,
      },
    );
    summary.total_revenue = Math.round(summary.total_revenue * 100) / 100;

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: companyId,
      period: {
        label: periodLabel,
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      summary,
      data: rows,
    });
  } catch (error) {
    console.error("findSalesByCategory:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

/**
 * GET average order value (AOV) for the selected period.
 * Query: `period`, `from` / `to`, optional `order_status`.
 */
async function findAverageOrderValue(req, res) {
  try {
    const companyResolved = resolveOrderReportCompany(req);
    if (!companyResolved.ok) {
      return res
        .status(companyResolved.response.status)
        .json(companyResolved.response.body);
    }

    const rangeResolved = resolveTopSellingDateRange(req);
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const { cid, companyId } = companyResolved;
    const match = applyOrderStatusToMatch(
      {
        company_id: cid,
        status: "active",
        deletedAt: null,
        createdAt: { $gte: fromDate, $lte: toDate },
      },
      req,
    );

    const rows = await Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          total_amount: { $sum: { $ifNull: ["$total_amount", 0] } },
          order_count: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          total_amount: { $round: ["$total_amount", 2] },
          order_count: 1,
          average_order_value: {
            $round: [
              {
                $cond: [
                  { $gt: ["$order_count", 0] },
                  { $divide: ["$total_amount", "$order_count"] },
                  0,
                ],
              },
              2,
            ],
          },
        },
      },
    ]);

    const summary = rows[0] || {
      total_amount: 0,
      order_count: 0,
      average_order_value: 0,
    };

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: companyId,
      period: {
        label: periodLabel,
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      data: summary,
    });
  } catch (error) {
    console.error("findAverageOrderValue:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

/**
 * GET daily order counts for charts (defaults to last 30 days).
 * Query: `period`, `from` / `to`, optional `order_status`.
 */
async function findDailyOrders(req, res) {
  try {
    const companyResolved = resolveOrderReportCompany(req);
    if (!companyResolved.ok) {
      return res
        .status(companyResolved.response.status)
        .json(companyResolved.response.body);
    }

    const hasPeriod =
      req.query?.period != null && String(req.query.period).trim() !== "";
    const hasFrom =
      req.query?.from != null && String(req.query.from).trim() !== "";
    const hasTo = req.query?.to != null && String(req.query.to).trim() !== "";
    if (!hasPeriod && !hasFrom && !hasTo) {
      req.query.period = "last_30_days";
    }

    const rangeResolved = resolveTopSellingDateRange(req);
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const { cid, companyId } = companyResolved;
    const match = applyOrderStatusToMatch(
      {
        company_id: cid,
        status: "active",
        deletedAt: null,
        createdAt: { $gte: fromDate, $lte: toDate },
      },
      req,
    );

    const aggregatedRows = await Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: {
            $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
          },
          total_amount: { $sum: { $ifNull: ["$total_amount", 0] } },
          order_count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          date: "$_id",
          total_amount: { $round: ["$total_amount", 2] },
          order_count: 1,
        },
      },
    ]);

    const { days, summary } = buildDayWiseSalesSeries(
      fromDate,
      toDate,
      aggregatedRows,
    );

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: companyId,
      period: {
        label: periodLabel,
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      summary,
      days,
    });
  } catch (error) {
    console.error("findDailyOrders:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

/**
 * GET accounts receivable summary for a period (GL on default A/R account).
 * Query: `period`, `from` / `to` (default period: current_month).
 */
async function findAccountsReceivableSummary(req, res) {
  try {
    const companyResolved = resolveOrderReportCompany(req);
    if (!companyResolved.ok) {
      return res
        .status(companyResolved.response.status)
        .json(companyResolved.response.body);
    }

    const arResolved = await requireArAccount(companyResolved);
    if (!arResolved.ok) {
      return res
        .status(arResolved.response.status)
        .json(arResolved.response.body);
    }

    const hasPeriod =
      req.query?.period != null && String(req.query.period).trim() !== "";
    const hasFrom =
      req.query?.from != null && String(req.query.from).trim() !== "";
    const hasTo = req.query?.to != null && String(req.query.to).trim() !== "";
    if (!hasPeriod && !hasFrom && !hasTo) {
      req.query.period = "current_month";
    }

    const rangeResolved = resolveReportPeriodRange(req.query, {
      defaultPeriod: "current_month",
    });
    if (rangeResolved.error) {
      return res
        .status(rangeResolved.error.status)
        .json(rangeResolved.error.body);
    }

    const { fromDate, toDate, periodLabel } = rangeResolved;
    const { cid, companyId } = companyResolved;
    const { arAccountId } = arResolved;

    const [opening, closing, movement] = await Promise.all([
      aggregateArGlBalance(cid, arAccountId, fromDate),
      aggregateArGlBalance(cid, arAccountId),
      aggregateArPeriodMovement(cid, arAccountId, fromDate, toDate),
    ]);

    const computedClosing = roundMoney2(
      opening.balance + movement.new_charges - movement.collections,
    );

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: companyId,
      account_receivable_account_id: String(arAccountId),
      period: reportPeriodResponse(periodLabel, fromDate, toDate),
      summary: {
        opening_balance: opening.balance,
        new_charges: movement.new_charges,
        collections: movement.collections,
        net_change: movement.net_change,
        closing_balance: closing.balance,
        computed_closing_balance: computedClosing,
        transaction_count: movement.transaction_count,
      },
    });
  } catch (error) {
    console.error("findAccountsReceivableSummary:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

/**
 * GET total sales (`SUM(order.total_amount)`) for the authenticated company:
 * **current calendar month** and **previous calendar month** (server local time).
 * Same tenant + status filters as `findSales`; optional `?order_status=`.
 */
async function findTotalSalesByOrder(req, res) {
  try {
    const rawCompany = req.user?.company_id;
    const companyId =
      rawCompany && typeof rawCompany === "object" && rawCompany._id ?
        rawCompany._id
      : rawCompany;
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Authentication with company context is required",
      });
    }

    const companyObjectId = coalesceObjectId(companyId);
    if (
      !companyObjectId ||
      !mongoose.Types.ObjectId.isValid(String(companyObjectId))
    ) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        message: "Invalid company context",
      });
    }

    const currentRange = currentMonthDateRange();
    const lastRange = lastMonthDateRange();
    const cid = new mongoose.Types.ObjectId(String(companyObjectId));
    const baseMatch = {
      company_id: cid,
      status: "active",
      deletedAt: null,
    };

    const rawOrderStatus = req.query?.order_status;
    if (rawOrderStatus != null && String(rawOrderStatus).trim() !== "") {
      baseMatch.order_status = String(rawOrderStatus).trim();
    }

    const [facetResult] = await Order.aggregate([
      { $match: baseMatch },
      {
        $facet: {
          current_month: [
            {
              $match: {
                createdAt: {
                  $gte: currentRange.fromDate,
                  $lte: currentRange.toDate,
                },
              },
            },
            ...ORDER_SALES_SUMMARY_GROUP,
          ],
          last_month: [
            {
              $match: {
                createdAt: {
                  $gte: lastRange.fromDate,
                  $lte: lastRange.toDate,
                },
              },
            },
            ...ORDER_SALES_SUMMARY_GROUP,
          ],
        },
      },
    ]);

    const currentSummary = salesSummaryFromAggregateRows(
      facetResult?.current_month,
    );
    const lastSummary = salesSummaryFromAggregateRows(facetResult?.last_month);

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: String(cid),
      current_month: {
        ...currentSummary,
        period: periodPayload("current_month", currentRange),
      },
      last_month: {
        ...lastSummary,
        period: periodPayload("last_month", lastRange),
      },
    });
  } catch (error) {
    console.error("findTotalSalesByOrder:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Internal server error",
    });
  }
}

/**
 * DELETE /api/order/order_delete/:id — soft-delete order and reverse GL / outbound inventory.
 *
 * **Session:** Tries `withTransaction` first; on standalone mongod retries without a session.
 *
 * | Step | Collection              | Op                 | Notes |
 * |------|-------------------------|--------------------|-------|
 * |    0 | order, order_item, inventory_movements | read | Pre-txn validation + outbound snapshot |
 * |    1 | order                   | update (soft)      | `status: inactive`, `deletedAt` |
 * |    2 | transaction             | update (soft)      | By header `transaction_number` |
 * |    3 | inventory_movements     | read (pre-txn)     | Outbound snapshot only — rows stay active; reversal `in` inserted in step 5 |
 * |    4 | order_item              | update (soft)      | All active lines for this order |
 * |    5 | warehouse_inventory, inventory_movements, logs | update / insert | Restore qty + `in` reversal per prior `out` |
 * |    6 | logs                    | insert             | `createApplicationLog` — success |
 * |    7 | logs                    | insert             | `logRollbackFailure` — failure |
 */
async function writeOrderActivityNote(req, { orderId, companyId, note }) {
  const text = String(note || "").trim();
  if (!orderId || !companyId || !text) return;
  const actorUserId = coalesceObjectId(req.user?._id);
  const noteDoc = {
    order_id: orderId,
    type: "activity",
    note: text,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  };
  if (actorUserId) {
    noteDoc.created_by = actorUserId;
    noteDoc.updated_by = actorUserId;
  }
  try {
    await OrderNotes.create(noteDoc);
  } catch (err) {
    console.error("order activity note failed:", err?.message || err);
  }
}

function orderActivityActor(req) {
  return String(req.user?.name || req.user?.email || "Admin").trim() || "Admin";
}

async function order_delete(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid id",
      details: "id must be a valid order ObjectId",
      type: "invalid_id",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      details: "Authenticated user must have company_id to delete an order",
      type: "validation",
    });
  }

  // step 0 — pre-txn read
  const existingOrder = await Order.findOne({
    _id: orderId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  }).lean();

  if (!existingOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      details: `order with id "${orderId}" not found or already deleted`,
      type: "not_found",
    });
  }

  const transactionNumber = String(
    existingOrder.transaction_number ?? "",
  ).trim();

  const existingOrderItems = await OrderItem.find({
    order_id: orderId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  })
    .sort({ createdAt: 1 })
    .lean();

  const oldOutMovementsPreTxn = await InventoryMovements.find({
    reference_type: "order",
    reference_id: orderId,
    movement_type: "out",
    status: "active",
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  })
    .select("product_id warehouse_id quantity")
    .lean();

  let clientSession = null;
  let txnError = null;
  /** @type {string|null} */
  let orderDeleteExecutionMode = null;
  let softDeletedOrder = null;
  const productStockUpdates = [];
  const deletedAt = new Date();
  const userId = req.user?._id;
  const deleteSnapshot = {
    gl_rows_soft_deleted: 0,
    items_soft_deleted: 0,
    reversal_movements_inserted: 0,
  };

  /** @param {import("mongoose").ClientSession | null} mongoSession */
  const runOrderDeleteBody = async (mongoSession) => {
    const orderSoftDeleteFilter = {
      _id: orderId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    };
    const orderSoftDeleteSet = {
      deletedAt,
      status: "inactive",
    };
    if (userId) {
      orderSoftDeleteSet.updated_by = userId;
    }

    // step 1 — soft-delete order header
    softDeletedOrder = await Order.findOneAndUpdate(
      orderSoftDeleteFilter,
      { $set: orderSoftDeleteSet },
      { new: true, ...orderSessionOpts(mongoSession) },
    ).lean();
    if (!softDeletedOrder) {
      throw new Error("Order not found or already deleted");
    }

    // step 2 — soft-delete GL rows
    const glSoftDelete = await softDeleteActiveGlByTransactionNumber({
      transactionNumber,
      mongoSession,
      userId,
    });
    deleteSnapshot.gl_rows_soft_deleted = glSoftDelete.modifiedCount || 0;
    if (deleteSnapshot.gl_rows_soft_deleted > 0) {
      console.log(
        "✅ Transaction rows soft-deleted:",
        deleteSnapshot.gl_rows_soft_deleted,
      );
    }

    // step 3 — pre-txn outbound snapshot for warehouse lookup (movements are never soft-deleted)
    const oldOutMovements = oldOutMovementsPreTxn;

    // step 4 — soft-delete order_item rows
    const itemSoftDeleteSet = {
      deletedAt,
      status: "inactive",
    };
    if (userId) {
      itemSoftDeleteSet.updated_by = userId;
    }
    const itemSoftDelete = await OrderItem.updateMany(
      {
        order_id: orderId,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      },
      { $set: itemSoftDeleteSet },
      orderSessionOpts(mongoSession),
    );
    deleteSnapshot.items_soft_deleted = itemSoftDelete.modifiedCount || 0;
    if (deleteSnapshot.items_soft_deleted > 0) {
      console.log(
        "✅ Order line items soft-deleted:",
        deleteSnapshot.items_soft_deleted,
      );
    }

    // step 5 — restore warehouse_inventory + insert reversal `in` movements
    const restoreResult = await applyOrderDeleteInventoryRestore({
      oldOutMovements,
      existingOrderItems,
      orderId,
      orderNo: existingOrder.order_no,
      companyId,
      companyIdOid: companyId,
      req,
      mongoSession,
      logUrl: req.originalUrl || req.path || "/api/order/order_delete",
    });
    productStockUpdates.push(...restoreResult.productStockUpdates);
    deleteSnapshot.reversal_movements_inserted =
      restoreResult.reversalMovementsInserted;
  };

  // txn start — MongoDB transaction wrapper (or standalone retry)
  try {
    clientSession = await mongoose.startSession();
    await clientSession.withTransaction(async () => {
      await runOrderDeleteBody(clientSession);
    });
    orderDeleteExecutionMode = "mongodb_transaction_committed";
  } catch (e) {
    if (isMongoTransactionUnsupportedError(e)) {
      if (clientSession) {
        try {
          clientSession.endSession();
        } catch (_) {
          /* ignore */
        }
        clientSession = null;
      }
      console.warn(
        "[order_delete] MongoDB transactions unavailable (e.g. standalone mongod); continuing without transaction",
      );
      try {
        softDeletedOrder = null;
        productStockUpdates.length = 0;
        deleteSnapshot.gl_rows_soft_deleted = 0;
        deleteSnapshot.items_soft_deleted = 0;
        deleteSnapshot.reversal_movements_inserted = 0;
        orderDeleteExecutionMode = "standalone_no_transaction_retry";
        await runOrderDeleteBody(null);
      } catch (e2) {
        txnError = e2;
        console.error(
          "[order_delete] non-session retry failed:\n",
          serializeErrorForLog(e2),
        );
      }
    } else {
      txnError = e;
      orderDeleteExecutionMode = "mongodb_transaction_aborted";
      console.error(
        "[order_delete] withTransaction failed:\n",
        serializeErrorForLog(e),
      );
    }
  } finally {
    if (clientSession) {
      try {
        clientSession.endSession();
      } catch (_) {
        /* ignore */
      }
    }
  }
  // txn end

  // step 7 — failure path
  if (txnError) {
    await logRollbackFailure(req, txnError, {
      action: "ORDER DELETE ROLLBACK",
      tags: ["api", "order", "rollback", "delete"],
      fallbackUrl: `/api/order/order_delete/${orderId}`,
      context: {
        execution_mode: orderDeleteExecutionMode,
        rollback_note:
          (
            orderDeleteExecutionMode === "mongodb_transaction_aborted" ||
            orderDeleteExecutionMode === "mongodb_transaction"
          ) ?
            "MongoDB multi-document transaction aborted; no partial commit from this attempt."
          : "Standalone / no transaction: partial writes may exist if a step failed mid-flow.",
        order_id: orderId,
        order_no: existingOrder.order_no ?? null,
        transaction_number: transactionNumber,
        line_count: existingOrderItems.length,
        delete_snapshot: deleteSnapshot,
        api_client_error:
          extractClientErrorPayload(txnError) ??
          txnError.clientErrorPayload ??
          null,
        error_message: String(txnError.message || ""),
      },
    });
    const clientPayload = extractClientErrorPayload(txnError);
    if (clientPayload) {
      return res.status(Number(clientPayload.status) || 400).json({
        success: false,
        message: "Order delete rolled back",
        ...clientPayload,
        execution_mode: orderDeleteExecutionMode,
      });
    }
    const msg = String(txnError.message || "");
    const is400 =
      msg.includes("Insufficient warehouse inventory") ||
      msg.includes("Warehouse inventory restore failed") ||
      msg.includes("Validation failed") ||
      msg.includes("company_id is required") ||
      msg.includes("Order not found");
    return res.status(is400 ? 400 : 500).json({
      success: false,
      status: is400 ? 400 : 500,
      error: "Order delete rolled back",
      details: txnError.message,
      execution_mode: orderDeleteExecutionMode,
    });
  }

  // step 6 — success audit log
  await createApplicationLog(
    req,
    {
      action: "Order deleted",
      url: req.originalUrl || req.path || "/api/order/order_delete",
      tags: ["order", "delete", "soft_delete", "inventory"],
      description: {
        order_id: orderId,
        order_no: softDeletedOrder?.order_no ?? existingOrder.order_no ?? null,
        transaction_number: transactionNumber,
        line_count: existingOrderItems.length,
        execution_mode: orderDeleteExecutionMode,
        delete_snapshot: deleteSnapshot,
        warehouse_inventory_updates: productStockUpdates.length,
        message: `Order ${softDeletedOrder?.order_no || orderId} soft-deleted; inventory and GL reversed.`,
      },
      reference_id: orderId,
      reference_type: "order",
      company_id: companyId,
    },
    { silent: true },
  );

  await writeOrderActivityNote(req, {
    orderId,
    companyId,
    note: `Order deleted by ${orderActivityActor(req)}`,
  });

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Order deleted successfully",
    data: {
      ...softDeletedOrder,
      order_items: existingOrderItems,
      transaction_number: transactionNumber,
    },
    product_stock_updates: productStockUpdates,
    delete_snapshot: deleteSnapshot,
    execution_mode: orderDeleteExecutionMode,
  });
}

/**
 * Undo `order_delete`: reactivate the order, its lines, and GL rows, then
 * deduct the stock that delete put back.
 */
async function order_restore(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid id",
      details: "id must be a valid order ObjectId",
      type: "invalid_id",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      details: "Authenticated user must have company_id to restore an order",
      type: "validation",
    });
  }

  const existingOrder = await Order.findOne({
    _id: orderId,
    company_id: companyId,
    deletedAt: { $exists: true, $ne: null },
  }).lean();

  if (!existingOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      details: `deleted order with id "${orderId}" not found`,
      type: "not_found",
    });
  }

  const orderNo = String(existingOrder.order_no ?? "").trim();
  if (orderNo) {
    const orderNoTaken = await Order.findOne({
      company_id: companyId,
      order_no: orderNo,
      deletedAt: null,
      _id: { $ne: existingOrder._id },
    })
      .select("_id order_no")
      .lean();
    if (orderNoTaken) {
      return res.status(409).json({
        success: false,
        status: 409,
        error: "Order number already in use",
        message: `Cannot restore ${orderNo}: an active order already uses this number`,
        details: `Cannot restore ${orderNo}: an active order already uses this number`,
        type: "conflict",
      });
    }
  }

  const description = String(existingOrder.description ?? "").trim();
  if (description) {
    const descriptionTaken = await Order.findOne({
      company_id: companyId,
      description,
      deletedAt: null,
      _id: { $ne: existingOrder._id },
    })
      .select("_id order_no")
      .lean();
    if (descriptionTaken) {
      return res.status(409).json({
        success: false,
        status: 409,
        error: "Order already exists",
        message: `Cannot restore ${orderNo || orderId}: an active order already uses the same store reference`,
        details: `Cannot restore ${orderNo || orderId}: an active order already uses the same store reference`,
        type: "conflict",
      });
    }
  }

  const integrationOrderId = String(
    existingOrder.integration_order_id ?? "",
  ).trim();
  const integrationId = coalesceObjectId(existingOrder.integration_id);
  if (integrationId && integrationOrderId) {
    const integrationTaken = await Order.findOne({
      company_id: companyId,
      integration_id: integrationId,
      integration_order_id: integrationOrderId,
      deletedAt: null,
      _id: { $ne: existingOrder._id },
    })
      .select("_id order_no")
      .lean();
    if (integrationTaken) {
      return res.status(409).json({
        success: false,
        status: 409,
        error: "Order already exists",
        message: `Cannot restore ${orderNo || orderId}: an active order already uses this store order id`,
        details: `Cannot restore ${orderNo || orderId}: an active order already uses this store order id`,
        type: "conflict",
      });
    }
  }

  const transactionNumber = String(
    existingOrder.transaction_number ?? "",
  ).trim();
  const deletedAt = existingOrder.deletedAt;
  const reversalMovementsPreTxn = await InventoryMovements.find({
    reference_type: "order",
    reference_id: existingOrder._id,
    movement_type: "in",
    status: "active",
    reference_name: { $regex: /^Order Delete/ },
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  })
    .select("product_id warehouse_id quantity unit_cost")
    .lean();

  let clientSession = null;
  let txnError = null;
  let orderRestoreExecutionMode = null;
  let restoredOrder = null;
  const productStockUpdates = [];
  const restoreSnapshot = {
    items_restored: 0,
    gl_rows_restored: 0,
    reversal_movements_undone: 0,
  };
  const userId = req.user?._id;

  const runOrderRestoreBody = async (mongoSession) => {
    const orderRestoreSet = {
      deletedAt: null,
      status: "active",
    };
    if (userId) {
      orderRestoreSet.updated_by = userId;
    }

    restoredOrder = await Order.findOneAndUpdate(
      {
        _id: orderId,
        company_id: companyId,
        deletedAt: { $exists: true, $ne: null },
      },
      { $set: orderRestoreSet },
      { new: true, ...orderSessionOpts(mongoSession) },
    ).lean();
    if (!restoredOrder) {
      throw new Error("Order not found or already restored");
    }

    const itemRestoreSet = {
      deletedAt: null,
      status: "active",
    };
    if (userId) {
      itemRestoreSet.updated_by = userId;
    }
    const itemFilter = {
      order_id: orderId,
      company_id: companyId,
      deletedAt: deletedAt || { $ne: null },
    };
    const itemRestore = await OrderItem.updateMany(
      itemFilter,
      { $set: itemRestoreSet },
      orderSessionOpts(mongoSession),
    );
    restoreSnapshot.items_restored = itemRestore.modifiedCount || 0;

    if (transactionNumber) {
      const glSet = {
        deletedAt: null,
        status: "active",
      };
      if (userId && mongoose.Types.ObjectId.isValid(String(userId))) {
        glSet.updated_by = userId;
      }
      const glRestore = await Transaction.updateMany(
        {
          transaction_number: transactionNumber,
          status: "inactive",
          deletedAt: { $ne: null },
        },
        { $set: glSet },
        orderSessionOpts(mongoSession),
      );
      restoreSnapshot.gl_rows_restored = glRestore.modifiedCount || 0;
    }

    const inventoryLogContext = salesWarehouseInventoryLogContext(
      orderId,
      orderNo || null,
    );
    for (const movement of reversalMovementsPreTxn) {
      const productIdStr = String(movement.product_id || "").trim();
      const warehouseIdStr = String(movement.warehouse_id || "").trim();
      const lineQtyNum = Number(movement.quantity);
      const unitCost = Number(movement.unit_cost);
      if (
        !productIdStr ||
        !warehouseIdStr ||
        !Number.isFinite(lineQtyNum) ||
        lineQtyNum <= 0
      ) {
        continue;
      }

      try {
        const whChange = await WarehouseInventory.applyQuantityDelta({
          productId: productIdStr,
          warehouseId: warehouseIdStr,
          companyId,
          qtyDelta: -lineQtyNum,
          userId,
          session: mongoSession,
          req,
          logContext: inventoryLogContext,
          // Restore puts back the outbound that delete reversed. The order
          // already held this stock, so on-hand may go negative.
          allowNegative: true,
        });
        if (whChange) {
          productStockUpdates.push({
            ...whChange,
            source: "warehouse_inventory",
            qty_delta_reason: "order_restore_outbound",
          });
        }
      } catch (whErr) {
        const whMsg = String(
          whErr?.message || "Warehouse inventory restore failed",
        );
        throwWithClientErrorPayload({
          success: false,
          status: 400,
          error: "Warehouse inventory restore failed",
          message: whMsg,
          details: whMsg,
          type: "validation",
          product_id: productIdStr,
          warehouse_id: warehouseIdStr,
          qty_restore: lineQtyNum,
        });
      }

      await insertOrderReferencedInventoryMovement({
        req,
        productIdStr,
        warehouseIdStr,
        quantity: lineQtyNum,
        unitCost: Number.isFinite(unitCost) && unitCost >= 0 ? unitCost : 0,
        movementType: "out",
        orderId,
        orderNo: orderNo || null,
        companyId,
        companyIdOid: companyId,
        mongoSession,
        referenceName: "Order Restore",
      });

      await InventoryMovements.updateOne(
        { _id: movement._id },
        {
          $set: {
            status: "inactive",
            deletedAt: new Date(),
            ...(userId ? { updated_by: userId } : {}),
          },
        },
        orderSessionOpts(mongoSession),
      );
      restoreSnapshot.reversal_movements_undone += 1;

      const onHandAfter = await sumWarehouseInventoryQtyForProduct(
        productIdStr,
        companyId,
        mongoSession,
      );
      const alertResult = await evaluateProductStockAlert({
        req,
        productId: productIdStr,
        companyId,
        onHand: onHandAfter,
        pathQty: onHandAfter,
        session: mongoSession,
        logUrl: req.originalUrl || req.path || "/api/order/order_restore",
      });
      if (!alertResult.success) {
        if (
          alertResult.type === "not_found" ||
          /its status is ["']?inactive["']?/i.test(
            String(alertResult.message || alertResult.details || ""),
          )
        ) {
          continue;
        }
        throwStockAlertFailure(alertResult);
      }
    }
  };

  try {
    clientSession = await mongoose.startSession();
    await clientSession.withTransaction(async () => {
      await runOrderRestoreBody(clientSession);
    });
    orderRestoreExecutionMode = "mongodb_transaction_committed";
  } catch (e) {
    if (isMongoTransactionUnsupportedError(e)) {
      if (clientSession) {
        try {
          clientSession.endSession();
        } catch (_) {
          /* ignore */
        }
        clientSession = null;
      }
      try {
        restoredOrder = null;
        productStockUpdates.length = 0;
        restoreSnapshot.items_restored = 0;
        restoreSnapshot.gl_rows_restored = 0;
        restoreSnapshot.reversal_movements_undone = 0;
        orderRestoreExecutionMode = "standalone_no_transaction_retry";
        await runOrderRestoreBody(null);
      } catch (e2) {
        txnError = e2;
        console.error(
          "[order_restore] non-session retry failed:\n",
          serializeErrorForLog(e2),
        );
      }
    } else {
      txnError = e;
      orderRestoreExecutionMode = "mongodb_transaction_aborted";
      console.error(
        "[order_restore] withTransaction failed:\n",
        serializeErrorForLog(e),
      );
    }
  } finally {
    if (clientSession) {
      try {
        clientSession.endSession();
      } catch (_) {
        /* ignore */
      }
    }
  }

  if (txnError) {
    await logRollbackFailure(req, txnError, {
      action: "ORDER RESTORE ROLLBACK",
      tags: ["api", "order", "rollback", "restore"],
      fallbackUrl: `/api/order/order_restore/${orderId}`,
      context: {
        execution_mode: orderRestoreExecutionMode,
        order_id: orderId,
        order_no: orderNo || null,
        transaction_number: transactionNumber,
        error_message: String(txnError.message || ""),
      },
    });
    const clientPayload = extractClientErrorPayload(txnError);
    if (clientPayload) {
      return res.status(Number(clientPayload.status) || 400).json({
        success: false,
        message: "Order restore rolled back",
        ...clientPayload,
        execution_mode: orderRestoreExecutionMode,
      });
    }
    const msg = String(txnError.message || "");
    const is400 =
      msg.includes("Insufficient warehouse inventory") ||
      msg.includes("Warehouse inventory restore failed") ||
      msg.includes("Validation failed") ||
      msg.includes("company_id is required") ||
      msg.includes("Order not found");
    return res.status(is400 ? 400 : 500).json({
      success: false,
      status: is400 ? 400 : 500,
      error: "Order restore rolled back",
      details: txnError.message,
      execution_mode: orderRestoreExecutionMode,
    });
  }

  await createApplicationLog(
    req,
    {
      action: "Order restored",
      url: req.originalUrl || req.path || "/api/order/order_restore",
      tags: ["order", "restore", "inventory"],
      description: {
        order_id: orderId,
        order_no: restoredOrder?.order_no ?? orderNo ?? null,
        transaction_number: transactionNumber,
        execution_mode: orderRestoreExecutionMode,
        restore_snapshot: restoreSnapshot,
        warehouse_inventory_updates: productStockUpdates.length,
        message: `Order ${restoredOrder?.order_no || orderId} restored; inventory and GL reapplied.`,
      },
      reference_id: orderId,
      reference_type: "order",
      company_id: companyId,
    },
    { silent: true },
  );

  await writeOrderActivityNote(req, {
    orderId,
    companyId,
    note: `Order restored by ${orderActivityActor(req)}`,
  });

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Order restored successfully",
    data: restoredOrder,
    product_stock_updates: productStockUpdates,
    restore_snapshot: restoreSnapshot,
    execution_mode: orderRestoreExecutionMode,
  });
}

/**
 * Apply warehouse_inventory + inventory_movements for an order_status transition.
 * Only moves stock when stock-effect changes (IN↔OUT).
 *
 * @returns {Promise<{ action: "out"|"in"|"none", stock_updates: object[], previous_status: string, order_status: string }>}
 */
async function applyOrderStatusStockTransition({
  order,
  toStatus,
  req,
  mongoSession = null,
  logUrl = "/api/order/update-status",
}) {
  const previousStatus = String(order?.order_status || "").trim();
  const nextStatus = String(toStatus || "").trim();
  const action = Order.getOrderStatusStockAction(previousStatus, nextStatus);

  const orderId = order._id;
  const orderNo = order.order_no || null;
  const companyId =
    coalesceObjectId(order.company_id) ||
    coalesceObjectId(req.user?.company_id);
  const companyIdOid =
    companyId && mongoose.Types.ObjectId.isValid(String(companyId)) ?
      new mongoose.Types.ObjectId(String(companyId))
    : null;

  if (action === "none") {
    return {
      action: "none",
      stock_updates: [],
      previous_status: previousStatus,
      order_status: nextStatus,
    };
  }

  const existingOrderItems = await OrderItem.find({
    order_id: orderId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  })
    .sort({ createdAt: 1 })
    .session(mongoSession || null)
    .lean();

  if (action === "out") {
    const lines = (existingOrderItems || []).map((item) => ({
      product_id: item.product_id,
      qty: item.qty,
      price: item.price,
      warehouse_id: item.warehouse_id,
    }));
    if (lines.length === 0) {
      return {
        action: "out",
        stock_updates: [],
        previous_status: previousStatus,
        order_status: nextStatus,
      };
    }
    // Existing OMS order lines may still point at SKUs later marked inactive.
    // Status transitions must still deduct stock for those cart lines.
    const stock_updates = await applyOrderOutboundLines({
      lines,
      orderId,
      orderNo,
      companyId,
      companyIdOid,
      req,
      mongoSession,
      logUrl,
      allowInsufficientStock: allowAddToCartWhenStockInsufficient(
        req.user?.company_id,
      ),
      allowInactiveProducts: true,
    });
    return {
      action: "out",
      stock_updates,
      previous_status: previousStatus,
      order_status: nextStatus,
    };
  }

  // action === "in" — restore only if there was prior outbound for this order
  const oldOutMovements = await InventoryMovements.find({
    reference_type: "order",
    reference_id: orderId,
    movement_type: "out",
    status: "active",
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  })
    .select("product_id warehouse_id quantity")
    .session(mongoSession || null)
    .lean();

  if (!oldOutMovements.length) {
    return {
      action: "in",
      stock_updates: [],
      previous_status: previousStatus,
      order_status: nextStatus,
      skipped_reason: "no_prior_outbound_movements",
    };
  }

  const restoreResult = await applyOrderDeleteInventoryRestore({
    oldOutMovements,
    existingOrderItems,
    orderId,
    orderNo,
    companyId,
    companyIdOid,
    req,
    mongoSession,
    logUrl,
    referenceName: orderStatusRestoreReferenceName(nextStatus),
    qtyDeltaReason: `order_${nextStatus}_restore`,
  });

  return {
    action: "in",
    stock_updates: restoreResult?.productStockUpdates || restoreResult || [],
    previous_status: previousStatus,
    order_status: nextStatus,
  };
}

const POS_TO_WEBSITE_STATUS_FALLBACK = Object.freeze({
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

function resolveWebsiteStatusForPosChange(req, nextStatus) {
  const key = String(nextStatus || "")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");

  // OMS status change always drives website status from the map (e.g. cancelled → voided).
  // Do not keep Shopify import values like "pending" after an OMS cancel/return.
  if (typeof Order.mapPosOrderStatusToWebsiteStatus === "function") {
    const mapped = Order.mapPosOrderStatusToWebsiteStatus(nextStatus);
    if (mapped) return mapped;
  }
  if (POS_TO_WEBSITE_STATUS_FALLBACK[key]) {
    return POS_TO_WEBSITE_STATUS_FALLBACK[key];
  }

  const explicitWebsite = String(req.body?.order_website_status || "").trim();
  const allowed = Array.isArray(Order.ORDER_WEBSITE_STATUS_VALUES)
    ? Order.ORDER_WEBSITE_STATUS_VALUES
    : Object.values(POS_TO_WEBSITE_STATUS_FALLBACK);
  if (explicitWebsite && allowed.includes(explicitWebsite)) {
    return explicitWebsite;
  }
  return null;
}

async function persistOrderWebsiteStatus(orderId, websiteStatus) {
  if (!orderId || !websiteStatus) return;
  const oid = new mongoose.Types.ObjectId(String(orderId));
  const result = await Order.updateOne(
    { _id: oid },
    { $set: { order_website_status: websiteStatus } },
  );
  const matched = result?.matchedCount ?? result?.n ?? 0;
  if (!matched) {
    console.warn("[order_update_status] website status persist matched 0", {
      orderId: String(orderId),
      websiteStatus,
    });
  }
}

/**
 * PATCH|POST /api/order/update-status/:id
 * Body: { order_status }, optional { from_status }
 */
async function order_update_status(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid id",
      details: "id must be a valid order ObjectId",
      type: "invalid_id",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      details: "Authenticated user must have company_id",
      type: "validation",
    });
  }

  const nextStatus = String(
    req.body?.order_status ?? req.body?.status ?? "",
  )
    .trim()
    .toLowerCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  if (!nextStatus) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "order_status is required",
      type: "validation",
    });
  }
  if (!Order.ORDER_STATUS_VALUES.includes(nextStatus)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid order_status",
      details: `Allowed: ${Order.ORDER_STATUS_VALUES.join(", ")}`,
      type: "validation",
    });
  }

  const existingOrder = await Order.findOne({
    _id: orderId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  }).lean();

  if (!existingOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      details: `order with id "${orderId}" not found`,
      type: "not_found",
    });
  }

  const fromStatusOpt = String(req.body?.from_status || "").trim();
  if (
    fromStatusOpt &&
    fromStatusOpt !== String(existingOrder.order_status || "").trim()
  ) {
    const currentStatus = String(existingOrder.order_status || "").trim();
    return res.status(409).json({
      success: false,
      status: 409,
      error: "from_status mismatch",
      message: `Order status changed to "${currentStatus}" while this screen was open. Refresh the order list and try again.`,
      details: {
        expected: currentStatus,
        received: fromStatusOpt,
      },
      data: {
        order_id: existingOrder._id,
        order_no: existingOrder.order_no,
        current_order_status: currentStatus,
      },
      type: "conflict",
    });
  }

  const actorUserId = coalesceObjectId(req.user?._id);
  const websiteStatus = resolveWebsiteStatusForPosChange(req, nextStatus);

  if (String(existingOrder.order_status || "").trim() === nextStatus) {
    const currentWebsite = String(existingOrder.order_website_status || "").trim();
    if (!websiteStatus || websiteStatus === currentWebsite) {
      let unchangedOrder = existingOrder;
      if (nextStatus === "in_transit") {
        unchangedOrder =
          (await Order.findOneAndUpdate(
            {
              _id: orderId,
              company_id: companyId,
              status: "active",
              deletedAt: null,
            },
            { $pullAll: { tags: ["stock_awaiting", "incomplete_address"] } },
            { new: true },
          ).lean()) || existingOrder;
      }
      return res.status(200).json({
        success: true,
        status: 200,
        message: "Order status unchanged",
        data: {
          order: existingOrder,
          previous_status: existingOrder.order_status,
          stock_action: "none",
          stock_updates: [],
        },
      });
    }

    const websiteSet = { order_website_status: websiteStatus };
    if (actorUserId) websiteSet.updated_by = actorUserId;
    const syncedOrder = await Order.findOneAndUpdate(
      {
        _id: orderId,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      },
      { $set: websiteSet },
      { new: true, runValidators: true },
    ).lean();
    await persistOrderWebsiteStatus(orderId, websiteStatus);
    if (syncedOrder) syncedOrder.order_website_status = websiteStatus;

    return res.status(200).json({
      success: true,
      status: 200,
      message: "Website status updated",
      data: {
        order: syncedOrder || existingOrder,
        previous_status: existingOrder.order_status,
        stock_action: "none",
        stock_updates: [],
      },
    });
  }

  let clientSession = null;
  let txnError = null;
  let stockResult = null;
  let updatedOrder = null;
  let statusUpdateRow = null;
  const logUrl = req.originalUrl || req.path || "/api/order/update-status";

  const runBody = async (mongoSession) => {
    stockResult = await applyOrderStatusStockTransition({
      order: existingOrder,
      toStatus: nextStatus,
      req,
      mongoSession,
      logUrl,
    });

    const $set = {
      order_status: nextStatus,
    };
    if (websiteStatus) {
      $set.order_website_status = websiteStatus;
    }
    if (actorUserId) {
      $set.updated_by = actorUserId;
    }
    if (
      String(nextStatus).toLowerCase() === "delivered" &&
      !existingOrder.delivered_timestamp
    ) {
      $set.delivered_timestamp = new Date();
    }

    const previousStatus = String(existingOrder.order_status || "").trim();
    const updateDoc = { $set };
    const pullTags = [];
    if (nextStatus === "in_transit" || previousStatus === "in_transit") {
      pullTags.push("stock_awaiting", "incomplete_address");
    }
    const critical = Order.shouldMarkCritical({
      ...existingOrder,
      order_status: nextStatus,
    });
    if (critical) {
      updateDoc.$addToSet = { tags: "critical" };
    } else {
      pullTags.push("critical");
    }
    if (pullTags.length) {
      updateDoc.$pullAll = { tags: pullTags };
    }

    updatedOrder = await Order.findOneAndUpdate(
      {
        _id: orderId,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      },
      updateDoc,
      { new: true, runValidators: true, ...orderSessionOpts(mongoSession) },
    ).lean();

    if (!updatedOrder) {
      throw new Error("Order not found or already deleted");
    }

    statusUpdateRow = await recordOrderStatusUpdate({
      orderId,
      orderStatus: nextStatus,
      companyId,
      userId: actorUserId,
      source: "oms",
      mongoSession,
    });
  };

  try {
    clientSession = await mongoose.startSession();
    try {
      await clientSession.withTransaction(async () => {
        await runBody(clientSession);
      });
    } catch (e) {
      txnError = e;
      if (isMongoTransactionUnsupportedError(e)) {
        console.warn(
          "[order_update_status] MongoDB transactions unavailable; continuing without session",
        );
        stockResult = null;
        updatedOrder = null;
        statusUpdateRow = null;
        await runBody(null);
        txnError = null;
      } else {
        throw e;
      }
    }
  } catch (error) {
    console.error("[order_update_status] failed:", error);
    const clientPayload = error?.clientErrorPayload || error?.clientPayload;
    if (clientPayload) {
      return res.status(clientPayload.status || 400).json(clientPayload);
    }
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Failed to update order status",
      type: "server_error",
    });
  } finally {
    if (clientSession) {
      try {
        await clientSession.endSession();
      } catch {
        /* ignore */
      }
    }
  }

  if (txnError) {
    return res.status(500).json({
      success: false,
      status: 500,
      error: txnError.message || "Failed to update order status",
    });
  }

  if (websiteStatus) {
    try {
      await persistOrderWebsiteStatus(orderId, websiteStatus);
      if (updatedOrder) updatedOrder.order_website_status = websiteStatus;
    } catch (websiteErr) {
      console.error(
        "[order_update_status] website status persist failed:",
        websiteErr?.message || websiteErr,
      );
    }
  }

  let pushOrderQueue = null;
  try {
    const { enqueuePushOrderJob } = require("../utils/orderPushQueue");
    pushOrderQueue = await enqueuePushOrderJob({
      order: updatedOrder,
      companyId,
      createdBy: actorUserId,
      remarks: `Auto push_order after status ${existingOrder.order_status} → ${nextStatus}`,
    });
  } catch (pushErr) {
    console.error(
      "[order_update_status] push_order queue failed:",
      pushErr?.message || pushErr,
    );
    pushOrderQueue = {
      queued: false,
      reason: "queue_error",
      error: pushErr?.message || String(pushErr),
    };
  }

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Order status updated",
    data: {
      order: updatedOrder,
      previous_status:
        stockResult?.previous_status ?? existingOrder.order_status,
      stock_action: stockResult?.action ?? "none",
      stock_updates: stockResult?.stock_updates ?? [],
      status_update: statusUpdateRow,
      push_order: pushOrderQueue,
    },
  });
}

/**
 * POST /api/order/order_merge
 * Body: { order_ids: [id1, id2, ..., idN] } — last id is the survivor (target).
 * Same customer required. Source items consolidate onto target (sum qty by product_id).
 * Sources → order_status duplicate (no stock restore; movements re-pointed to target).
 */
async function order_merge(req, res) {
  const rawIds = req.body?.order_ids ?? req.body?.orders ?? [];
  const orderIdList = (Array.isArray(rawIds) ? rawIds : [rawIds])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);

  if (orderIdList.length < 2) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "At least two order_ids are required",
      type: "validation",
    });
  }

  const uniqueCheck = new Set(orderIdList);
  if (uniqueCheck.size !== orderIdList.length) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "order_ids must be unique",
      type: "validation",
    });
  }

  for (const id of orderIdList) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Invalid order id",
        details: `order_ids entry "${id}" is not a valid ObjectId`,
        type: "invalid_id",
      });
    }
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      details: "Authenticated user must have company_id",
      type: "validation",
    });
  }

  const sourceIds = orderIdList.slice(0, -1);
  const targetId = orderIdList[orderIdList.length - 1];
  const actorUserId = coalesceObjectId(req.user?._id);
  const logUrl = req.originalUrl || req.path || "/api/order/order_merge";

  const orders = await Order.find({
    _id: { $in: orderIdList },
    company_id: companyId,
    status: "active",
    deletedAt: null,
  }).lean();

  if (orders.length !== orderIdList.length) {
    const found = new Set(orders.map((o) => String(o._id)));
    const missing = orderIdList.filter((id) => !found.has(id));
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Order not found",
      details: `Missing or inactive order id(s): ${missing.join(", ")}`,
      type: "not_found",
    });
  }

  const orderById = new Map(orders.map((o) => [String(o._id), o]));
  const targetOrder = orderById.get(targetId);
  const sourceOrders = sourceIds.map((id) => orderById.get(id));

  const customerKeys = orderIdList.map((id) =>
    String(orderById.get(id)?.customer_id || "").trim(),
  );
  const customerId = customerKeys[0];
  if (!customerId || !customerKeys.every((k) => k && k === customerId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Orders must belong to the same customer",
      details:
        "Every order in order_ids must share the same non-empty customer_id",
      type: "validation",
    });
  }

  for (const src of sourceOrders) {
    if (String(src.order_status || "").trim() === "duplicate") {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Cannot merge from a duplicate order",
        details: `Order ${src.order_no || src._id} is already duplicate`,
        type: "validation",
      });
    }
  }

  let clientSession = null;
  let txnError = null;
  let targetFresh = null;
  let duplicateOrders = [];
  let itemsConsolidated = 0;
  let linesSoftDeleted = 0;

  const runBody = async (mongoSession) => {
    const sessOpts = orderSessionOpts(mongoSession);
    const allOrderOids = orderIdList.map(
      (id) => new mongoose.Types.ObjectId(id),
    );

    const allItems = await OrderItem.find({
      order_id: { $in: allOrderOids },
      company_id: companyId,
      status: "active",
      deletedAt: null,
    })
      .sort({ createdAt: 1 })
      .session(mongoSession || null)
      .lean();

    /** @type {Map<string, object[]>} */
    const byProduct = new Map();
    for (const item of allItems) {
      const pid = String(item.product_id || "").trim();
      if (!pid) continue;
      if (!byProduct.has(pid)) byProduct.set(pid, []);
      byProduct.get(pid).push(item);
    }

    const softDeleteAt = new Date();
    const softDeleteSet = {
      deletedAt: softDeleteAt,
      status: "inactive",
    };
    if (actorUserId) softDeleteSet.updated_by = actorUserId;

    for (const [, group] of byProduct.entries()) {
      if (group.length === 0) continue;

      const totalQty = roundMoney2(
        group.reduce((sum, row) => sum + (Number(row.qty) || 0), 0),
      );
      if (!Number.isFinite(totalQty) || totalQty <= 0) continue;

      const onTarget = group.filter(
        (row) => String(row.order_id) === String(targetId),
      );
      const survivor = onTarget[0] || group[0];
      const price = Number(onTarget[0]?.price ?? survivor.price);
      const subtotal = roundMoney2(price * totalQty);

      const survivorSet = {
        order_id: new mongoose.Types.ObjectId(targetId),
        qty: totalQty,
        price,
        subtotal,
      };
      if (actorUserId) survivorSet.updated_by = actorUserId;

      const cost = Number(survivor.cost_price_at_sale);
      if (Number.isFinite(cost) && cost >= 0) {
        survivorSet.profit = roundMoney2((price - cost) * totalQty);
      }

      await OrderItem.findOneAndUpdate(
        { _id: survivor._id },
        { $set: survivorSet },
        { runValidators: true, ...sessOpts },
      );
      itemsConsolidated += 1;

      const extraIds = group
        .filter((row) => String(row._id) !== String(survivor._id))
        .map((row) => row._id);
      if (extraIds.length) {
        const softRes = await OrderItem.updateMany(
          { _id: { $in: extraIds } },
          { $set: softDeleteSet },
          sessOpts,
        );
        linesSoftDeleted += softRes.modifiedCount || 0;
      }
    }

    const targetRefName = orderGlDescription("Order", targetOrder.order_no);
    const sourceOids = sourceIds.map((id) => new mongoose.Types.ObjectId(id));
    await InventoryMovements.updateMany(
      {
        reference_type: "order",
        reference_id: { $in: sourceOids },
        status: "active",
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      {
        $set: {
          reference_id: new mongoose.Types.ObjectId(targetId),
          reference_name: targetRefName,
          ...(actorUserId ? { updated_by: actorUserId } : {}),
        },
      },
      sessOpts,
    );

    const targetSet = {
      $addToSet: { tags: "order_merged" },
    };
    if (actorUserId) {
      targetSet.$set = { updated_by: actorUserId };
    }
    targetFresh = await Order.findOneAndUpdate(
      {
        _id: targetId,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      },
      targetSet,
      { new: true, runValidators: true, ...sessOpts },
    ).lean();
    if (!targetFresh) {
      throw new Error("Target order not found or already deleted");
    }

    duplicateOrders = [];
    const statusUpdateDocs = [];
    for (const srcId of sourceIds) {
      const prev = orderById.get(srcId);
      const $set = { order_status: "duplicate" };
      if (actorUserId) $set.updated_by = actorUserId;

      const updatedSrc = await Order.findOneAndUpdate(
        {
          _id: srcId,
          company_id: companyId,
          status: "active",
          deletedAt: null,
        },
        { $set },
        { new: true, runValidators: true, ...sessOpts },
      ).lean();
      if (!updatedSrc) {
        throw new Error(`Source order ${srcId} not found during merge`);
      }
      duplicateOrders.push({
        _id: updatedSrc._id,
        order_no: updatedSrc.order_no,
        order_status: updatedSrc.order_status,
        previous_status: prev?.order_status || null,
      });

      statusUpdateDocs.push({
        orderId: srcId,
        orderStatus: "duplicate",
        companyId,
        userId: actorUserId,
      });
    }

    if (statusUpdateDocs.length) {
      await recordOrderStatusUpdates(statusUpdateDocs, mongoSession);
    }

    // Notes popup: say which orders were merged, on both sides.
    const targetNo = targetOrder.order_no || targetId;
    const sourceNos = sourceIds.map(
      (id) => orderById.get(id)?.order_no || id,
    );
    const noteRows = [
      {
        order_id: targetId,
        note: `Order merged. ${sourceNos.join(", ")} merged into this order.`,
      },
      ...sourceIds.map((id) => ({
        order_id: id,
        note: `Order merged. Merged into ${targetNo} and marked duplicate.`,
      })),
    ].map((row) => ({
      ...row,
      type: "notes",
      company_id: companyId,
      status: "active",
      deletedAt: null,
      ...(actorUserId ? { created_by: actorUserId, updated_by: actorUserId } : {}),
    }));
    await OrderNotes.insertMany(noteRows, sessOpts);

    for (const oid of orderIdList) {
      await Order.syncHeaderTotalsFromLineItems(oid, sessOpts);
    }

    targetFresh = await Order.findById(targetId)
      .session(mongoSession || null)
      .lean();
  };

  try {
    clientSession = await mongoose.startSession();
    try {
      await clientSession.withTransaction(async () => {
        await runBody(clientSession);
      });
    } catch (e) {
      txnError = e;
      if (isMongoTransactionUnsupportedError(e)) {
        console.warn(
          `[order_merge] MongoDB transactions unavailable; continuing without session (${logUrl})`,
        );
        targetFresh = null;
        duplicateOrders = [];
        itemsConsolidated = 0;
        linesSoftDeleted = 0;
        await runBody(null);
        txnError = null;
      } else {
        throw e;
      }
    }
  } catch (error) {
    console.error("[order_merge] failed:", error);
    const clientPayload = error?.clientErrorPayload || error?.clientPayload;
    if (clientPayload) {
      return res.status(clientPayload.status || 400).json(clientPayload);
    }
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Failed to merge orders",
      type: "server_error",
    });
  } finally {
    if (clientSession) {
      try {
        await clientSession.endSession();
      } catch {
        /* ignore */
      }
    }
  }

  if (txnError) {
    return res.status(500).json({
      success: false,
      status: 500,
      error: txnError.message || "Failed to merge orders",
    });
  }

  const targetItems = await OrderItem.find({
    order_id: targetId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  })
    .sort({ createdAt: 1 })
    .lean();

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Orders merged",
    data: {
      target_order: shapeOrderWithItems(targetFresh, targetItems),
      merged_from: sourceIds,
      items_consolidated: itemsConsolidated,
      lines_soft_deleted: linesSoftDeleted,
      duplicate_orders: duplicateOrders,
    },
  });
}

/**
 * POST /order/payment-proof/:id (multipart, field `payment_image`).
 * Saves the screenshot under uploads/payment_proofs/<company>/<order>/ and
 * pushes { payment_by, payment_image, payment_at } onto `payment_history`.
 */
async function order_add_payment_proof(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({ success: false, status: 400, error: "Invalid id" });
  }
  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId) {
    return res.status(400).json({ success: false, status: 400, error: "company_id is required" });
  }
  let file = req.files?.payment_image;
  if (Array.isArray(file)) file = file[0];
  if (!file) {
    return res.status(400).json({ success: false, status: 400, error: "payment_image file is required" });
  }
  const path = require("path");
  const fs = require("fs");
  const crypto = require("crypto");
  const { getPublicAssetBaseUrl } = require("../utils/basePath");
  const ext = path.extname(file.name || "").toLowerCase();
  const mime = String(file.mimetype || "").toLowerCase();
  if (![".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(ext) || (mime && !mime.startsWith("image/"))) {
    return res.status(400).json({ success: false, status: 400, error: "Only image files (jpg, png, gif, webp) are allowed" });
  }
  if (file.size > 10 * 1024 * 1024) {
    return res.status(400).json({ success: false, status: 400, error: "Image exceeds 10MB" });
  }
  try {
    const order = await Order.findOne({
      _id: orderId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    }).select("_id");
    if (!order) {
      return res.status(404).json({ success: false, status: 404, error: "Record not found" });
    }
    const projectRoot = path.join(__dirname, "..");
    const dir = path.join(projectRoot, "uploads", "payment_proofs", String(companyId), orderId);
    fs.mkdirSync(dir, { recursive: true });
    const filename = `${Date.now()}_${crypto.randomBytes(12).toString("hex")}${ext}`;
    const absPath = path.join(dir, filename);
    await file.mv(absPath);
    const relativePath = path.relative(projectRoot, absPath).split(path.sep).join("/");
    const url = `${getPublicAssetBaseUrl(req)}/${relativePath}`;
    const entry = {
      payment_by: coalesceObjectId(req.user?._id) || null,
      payment_image: url,
      payment_at: new Date(),
    };
    const updated = await Order.findByIdAndUpdate(
      orderId,
      { $push: { payment_history: entry } },
      { new: true, projection: { payment_history: 1, order_no: 1 } }
    ).lean();
    return res.status(200).json({
      success: true,
      status: 200,
      message: "Payment proof saved",
      data: { entry, payment_history: updated?.payment_history || [] },
    });
  } catch (err) {
    console.error("order_add_payment_proof error:", err);
    return res.status(500).json({ success: false, status: 500, error: err?.message || "Could not save payment proof" });
  }
}

/**
 * PATCH|POST /api/order/update-tags/:id
 * Body: { tags: string[] } full replace
 * Optional: { add: string[], remove: string[] } merge into current tags
 * Allowed: Order.ORDER_TAG_VALUES
 * Saving `confirmed_by_call` also removes `incomplete_address`.
 */
async function order_update_tags(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid id",
      details: "id must be a valid order ObjectId",
      type: "invalid_id",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      details: "Authenticated user must have company_id",
      type: "validation",
    });
  }

  const allowed = new Set(Order.ORDER_TAG_VALUES || []);
  const hasTags = Object.prototype.hasOwnProperty.call(req.body || {}, "tags");
  const addRaw = req.body?.add;
  const removeRaw = req.body?.remove;

  const normalizeList = (raw) => {
    if (raw == null) return [];
    const arr = Array.isArray(raw) ? raw : [raw];
    return [...new Set(arr.map((t) => String(t ?? "").trim()).filter(Boolean))];
  };

  let nextTags = null;
  if (hasTags) {
    nextTags = normalizeList(req.body.tags);
  } else if (addRaw != null || removeRaw != null) {
    nextTags = null; // resolve after load
  } else {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "tags is required",
      details:
        "Send { tags: [...] } to replace, or { add: [...], remove: [...] } to patch",
      type: "validation",
      allowed: Order.ORDER_TAG_VALUES,
    });
  }

  const candidateTags =
    nextTags != null ? nextTags : (
      [...normalizeList(addRaw), ...normalizeList(removeRaw)]
    );
  const invalid = candidateTags.filter((t) => !allowed.has(t));
  if (invalid.length) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid tag(s)",
      details: invalid,
      type: "validation",
      allowed: Order.ORDER_TAG_VALUES,
    });
  }

  const existingOrder = await Order.findOne({
    _id: orderId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  }).lean();

  if (!existingOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      details: `order with id "${orderId}" not found`,
      type: "not_found",
    });
  }

  if (nextTags == null) {
    const current = new Set(
      (existingOrder.tags || []).map((t) => String(t).trim()).filter(Boolean),
    );
    for (const t of normalizeList(addRaw)) current.add(t);
    for (const t of normalizeList(removeRaw)) current.delete(t);
    nextTags = [...current];
  }

  nextTags = dropIncompleteAddressWhenConfirmedByCall(nextTags);

  const previousTags = [...(existingOrder.tags || [])];
  const same =
    previousTags.length === nextTags.length &&
    previousTags.every((t) => nextTags.includes(t));
  if (same) {
    return res.status(200).json({
      success: true,
      status: 200,
      message: "Order tags unchanged",
      data: {
        order: existingOrder,
        previous_tags: previousTags,
        tags: previousTags,
      },
    });
  }

  const actorUserId = coalesceObjectId(req.user?._id);
  const $set = { tags: nextTags };
  if (actorUserId) $set.updated_by = actorUserId;

  const hadPacked = previousTags.includes("packed");
  const hasPacked = nextTags.includes("packed");
  if (!hadPacked && hasPacked) $set.packed_timestamp = new Date();

  const hadReturnReceived = previousTags.includes("return_received");
  const hasReturnReceived = nextTags.includes("return_received");
  if (!hadReturnReceived && hasReturnReceived) {
    $set.returned_received_timestamp = new Date();
    if (actorUserId) $set.return_received_by = actorUserId;
  }

  const hadPaymentReceived = previousTags.includes("payment_received");
  const hasPaymentReceived = nextTags.includes("payment_received");
  if (!hadPaymentReceived && hasPaymentReceived) {
    try {
      const accountId = coalesceObjectId(existingOrder.payment_method_accounts_id);
      if (accountId) {
        const account = await mongoose
          .model("account")
          .findById(accountId)
          .select("name")
          .lean();
        if (/bank\s*transfer/i.test(String(account?.name || ""))) {
          $set.cod_amount_receivable = 0;
        }
      }
    } catch {
      /* keep tag update even if the payment account lookup fails */
    }
  }

  const updatedOrder = await Order.findOneAndUpdate(
    {
      _id: orderId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    },
    { $set },
    { new: true, runValidators: true },
  ).lean();

  if (!updatedOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      type: "not_found",
    });
  }

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Order tags updated",
    data: {
      order: updatedOrder,
      previous_tags: previousTags,
      tags: updatedOrder.tags || [],
    },
  });
}

const ORDER_CONFIRM_CHANNELS = {
  sms: {
    tag: "confirmed_by_sms",
    label: "SMS",
    defaultNote: "Confirmed by SMS link",
  },
  email: {
    tag: "confirmed_by_email",
    label: "email",
    defaultNote: "Confirmed by email",
  },
  whatsapp: {
    tag: "confirmed_by_whatsapp",
    label: "WhatsApp",
    defaultNote: "Confirmed by WhatsApp",
  },
};

/**
 * Shared OMS confirm-by-channel: $addToSet confirmation tag + order note.
 * Body (optional): note, confirm_link
 */
async function order_confirm_by_channel(req, res, channelKey) {
  const channel = ORDER_CONFIRM_CHANNELS[channelKey];
  if (!channel) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Unsupported confirmation channel",
      type: "validation",
    });
  }

  try {
    const orderId = String(req.params?.id || "").trim();
    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Invalid id",
        details: "id must be a valid order ObjectId",
        type: "invalid_id",
      });
    }

    const companyId = coalesceObjectId(req.user?.company_id);
    if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        details: "Authenticated user must have company_id",
        type: "validation",
      });
    }

    const existingOrder = await Order.findOne({
      _id: orderId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    }).lean();

    if (!existingOrder) {
      return res.status(404).json({
        success: false,
        status: 404,
        error: "Record not found",
        details: `order with id "${orderId}" not found`,
        type: "not_found",
      });
    }

    const actorUserId = coalesceObjectId(req.user?._id);
    const { buildOrderIntegrationUrl } = require("../utils/orderConfirmUrl");
    const confirmLink = String(
      req.body?.confirm_link ||
        buildOrderIntegrationUrl(existingOrder, { req }) ||
        "",
    ).trim();
    const customNote = String(req.body?.note || "").trim();
    let noteText =
      customNote ||
      `${channel.defaultNote}${existingOrder.order_no ? ` (${existingOrder.order_no})` : ""}`;
    if (confirmLink && !noteText.includes(confirmLink)) {
      noteText = `${noteText}: ${confirmLink}`;
    }

    const alreadyTagged = (existingOrder.tags || []).some(
      (t) => String(t).trim() === channel.tag,
    );

    const $set = {};
    if (actorUserId) $set.updated_by = actorUserId;

    const updatedOrder = await Order.findOneAndUpdate(
      {
        _id: orderId,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      },
      {
        $addToSet: { tags: channel.tag },
        ...(Object.keys($set).length ? { $set } : {}),
      },
      { new: true, runValidators: true },
    ).lean();

    if (!updatedOrder) {
      return res.status(404).json({
        success: false,
        status: 404,
        error: "Record not found",
        type: "not_found",
      });
    }

    const noteDoc = {
      order_id: updatedOrder._id,
      type: "notes",
      note: noteText,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    };
    if (actorUserId) {
      noteDoc.created_by = actorUserId;
      noteDoc.updated_by = actorUserId;
    }
    const noteRow = await OrderNotes.create(noteDoc);

    return res.status(200).json({
      success: true,
      status: 200,
      message: alreadyTagged
        ? `Order already tagged ${channel.tag}; note added`
        : `Order confirmed by ${channel.label}`,
      data: {
        order: updatedOrder,
        tag: channel.tag,
        tags: updatedOrder.tags || [],
        note: {
          _id: noteRow._id,
          note: noteRow.note,
          type: noteRow.type,
          createdAt: noteRow.createdAt,
        },
      },
    });
  } catch (error) {
    console.error(`[order_confirm_by_${channelKey}] failed:`, error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: `Failed to confirm order by ${channel.label}`,
      details: error?.message || String(error),
      type: "server_error",
    });
  }
}

/** POST|PATCH /api/order/confirm-by-sms/:id */
async function order_confirm_by_sms(req, res) {
  return order_confirm_by_channel(req, res, "sms");
}

/**
 * POST|PATCH /api/order/confirm-by-email/:id
 * OMS "Confirmed by email": tag `confirmed_by_email` + order note.
 */
async function order_confirm_by_email(req, res) {
  return order_confirm_by_channel(req, res, "email");
}

/** POST|PATCH /api/order/confirm-by-whatsapp/:id */
async function order_confirm_by_whatsapp(req, res) {
  return order_confirm_by_channel(req, res, "whatsapp");
}

const WHATSAPP_CALL_OUTCOMES = {
  confirmed: "Confirmed",
  cancelled: "Cancelled",
  change_requested: "Wants a change",
  call_back_later: "Call back later",
  wrong_number: "Wrong number",
  unclear: "Unclear",
  no_result: "No result",
  no_answer: "No answer",
};
const WHATSAPP_CALL_TRANSCRIPT_MAX = 20000;

/**
 * POST /api/order/whatsapp-call-note/:id
 * Result of a WhatsApp AI call from the Chrome extension. Tags are not touched
 * (the extension adds confirmed_by_whatsapp_ai via update-tags on confirm).
 * Body: { note (required), outcome?, transcript? }
 *   note       → order note (Timeline, type "notes")
 *   transcript → full conversation as an Activity entry (type "activity")
 */
async function order_whatsapp_call_note(req, res) {
  try {
    const orderId = String(req.params?.id || "").trim();
    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Invalid id",
        details: "id must be a valid order ObjectId",
        type: "invalid_id",
      });
    }
    const note = String(req.body?.note || "").trim();
    if (!note) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "note is required",
        type: "validation",
      });
    }
    const companyId = coalesceObjectId(req.user?.company_id);
    if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "company_id is required",
        details: "Authenticated user must have company_id",
        type: "validation",
      });
    }
    const order = await Order.findOne({
      _id: orderId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    })
      .select("_id order_no")
      .lean();
    if (!order) {
      return res.status(404).json({
        success: false,
        status: 404,
        error: "Record not found",
        details: `order with id "${orderId}" not found`,
        type: "not_found",
      });
    }

    const actorUserId = coalesceObjectId(req.user?._id);
    const base = {
      order_id: order._id,
      company_id: companyId,
      status: "active",
      deletedAt: null,
      ...(actorUserId ? { created_by: actorUserId, updated_by: actorUserId } : {}),
    };
    const noteRow = await OrderNotes.create({ ...base, type: "notes", note });

    let activityRow = null;
    const transcript = String(req.body?.transcript || "")
      .trim()
      .slice(0, WHATSAPP_CALL_TRANSCRIPT_MAX);
    if (transcript) {
      const outcomeKey = String(req.body?.outcome || "").trim();
      const outcome = WHATSAPP_CALL_OUTCOMES[outcomeKey] || "Call";
      activityRow = await OrderNotes.create({
        ...base,
        type: "activity",
        note: `WhatsApp AI call — ${outcome}${order.order_no ? ` (${order.order_no})` : ""}\n\n${transcript}`,
      });
    }

    return res.status(200).json({
      success: true,
      status: 200,
      message: activityRow ? "Call note and conversation saved" : "Call note saved",
      data: {
        note: { _id: noteRow._id, note: noteRow.note, type: noteRow.type, createdAt: noteRow.createdAt },
        activity:
          activityRow ?
            { _id: activityRow._id, note: activityRow.note, type: activityRow.type, createdAt: activityRow.createdAt }
          : null,
      },
    });
  } catch (error) {
    console.error("[order_whatsapp_call_note] failed:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: "Failed to save call note",
      details: error?.message,
      type: "server_error",
    });
  }
}

/**
 * POST /api/order/validate-address
 * Body (any one):
 *   { address: "full string" }
 *   { address, city, state, zip, country, street, area, house }
 *   { order_id: "..." } — load address fields from an existing order
 */
async function order_validate_address(req, res) {
  const {
    validateAddress,
    validateOrderAddressFields,
  } = require("../validators/addressValidator");

  const orderId = String(req.body?.order_id || req.body?.orderId || "").trim();
  let input = null;

  if (orderId) {
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Invalid order_id",
        type: "invalid_id",
      });
    }
    const companyId = coalesceObjectId(req.user?.company_id);
    const filter = {
      _id: orderId,
      status: "active",
      deletedAt: null,
    };
    if (companyId) filter.company_id = companyId;

    const order = await Order.findOne(filter)
      .select("address city state zip country name phone order_no")
      .lean();
    if (!order) {
      return res.status(404).json({
        success: false,
        status: 404,
        error: "Order not found",
        type: "not_found",
      });
    }
    // Prefer request body when the client re-validates an edited address.
    const bodyAddress = String(req.body?.address ?? "").trim();
    input = {
      address: bodyAddress || order.address,
      city:
        req.body?.city != null && String(req.body.city).trim() !== "" ?
          req.body.city
        : order.city,
      state:
        req.body?.state != null && String(req.body.state).trim() !== "" ?
          req.body.state
        : order.state,
      zip:
        req.body?.zip != null && String(req.body.zip).trim() !== "" ?
          req.body.zip
        : (
          req.body?.postal_code != null &&
          String(req.body.postal_code).trim() !== ""
        ) ?
          req.body.postal_code
        : order.zip,
      country:
        req.body?.country != null && String(req.body.country).trim() !== "" ?
          req.body.country
        : order.country,
    };
    const validation = validateOrderAddressFields(input, {
      config: req.body?.config || null,
    });
    return res.status(200).json({
      success: true,
      status: 200,
      message: "Address validated",
      data: {
        order_id: order._id,
        order_no: order.order_no,
        address_validation: validation,
        ...validation,
      },
    });
  }

  if (
    typeof req.body?.address === "string" &&
    !req.body?.city &&
    !req.body?.street
  ) {
    // Prefer full string when only `address` is sent
    input = req.body.address;
  } else if (
    req.body &&
    (req.body.address != null ||
      req.body.city != null ||
      req.body.street != null ||
      req.body.full_address != null)
  ) {
    if (req.body.full_address) {
      input = String(req.body.full_address);
    } else {
      input = {
        address: req.body.address,
        house: req.body.house,
        building: req.body.building,
        street: req.body.street,
        area: req.body.area,
        city: req.body.city,
        postalCode: req.body.postalCode || req.body.postal_code || req.body.zip,
        zip: req.body.zip,
        country: req.body.country,
      };
    }
  }

  if (input == null || input === "") {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Address input required",
      details:
        "Send { address }, structured fields, or { order_id } of an existing order",
      type: "validation",
    });
  }

  const validation = validateAddress(input, {
    config: req.body?.config || null,
  });

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Address validated",
    data: {
      address_validation: validation,
      ...validation,
    },
  });
}

/**
 * PATCH|POST /api/order/update-address/:id
 * Body: { address?, city?, state?, zip?, country?, name?, email?, phone? }
 * Validates the merged address. Does not add `incomplete_address`
 * (that tag is set only when the order is created). Removes the tag
 * when the saved address is now complete.
 * Optional: { strict: true } → 400 if score is severely low.
 */
async function order_update_address(req, res) {
  const {
    validateOrderAddressFields,
  } = require("../validators/addressValidator");
  const {
    loadAddressValidationConfig,
  } = require("../config/addressValidation");

  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid id",
      details: "id must be a valid order ObjectId",
      type: "invalid_id",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      details: "Authenticated user must have company_id",
      type: "validation",
    });
  }

  const ADDRESS_KEYS = [
    "address",
    "city",
    "state",
    "zip",
    "country",
    "name",
    "email",
    "phone",
  ];
  const raw = normalizeOrderAddressFields({ ...(req.body || {}) });
  const $set = {};
  for (const key of ADDRESS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(req.body || {}, key)) continue;
    if (raw[key] === undefined) continue;
    $set[key] = raw[key];
  }

  if (Object.keys($set).length === 0) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "No address fields provided",
      details: `Send one or more of: ${ADDRESS_KEYS.join(", ")}`,
      type: "validation",
    });
  }

  const existingOrder = await Order.findOne({
    _id: orderId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  }).lean();

  if (!existingOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      details: `order with id "${orderId}" not found`,
      type: "not_found",
    });
  }

  const mergedForValidation = {
    address: $set.address !== undefined ? $set.address : existingOrder.address,
    city: $set.city !== undefined ? $set.city : existingOrder.city,
    state: $set.state !== undefined ? $set.state : existingOrder.state,
    zip: $set.zip !== undefined ? $set.zip : existingOrder.zip,
    country: $set.country !== undefined ? $set.country : existingOrder.country,
  };

  const strict =
    req.body?.strict === true ||
    req.body?.strict === "true" ||
    req.query?.strict === "1" ||
    req.query?.strict === "true";

  const addressValidation = validateOrderAddressFields(mergedForValidation);
  if (strict) {
    const cfg = loadAddressValidationConfig();
    const severe = cfg.severeScoreThreshold ?? cfg.minimumScore ?? 40;
    if (addressValidation.score < severe) {
      return res.status(400).json({
        success: false,
        status: 400,
        error: "Address is too incomplete for delivery",
        type: "address_validation",
        address_validation: addressValidation,
      });
    }
  }

  const actorUserId = coalesceObjectId(req.user?._id);
  if (actorUserId) $set.updated_by = actorUserId;

  let updatedOrder;
  try {
    updatedOrder = await Order.findOneAndUpdate(
      {
        _id: orderId,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      },
      { $set },
      { new: true, runValidators: true },
    ).lean();
  } catch (err) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: err.message || "Failed to update address",
      type: "validation",
    });
  }

  if (!updatedOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Record not found",
      type: "not_found",
    });
  }

  // List rows prefer the linked customer name, so keep that record in sync
  // when OMS edits name / email / phone on the order.
  const customerId = coalesceObjectId(updatedOrder.customer_id);
  const customerPatch = {};
  if ($set.name !== undefined) {
    const nextName = String($set.name || "").trim();
    if (nextName) customerPatch.name = nextName;
  }
  if ($set.email !== undefined) {
    customerPatch.email = String($set.email || "").trim();
  }
  if ($set.phone !== undefined) {
    customerPatch.phone = $set.phone;
  }
  if (customerId && Object.keys(customerPatch).length) {
    const customerDoc = await User.findOne({
      _id: customerId,
      company_id: companyId,
    });
    if (customerDoc) {
      const previousEmail = customerDoc.email;
      if (customerPatch.name) customerDoc.name = customerPatch.name;
      if (customerPatch.phone !== undefined) customerDoc.phone = customerPatch.phone;
      if (customerPatch.email !== undefined) customerDoc.email = customerPatch.email;
      try {
        await customerDoc.save();
      } catch {
        if (customerPatch.email !== undefined) {
          customerDoc.email = previousEmail;
          try {
            if (customerPatch.name) customerDoc.name = customerPatch.name;
            if (customerPatch.phone !== undefined) {
              customerDoc.phone = customerPatch.phone;
            }
            await customerDoc.save();
          } catch {
            // Order contact fields are already saved.
          }
        }
      }
    }
  }

  // Tag is applied only on create. A later address edit must not add it back.
  // If the address is now complete, drop a tag that was set at creation.
  if (
    Array.isArray(Order.ORDER_TAG_VALUES) &&
    Order.ORDER_TAG_VALUES.includes("incomplete_address")
  ) {
    const { isIncompleteOrderAddress } = require("../utils/processHelpers");
    const incomplete = isIncompleteOrderAddress(mergedForValidation);
    const hasTag = (updatedOrder.tags || []).includes("incomplete_address");

    if (!incomplete && hasTag) {
      await Order.updateOne(
        { _id: orderId },
        { $pull: { tags: "incomplete_address" } },
      );
      updatedOrder = await Order.findById(orderId).lean();
    }
  }

  if (customerId) {
    const populatedCustomer = await User.findById(customerId)
      .select("name email phone")
      .lean();
    if (populatedCustomer) {
      updatedOrder = { ...updatedOrder, customer_id: populatedCustomer };
    }
  }

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Order address updated",
    data: {
      order: updatedOrder,
      updated_fields: Object.keys($set).filter((k) => k !== "updated_by"),
      address_validation: addressValidation,
    },
  });
}

/**
 * POST /api/order/record-label-print/:id
 * Appends { printed_by, printed_at } to order.print_history.
 */
async function order_record_label_print(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid id",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
    });
  }

  // Native update so the entry is stored even when company_id was saved
  // as a string.
  const id = new mongoose.Types.ObjectId(orderId);
  const printedBy = coalesceObjectId(req.user?._id);
  const entry = {
    printed_by:
      printedBy && mongoose.Types.ObjectId.isValid(String(printedBy))
        ? new mongoose.Types.ObjectId(String(printedBy))
        : null,
    printed_at: new Date(),
  };
  const increment = async (companyValue) => {
    const updated = await Order.collection.findOneAndUpdate(
      { _id: id, company_id: companyValue, deletedAt: null },
      { $push: { print_history: entry } },
      { returnDocument: "after", projection: { print_history: 1 } },
    );
    return updated && updated.value !== undefined ? updated.value : updated;
  };
  const doc =
    (await increment(companyId)) || (await increment(String(companyId)));

  if (!doc) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Order not found",
    });
  }

  return res.status(200).json({
    success: true,
    status: 200,
    print_history: Array.isArray(doc.print_history) ? doc.print_history : [],
    print_count: Array.isArray(doc.print_history) ? doc.print_history.length : 0,
  });
}

/**
 * POST /api/order/reset-no-label-print
 * Marks every "no label printed" order (courier assigned, no print_history)
 * of the company as printed once by the current user.
 */
async function order_reset_no_label_print(req, res) {
  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
    });
  }

  const resetBy = coalesceObjectId(req.user?._id);
  const resetEntry = {
    printed_by:
      resetBy && mongoose.Types.ObjectId.isValid(String(resetBy))
        ? new mongoose.Types.ObjectId(String(resetBy))
        : null,
    printed_at: new Date(),
  };
  // $set (not $push): a null print_history would make $push fail, and these are all empty.
  const result = await Order.collection.updateMany(
    {
      company_id: { $in: [new mongoose.Types.ObjectId(String(companyId)), String(companyId)] },
      deletedAt: null,
      ...buildNoLabelPrintFilter({ no_label_print: "1" }),
    },
    { $set: { print_history: [resetEntry] } },
  );

  return res.status(200).json({
    success: true,
    status: 200,
    updated: Number(result?.modifiedCount) || 0,
  });
}

/**
 * POST /api/order/mark-packed-by-scan
 * Body: { code } — courier tracking barcode or order number.
 * Adds the `packed` tag (once). Does not change POS or website order status.
 */
async function order_mark_packed_by_scan(req, res) {
  const code = String(req.body?.code ?? req.body?.barcode ?? "").trim();
  if (!code) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Barcode is required",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
    });
  }

  const base = {
    company_id: companyId,
    status: "active",
    deletedAt: null,
  };

  let order = await Order.findOne({ ...base, order_no: code }).lean();
  if (!order) {
    order = await Order.findOne({ ...base, courier_tracking_number: code }).lean();
  }
  if (!order) {
    const Shipment = getCourierShipmentModel();
    if (Shipment) {
      const shipment = await Shipment.findOne({
        company_id: companyId,
        tracking_number: code,
        deletedAt: null,
      })
        .sort({ createdAt: -1, created_at: -1 })
        .lean();
      if (shipment?.order_id) {
        order = await Order.findOne({ ...base, _id: shipment.order_id }).lean();
      }
    }
  }

  if (!order) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "No order found for this barcode",
      code,
    });
  }

  const previousTags = (order.tags || []).map((tag) => String(tag).trim()).filter(Boolean);
  const alreadyPacked = previousTags.includes("packed");
  let saved = order;

  if (!alreadyPacked) {
    const actorUserId = coalesceObjectId(req.user?._id);
    const $set = {
      tags: [...previousTags, "packed"],
      packed_timestamp: new Date(),
    };
    if (actorUserId) $set.updated_by = actorUserId;

    saved = await Order.findOneAndUpdate(
      { _id: order._id, company_id: companyId, status: "active", deletedAt: null },
      { $set },
      { new: true, runValidators: true },
    ).lean();
    if (!saved) {
      return res.status(404).json({
        success: false,
        status: 404,
        error: "Order not found",
      });
    }
  }

  const message = alreadyPacked ? "Order is already packed" : "Order marked packed";

  return res.status(200).json({
    success: true,
    status: 200,
    message,
    already_packed: alreadyPacked,
    order_status: saved.order_status || null,
    data: {
      order: {
        _id: saved._id,
        order_no: saved.order_no,
        name: saved.name,
        phone: saved.phone,
        courier_tracking_number: saved.courier_tracking_number,
        order_status: saved.order_status || null,
        order_website_status: saved.order_website_status || null,
        tags: saved.tags || [],
        packed_timestamp: saved.packed_timestamp || null,
      },
    },
  });
}

/**
 * POST /api/order/mark-return-received
 * Body: { code } — courier tracking barcode or order number.
 * Adds the `return_received` tag (once), stamps returned_received_timestamp /
 * return_received_by, and sets POS `order_status` to `return_received`.
 */
async function order_mark_return_received(req, res) {
  const code = String(req.body?.code ?? req.body?.barcode ?? "").trim();
  if (!code) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Barcode is required",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
    });
  }

  const base = {
    company_id: companyId,
    status: "active",
    deletedAt: null,
  };

  let order = await Order.findOne({ ...base, order_no: code }).lean();
  if (!order) {
    order = await Order.findOne({ ...base, courier_tracking_number: code }).lean();
  }
  if (!order) {
    const Shipment = getCourierShipmentModel();
    if (Shipment) {
      const shipment = await Shipment.findOne({
        company_id: companyId,
        tracking_number: code,
        deletedAt: null,
      })
        .sort({ createdAt: -1, created_at: -1 })
        .lean();
      if (shipment?.order_id) {
        order = await Order.findOne({ ...base, _id: shipment.order_id }).lean();
      }
    }
  }

  if (!order) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "No order found for this barcode",
      code,
    });
  }

  const previousTags = (order.tags || []).map((tag) => String(tag).trim()).filter(Boolean);
  const alreadyReturnReceived = previousTags.includes("return_received");
  const previousStatus = String(order.order_status || "").trim();
  const previousWebsite = String(order.order_website_status || "").trim();
  const needsReturnReceivedStatus = previousStatus !== "return_received";
  const needsWebsiteReturn = previousWebsite.toLowerCase() !== "return";
  let saved = order;
  let statusChanged = false;

  if (!alreadyReturnReceived || needsReturnReceivedStatus || needsWebsiteReturn) {
    const actorUserId = coalesceObjectId(req.user?._id);
    const $set = {};
    if (!alreadyReturnReceived) {
      $set.tags = [...previousTags, "return_received"];
      $set.returned_received_timestamp = new Date();
      if (actorUserId) $set.return_received_by = actorUserId;
    }
    if (needsReturnReceivedStatus) {
      $set.order_status = "return_received";
    }
    // Store/website badge: return (not refunded), including re-scan fix-ups.
    if (needsWebsiteReturn || needsReturnReceivedStatus) {
      $set.order_website_status = "return";
    }
    if (actorUserId) $set.updated_by = actorUserId;

    if (needsReturnReceivedStatus) {
      try {
        await applyOrderStatusStockTransition({
          order,
          toStatus: "return_received",
          req,
          logUrl: req.originalUrl || "/api/order/mark-return-received",
        });
      } catch (err) {
        console.error(
          "[order_mark_return_received] stock transition failed:",
          err?.message || err,
        );
      }
    }

    saved = await Order.findOneAndUpdate(
      { _id: order._id, company_id: companyId, status: "active", deletedAt: null },
      { $set },
      { new: true, runValidators: true },
    ).lean();
    if (!saved) {
      return res.status(404).json({
        success: false,
        status: 404,
        error: "Order not found",
      });
    }

    if (needsReturnReceivedStatus) {
      statusChanged = true;
      try {
        await recordOrderStatusUpdate({
          orderId: order._id,
          orderStatus: "return_received",
          companyId,
          source: "oms",
          userId: actorUserId,
        });
      } catch (err) {
        console.error(
          "[order_mark_return_received] status history failed:",
          err?.message || err,
        );
      }
    }
  }

  let message = "Order marked return received";
  if (alreadyReturnReceived && !statusChanged && !needsWebsiteReturn) {
    message = "Order is already return received";
  } else if (alreadyReturnReceived && statusChanged) {
    message = "Order status set to return_received";
  } else if (alreadyReturnReceived && needsWebsiteReturn && !statusChanged) {
    message = "Store status set to return";
  } else if (!alreadyReturnReceived && statusChanged) {
    message = "Order marked return received and status updated";
  }

  return res.status(200).json({
    success: true,
    status: 200,
    message,
    already_return_received: alreadyReturnReceived,
    order_status: saved.order_status || null,
    data: {
      order: {
        _id: saved._id,
        order_no: saved.order_no,
        name: saved.name,
        phone: saved.phone,
        courier_tracking_number: saved.courier_tracking_number,
        order_status: saved.order_status || null,
        order_website_status: saved.order_website_status || null,
        tags: saved.tags || [],
        returned_received_timestamp: saved.returned_received_timestamp || null,
        return_received_by: saved.return_received_by || null,
      },
    },
  });
}

/**
 * Skip when this amount (COD received) is already inserted, or when this
 * order_shipment_period is already inserted on the order.
 */
function shipmentRecordIsDuplicate(existingRecords, candidate) {
  const amount =
    candidate?.order_shipment_cod_received == null ||
    candidate.order_shipment_cod_received === ""
      ? null
      : Number(candidate.order_shipment_cod_received);
  const periodRaw = candidate?.order_shipment_period;
  const period =
    periodRaw == null || String(periodRaw).trim() === ""
      ? null
      : String(periodRaw).trim().toLowerCase();

  return (Array.isArray(existingRecords) ? existingRecords : []).some((rec) => {
    if (!rec || typeof rec !== "object") return false;

    const amountAlreadyInserted =
      amount != null &&
      Number.isFinite(amount) &&
      rec.order_shipment_cod_received != null &&
      Number.isFinite(Number(rec.order_shipment_cod_received)) &&
      Number(rec.order_shipment_cod_received) === amount;

    const recPeriod =
      rec.order_shipment_period == null ||
      String(rec.order_shipment_period).trim() === ""
        ? null
        : String(rec.order_shipment_period).trim().toLowerCase();
    const periodAlreadyInserted =
      period != null && recPeriod != null && period === recPeriod;

    return amountAlreadyInserted || periodAlreadyInserted;
  });
}

/**
 * POST /api/order/shipment-payment-by-tracking
 * Body: {
 *   tracking_no,
 *   order_shipment_cost,
 *   order_shipment_cod_received?,
 *   order_shipment_period?,
 *   order_shipment_weight_charged?
 * }
 * Appends one order_shipment_records entry by CN and adds tag `payment_received`.
 * Skips when this amount or order_shipment_period is already inserted.
 */
async function order_shipment_payment_by_tracking(req, res) {
  const tracking = String(
    req.body?.tracking_no ??
      req.body?.trackingNo ??
      req.body?.tracking_number ??
      req.body?.trackingNumber ??
      req.body?.code ??
      req.body?.barcode ??
      "",
  ).trim();
  if (!tracking) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "tracking_no is required",
      type: "validation",
    });
  }

  const parseNumber = (value, { required = false, field } = {}) => {
    if (value == null || value === "") {
      if (required) {
        const err = new Error(`${field} is required`);
        err.status = 400;
        throw err;
      }
      return null;
    }
    const n = Number(value);
    if (!Number.isFinite(n)) {
      const err = new Error(`${field} must be a number`);
      err.status = 400;
      throw err;
    }
    return n;
  };

  let orderShipmentCost;
  let orderShipmentCodReceived = null;
  let orderShipmentPeriod = null;
  let orderShipmentWeightCharged = null;
  try {
    orderShipmentCost = parseNumber(
      req.body?.order_shipment_cost ??
        req.body?.orderShipmentCost ??
        req.body?.shipping_charges ??
        req.body?.shippingCharges,
      { required: true, field: "order_shipment_cost" },
    );
    orderShipmentCodReceived = parseNumber(
      req.body?.order_shipment_cod_received ??
        req.body?.orderShipmentCodReceived ??
        req.body?.cod_amount ??
        req.body?.codAmount,
      { field: "order_shipment_cod_received" },
    );
    const periodRaw =
      req.body?.order_shipment_period ?? req.body?.orderShipmentPeriod ?? null;
    if (periodRaw != null && String(periodRaw).trim() !== "") {
      orderShipmentPeriod = String(periodRaw).trim();
    }
    orderShipmentWeightCharged = parseNumber(
      req.body?.order_shipment_weight_charged ??
        req.body?.orderShipmentWeightCharged,
      { field: "order_shipment_weight_charged" },
    );
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      status: err.status || 400,
      error: err.message || "Invalid payload",
      type: "validation",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      type: "validation",
    });
  }

  const base = {
    company_id: companyId,
    status: "active",
    deletedAt: null,
  };
  const trackingCandidates = [
    ...new Set([tracking, tracking.toLowerCase(), tracking.toUpperCase()]),
  ];

  const orderSelect =
    "_id order_no courier_tracking_number tracking_number order_shipment_records tags";

  let order = await Order.findOne({
    ...base,
    $or: [
      { courier_tracking_number: { $in: trackingCandidates } },
      { tracking_number: { $in: trackingCandidates } },
    ],
  })
    .select(orderSelect)
    .lean();

  if (!order) {
    const Shipment = getCourierShipmentModel();
    if (Shipment) {
      const shipment = await Shipment.findOne({
        company_id: companyId,
        deletedAt: null,
        tracking_number: { $in: trackingCandidates },
      })
        .sort({ createdAt: -1, created_at: -1 })
        .lean();
      if (shipment?.order_id) {
        order = await Order.findOne({ ...base, _id: shipment.order_id })
          .select(orderSelect)
          .lean();
      }
    }
  }

  if (!order) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "No order found for this tracking number",
      tracking_no: tracking,
      type: "not_found",
    });
  }

  const actorUserId = coalesceObjectId(req.user?._id);
  const shipmentRecord = {
    order_shipment_cost: orderShipmentCost,
    order_shipment_cod_received: orderShipmentCodReceived,
    order_shipment_period: orderShipmentPeriod,
    order_shipment_weight_charged: orderShipmentWeightCharged,
    received_at: new Date(),
  };

  if (shipmentRecordIsDuplicate(order.order_shipment_records, shipmentRecord)) {
    return res.status(200).json({
      success: true,
      status: 200,
      skipped: true,
      message:
        "Shipment payment skipped: amount or order_shipment_period already inserted",
      data: {
        order: {
          _id: order._id,
          order_no: order.order_no,
          courier_tracking_number: order.courier_tracking_number,
          order_shipment_record: null,
          order_shipment_records: order.order_shipment_records || [],
          tags: order.tags || [],
        },
      },
    });
  }

  const update = {
    $push: { order_shipment_records: shipmentRecord },
    $addToSet: { tags: "payment_received" },
  };
  if (actorUserId) update.$set = { updated_by: actorUserId };

  const orderObjectId =
    order._id instanceof mongoose.Types.ObjectId
      ? order._id
      : new mongoose.Types.ObjectId(String(order._id));
  const filterCandidates = [
    {
      _id: orderObjectId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    },
    {
      _id: orderObjectId,
      company_id: String(companyId),
      status: "active",
      deletedAt: null,
    },
  ];

  let updatedOrder = null;
  for (const filter of filterCandidates) {
    const nativeResult = await Order.collection.findOneAndUpdate(
      filter,
      update,
      { returnDocument: "after" },
    );
    const doc =
      nativeResult && nativeResult.value !== undefined
        ? nativeResult.value
        : nativeResult;
    if (doc) {
      updatedOrder = doc;
      break;
    }
  }

  if (!updatedOrder) {
    return res.status(404).json({
      success: false,
      status: 404,
      error: "Order not found",
      type: "not_found",
    });
  }

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Shipment payment saved and payment_received tagged",
    data: {
      order: {
        _id: updatedOrder._id,
        order_no: updatedOrder.order_no,
        courier_tracking_number: updatedOrder.courier_tracking_number,
        order_shipment_record: shipmentRecord,
        order_shipment_records: updatedOrder.order_shipment_records || [],
        tags: updatedOrder.tags || [],
      },
    },
  });
}

/**
 * POST /api/order/import-courier-shipment-fields
 * Body: { rows: [{ tracking_number, order_shipment_cost, order_shipment_cod_received?, order_shipment_period?, order_shipment_weight_charged? }] }
 * Matches orders by courier tracking / CN, writes shipment settlement fields,
 * and adds tag `payment_received`.
 * Skips rows when this amount or order_shipment_period is already inserted.
 */
async function order_import_courier_shipment_fields(req, res) {
  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      type: "validation",
    });
  }

  const rawRows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rawRows.length) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "rows is required",
      details: "Send { rows: [{ tracking_number, order_shipment_cost, ... }] }",
      type: "validation",
    });
  }

  const parseOptionalNumber = (value) => {
    if (value == null || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  const normalized = [];
  const invalid = [];
  for (let i = 0; i < rawRows.length; i += 1) {
    const row = rawRows[i] || {};
    const tracking = String(
      row.tracking_number ?? row.trackingNumber ?? row.parcel_no ?? row.ParcelNo ?? "",
    )
      .trim();
    const costRaw = row.order_shipment_cost ?? row.orderShipmentCost;
    const cost =
      costRaw == null || costRaw === "" ? NaN : Number(costRaw);
    if (!tracking) {
      invalid.push({ index: i, error: "missing tracking_number" });
      continue;
    }
    if (!Number.isFinite(cost)) {
      invalid.push({
        index: i,
        tracking,
        error: "order_shipment_cost is required and must be a number",
      });
      continue;
    }
    const periodRaw =
      row.order_shipment_period ?? row.orderShipmentPeriod ?? null;
    const period =
      periodRaw == null || String(periodRaw).trim() === ""
        ? null
        : String(periodRaw).trim();
    const codReceived = parseOptionalNumber(
      row.order_shipment_cod_received ??
        row.orderShipmentCodReceived ??
        row.cod_amount ??
        row.codAmount,
    );
    const weight = parseOptionalNumber(
      row.order_shipment_weight_charged ?? row.orderShipmentWeightCharged,
    );
    normalized.push({
      tracking,
      trackingKey: tracking.toLowerCase(),
      order_shipment_cost: cost,
      order_shipment_cod_received: codReceived,
      order_shipment_period: period,
      order_shipment_weight_charged: weight,
    });
  }

  if (!normalized.length) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "No valid shipment rows",
      details: invalid,
      type: "validation",
    });
  }

  const trackingKeys = [...new Set(normalized.map((row) => row.trackingKey))];
  const trackingCandidates = [
    ...new Set(
      normalized.flatMap((row) => [
        row.tracking,
        row.trackingKey,
        row.tracking.toUpperCase(),
        row.tracking.toLowerCase(),
      ]),
    ),
  ];
  const base = {
    company_id: companyId,
    status: "active",
    deletedAt: null,
  };

  const orderImportSelect =
    "_id order_no courier_tracking_number tracking_number order_shipment_records";

  const orders = await Order.find({
    ...base,
    $or: [
      { courier_tracking_number: { $in: trackingCandidates } },
      { tracking_number: { $in: trackingCandidates } },
    ],
  })
    .select(orderImportSelect)
    .lean();

  const byTracking = new Map();
  for (const order of orders) {
    for (const raw of [order.courier_tracking_number, order.tracking_number]) {
      const key = String(raw || "").trim().toLowerCase();
      if (key && !byTracking.has(key)) byTracking.set(key, order);
    }
  }

  // Fallback: unresolved CNs via courier_shipments.
  const missingKeys = trackingKeys.filter((key) => !byTracking.has(key));
  if (missingKeys.length) {
    const Shipment = getCourierShipmentModel();
    if (Shipment) {
      const shipments = await Shipment.find({
        company_id: companyId,
        deletedAt: null,
        tracking_number: {
          $in: missingKeys.concat(
            missingKeys.map((key) => key.toUpperCase()),
            missingKeys.map((key) => key.toLowerCase()),
          ),
        },
      })
        .select("tracking_number order_id")
        .sort({ createdAt: -1, created_at: -1 })
        .lean();
      const orderIds = [
        ...new Set(
          shipments
            .map((shipment) => String(shipment?.order_id || "").trim())
            .filter(Boolean),
        ),
      ];
      if (orderIds.length) {
        const linkedOrders = await Order.find({
          ...base,
          _id: { $in: orderIds },
        })
          .select(orderImportSelect)
          .lean();
        const orderById = new Map(
          linkedOrders.map((order) => [String(order._id), order]),
        );
        for (const shipment of shipments) {
          const key = String(shipment?.tracking_number || "")
            .trim()
            .toLowerCase();
          const order = orderById.get(String(shipment?.order_id || "").trim());
          if (key && order && !byTracking.has(key)) byTracking.set(key, order);
        }
      }
    }
  }

  const actorUserId = coalesceObjectId(req.user?._id);
  const ops = [];
  const updated = [];
  const skipped = [];
  const notFound = [];
  const recordsByOrder = new Map();
  /** Existing + newly accepted records per order (for in-batch dup checks). */
  const knownRecordsByOrder = new Map();

  for (const row of normalized) {
    const order = byTracking.get(row.trackingKey);
    if (!order) {
      notFound.push(row.tracking);
      continue;
    }
    const orderId = String(order._id);
    if (!knownRecordsByOrder.has(orderId)) {
      knownRecordsByOrder.set(
        orderId,
        Array.isArray(order.order_shipment_records)
          ? [...order.order_shipment_records]
          : [],
      );
    }
    const record = {
      order_shipment_cost: row.order_shipment_cost,
      order_shipment_cod_received: row.order_shipment_cod_received,
      order_shipment_period: row.order_shipment_period,
      order_shipment_weight_charged: row.order_shipment_weight_charged,
      received_at: new Date(),
    };
    const known = knownRecordsByOrder.get(orderId);
    if (shipmentRecordIsDuplicate(known, record)) {
      skipped.push({
        order_id: order._id,
        order_no: order.order_no || null,
        tracking_number: row.tracking,
        order_shipment_cost: row.order_shipment_cost,
        order_shipment_cod_received: row.order_shipment_cod_received,
        order_shipment_period: row.order_shipment_period,
        reason: "duplicate_amount_or_period",
      });
      continue;
    }
    known.push(record);
    const bucket = recordsByOrder.get(orderId) || { order, records: [] };
    bucket.records.push(record);
    recordsByOrder.set(orderId, bucket);
    updated.push({
      order_id: order._id,
      order_no: order.order_no || null,
      tracking_number: row.tracking,
      order_shipment_cost: row.order_shipment_cost,
      order_shipment_cod_received: row.order_shipment_cod_received,
      order_shipment_period: row.order_shipment_period,
      order_shipment_weight_charged: row.order_shipment_weight_charged,
      tag: "payment_received",
    });
  }

  for (const { order, records } of recordsByOrder.values()) {
    if (!records.length) continue;
    const latest = records[records.length - 1];
    const $set = {
      order_shipment_cost: latest.order_shipment_cost,
    };
    if (latest.order_shipment_cod_received != null) {
      $set.order_shipment_cod_received = latest.order_shipment_cod_received;
    }
    if (latest.order_shipment_period != null) {
      $set.order_shipment_period = latest.order_shipment_period;
    }
    if (latest.order_shipment_weight_charged != null) {
      $set.order_shipment_weight_charged = latest.order_shipment_weight_charged;
    }
    if (actorUserId) $set.updated_by = actorUserId;

    ops.push({
      updateOne: {
        filter: { _id: order._id, company_id: companyId, status: "active", deletedAt: null },
        update: {
          $set,
          $push: { order_shipment_records: { $each: records } },
          $addToSet: { tags: "payment_received" },
        },
      },
    });
  }

  if (ops.length) {
    await Order.bulkWrite(ops, { ordered: false });
  }

  return res.status(200).json({
    success: true,
    status: 200,
    message: "Courier shipment fields imported and payment_received tagged",
    data: {
      matched: updated.length,
      updated,
      skipped,
      skipped_count: skipped.length,
      not_found: [...new Set(notFound)],
      invalid,
      total_rows: rawRows.length,
    },
  });
}

function criticalTagAction(order) {
  const critical = Order.shouldMarkCritical(order);
  const had = Array.isArray(order.tags) && order.tags.includes("critical");
  if (critical && !had) return "marked";
  if (!critical && had) return "unmarked";
  return "unchanged";
}

/**
 * POST /api/order/sync-critical-tag/:id
 * POST /api/order/sync-critical-tag
 * With no id, every order is checked. With an id or order_ids, only those orders.
 * Adds `critical` for return, pending, or cancelled, and removes it otherwise.
 */
async function order_sync_critical_tag(req, res) {
  const companyId = coalesceObjectId(req.user?.company_id);
  const rawIds = [
    req.params?.id,
    ...(Array.isArray(req.body?.order_ids) ? req.body.order_ids : []),
    ...(Array.isArray(req.body?.ids) ? req.body.ids : []),
  ]
    .map((id) => String(id || "").trim())
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
  const orderIds = [...new Set(rawIds)];

  const filter = {
    deletedAt: null,
    ...(orderIds.length ? { _id: { $in: orderIds } } : {}),
    ...(companyId && orderIds.length ? { company_id: companyId } : {}),
  };

  let checked = 0;
  let marked = 0;
  let unmarked = 0;
  const orders = [];
  const ops = [];

  const flush = async () => {
    if (!ops.length) return;
    await Order.bulkWrite(ops, { ordered: false });
    ops.length = 0;
  };

  const cursor = Order.find(filter)
    .select("order_no order_status tracking_status courier_tracking_number tracking_number exact_courier_status tags")
    .lean()
    .cursor();

  for await (const order of cursor) {
    checked += 1;
    const action = criticalTagAction(order);
    const critical = Order.shouldMarkCritical(order);
    if (action === "marked") {
      marked += 1;
      ops.push({
        updateOne: {
          filter: { _id: order._id },
          update: { $addToSet: { tags: "critical" } },
        },
      });
    } else if (action === "unmarked") {
      unmarked += 1;
      ops.push({
        updateOne: {
          filter: { _id: order._id },
          update: { $pull: { tags: "critical" } },
        },
      });
    }
    if (orderIds.length) {
      orders.push({
        order_id: order._id,
        order_no: order.order_no || null,
        order_status: order.order_status || null,
        tracking_status: order.tracking_status || null,
        critical,
        action,
      });
    }
    if (ops.length >= 500) await flush();
  }
  await flush();

  return res.status(200).json({
    success: true,
    scope: orderIds.length ? "selected" : "all",
    checked,
    marked,
    unmarked,
    ...(orderIds.length ? { orders } : {}),
  });
}

/**
 * GET /api/order/public-stale-tracking-orders
 * No auth. Orders whose last_tracking_sync is at least `hours` old (default 3).
 * Query: hours, company_id, include_never_synced, require_tracking_number,
 * limit (1–2000, default 100) — random sample when listing; oldest stale first when process=1
 * process=1 (queue fetch_courier_status for each picked order; emails queue summary)
 */
const STALE_TRACKING_QUEUE_EMAIL_TO = "johndavid78663@gmail.com";

async function emailStaleTrackingQueueSummary({
  hours,
  limit,
  totalMatching,
  processedCount,
  created,
  skipped,
  failed,
  pendingInQueue,
  createdOrderNos = [],
  skippedOrderNos = [],
  failedOrderNos = [],
}) {
  try {
    const { sendEmail } = require("../utils/orderUpdateMail");
    const when = new Date().toLocaleString("en-GB", {
      timeZone: "Asia/Karachi",
      dateStyle: "medium",
      timeStyle: "short",
    });
    const formatOrderNos = (list) =>
      list.length ? list.join(", ") : "(none)";
    const lines = [
      `Stale tracking queue — ${when}`,
      "",
      `Hours threshold: ${hours}`,
      `Random sample limit: ${limit}`,
      `Stale orders matching filter: ${totalMatching}`,
      `Random orders picked this run: ${processedCount}`,
      "",
      `Added to queue (new): ${created}`,
      `Already in queue (skipped): ${skipped}`,
      `Failed to queue: ${failed}`,
      `Pending fetch_courier_status jobs now: ${pendingInQueue}`,
      "",
      `Order nos added to queue: ${formatOrderNos(createdOrderNos)}`,
      `Order nos already in queue (skipped): ${formatOrderNos(skippedOrderNos)}`,
      `Order nos failed to queue: ${formatOrderNos(failedOrderNos)}`,
      "",
      "Left is counted before these jobs finish.",
      "A failed courier lookup still updates last_tracking_sync, so the same orders wait until the hours threshold before they are queued again.",
      "This email is sent when process=1 is used on /order/public-stale-tracking-orders.",
    ];
    return await sendEmail({
      to: STALE_TRACKING_QUEUE_EMAIL_TO,
      subject: `Tracking queue: +${created} added, ${pendingInQueue} pending, ${totalMatching} left`,
      text: lines.join("\n"),
    });
  } catch (err) {
    return {
      sent: false,
      reason: "send_failed",
      error: err?.message || "Failed to send queue summary email",
    };
  }
}

async function getPublicStaleTrackingOrders(req, res) {
  try {
    const hoursRaw = req.query?.hours ?? req.query?.last_tracking_sync_older_than_hours ?? 3;
    const hours = Number(hoursRaw);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
      return res.status(400).json({
        success: false,
        message: "hours must be a number between 1 and 8760.",
      });
    }

    const limitRaw =
      req.query?.limit ?? req.query?.page_size ?? req.query?.pageSize ?? 100;
    const limitParsed = Number(limitRaw);
    if (!Number.isFinite(limitParsed) || limitParsed < 1) {
      return res.status(400).json({
        success: false,
        message: "limit must be a number between 1 and 2000.",
      });
    }
    const limit = Math.min(2000, Math.max(1, Math.floor(limitParsed)));
    const before = new Date(Date.now() - hours * 60 * 60 * 1000);
    const includeNeverSynced = ["1", "true", "yes"].includes(
      String(req.query?.include_never_synced || "").trim().toLowerCase(),
    );
    const queueProcesses = ["1", "true", "yes"].includes(
      String(req.query?.process || "").trim().toLowerCase(),
    );

    // Keep syncing until BOTH POS and courier say delivered.
    // Only then exclude from the stale tracking queue.
    const filter = {
      status: "active",
      deletedAt: null,
      $nor: [
        {
          order_status: "delivered",
          exact_courier_status: { $regex: /^delivered$/i },
        },
      ],
      ...(includeNeverSynced
        ? {
            $or: [
              { last_tracking_sync: null },
              { last_tracking_sync: { $lte: before } },
            ],
          }
        : { last_tracking_sync: { $ne: null, $lte: before } }),
      ...buildRequireTrackingNumberFilter({
        require_tracking_number:
          req.query?.require_tracking_number == null
            ? "1"
            : req.query.require_tracking_number,
      }),
    };

    const companyId = coalesceObjectId(req.query?.company_id);
    if (companyId) filter.company_id = companyId;

    const selectFields = {
      _id: 1,
      order_no: 1,
      company_id: 1,
      courier_tracking_number: 1,
      tracking_number: 1,
      exact_courier_status: 1,
      tracking_status: 1,
      order_status: 1,
      last_tracking_sync: 1,
      last_tracking_activity_sync: 1,
      last_courier_activity: 1,
    };

    // Queue runs take the oldest stale orders first so the pool drains.
    // Listing without process=1 still returns a random sample.
    const [total, rows] = await Promise.all([
      Order.countDocuments(filter),
      queueProcesses
        ? Order.find(filter, selectFields)
            .sort({ last_tracking_sync: 1, _id: 1 })
            .limit(limit)
            .lean()
        : Order.aggregate([
            { $match: filter },
            { $sample: { size: limit } },
            { $project: selectFields },
          ]),
    ]);

    let processResult = null;
    if (queueProcesses && rows.length) {
      const ProcessModel = require("../models/process");
      const { enqueueProcess } = require("../utils/processQueue");
      const created = [];
      const skipped = [];
      const failed = [];

      for (const order of rows) {
        const orderId = order._id;
        const orderNo = order.order_no || String(orderId || "");
        const rowCompanyId = coalesceObjectId(order.company_id);
        if (!orderId || !rowCompanyId) {
          failed.push({
            order_id: orderId || null,
            order_no: orderNo || null,
            error: "order_id and company_id are required",
          });
          continue;
        }

        try {
          const pending = await ProcessModel.findOne({
            order_id: orderId,
            action: "fetch_courier_status",
            company_id: rowCompanyId,
            progress: { $in: ["not_started", "started"] },
            deletedAt: null,
          })
            .select("_id")
            .lean();
          if (pending) {
            skipped.push({
              order_id: orderId,
              order_no: orderNo,
              process_id: pending._id,
              reason: "already_queued",
            });
            continue;
          }

          const cn =
            order.courier_tracking_number || order.tracking_number || "";
          const doc = await ProcessModel.create({
            order_id: orderId,
            action: "fetch_courier_status",
            company_id: rowCompanyId,
            status: "active",
            progress: "not_started",
            priority: 50,
            limit: 1,
            page: 1,
            offset: 0,
            count: 0,
            hits: 0,
            remarks: cn
              ? `Stale tracking queue for ${orderNo} (${cn})`
              : `Stale tracking queue for ${orderNo}`,
          });
          const queueResult = await enqueueProcess(doc);
          created.push({
            order_id: orderId,
            order_no: orderNo,
            process_id: doc._id,
            queued: Boolean(queueResult?.queued),
          });
        } catch (err) {
          failed.push({
            order_id: orderId,
            order_no: orderNo,
            error: err?.message || "Failed to queue process",
          });
        }
      }

      let pendingInQueue = 0;
      try {
        const pendingFilter = {
          action: "fetch_courier_status",
          progress: { $in: ["not_started", "started"] },
          deletedAt: null,
          status: "active",
        };
        if (companyId) pendingFilter.company_id = companyId;
        pendingInQueue = await ProcessModel.countDocuments(pendingFilter);
      } catch {
        pendingInQueue = created.length + skipped.length;
      }

      const emailResult = await emailStaleTrackingQueueSummary({
        hours,
        limit,
        totalMatching: total,
        processedCount: rows.length,
        created: created.length,
        skipped: skipped.length,
        failed: failed.length,
        pendingInQueue,
        createdOrderNos: created.map((r) => r.order_no).filter(Boolean),
        skippedOrderNos: skipped.map((r) => r.order_no).filter(Boolean),
        failedOrderNos: failed.map((r) => r.order_no).filter(Boolean),
      });

      processResult = {
        queued: true,
        action: "fetch_courier_status",
        selection: "random",
        created: created.length,
        skipped: skipped.length,
        failed: failed.length,
        pending_in_queue: pendingInQueue,
        email: emailResult,
        created_rows: created,
        skipped_rows: skipped,
        failed_rows: failed,
      };
    } else if (queueProcesses && !rows.length) {
      processResult = {
        queued: false,
        action: "fetch_courier_status",
        selection: "random",
        created: 0,
        skipped: 0,
        failed: 0,
        pending_in_queue: 0,
        message: "No stale orders matched to queue.",
      };
    }

    return res.status(200).json({
      success: true,
      hours,
      cutoff: before.toISOString(),
      selection: "random",
      limit,
      total,
      count: rows.length,
      process: processResult,
      data: rows,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err?.message || "Failed to list stale tracking orders.",
    });
  }
}

function criticalRuleTokens(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function criticalRuleSlug(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function orderNumberFromOrderNo(orderNo) {
  const match = String(orderNo || "").match(/(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

function orderInNumberRange(orderNo, value) {
  const match = String(value || "").match(/(\d+)\D+(\d+)/);
  if (!match) return false;
  const number = orderNumberFromOrderNo(orderNo);
  if (!Number.isFinite(number)) return false;
  const from = Number(match[1]);
  const to = Number(match[2]);
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  return number >= low && number <= high;
}

function criticalConditionReason(order, rule) {
  const tags = (Array.isArray(order?.tags) ? order.tags : []).map((tag) =>
    String(tag || "").trim().toLowerCase(),
  );
  const trackingId = String(
    order?.courier_tracking_number || order?.tracking_number || "",
  ).trim();
  const trackingStatus = String(order?.tracking_status || "").toLowerCase();
  const exactStatus = String(order?.exact_courier_status || "").toLowerCase();
  const exactSlug = criticalRuleSlug(order?.exact_courier_status);
  const tokens = criticalRuleTokens(rule?.value);
  const foundToken = (text) => tokens.find((token) => text.includes(token));

  switch (rule?.field) {
    case "courier_status": {
      const expected = criticalRuleSlug(rule?.value);
      const matched = [order?.order_status, order?.tracking_status, order?.exact_courier_status]
        .map(criticalRuleSlug)
        .some((status) => status && status === expected);
      return matched ? `courier status is ${rule.value}` : "";
    }
    case "tracking_status_contains": {
      const hit = foundToken(trackingStatus);
      return hit ? `found ${hit} in tracking status` : "";
    }
    case "exact_courier_status_is": {
      const hit = tokens.find((token) => exactSlug === criticalRuleSlug(token));
      return hit ? `found ${hit} in status` : "";
    }
    case "exact_courier_status_contains": {
      const hit = foundToken(exactStatus);
      return hit ? `found ${hit} in status` : "";
    }
    case "has_tag": {
      const hit = tokens.find((token) => tags.includes(token));
      return hit ? `has tag ${hit}` : "";
    }
    case "has_tracking_number":
      return trackingId ? "has a tracking number" : "";
    case "missing_tracking_number":
      return trackingId ? "" : "does not have a tracking number";
    default:
      return "";
  }
}

function criticalConditionMatches(order, rule) {
  return Boolean(criticalConditionReason(order, rule));
}

/** Same orders the list shows as "Add tracking": no live courier CN. */
async function orderIdsWithVisibleTracking(orderDocs) {
  const visible = new Set();
  const ids = (Array.isArray(orderDocs) ? orderDocs : [])
    .map((order) => order?._id)
    .filter(Boolean);
  if (!ids.length) return visible;
  const CourierShipment = getCourierShipmentModel();
  if (!CourierShipment) return visible;
  const activeShipments = await CourierShipment.find({
    order_id: { $in: ids },
    deletedAt: null,
    tracking_number: { $nin: [null, ""] },
    shipment_status: { $nin: ["Cancelled", "Failed"] },
  })
    .select("order_id")
    .lean();
  for (const shipment of activeShipments) visible.add(String(shipment.order_id));
  const cancelledShipments = await CourierShipment.find({
    order_id: { $in: ids },
    deletedAt: null,
    tracking_number: { $nin: [null, ""] },
    shipment_status: "Cancelled",
  })
    .select("order_id tracking_number")
    .lean();
  const cancelledKeys = new Set(
    cancelledShipments.map(
      (shipment) => `${shipment.order_id}:${String(shipment.tracking_number).trim()}`,
    ),
  );
  for (const order of orderDocs) {
    const key = String(order._id);
    if (visible.has(key)) continue;
    const trackingNumber = String(order?.courier_tracking_number || "").trim();
    if (trackingNumber && !cancelledKeys.has(`${key}:${trackingNumber}`)) {
      visible.add(key);
    }
  }
  return visible;
}

function criticalRulesUseJoins(rules) {
  return rules.some((rule) => rule?.join === "and" || rule?.join === "or" || rule?.groupStart || rule?.groupEnd);
}

function evaluateCriticalRuleExpression(order, rules) {
  const tokens = [];
  rules.forEach((rule, index) => {
    if (index > 0) tokens.push(rule?.join === "and" ? "AND" : "OR");
    if (rule?.groupStart) tokens.push("(");
    const reason = criticalConditionReason(order, rule);
    tokens.push({
      matched: Boolean(reason),
      reason,
      action: rule?.action === "remove" ? "remove" : "add",
    });
    if (rule?.groupEnd) tokens.push(")");
  });

  let cursor = 0;
  const parseOr = () => {
    let left = parseAnd();
    while (tokens[cursor] === "OR") {
      cursor += 1;
      const right = parseAnd();
      left = left.matched ? left : right;
    }
    return left;
  };
  const parseAnd = () => {
    let left = parsePrimary();
    while (tokens[cursor] === "AND") {
      cursor += 1;
      const right = parsePrimary();
      const matched = left.matched && right.matched;
      left = {
        matched,
        reason: matched ? [left.reason, right.reason].filter(Boolean).join(" and ") : "",
        action: matched ? right.action || left.action : "",
      };
    }
    return left;
  };
  const parsePrimary = () => {
    if (tokens[cursor] === "(") {
      cursor += 1;
      const inner = parseOr();
      if (tokens[cursor] === ")") cursor += 1;
      return inner;
    }
    return tokens[cursor++] || { matched: false, reason: "" };
  };

  if (!rules.length) return { matched: false, reason: "" };
  return parseOr();
}

function firstCriticalRuleReason(order, tagRules, action) {
  const rules = tagRules.filter((rule) => {
    const isRemove = rule?.action === "remove";
    return action === "remove" ? isRemove : !isRemove;
  });
  if (!rules.length) return "";
  if (criticalRulesUseJoins(rules)) {
    const result = evaluateCriticalRuleExpression(order, rules);
    return result.matched ? result.reason : "";
  }
  for (const rule of rules) {
    const reason = criticalConditionReason(order, rule);
    if (reason) return reason;
  }
  return "";
}

const CRITICAL_TAG_RULES_EMAIL_TO = "johndavid78663@gmail.com";

async function emailCriticalTagRuleSummary({ checked, skipped, marked, unmarked, added, removed, skippedLines }) {
  try {
    const { sendEmail } = require("../utils/orderUpdateMail");
    const linesFor = (title, rows) => {
      const body = rows.length
        ? rows.map((row) => `${row.order_no || "Order"} :: ${row.reason}`).join("\n")
        : "(none)";
      return `${title}\n${body}`;
    };
    const text = [
      "Critical tag rules",
      "",
      `Checked ${checked}. Added ${marked}. Removed ${unmarked}. Skipped ${skipped}.`,
      "",
      linesFor("Add tags.", added),
      "",
      linesFor("Remove tags.", removed),
      "",
      linesFor("Skipped.", skippedLines),
    ].join("\n");
    await sendEmail({
      to: CRITICAL_TAG_RULES_EMAIL_TO,
      subject: `Critical tag rules — added ${marked}, removed ${unmarked}`,
      text,
    });
  } catch (err) {
    console.error("critical tag rules email failed:", err?.message || err);
  }
}

/**
 * POST /api/order/run-critical-tag-rules
 * POST /api/order/run-critical-tag-rules/:id
 * Runs company.critical_tag_conditions. Order-number ranges with
 * "Do not include" keep those orders out of the tagged set and remove the tag.
 * "Include" limits the run to that range when at least one include range is saved.
 */
async function runCompanyTagRules(req, res, options = {}) {
  const tagName = String(options.tag || "critical").trim() || "critical";
  const conditionsField = String(options.conditionsField || "critical_tag_conditions").trim();
  const emptyMessage =
    options.emptyMessage || "No critical tag conditions are saved for this company";
  const applyAddTrackingException = options.applyAddTrackingException !== false;
  const sendSummaryEmail = options.sendSummaryEmail !== false;
  const noteAdded = options.noteAdded || "Critical tag added";
  const noteRemoved = options.noteRemoved || "Critical tag removed";

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "Company was not found",
    });
  }

  const company = await Company.findById(companyId)
    .select(conditionsField)
    .lean();
  const rules = Array.isArray(company?.[conditionsField])
    ? company[conditionsField]
    : [];
  if (!rules.length) {
    return res.status(400).json({
      success: false,
      message: emptyMessage,
    });
  }

  const rawIds = [
    req.params?.id,
    ...(Array.isArray(req.body?.order_ids) ? req.body.order_ids : []),
    ...(Array.isArray(req.body?.ids) ? req.body.ids : []),
  ]
    .map((id) => String(id || "").trim())
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
  const orderIds = [...new Set(rawIds)];
  const filter = {
    deletedAt: null,
    company_id: companyId,
    ...(orderIds.length ? { _id: { $in: orderIds } } : {}),
  };

  const rangeRules = rules.filter((rule) => rule?.field === "order_number_range");
  const includeRanges = rangeRules.filter((rule) => rule?.action === "add");
  const excludeRanges = rangeRules.filter((rule) => rule?.action !== "add");
  const tagRules = rules.filter((rule) => rule?.field !== "order_number_range");

  let checked = 0;
  let skipped = 0;
  let marked = 0;
  let unmarked = 0;
  const added = [];
  const removed = [];
  const skippedLines = [];
  const orders = [];
  const ops = [];
  const flush = async () => {
    if (!ops.length) return;
    await Order.bulkWrite(ops, { ordered: false });
    ops.length = 0;
  };

  const batchLimit = Math.min(Math.max(Number(req.body?.limit) || 0, 0), 500);
  const batchSkip = Math.max(Number(req.body?.skip) || 0, 0);
  const batched = batchLimit > 0 && !orderIds.length;
  const total = batched ? await Order.countDocuments(filter) : 0;
  const query = Order.find(filter)
    .select(
      "order_no order_status tracking_status courier_tracking_number tracking_number exact_courier_status tags",
    )
    .sort({ _id: 1 });
  if (batched) query.skip(batchSkip).limit(batchLimit);
  const orderDocs = await query.lean();
  const visibleTrackingIds = await orderIdsWithVisibleTracking(orderDocs);

  for (const order of orderDocs) {
    checked += 1;
    const excluded = excludeRanges.some((rule) =>
      orderInNumberRange(order.order_no, rule.value),
    );
    const included =
      !includeRanges.length ||
      includeRanges.some((rule) => orderInNumberRange(order.order_no, rule.value));
    if (excluded || !included) {
      const range = excluded ? excludeRanges : includeRanges;
      const reason = excluded
        ? `order number is not included (${range[0]?.value || "range"})`
        : `order number is outside the included range (${range[0]?.value || "range"})`;
      const hasCritical = (Array.isArray(order.tags) ? order.tags : []).some(
        (tag) => String(tag || "").trim().toLowerCase() === tagName,
      );
      if (hasCritical) {
        unmarked += 1;
        removed.push({
          order_id: order._id,
          order_no: order.order_no || null,
          reason,
        });
        ops.push({
          updateOne: {
            filter: { _id: order._id },
            update: { $pull: { tags: tagName } },
          },
        });
        if (ops.length >= 500) await flush();
      } else {
        skipped += 1;
        skippedLines.push({ order_no: order.order_no || null, reason });
      }
      if (orderIds.length) {
        orders.push({
          order_id: order._id,
          order_no: order.order_no || null,
          action: hasCritical ? "unmarked" : "skipped",
          reason,
        });
      }
      continue;
    }

    const showsAddTracking = applyAddTrackingException && !visibleTrackingIds.has(String(order._id));
    if (showsAddTracking) {
      const hasCritical = (Array.isArray(order.tags) ? order.tags : []).some(
        (tag) => String(tag || "").trim().toLowerCase() === tagName,
      );
      if (hasCritical) {
        unmarked += 1;
        removed.push({
          order_id: order._id,
          order_no: order.order_no || null,
          reason: "Add tracking is showing",
        });
        ops.push({
          updateOne: {
            filter: { _id: order._id },
            update: { $pull: { tags: tagName } },
          },
        });
      }
      if (orderIds.length) {
        orders.push({
          order_id: order._id,
          order_no: order.order_no || null,
          action: hasCritical ? "unmarked" : "unchanged",
          reason: "Add tracking is showing",
        });
      }
      if (ops.length >= 500) await flush();
      continue;
    }

    if (!tagRules.length) {
      if (orderIds.length) {
        orders.push({
          order_id: order._id,
          order_no: order.order_no || null,
          action: "unchanged",
          reason: "no tag rule saved",
        });
      }
      continue;
    }

    const removeRules = tagRules.filter((rule) => rule?.action === "remove");
    const addRules = tagRules.filter((rule) => rule?.action !== "remove");
    const removeDecision = removeRules.length
      ? (criticalRulesUseJoins(removeRules)
        ? evaluateCriticalRuleExpression(order, removeRules)
        : {
            matched: Boolean(firstCriticalRuleReason(order, removeRules, "remove")),
            reason: firstCriticalRuleReason(order, removeRules, "remove"),
          })
      : { matched: false, reason: "" };
    const addDecision = removeDecision.matched
      ? { matched: false, reason: "" }
      : (addRules.length
        ? (criticalRulesUseJoins(addRules)
          ? evaluateCriticalRuleExpression(order, addRules)
          : {
              matched: Boolean(firstCriticalRuleReason(order, addRules, "add")),
              reason: firstCriticalRuleReason(order, addRules, "add"),
            })
        : { matched: false, reason: "" });
    const removeReason = removeDecision.matched ? removeDecision.reason : "";
    const addReason = addDecision.matched ? addDecision.reason : "";
    const removeMatch = Boolean(removeReason);
    const addMatch = Boolean(addReason);
    const hasCritical = (Array.isArray(order.tags) ? order.tags : []).some(
      (tag) => String(tag || "").trim().toLowerCase() === tagName,
    );
    let action = "unchanged";
    let reason = "";
    if (addMatch && !hasCritical) {
      action = "marked";
      reason = addReason;
      marked += 1;
      added.push({ order_id: order._id, order_no: order.order_no || null, reason });
      ops.push({
        updateOne: {
          filter: { _id: order._id },
          update: { $addToSet: { tags: tagName } },
        },
      });
    } else if (!addMatch && hasCritical) {
      action = "unmarked";
      reason = removeReason || "no add rule matched";
      unmarked += 1;
      removed.push({ order_id: order._id, order_no: order.order_no || null, reason });
      ops.push({
        updateOne: {
          filter: { _id: order._id },
          update: { $pull: { tags: tagName } },
        },
      });
    }
    if (orderIds.length) {
      orders.push({
        order_id: order._id,
        order_no: order.order_no || null,
        action,
        reason: reason || null,
      });
    }
    if (ops.length >= 500) await flush();
  }
  await flush();

  const actorUserId = coalesceObjectId(req.user?._id);
  const noteDocs = [
    ...added.map((row) => ({ row, title: noteAdded })),
    ...removed.map((row) => ({ row, title: noteRemoved })),
  ].map(({ row, title }) => {
    const noteDoc = {
      order_id: row.order_id,
      type: "notes",
      note: `${title}. ${row.order_no || "Order"} :: ${row.reason}`,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    };
    if (actorUserId) {
      noteDoc.created_by = actorUserId;
      noteDoc.updated_by = actorUserId;
    }
    return noteDoc;
  });
  if (noteDocs.length) {
    await OrderNotes.insertMany(noteDocs, { ordered: false }).catch((err) => {
      console.error("critical tag rule notes failed:", err?.message || err);
    });
  }

  if (!batched && sendSummaryEmail) {
    await emailCriticalTagRuleSummary({
      checked,
      skipped,
      marked,
      unmarked,
      added,
      removed,
      skippedLines,
    });
  }

  return res.status(200).json({
    success: true,
    scope: orderIds.length ? "selected" : "all",
    rules,
    checked,
    skipped,
    marked,
    unmarked,
    ...(batched
      ? {
          total,
          skip: batchSkip,
          limit: batchLimit,
          done: batchSkip + checked >= total,
        }
      : {}),
    ...(orderIds.length ? { orders } : {}),
  });
}

const ORDER_PAYMENT_STATUS_OPTIONS = [
  {
    key: "default_cod_account",
    fallbackKey: "default_cod_account_id",
    label: "Cash on Delivery",
  },
  { key: "default_bank_transfer", label: "Bank Transfer" },
  { key: "default_paid_online", label: "Paid Online" },
];

function companyPaymentAccountId(company, option) {
  return (
    coalesceObjectId(company?.[option.key]) ||
    (option.fallbackKey ? coalesceObjectId(company?.[option.fallbackKey]) : null)
  );
}

/**
 * PATCH /api/order/update-preferred-courier/:id
 * Body: { preferred_courier_id } (empty/null clears it).
 */
async function order_update_preferred_courier(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({ success: false, status: 400, message: "Invalid order id" });
  }
  const raw = req.body?.preferred_courier_id;
  const courierId = raw ? coalesceObjectId(raw) : null;
  if (raw && !courierId) {
    return res.status(400).json({ success: false, status: 400, message: "Invalid courier id" });
  }
  try {
    const filter = { _id: orderId };
    const companyId = coalesceObjectId(req.user?.company_id);
    if (companyId) filter.company_id = companyId;
    const existing = await Order.findOne(filter).select("_id company_id preferred_courier_id").lean();
    if (!existing) {
      return res.status(404).json({ success: false, status: 404, message: "Order not found" });
    }
    const order = await Order.findOneAndUpdate(
      filter,
      courierId ? { $set: { preferred_courier_id: courierId } } : { $unset: { preferred_courier_id: 1 } },
      { new: true },
    )
      .select("_id preferred_courier_id")
      .lean();
    if (!order) {
      return res.status(404).json({ success: false, status: 404, message: "Order not found" });
    }

    // Activity note, only when the preferred courier actually changed.
    let noteRow = null;
    const previousId = coalesceObjectId(existing.preferred_courier_id);
    if (String(previousId || "") !== String(courierId || "")) {
      try {
        const Courier = require("../models/courier");
        const ids = [previousId, courierId].filter(Boolean);
        const rows = ids.length ? await Courier.find({ _id: { $in: ids } }).select("_id name").lean() : [];
        const nameOf = (id) =>
          String(rows.find((row) => String(row._id) === String(id))?.name || "").trim() || "a courier";
        const actor = String(req.user?.name || req.user?.email || "").trim();
        const by = actor ? ` by ${actor}` : "";
        const noteText = !courierId
          ? `Preferred courier removed (was ${nameOf(previousId)})${by}`
          : previousId
            ? `Preferred courier changed from ${nameOf(previousId)} to ${nameOf(courierId)}${by}`
            : `Preferred courier set to ${nameOf(courierId)}${by}`;
        const actorUserId = coalesceObjectId(req.user?._id);
        const noteDoc = {
          order_id: existing._id,
          type: "notes",
          note: noteText,
          company_id: existing.company_id || companyId,
          status: "active",
          deletedAt: null,
        };
        if (actorUserId) {
          noteDoc.created_by = actorUserId;
          noteDoc.updated_by = actorUserId;
        }
        noteRow = await OrderNotes.create(noteDoc);
        await invalidateModuleListCaches(noteDoc.company_id, "order").catch(() => {});
      } catch (noteError) {
        // The courier is saved; a failed note must not fail the request.
        console.error("order_update_preferred_courier note:", noteError?.message || noteError);
      }
    }

    return res.json({
      success: true,
      status: 200,
      data: {
        ...order,
        note: noteRow ? { _id: noteRow._id, note: noteRow.note, createdAt: noteRow.createdAt } : null,
      },
    });
  } catch (error) {
    console.error("order_update_preferred_courier:", error?.message || error);
    return res.status(500).json({ success: false, status: 500, message: "Could not save preferred courier" });
  }
}

/**
 * PATCH /api/order/update-payment-method/:id
 * Sets the order receive-in account to one of the company's three payment defaults.
 */
async function order_update_payment_method(req, res) {
  const orderId = String(req.params?.id || "").trim();
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "Invalid id",
      details: "id must be a valid order ObjectId",
      type: "invalid_id",
    });
  }

  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: "company_id is required",
      details: "Authenticated user must have company_id",
      type: "validation",
    });
  }

  const requestedKey = String(
    req.body?.payment_status || req.body?.paymentStatus || "",
  ).trim();
  const requestedAccountId = coalesceObjectId(
    req.body?.payment_method_accounts_id || req.body?.account_id,
  );
  const option = ORDER_PAYMENT_STATUS_OPTIONS.find(
    (item) => item.key === requestedKey,
  );

  try {
    const company = await Company.findOne({
      _id: companyId,
      status: "active",
      deletedAt: null,
    })
      .select(
        "default_cod_account default_cod_account_id default_bank_transfer default_paid_online",
      )
      .lean();
    if (!company) {
      return res.status(404).json({
        success: false,
        status: 404,
        message: "Company not found",
      });
    }

    const allowed = ORDER_PAYMENT_STATUS_OPTIONS.map((item) => ({
      ...item,
      accountId: companyPaymentAccountId(company, item),
    })).filter((item) => item.accountId);

    let chosen = null;
    if (option) {
      chosen = allowed.find((item) => item.key === option.key) || null;
      if (!chosen) {
        return res.status(400).json({
          success: false,
          status: 400,
          message: `${option.label} account is not set on this company`,
        });
      }
    } else if (requestedAccountId) {
      chosen =
        allowed.find(
          (item) => String(item.accountId) === String(requestedAccountId),
        ) || null;
    }

    if (!chosen) {
      return res.status(400).json({
        success: false,
        status: 400,
        message:
          "Choose Cash on Delivery, Bank Transfer, or Paid Online",
        allowed: ORDER_PAYMENT_STATUS_OPTIONS.map((item) => item.key),
      });
    }

    const actorUserId = coalesceObjectId(req.user?._id);
    const existing = await Order.findOne({
      _id: orderId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    })
      .populate("payment_method_accounts_id", "name")
      .lean();

    if (!existing) {
      return res.status(404).json({
        success: false,
        status: 404,
        message: "Order not found",
      });
    }

    const previousAccountId = coalesceObjectId(
      existing.payment_method_accounts_id?._id || existing.payment_method_accounts_id,
    );
    const previousOption = allowed.find(
      (item) => String(item.accountId) === String(previousAccountId || ""),
    );
    const previousLabel =
      previousOption?.label ||
      String(existing.payment_method_accounts_id?.name || "").trim();
    const changed = String(previousAccountId || "") !== String(chosen.accountId);

    const updated = await Order.findOneAndUpdate(
      {
        _id: orderId,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      },
      {
        $set: {
          payment_method_accounts_id: chosen.accountId,
          ...(actorUserId ? { updated_by: actorUserId } : {}),
        },
      },
      { new: true },
    )
      .populate("payment_method_accounts_id", "name")
      .lean();

    let noteRow = null;
    if (changed) {
      const actor = String(req.user?.name || req.user?.email || "").trim();
      const noteText = previousLabel
        ? `Payment type changed from ${previousLabel} to ${chosen.label}${actor ? ` by ${actor}` : ""}`
        : `Payment type set to ${chosen.label}${actor ? ` by ${actor}` : ""}`;
      const noteDoc = {
        order_id: updated._id,
        type: "notes",
        note: noteText,
        company_id: companyId,
        status: "active",
        deletedAt: null,
      };
      if (actorUserId) {
        noteDoc.created_by = actorUserId;
        noteDoc.updated_by = actorUserId;
      }
      noteRow = await OrderNotes.create(noteDoc);
    }

    await invalidateModuleListCaches(companyId, "order").catch(() => {});

    return res.status(200).json({
      success: true,
      status: 200,
      message: "Payment status updated",
      data: {
        order: updated,
        payment_status: chosen.key,
        payment_method_accounts_id: chosen.accountId,
        payment_label: chosen.label,
        note: noteRow
          ? {
              _id: noteRow._id,
              note: noteRow.note,
              createdAt: noteRow.createdAt,
            }
          : null,
      },
    });
  } catch (error) {
    console.error("order_update_payment_method:", error?.message || error);
    return res.status(500).json({
      success: false,
      status: 500,
      message: error?.message || "Failed to update payment status",
    });
  }
}

async function order_run_critical_tag_rules(req, res) {
  return runCompanyTagRules(req, res, {
    tag: "critical",
    conditionsField: "critical_tag_conditions",
    emptyMessage: "No critical tag conditions are saved for this company",
    applyAddTrackingException: true,
    sendSummaryEmail: true,
    noteAdded: "Critical tag added",
    noteRemoved: "Critical tag removed",
  });
}

/**
 * POST /api/order/run-confirmed-by-call-rules
 * Runs company.notconfirm_tag_conditions and adds or removes confirmed_by_call.
 */
async function order_run_confirmed_by_call_rules(req, res) {
  return runCompanyTagRules(req, res, {
    tag: "confirmed_by_call",
    conditionsField: "notconfirm_tag_conditions",
    emptyMessage: "No not confirm conditions are saved for this company",
    applyAddTrackingException: false,
    sendSummaryEmail: false,
    noteAdded: "Confirmed by call added",
    noteRemoved: "Confirmed by call removed",
  });
}

module.exports = {
  // orderCreate,
  // orderUpdate,
  getSuspectedDuplicateOrders,
  invoiceUpdate,
  getOrderByOrderNo,
  getPublicStaleTrackingOrders,
  order_save,
  order_update,
  order_update_status,
  order_update_tags,
  order_add_payment_proof,
  order_update_payment_method,
  order_update_preferred_courier,
  dropIncompleteAddressWhenConfirmedByCall,
  buildNotConfirmedByCallFilter,
  buildOrderListScopeFilter,
  order_sync_critical_tag,
  order_run_critical_tag_rules,
  order_run_confirmed_by_call_rules,
  order_mark_packed_by_scan,
  order_mark_return_received,
  order_import_courier_shipment_fields,
  order_shipment_payment_by_tracking,
  order_confirm_by_sms,
  order_confirm_by_email,
  order_confirm_by_whatsapp,
  order_whatsapp_call_note,
  order_update_address,
  order_record_label_print,
  order_reset_no_label_print,
  order_validate_address,
  order_merge,
  order_delete,
  order_restore,
  applyOrderStatusStockTransition,
  applyOrderOutboundLines,
  getOrderByorderItem,
  getOnlineOrders,
  getDeletedOrders,
  findProfitByOrderItem,
  findSales,
  findTotalSalesByOrder,
  findSalesDayWise,
  findSalesLast30Days,
  findSalesMonthWise,
  findTopSellingProducts,
  findPeakSalesHours,
  findSalesByCategory,
  findAverageOrderValue,
  findDailyOrders,
  findAccountsReceivableSummary,
};
