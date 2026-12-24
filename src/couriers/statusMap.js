/**
 * Maps provider-specific status strings/codes into unified statuses.
 * @module src/couriers/statusMap
 */

const { UNIFIED_STATUSES } = require("./constants");

/**
 * @typedef {{ pattern: RegExp|string, status: string }} StatusRule
 */

/** @type {StatusRule[]} */
const COMMON_RULES = [
  { pattern: /shipper\s*advi[cs]e/i, status: UNIFIED_STATUSES.EXCEPTION },
  { pattern: /deliver(ed|y complete)/i, status: UNIFIED_STATUSES.DELIVERED },
  { pattern: /\bok\b/i, status: UNIFIED_STATUSES.DELIVERED },
  { pattern: /ready\s+for\s+return|being\s+return|return(ed|ing)?(\s+to\s+(shipper|origin|sender))?|\brto\b/i, status: UNIFIED_STATUSES.RETURNED },
  { pattern: /assign(ed)?\s+to\s+courier/i, status: UNIFIED_STATUSES.OUT_FOR_DELIVERY },
  { pattern: /pickup\s+request\s+not\s+send|consignment\s+booked/i, status: UNIFIED_STATUSES.BOOKED },
  { pattern: /\bpending\b/i, status: UNIFIED_STATUSES.BOOKED },
  { pattern: /dispatch/i, status: UNIFIED_STATUSES.IN_TRANSIT },
  { pattern: /out[\s_-]*for[\s_-]*delivery/i, status: UNIFIED_STATUSES.OUT_FOR_DELIVERY },
  { pattern: /arriv(ed|al)/i, status: UNIFIED_STATUSES.ARRIVED },
  { pattern: /in[\s_-]*transit|dispatched|departed|on[\s_-]*route/i, status: UNIFIED_STATUSES.IN_TRANSIT },
  { pattern: /picked[\s_-]*up|pickup|collected/i, status: UNIFIED_STATUSES.PICKED },
  { pattern: /booked|created|shipment created|consignment/i, status: UNIFIED_STATUSES.BOOKED },
  { pattern: /return(ed|ing)|rto/i, status: UNIFIED_STATUSES.RETURNED },
  { pattern: /cancel(led|ation)?/i, status: UNIFIED_STATUSES.CANCELLED },
  { pattern: /fail(ed|ure)|undeliver/i, status: UNIFIED_STATUSES.FAILED },
  { pattern: /exception|hold|delay|damage|lost/i, status: UNIFIED_STATUSES.EXCEPTION },
];

/** TCS-specific code overrides (from Delivery Status List / tracking codes). */
const TCS_CODE_MAP = Object.freeze({
  OK: UNIFIED_STATUSES.DELIVERED,
  OFD: UNIFIED_STATUSES.OUT_FOR_DELIVERY,
  IC: UNIFIED_STATUSES.IN_TRANSIT,
  SM: UNIFIED_STATUSES.BOOKED,
  PU: UNIFIED_STATUSES.PICKED,
  RT: UNIFIED_STATUSES.RETURNED,
  CN: UNIFIED_STATUSES.CANCELLED,
});

/** Leopard / LCS common packet statuses. */
const LEOPARD_CODE_MAP = Object.freeze({
  Dispatched: UNIFIED_STATUSES.IN_TRANSIT,
  "Assigned for Delivery": UNIFIED_STATUSES.OUT_FOR_DELIVERY,
  Delivered: UNIFIED_STATUSES.DELIVERED,
  Returned: UNIFIED_STATUSES.RETURNED,
  Cancelled: UNIFIED_STATUSES.CANCELLED,
  "Parcel Received at Origin": UNIFIED_STATUSES.PICKED,
  Booked: UNIFIED_STATUSES.BOOKED,
});

/**
 * @param {string|null|undefined} text
 * @param {StatusRule[]} [extraRules]
 * @returns {string}
 */
