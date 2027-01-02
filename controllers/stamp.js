/**
 * Stamp cards: unique QR per order, scan to collect stamps, unlock rewards.
 * Base path /api/stamp. company_id comes from the Bearer token except public scan routes.
 */
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const StampSettings = require("../models/stamp_settings");
const StampToken = require("../models/stamp_token");
const StampCard = require("../models/stamp_card");
const StampEvent = require("../models/stamp_event");
const Order = require("../models/order");
const OrderItem = require("../models/order_item");
const Product = require("../models/product");
const Category = require("../models/category");
const Company = require("../models/company");
const Integration = require("../models/integration");
const { companyIdOf, userIdOf, fail, handler } = require("../utils/emailMarketingHttp");
const engine = require("../utils/stampEngine");

const DEFAULT_PIN = "2525";

function oid(raw) {
  const s = String(raw ?? "").trim();
  return /^[a-f0-9]{24}$/i.test(s) ? new mongoose.Types.ObjectId(s) : null;
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  return forwarded || req.ip || "";
}

async function loadSettingsDoc(companyId) {
  let doc = await StampSettings.findOne({ company_id: companyId });
  if (!doc) {
    const hash = await bcrypt.hash(DEFAULT_PIN, 8);
    doc = await StampSettings.create({
      company_id: companyId,
      ...engine.defaultSettings(),
      staffPinHash: hash,
      staffPinSet: true,
      startedAt: new Date(),
    });
  }
  return doc;
}

function publicSettings(doc) {
  const plain = doc.toObject ? doc.toObject() : doc;
  const settings = engine.normalizeSettings(plain);
  settings.startedAt = plain.startedAt || plain.createdAt || null;
  settings.staffPinSet = Boolean(plain.staffPinHash);
  return settings;
}

async function loadOrderLines(order) {
  const items = await OrderItem.find({ order_id: order._id }).lean();
  const productIds = items.map((row) => row.product_id).filter(Boolean);
  const products = productIds.length
    ? await Product.find({ _id: { $in: productIds } }, { name: 1, category_id: 1 }).lean()
    : [];
  const productMap = new Map(products.map((p) => [String(p._id), p]));
  const categoryIds = [
    ...new Set(
      products.flatMap((p) => (Array.isArray(p.category_id) ? p.category_id : [p.category_id])).filter(Boolean),
    ),
  ];
  const categories = categoryIds.length
    ? await Category.find({ _id: { $in: categoryIds } }, { name: 1 }).lean()
    : [];
  const categoryMap = new Map(categories.map((c) => [String(c._id), c.name]));
  return items.map((item) => {
    const product = productMap.get(String(item.product_id)) || {};
    const ids = Array.isArray(product.category_id) ? product.category_id : [product.category_id];
    const categoryNames = ids.map((id) => categoryMap.get(String(id))).filter(Boolean);
    return {
      name: item.name || product.name || "",
      categoryNames,
      category_name: categoryNames.join(" "),
    };
  });
}

async function findOrderForCompany(companyId, raw) {
  const key = String(raw || "").trim();
  if (!key) return null;
  const filter = {
    company_id: companyId,
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  };
  let order = null;
  if (oid(key)) order = await Order.findOne({ ...filter, _id: oid(key) });
  if (!order) order = await Order.findOne({ ...filter, order_no: key });
  return order;
}

async function findPublicOrder(raw) {
  const key = String(raw || "").trim();
  if (!key) return null;
  const filter = { status: "active", deletedAt: null };
  let order = await Order.findOne({ ...filter, order_no: key });
  if (!order && oid(key)) order = await Order.findOne({ ...filter, _id: oid(key) });
  return order;
}

async function ensureToken(companyId, order) {
  let row = await StampToken.findOne({ company_id: companyId, order_id: order._id });
  if (row) return row;
  for (let i = 0; i < 5; i += 1) {
    try {
      row = await StampToken.create({
        company_id: companyId,
        order_id: order._id,
        order_no: String(order.order_no || ""),
        token: engine.makeToken(),
        phone: String(order.phone || ""),
        phoneDigits: engine.phoneDigits(order.phone),
      });
      return row;
    } catch (err) {
      if (err?.code !== 11000) throw err;
      row = await StampToken.findOne({ company_id: companyId, order_id: order._id });
      if (row) return row;
    }
  }
  throw new Error("Could not create a stamp QR for this order");
}

async function writeEvent(fields) {
  await StampEvent.create(fields);
}

