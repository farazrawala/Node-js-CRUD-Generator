const crypto = require("crypto");

const CANCELLED = new Set([
  "cancelled",
  "cancel_by_customer",
  "failed",
  "return",
  "return_received",
  "refunded",
  "shipment_cancel",
  "draft",
  "drafted",
  "checkout_draft",
]);

const PACKED_STATUSES = new Set([
  "packed",
  "dispatched",
  "in_transit",
  "shipped",
  "delivered",
]);

function defaultPrograms() {
  return [
    {
      id: "free-shirt",
      name: "Free Shirt",
      enabled: true,
      stampsNeeded: 10,
      reward: "Free Shirt",
      categoryFilter: "",
    },
    {
      id: "free-delivery",
      name: "Free delivery",
      enabled: true,
      stampsNeeded: 5,
      reward: "Free delivery",
      categoryFilter: "",
    },
  ];
}

function defaultSettings() {
  return {
    enabled: true,
    programName: "Night Suit Stamp Card",
    earnWhen: "delivered",
    minOrderAmount: 0,
    expiryDays: 0,
    welcomeStamp: true,
    printInvoice: true,
    printThermal: true,
    printCourierLabel: true,
    printSticker: true,
    autoPrintOnPacked: true,
    almostTherePrint: true,
    labelText: "Scan to collect your stamp",
    fraudDeviceLimit: 3,
    programs: defaultPrograms(),
    staffPinSet: false,
  };
}

function phoneDigits(phone) {
  return String(phone || "").replace(/\D/g, "");
}

function phonesMatch(a, b) {
  const left = phoneDigits(a);
  const right = phoneDigits(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 10 && right.length >= 10) {
    return left.slice(-10) === right.slice(-10);
  }
  return false;
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function asBool(value, fallback) {
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return fallback;
}

function normalizePrograms(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const programs = list
    .map((row, index) => {
      const reward = String(row?.reward || row?.name || "").trim();
      if (!reward) return null;
      const id = String(row?.id || `program-${index + 1}`)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "") || `program-${index + 1}`;
      return {
        id,
        name: String(row?.name || reward).trim(),
        enabled: asBool(row?.enabled, true),
        stampsNeeded: clampInt(row?.stampsNeeded, 10, 1, 100),
        reward,
        categoryFilter: String(row?.categoryFilter || "").trim(),
      };
    })
    .filter(Boolean);
  return programs.length ? programs : defaultPrograms();
}

function normalizeSettings(raw = {}) {
  const base = defaultSettings();
  const earnWhen = ["created", "packed", "delivered"].includes(raw.earnWhen)
    ? raw.earnWhen
    : base.earnWhen;
  return {
    enabled: asBool(raw.enabled, base.enabled),
    programName: String(raw.programName || base.programName).trim() || base.programName,
    earnWhen,
    minOrderAmount: Math.max(0, Number(raw.minOrderAmount) || 0),
    expiryDays: clampInt(raw.expiryDays, 0, 0, 3650),
    welcomeStamp: asBool(raw.welcomeStamp, base.welcomeStamp),
    printInvoice: asBool(raw.printInvoice, base.printInvoice),
    printThermal: asBool(raw.printThermal, base.printThermal),
    printCourierLabel: asBool(raw.printCourierLabel, base.printCourierLabel),
    printSticker: asBool(raw.printSticker, base.printSticker),
    autoPrintOnPacked: asBool(raw.autoPrintOnPacked, base.autoPrintOnPacked),
    almostTherePrint: asBool(raw.almostTherePrint, base.almostTherePrint),
    labelText: String(raw.labelText || base.labelText).trim() || base.labelText,
    fraudDeviceLimit: clampInt(raw.fraudDeviceLimit, 3, 2, 20),
    programs: normalizePrograms(raw.programs),
    staffPinSet: Boolean(raw.staffPinSet || raw.staffPinHash),
    startedAt: raw.startedAt || null,
  };
}

function makeToken() {
  return crypto.randomBytes(16).toString("hex");
}

function makeClaimCode() {
  return crypto.randomBytes(3).toString("hex").toUpperCase();
}

function orderStatus(order) {
  return String(order?.order_status || order?.orderStatus || "")
    .trim()
    .toLowerCase();
}