function mapByRules(text, extraRules = []) {
  const value = String(text || "").trim();
  if (!value) return UNIFIED_STATUSES.BOOKED;

  for (const rule of [...extraRules, ...COMMON_RULES]) {
    const { pattern, status } = rule;
    if (pattern instanceof RegExp) {
      if (pattern.test(value)) return status;
    } else if (String(pattern).toLowerCase() === value.toLowerCase()) {
      return status;
    }
  }
  return UNIFIED_STATUSES.EXCEPTION;
}

/**
 * Map a TCS tracking status/code to a unified status.
 * @param {{ status?: string, code?: string, description?: string }} event
 * @returns {string}
 */
function mapTcsStatus(event = {}) {
  const code = String(event.code || event.statuscode || "").trim().toUpperCase();
  if (code && TCS_CODE_MAP[code]) return TCS_CODE_MAP[code];
  return mapByRules(event.status || event.description || code);
}

/**
 * Map a Leopard tracking status to a unified status.
 * @param {{ status?: string, packet_status?: string, TrackingDetail?: string }} event
 * @returns {string}
 */
function mapLeopardStatus(event = {}) {
  const raw =
    event.status ||
    event.Status ||
    event.packet_status ||
    event.booked_packet_status ||
    event.activity ||
    event.Activity ||
    event.TrackingDetail ||
    "";
  const key = String(raw).trim();
  if (key && LEOPARD_CODE_MAP[key]) return LEOPARD_CODE_MAP[key];
  return mapByRules(key);
}

/** PostEx transaction / order status strings. */
const POSTEX_CODE_MAP = Object.freeze({
  UnBooked: UNIFIED_STATUSES.BOOKED,
  Booked: UNIFIED_STATUSES.BOOKED,
  "Pickup Requested": UNIFIED_STATUSES.BOOKED,
  "At Warehouse": UNIFIED_STATUSES.PICKED,
  "In Transit": UNIFIED_STATUSES.IN_TRANSIT,
  Dispatched: UNIFIED_STATUSES.IN_TRANSIT,
  "Out For Delivery": UNIFIED_STATUSES.OUT_FOR_DELIVERY,
  Delivered: UNIFIED_STATUSES.DELIVERED,
  Returned: UNIFIED_STATUSES.RETURNED,
  "Return To Shipper": UNIFIED_STATUSES.RETURNED,
  Cancelled: UNIFIED_STATUSES.CANCELLED,
  Canceled: UNIFIED_STATUSES.CANCELLED,
});

/** Flaship / Flagship order_status strings (Integration API Oct 2026 + legacy labels). */
const FLASHIP_CODE_MAP = Object.freeze({
  BOOKED: UNIFIED_STATUSES.BOOKED,
  Booked: UNIFIED_STATUSES.BOOKED,
  IN_TRANSIT: UNIFIED_STATUSES.IN_TRANSIT,
  "In Transit": UNIFIED_STATUSES.IN_TRANSIT,
  OUT_FOR_DELIVERY: UNIFIED_STATUSES.OUT_FOR_DELIVERY,
  "Out for Delivery": UNIFIED_STATUSES.OUT_FOR_DELIVERY,
  "Out For Delivery": UNIFIED_STATUSES.OUT_FOR_DELIVERY,
  DELIVERED: UNIFIED_STATUSES.DELIVERED,
  Delivered: UNIFIED_STATUSES.DELIVERED,
  CANCELLED: UNIFIED_STATUSES.CANCELLED,
  Cancelled: UNIFIED_STATUSES.CANCELLED,
  Canceled: UNIFIED_STATUSES.CANCELLED,
  DELETED: UNIFIED_STATUSES.CANCELLED,
  RETURN_RECEIVED: UNIFIED_STATUSES.RETURNED,
  "Return Received": UNIFIED_STATUSES.RETURNED,
  RETURN_IN_TRANSIT: UNIFIED_STATUSES.RETURNED,
  "Return in Transit": UNIFIED_STATUSES.RETURNED,
  SHIPPER_ADVISE: UNIFIED_STATUSES.EXCEPTION,
  "Shipper Advise": UNIFIED_STATUSES.EXCEPTION,
  "Shipper Advise Requested": UNIFIED_STATUSES.EXCEPTION,
  "Shipment - Shipper Advise Requested": UNIFIED_STATUSES.EXCEPTION,
  "Picked up": UNIFIED_STATUSES.PICKED,
  "Picked Up": UNIFIED_STATUSES.PICKED,
});