function ensureCardPrograms(card, settings) {
  const programs = settings.programs.filter((p) => p.enabled);
  for (const program of programs) {
    let row = card.programs.find((p) => p.programId === program.id);
    if (!row) {
      card.programs.push({
        programId: program.id,
        stamps: 0,
        lifetimeStamps: 0,
        unlocked: false,
        claimed: false,
        reward: program.reward,
      });
      row = card.programs[card.programs.length - 1];
    }
    row.reward = program.reward;
    const target = engine.targetForProgram(program);
    if (row.stamps >= target && !row.unlocked) {
      row.unlocked = true;
      row.unlockedAt = row.unlockedAt || new Date();
      if (!row.claimCode) row.claimCode = engine.makeClaimCode();
    }
  }
}

async function getOrCreateCard(companyId, phone, extra = {}) {
  const digits = engine.phoneDigits(phone);
  if (!digits) return null;
  let card = await StampCard.findOne({ company_id: companyId, phoneDigits: digits });
  if (!card && digits.length >= 10) {
    const tail = digits.slice(-10);
    card = await StampCard.findOne({
      company_id: companyId,
      phoneDigits: { $regex: `${tail}$` },
    });
  }
  if (!card) {
    card = await StampCard.create({
      company_id: companyId,
      phone: String(phone || "").trim(),
      phoneDigits: digits,
      customerName: extra.customerName || "",
      email: extra.email || "",
    });
  } else {
    if (extra.customerName && !card.customerName) card.customerName = extra.customerName;
    if (extra.email && !card.email) card.email = extra.email;
    if (phone && !card.phone) card.phone = String(phone).trim();
  }
  return card;
}

async function reverseIfNeeded(companyId, token, order, settings) {
  if (!token?.earnedAt || token.reversedAt) return false;
  if (!engine.isCancelledOrder(order) && engine.orderQualifiesByStatus(order, settings.earnWhen)) {
    return false;
  }
  if (!engine.isCancelledOrder(order)) return false;
  const card = token.phoneDigits
    ? await StampCard.findOne({ company_id: companyId, phoneDigits: token.phoneDigits })
    : null;
  if (card) {
    const lines = await loadOrderLines(order);
    for (const program of settings.programs.filter((p) => p.enabled)) {
      if (!engine.orderMatchesProgram(order, lines, program)) continue;
      const row = card.programs.find((p) => p.programId === program.id);
      if (!row) continue;
      row.stamps = Math.max(0, (row.stamps || 0) - 1);
      const target = engine.targetForProgram(program);
      if (row.stamps < target) {
        row.unlocked = false;
        row.unlockedAt = null;
        if (!row.claimed) row.claimCode = "";
      }
    }
    card.qualifyingOrders = Math.max(0, (card.qualifyingOrders || 0) - 1);
    await card.save();
    await writeEvent({
      company_id: companyId,
      card_id: card._id,
      token_id: token._id,
      order_id: order._id,
      order_no: token.order_no,
      phoneDigits: card.phoneDigits,
      type: "reverse",
      stamps: -1,
      note: "Order cancelled or returned",
    });
  }
  token.reversedAt = new Date();
  await token.save();
  return true;
}