function isCancelledOrder(order) {
  return CANCELLED.has(orderStatus(order));
}

function orderAmount(order) {
  const n = Number(order?.total_amount ?? order?.total ?? order?.grand_total ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function orderQualifiesByStatus(order, earnWhen) {
  if (!order || isCancelledOrder(order)) return false;
  const status = orderStatus(order);
  if (earnWhen === "created") return true;
  if (earnWhen === "packed") {
    return Boolean(order.packed_timestamp) || PACKED_STATUSES.has(status);
  }
  return Boolean(order.delivered_timestamp) || status === "delivered";
}

function categoryNeedles(filter) {
  return String(filter || "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function lineMatchesCategory(line, needles) {
  if (!needles.length) return true;
  const hay = [
    line?.name,
    line?.product_name,
    line?.category_name,
    line?.categoryName,
    ...(Array.isArray(line?.categoryNames) ? line.categoryNames : []),
  ]
    .map((v) => String(v || "").toLowerCase())
    .join(" ");
  return needles.some((needle) => hay.includes(needle));
}

function orderMatchesProgram(order, lines, program) {
  const needles = categoryNeedles(program?.categoryFilter);
  if (!needles.length) return true;
  const rows = Array.isArray(lines) ? lines : [];
  if (!rows.length) {
    const blob = String(order?.description || order?.note || "").toLowerCase();
    return needles.some((needle) => blob.includes(needle));
  }
  return rows.some((line) => lineMatchesCategory(line, needles));
}

function targetForProgram(program) {
  return program.stampsNeeded;
}

function progressMessage(stamps, target, reward) {
  const have = Math.max(0, Number(stamps) || 0);
  const need = Math.max(1, Number(target) || 1);
  const gift = String(reward || "your reward").trim();
  const left = Math.max(0, need - have);
  if (left <= 0) return `You unlocked ${gift}`;
  if (left === 1) return `1 more order for ${gift}`;
  return `${left} more orders for ${gift}`;
}

function almostThereMessage(stamps, target, reward) {
  const left = Math.max(0, (Number(target) || 0) - (Number(stamps) || 0));
  if (left === 1) return `Next order unlocks ${reward}`;
  return "";
}

function shareText(stamps, target, programName) {
  return `I am ${stamps}/${target} on ${programName} stamps`;
}

function stampsExpired(lastStampAt, expiryDays, now = new Date()) {
  const days = Number(expiryDays) || 0;
  if (!days || !lastStampAt) return false;
  const then = new Date(lastStampAt).getTime();
  if (!Number.isFinite(then)) return false;
  return now.getTime() - then > days * 24 * 60 * 60 * 1000;
}

function uniqueDevices(scans) {
  const set = new Set();
  for (const scan of scans || []) {
    const id = String(scan?.deviceId || "").trim();
    if (id) set.add(id);
  }
  return set.size;
}

function presentProgramProgress(program, card) {
  const row = (card?.programs || []).find((p) => p.programId === program.id) || {};
  const target = targetForProgram(program);
  const stamps = Math.max(0, Number(row.stamps) || 0);
  return {
    programId: program.id,
    name: program.name,
    reward: program.reward,
    categoryFilter: program.categoryFilter,
    stamps,
    target,
    remaining: Math.max(0, target - stamps),
    unlocked: Boolean(row.unlocked) || stamps >= target,
    claimed: Boolean(row.claimed),
    claimCode: row.claimCode || "",
    message: progressMessage(stamps, target, program.reward),
    almostThere: almostThereMessage(stamps, target, program.reward),
  };
}

module.exports = {
  CANCELLED,
  defaultPrograms,
  defaultSettings,
  phoneDigits,
  phonesMatch,
  normalizeSettings,
  normalizePrograms,
  makeToken,
  makeClaimCode,
  isCancelledOrder,
  orderAmount,
  orderQualifiesByStatus,
  orderMatchesProgram,
  targetForProgram,
  progressMessage,
  almostThereMessage,
  shareText,
  stampsExpired,
  uniqueDevices,
  presentProgramProgress,
  categoryNeedles,
  lineMatchesCategory,
};