/**
 * Map a PostEx tracking / order status to a unified status.
 * @param {{ status?: string, transactionStatus?: string, orderStatus?: string }} event
 * @returns {string}
 */
function mapPostExStatus(event = {}) {
  const raw =
    event.transactionStatus ||
    event.orderStatus ||
    event.status ||
    event.description ||
    "";
  const key = String(raw).trim();
  if (key && POSTEX_CODE_MAP[key]) return POSTEX_CODE_MAP[key];
  return mapByRules(key);
}

/**
 * Map a Flaship tracking / order status to a unified status.
 * @param {{ status?: string, order_status?: string, orderStatus?: string }} event
 * @returns {string}
 */
function mapFlashipStatus(event = {}) {
  const raw =
    event.order_status ||
    event.orderStatus ||
    event.status ||
    event.description ||
    "";
  const key = String(raw).trim();
  if (key && FLASHIP_CODE_MAP[key]) return FLASHIP_CODE_MAP[key];
  return mapByRules(key);
}

/**
 * Generic mapper used by future providers until they supply their own.
 * @param {string} providerStatus
 * @returns {string}
 */
function mapGenericStatus(providerStatus) {
  return mapByRules(providerStatus);
}

/**
 * Unified courier status → POS `order.order_status` (models/order.js ORDER_STATUS_VALUES).
 * Booked / picked / exception have no POS equivalent and are omitted so adding
 * tracking does not change POS or website status to packed.
 */
const COURIER_TO_ORDER_STATUS = Object.freeze({
  [UNIFIED_STATUSES.IN_TRANSIT]: "in_transit",
  [UNIFIED_STATUSES.ARRIVED]: "in_transit",
  [UNIFIED_STATUSES.OUT_FOR_DELIVERY]: "in_transit",
  [UNIFIED_STATUSES.DELIVERED]: "delivered",
  [UNIFIED_STATUSES.RETURNED]: "return",
  [UNIFIED_STATUSES.CANCELLED]: "cancelled",
  [UNIFIED_STATUSES.FAILED]: "failed",
});

/**
 * Map the courier's last tracking status to `order.order_status`.
 * Accepts unified values (`Delivered`) or raw provider text (`OK`, `Out For Delivery`).
 * @param {string|null|undefined} unifiedOrRaw
 * @returns {string|null}
 */
function mapCourierStatusToOrderStatus(unifiedOrRaw) {
  const raw = String(unifiedOrRaw || "").trim();
  if (!raw) return null;
  if (COURIER_TO_ORDER_STATUS[raw]) return COURIER_TO_ORDER_STATUS[raw];

  const slug = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (COURIER_TO_ORDER_STATUS[slug]) return COURIER_TO_ORDER_STATUS[slug];

  const unified = mapGenericStatus(raw);
  if (unified && COURIER_TO_ORDER_STATUS[unified]) {
    return COURIER_TO_ORDER_STATUS[unified];
  }
  return null;
}

module.exports = {
  mapTcsStatus,
  mapLeopardStatus,
  mapPostExStatus,
  mapFlashipStatus,
  mapGenericStatus,
  mapCourierStatusToOrderStatus,
  mapByRules,
  COURIER_TO_ORDER_STATUS,
  TCS_CODE_MAP,
  LEOPARD_CODE_MAP,
  POSTEX_CODE_MAP,
  FLASHIP_CODE_MAP,
};