async function awardStamp({ companyId, token, order, settings, phone, userId = null }) {
  const lines = await loadOrderLines(order);
  if (engine.orderAmount(order) < (settings.minOrderAmount || 0)) {
    return { awarded: false, reason: "This order is below the minimum amount for a stamp." };
  }
  if (!engine.orderQualifiesByStatus(order, settings.earnWhen)) {
    return {
      awarded: false,
      pending: true,
      reason:
        settings.earnWhen === "packed"
          ? "Your stamp will be added after this order is packed. Scan again then."
          : settings.earnWhen === "delivered"
            ? "Your stamp will be added after this order is delivered. Scan again then."
            : "This order cannot earn a stamp yet.",
    };
  }
  if (token.earnedAt && !token.reversedAt) {
    return { awarded: false, already: true, reason: "This order already added a stamp." };
  }

  const card = await getOrCreateCard(companyId, phone, {
    customerName: order.name || "",
    email: order.email || "",
  });
  if (!card) return { awarded: false, reason: "Enter a phone number to save your stamp card." };

  if (engine.stampsExpired(card.lastStampAt, settings.expiryDays)) {
    for (const row of card.programs) {
      if (!row.claimed) {
        row.stamps = 0;
        row.unlocked = false;
        row.unlockedAt = null;
        row.claimCode = "";
      }
    }
  }

  ensureCardPrograms(card, settings);

  let welcome = false;
  if (settings.welcomeStamp && !card.welcomeGiven) {
    welcome = true;
    card.welcomeGiven = true;
  }

  const unlockedNow = [];
  for (const program of settings.programs.filter((p) => p.enabled)) {
    if (!engine.orderMatchesProgram(order, lines, program)) continue;
    const row = card.programs.find((p) => p.programId === program.id);
    if (!row || row.claimed) continue;
    const add = 1 + (welcome ? 1 : 0);
    row.stamps = (row.stamps || 0) + add;
    row.lifetimeStamps = (row.lifetimeStamps || 0) + add;
    const target = engine.targetForProgram(program);
    if (row.stamps >= target && !row.unlocked) {
      row.unlocked = true;
      row.unlockedAt = new Date();
      row.claimCode = engine.makeClaimCode();
      unlockedNow.push({ programId: program.id, reward: program.reward, claimCode: row.claimCode });
      await writeEvent({
        company_id: companyId,
        card_id: card._id,
        token_id: token._id,
        order_id: order._id,
        order_no: token.order_no,
        phoneDigits: card.phoneDigits,
        programId: program.id,
        type: "unlock",
        stamps: row.stamps,
        note: program.reward,
        created_by: userId,
      });
    }
  }

  card.qualifyingOrders = (card.qualifyingOrders || 0) + 1;
  card.lastOrderNo = token.order_no;
  card.lastStampAt = new Date();
  await card.save();

  token.phone = card.phone;
  token.phoneDigits = card.phoneDigits;
  token.earnedAt = new Date();
  token.scannedAt = token.scannedAt || new Date();
  token.reversedAt = null;
  await token.save();

  await writeEvent({
    company_id: companyId,
    card_id: card._id,
    token_id: token._id,
    order_id: order._id,
    order_no: token.order_no,
    phoneDigits: card.phoneDigits,
    type: "earn",
    stamps: 1,
    note: welcome ? "Includes first-order welcome stamp" : "",
    created_by: userId,
  });
  if (welcome) {
    await writeEvent({
      company_id: companyId,
      card_id: card._id,
      token_id: token._id,
      order_id: order._id,
      order_no: token.order_no,
      phoneDigits: card.phoneDigits,
      type: "welcome",
      stamps: 1,
      note: "First-order welcome stamp",
    });
  }

  return { awarded: true, welcome, unlockedNow, card };
}

function presentCard(card, settings) {
  return {
    _id: String(card._id),
    phone: card.phone,
    phoneDigits: card.phoneDigits,
    customerName: card.customerName,
    email: card.email,
    qualifyingOrders: card.qualifyingOrders || 0,
    welcomeGiven: Boolean(card.welcomeGiven),
    lastOrderNo: card.lastOrderNo,
    lastStampAt: card.lastStampAt,
    programs: settings.programs
      .filter((p) => p.enabled)
      .map((program) => engine.presentProgramProgress(program, card)),
  };
}

async function printPayload(companyId, order, settings, markPrinted) {
  const token = await ensureToken(companyId, order);
  if (markPrinted) {
    token.printedAt = token.printedAt || new Date();
    token.printCount = (token.printCount || 0) + 1;
    await token.save();
    await writeEvent({
      company_id: companyId,
      token_id: token._id,
      order_id: order._id,
      order_no: token.order_no,
      phoneDigits: token.phoneDigits,
      type: "print",
      note: "QR printed",
    });
  }
  await reverseIfNeeded(companyId, token, order, settings);

  let card = null;
  const digits = token.phoneDigits || engine.phoneDigits(order.phone);
  if (digits) {
    card = await StampCard.findOne({ company_id: companyId, phoneDigits: digits });
    if (!card && digits.length >= 10) {
      card = await StampCard.findOne({
        company_id: companyId,
        phoneDigits: { $regex: `${digits.slice(-10)}$` },
      });
    }
  }

  const presented = card ? presentCard(card, settings) : null;
  const primary = presented?.programs?.[0] || null;
  const almost =
    settings.almostTherePrint && primary?.almostThere ? primary.almostThere : "";
  const rewardLine = settings.programs
    .filter((p) => p.enabled)
    .map((p) => `${engine.targetForProgram(p)} stamps = ${p.reward}`)
    .join(" · ");

  return {
    enabled: settings.enabled,
    token: token.token,
    orderId: String(order._id),
    orderNo: token.order_no,
    printedAt: token.printedAt,
    scannedAt: token.scannedAt,
    earnedAt: token.earnedAt,
    print: {
      invoice: settings.printInvoice,
      thermal: settings.printThermal,
      courierLabel: settings.printCourierLabel,
      sticker: settings.printSticker,
      autoPrintOnPacked: settings.autoPrintOnPacked,
    },
    labelText: settings.labelText,
    programName: settings.programName,
    rewardLine,
    progressLine: primary ? `${primary.stamps} / ${primary.target} stamps` : "",
    progressMessage: primary ? primary.message : rewardLine,
    almostThere: almost,
    programs: presented?.programs || settings.programs.filter((p) => p.enabled).map((p) => ({
      programId: p.id,
      reward: p.reward,
      stamps: 0,
      target: p.stampsNeeded,
      message: engine.progressMessage(0, p.stampsNeeded, p.reward),
    })),
  };
}

function storeWebsite(store) {
  let raw = String(store?.url || "").trim();
  if (!raw) return "";
  const admin = raw.match(/admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/i);
  if (admin) return `https://${admin[1].toLowerCase()}.myshopify.com`;
  raw = raw.replace(/^https?:\/\//i, "").split(/[/?#]/)[0].trim();
  if (!raw || !raw.includes(".")) {
    return raw && String(store?.store_type || "").toLowerCase() === "shopify"
      ? `https://${raw.toLowerCase()}.myshopify.com`
      : "";
  }
  return `https://${raw}`;
}

async function companyBrand(companyId, integrationId) {
  const company = await Company.findById(companyId, {
    company_name: 1,
    company_logo: 1,
    phone: 1,
    company_phone: 1,
  }).lean();
  // Prefer the store (integration) the order came from, so the card shows that store's logo/name.
  let store = null;
  if (integrationId && mongoose.Types.ObjectId.isValid(String(integrationId))) {
    store = await Integration.findOne(
      { _id: integrationId, company_id: companyId },
      { name: 1, image: 1, phone: 1, url: 1, store_type: 1 }
    ).lean().catch(() => null);
  }
  // Store website for the "Back to store" button: the order's store, else the first store with a URL.
  let siteStore = store?.url ? store : null;
  if (!siteStore) {
    siteStore = await Integration.findOne(
      {
        company_id: companyId,
        url: { $exists: true, $ne: "" },
        $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
      },
      { url: 1, store_type: 1 }
    ).lean().catch(() => null);
  }
  return {
    website: storeWebsite(siteStore),
    name: store?.name || company?.company_name || "Shop",
    logo: store?.image || company?.company_logo || "",
    phone: company?.company_phone || company?.phone || store?.phone || "",
    // Floating WhatsApp button: the order's store number first, company number as fallback.
    whatsapp: store?.phone || company?.company_phone || company?.phone || "",
  };
}

const getSettings = handler("stamp settings", async (req, res, { companyId }) => {
  const doc = await loadSettingsDoc(companyId);
  return res.json({ success: true, data: publicSettings(doc) });
});

const saveSettings = handler("stamp settings save", async (req, res, { companyId, userId }) => {
  const doc = await loadSettingsDoc(companyId);
  const next = engine.normalizeSettings({ ...publicSettings(doc), ...(req.body || {}) });
  doc.enabled = next.enabled;
  doc.programName = next.programName;
  doc.earnWhen = next.earnWhen;
  doc.minOrderAmount = next.minOrderAmount;
  doc.expiryDays = next.expiryDays;
  doc.welcomeStamp = next.welcomeStamp;
  doc.printInvoice = next.printInvoice;
  doc.printThermal = next.printThermal;
  doc.printCourierLabel = next.printCourierLabel;
  doc.printSticker = next.printSticker;
  doc.autoPrintOnPacked = next.autoPrintOnPacked;
  doc.almostTherePrint = next.almostTherePrint;
  doc.labelText = next.labelText;
  doc.fraudDeviceLimit = next.fraudDeviceLimit;
  doc.programs = next.programs;
  doc.updated_by = userId;
  const pin = String(req.body?.staffPin || "").trim();
  if (pin) {
    if (!/^\d{4,8}$/.test(pin)) return fail(res, 400, "Staff PIN must be 4 to 8 digits");
    doc.staffPinHash = await bcrypt.hash(pin, 8);
    doc.staffPinSet = true;
  }
  await doc.save();
  return res.json({ success: true, data: publicSettings(doc) });
});

const issueForOrder = handler("stamp issue", async (req, res, { companyId }) => {
  const settings = publicSettings(await loadSettingsDoc(companyId));
  if (!settings.enabled) return fail(res, 400, "Stamp cards are turned off");
  const order = await findOrderForCompany(companyId, req.params.orderId || req.body?.order_id);
  if (!order) return fail(res, 404, "Order not found");
  const data = await printPayload(companyId, order, settings, Boolean(req.body?.printed));
  return res.json({ success: true, data });
});

const orderStatus = handler("stamp order status", async (req, res, { companyId }) => {
  const settings = publicSettings(await loadSettingsDoc(companyId));
  const order = await findOrderForCompany(companyId, req.params.orderId);
  if (!order) return fail(res, 404, "Order not found");
  const token = await StampToken.findOne({ company_id: companyId, order_id: order._id });
  if (token) await reverseIfNeeded(companyId, token, order, settings);
  const data = token
    ? await printPayload(companyId, order, settings, false)
    : {
        enabled: settings.enabled,
        token: "",
        orderId: String(order._id),
        orderNo: order.order_no,
        printedAt: null,
        scannedAt: null,
        earnedAt: null,
      };
  return res.json({ success: true, data });
});

const listCards = handler("stamp cards", async (req, res, { companyId }) => {
  const settings = publicSettings(await loadSettingsDoc(companyId));
  const q = String(req.query.q || "").trim();
  const filter = { company_id: companyId };
  if (q) {
    const digits = engine.phoneDigits(q);
    filter.$or = [
      { phone: { $regex: q, $options: "i" } },
      { customerName: { $regex: q, $options: "i" } },
      { lastOrderNo: { $regex: q, $options: "i" } },
      ...(digits ? [{ phoneDigits: { $regex: digits } }] : []),
      { "programs.claimCode": q.toUpperCase() },
    ];
  }
  if (req.query.close === "1") {
    const cards = await StampCard.find({ company_id: companyId }).sort({ lastStampAt: -1 }).limit(400);
    const close = cards
      .map((card) => presentCard(card, settings))
      .filter((card) => card.programs.some((p) => !p.claimed && p.remaining > 0 && p.remaining <= 2));
    return res.json({ success: true, data: close });
  }
  const rows = await StampCard.find(filter).sort({ lastStampAt: -1, updatedAt: -1 }).limit(300);
  return res.json({ success: true, data: rows.map((card) => presentCard(card, settings)) });
});

const getCard = handler("stamp card", async (req, res, { companyId }) => {
  const settings = publicSettings(await loadSettingsDoc(companyId));
  const card = await StampCard.findOne({ _id: oid(req.params.id), company_id: companyId });
  if (!card) return fail(res, 404, "Stamp card not found");
  const events = await StampEvent.find({ company_id: companyId, card_id: card._id })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return res.json({
    success: true,
    data: {
      card: presentCard(card, settings),
      events: events.map((ev) => ({
        _id: String(ev._id),
        type: ev.type,
        order_no: ev.order_no,
        programId: ev.programId,
        stamps: ev.stamps,
        note: ev.note,
        createdAt: ev.createdAt,
      })),
    },
  });
});

const adjustCard = handler("stamp adjust", async (req, res, { companyId, userId }) => {
  const settings = publicSettings(await loadSettingsDoc(companyId));
  const card = await StampCard.findOne({ _id: oid(req.params.id), company_id: companyId });
  if (!card) return fail(res, 404, "Stamp card not found");
  const programId = String(req.body?.programId || settings.programs[0]?.id || "");
  const delta = Number(req.body?.delta);
  const reason = String(req.body?.reason || "").trim();
  if (!programId || !Number.isFinite(delta) || delta === 0) {
    return fail(res, 400, "Choose a program and a stamp change");
  }
  if (!reason) return fail(res, 400, "Add a reason for this change");
  ensureCardPrograms(card, settings);
  const row = card.programs.find((p) => p.programId === programId);
  if (!row) return fail(res, 400, "Program not found");
  row.stamps = Math.max(0, (row.stamps || 0) + delta);
  const program = settings.programs.find((p) => p.id === programId);
  const target = engine.targetForProgram(program);
  if (row.stamps >= target) {
    row.unlocked = true;
    row.unlockedAt = row.unlockedAt || new Date();
    row.claimCode = row.claimCode || engine.makeClaimCode();
  } else if (!row.claimed) {
    row.unlocked = false;
    row.unlockedAt = null;
    row.claimCode = "";
  }
  card.lastStampAt = new Date();
  await card.save();
  await writeEvent({
    company_id: companyId,
    card_id: card._id,
    phoneDigits: card.phoneDigits,
    programId,
    type: "adjust",
    stamps: delta,
    note: reason,
    created_by: userId,
  });
  return res.json({ success: true, data: presentCard(card, settings) });
});

const claimReward = handler("stamp claim", async (req, res, { companyId, userId }) => {
  const doc = await loadSettingsDoc(companyId);
  const settings = publicSettings(doc);
  const pin = String(req.body?.pin || "").trim();
  const ok = doc.staffPinHash ? await bcrypt.compare(pin, doc.staffPinHash) : pin === DEFAULT_PIN;
  if (!ok) return fail(res, 403, "Staff PIN is incorrect");
  const card = await StampCard.findOne({ _id: oid(req.params.id), company_id: companyId });
  if (!card) return fail(res, 404, "Stamp card not found");
  const programId = String(req.body?.programId || "");
  const row = card.programs.find((p) => p.programId === programId);
  if (!row || !row.unlocked) return fail(res, 400, "This reward is not unlocked yet");
  if (row.claimed) return fail(res, 400, "This reward is already claimed");
  row.claimed = true;
  row.claimedAt = new Date();
  const program = settings.programs.find((p) => p.id === programId);
  const target = engine.targetForProgram(program || { stampsNeeded: 10 });
  row.stamps = Math.max(0, (row.stamps || 0) - target);
  row.unlocked = row.stamps >= target;
  row.claimCode = row.unlocked ? engine.makeClaimCode() : "";
  row.unlockedAt = row.unlocked ? new Date() : null;
  if (row.unlocked) row.claimed = false;
  await card.save();
  await writeEvent({
    company_id: companyId,
    card_id: card._id,
    phoneDigits: card.phoneDigits,
    programId,
    type: "claim",
    stamps: -target,
    note: row.reward || program?.reward || "Reward claimed",
    created_by: userId,
  });
  return res.json({ success: true, data: presentCard(card, settings) });
});

const listRewards = handler("stamp rewards", async (req, res, { companyId }) => {
  const settings = publicSettings(await loadSettingsDoc(companyId));
  const cards = await StampCard.find({ company_id: companyId }).sort({ updatedAt: -1 }).limit(400);
  const rows = [];
  for (const card of cards) {
    const presented = presentCard(card, settings);
    for (const program of presented.programs) {
      if (program.unlocked || program.claimed) {
        rows.push({
          cardId: presented._id,
          phone: presented.phone,
          customerName: presented.customerName,
          ...program,
        });
      }
    }
  }
  return res.json({ success: true, data: rows });
});

const listFraud = handler("stamp fraud", async (req, res, { companyId }) => {
  const rows = await StampToken.find({ company_id: companyId, fraudFlagged: true })
    .sort({ updatedAt: -1 })
    .limit(200)
    .lean();
  return res.json({
    success: true,
    data: rows.map((row) => ({
      _id: String(row._id),
      token: row.token,
      order_no: row.order_no,
      phone: row.phone,
      devices: engine.uniqueDevices(row.scans),
      scans: row.scans || [],
      fraudResolved: Boolean(row.fraudResolved),
      fraudNote: row.fraudNote || "",
      scannedAt: row.scannedAt,
    })),
  });
});

const resolveFraud = handler("stamp fraud resolve", async (req, res, { companyId }) => {
  const row = await StampToken.findOne({ _id: oid(req.params.id), company_id: companyId });
  if (!row) return fail(res, 404, "Stamp QR not found");
  row.fraudResolved = true;
  row.fraudNote = String(req.body?.note || "Reviewed").trim();
  await row.save();
  return res.json({ success: true, data: { _id: String(row._id), fraudResolved: true } });
});

const reports = handler("stamp reports", async (req, res, { companyId }) => {
  const settingsDoc = await loadSettingsDoc(companyId);
  const settings = publicSettings(settingsDoc);
  const startedAt = settingsDoc.startedAt || settingsDoc.createdAt || new Date();
  const [printed, scanned, earned, cards, tokens] = await Promise.all([
    StampToken.countDocuments({ company_id: companyId, printedAt: { $ne: null } }),
    StampToken.countDocuments({ company_id: companyId, scannedAt: { $ne: null } }),
    StampToken.countDocuments({ company_id: companyId, earnedAt: { $ne: null }, reversedAt: null }),
    StampCard.find({ company_id: companyId }).lean(),
    StampToken.find({ company_id: companyId, scannedAt: { $ne: null } }, { phoneDigits: 1 }).lean(),
  ]);

  let unlocked = 0;
  let claimed = 0;
  const close = [];
  for (const card of cards) {
    const presented = presentCard(card, settings);
    for (const program of presented.programs) {
      if (program.unlocked) unlocked += 1;
      if (program.claimed) claimed += 1;
      if (!program.claimed && program.remaining > 0 && program.remaining <= 2) {
        close.push({
          phone: presented.phone,
          customerName: presented.customerName,
          reward: program.reward,
          stamps: program.stamps,
          target: program.target,
          remaining: program.remaining,
          message: program.message,
        });
      }
    }
  }

  const windowMs = 90 * 24 * 60 * 60 * 1000;
  const beforeFrom = new Date(startedAt.getTime() - windowMs);
  const afterTo = new Date();
  const scannerPhones = new Set(tokens.map((t) => t.phoneDigits).filter(Boolean));

  async function repeatRate(from, to, phoneFilter) {
    const match = {
      company_id: companyId,
      deletedAt: null,
      createdAt: { $gte: from, $lte: to },
      phone: { $nin: [null, ""] },
    };
    const rows = await Order.aggregate([
      { $match: match },
      { $group: { _id: "$phone", n: { $sum: 1 } } },
    ]);
    const filtered = phoneFilter
      ? rows.filter((row) => phoneFilter(engine.phoneDigits(row._id)))
      : rows;
    const customers = filtered.length;
    const repeaters = filtered.filter((row) => row.n >= 2).length;
    return {
      customers,
      repeaters,
      rate: customers ? Math.round((repeaters / customers) * 1000) / 10 : 0,
    };
  }

  const before = await repeatRate(beforeFrom, startedAt);
  const after = await repeatRate(startedAt, afterTo);
  const afterScanners = await repeatRate(startedAt, afterTo, (digits) =>
    [...scannerPhones].some((phone) => engine.phonesMatch(phone, digits)),
  );

  return res.json({
    success: true,
    data: {
      printed,
      scanned,
      earned,
      scanRate: printed ? Math.round((scanned / printed) * 1000) / 10 : 0,
      cards: cards.length,
      unlocked,
      claimed,
      close,
      startedAt,
      repeatBefore: before,
      repeatAfter: after,
      repeatAfterScanners: afterScanners,
    },
  });
});

async function publicGet(req, res) {
  try {
    const tokenValue = String(req.params.token || "").trim();
    const token = await StampToken.findOne({ token: tokenValue });
    if (!token) return fail(res, 404, "This stamp QR was not found");
    const settings = publicSettings(await loadSettingsDoc(token.company_id));
    const order = await Order.findById(token.order_id);
    if (!order) return fail(res, 404, "Order not found");
    await reverseIfNeeded(token.company_id, token, order, settings);
    const brand = await companyBrand(token.company_id, order.integration_id);
    let card = null;
    if (token.phoneDigits) {
      card = await StampCard.findOne({ company_id: token.company_id, phoneDigits: token.phoneDigits });
    }
    const presented = card ? presentCard(card, settings) : null;
    const qualifies = engine.orderQualifiesByStatus(order, settings.earnWhen);
    return res.json({
      success: true,
      data: {
        enabled: settings.enabled,
        programName: settings.programName,
        labelText: settings.labelText,
        shop: brand,
        orderNo: token.order_no,
        earnWhen: settings.earnWhen,
        qualifies,
        cancelled: engine.isCancelledOrder(order),
        alreadyEarned: Boolean(token.earnedAt && !token.reversedAt),
        needsPhone: !token.phoneDigits,
        card: presented,
        programs: presented?.programs || settings.programs.filter((p) => p.enabled).map((p) => ({
          programId: p.id,
          name: p.name,
          reward: p.reward,
          stamps: 0,
          target: p.stampsNeeded,
          remaining: p.stampsNeeded,
          unlocked: false,
          claimed: false,
          message: engine.progressMessage(0, p.stampsNeeded, p.reward),
        })),
        shareText: presented?.programs?.[0]
          ? engine.shareText(presented.programs[0].stamps, presented.programs[0].target, settings.programName)
          : "",
      },
    });
  } catch (err) {
    console.error("[stamp] public get failed:", err?.message || err);
    return fail(res, 500, "Could not open this stamp card");
  }
}

async function publicScan(req, res) {
  try {
    const tokenValue = String(req.params.token || "").trim();
    const token = await StampToken.findOne({ token: tokenValue });
    if (!token) return fail(res, 404, "This stamp QR was not found");
    const settingsDoc = await loadSettingsDoc(token.company_id);
    const settings = publicSettings(settingsDoc);
    if (!settings.enabled) return fail(res, 400, "Stamp cards are turned off");
    const order = await Order.findById(token.order_id);
    if (!order) return fail(res, 404, "Order not found");

    const phone = String(req.body?.phone || token.phone || order.phone || "").trim();
    const deviceId = String(req.body?.deviceId || "").trim().slice(0, 80);
    token.scans.push({
      deviceId,
      phoneDigits: engine.phoneDigits(phone),
      ip: clientIp(req),
      userAgent: String(req.headers["user-agent"] || "").slice(0, 240),
      at: new Date(),
    });
    token.scannedAt = token.scannedAt || new Date();
    if (engine.uniqueDevices(token.scans) >= settings.fraudDeviceLimit) {
      token.fraudFlagged = true;
      await writeEvent({
        company_id: token.company_id,
        token_id: token._id,
        order_id: order._id,
        order_no: token.order_no,
        type: "fraud",
        note: `Same QR scanned from ${engine.uniqueDevices(token.scans)} phones`,
      });
    }
    await token.save();
    await writeEvent({
      company_id: token.company_id,
      token_id: token._id,
      order_id: order._id,
      order_no: token.order_no,
      phoneDigits: engine.phoneDigits(phone),
      type: "scan",
      note: "QR scanned",
    });

    await reverseIfNeeded(token.company_id, token, order, settings);
    if (engine.isCancelledOrder(order)) {
      return fail(res, 400, "This order was cancelled or returned, so it cannot earn a stamp");
    }
    if (!phone) return fail(res, 400, "Enter your phone number to save this stamp");

    const result = await awardStamp({
      companyId: token.company_id,
      token,
      order,
      settings,
      phone,
    });
    if (result.pending) {
      token.pendingPhone = phone;
      token.phone = phone;
      token.phoneDigits = engine.phoneDigits(phone);
      await token.save();
      await getOrCreateCard(token.company_id, phone, { customerName: order.name || "", email: order.email || "" });
    }

    const card = await StampCard.findOne({
      company_id: token.company_id,
      phoneDigits: engine.phoneDigits(phone),
    });
    const presented = card ? presentCard(card, settings) : null;
    const justUnlocked = Boolean(result.unlockedNow?.length);
    return res.json({
      success: true,
      data: {
        awarded: Boolean(result.awarded),
        already: Boolean(result.already),
        pending: Boolean(result.pending),
        welcome: Boolean(result.welcome),
        message: result.reason || (result.welcome ? "Welcome stamp added with this order." : "Stamp added."),
        unlockedNow: result.unlockedNow || [],
        justUnlocked,
        card: presented,
        programs: presented?.programs || [],
        shareText: presented?.programs?.[0]
          ? engine.shareText(presented.programs[0].stamps, presented.programs[0].target, settings.programName)
          : "",
        shop: await companyBrand(token.company_id, order.integration_id),
        programName: settings.programName,
      },
    });
  } catch (err) {
    console.error("[stamp] public scan failed:", err?.message || err);
    return fail(res, 500, "Could not collect this stamp");
  }
}

async function publicIssue(req, res) {
  try {
    const order = await findPublicOrder(req.params.orderRef);
    if (!order) return fail(res, 404, "Order not found");
    const companyId = order.company_id?._id || order.company_id;
    const settings = publicSettings(await loadSettingsDoc(companyId));
    if (!settings.enabled) {
      return res.json({ success: true, data: { enabled: false } });
    }
    const data = await printPayload(companyId, order, settings, Boolean(req.body?.printed || req.query.printed));
    return res.json({ success: true, data });
  } catch (err) {
    console.error("[stamp] public issue failed:", err?.message || err);
    return fail(res, 500, "Could not prepare the stamp QR");
  }
}

module.exports = {
  getSettings,
  saveSettings,
  issueForOrder,
  orderStatus,
  listCards,
  getCard,
  adjustCard,
  claimReward,
  listRewards,
  listFraud,
  resolveFraud,
  reports,
  publicGet,
  publicScan,
  publicIssue,
};
