/**
 * Per-Page auto-reply bot. Settings and prompts belong to one connection
 * (and therefore one store). Lookups never cross integrations.
 * @module src/socialInbox/bot
 */

const mongoose = require("mongoose");
const { groqChat, isAiReplyConfigured } = require("../../utils/groqReply");
const {
  SocialConnection,
  SocialConversation,
  SocialMessage,
  SocialBotSettings,
  SocialBotPrompt,
  SocialBotSession,
  SocialBotLog,
} = require("./models");

const Integration = require("../../models/integration");
const Order = require("../../models/order");
const Product = require("../../models/product");

const service = () => require("./service");

let generateImpl = null;

/** Tests swap in a fake generator. */
function setGenerate(fn) {
  generateImpl = fn;
}

function httpError(status, message, code) {
  return service().httpError(status, message, code);
}

function assertObjectId(id, label) {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, `Unknown ${label}.`);
}

function defaultSystemPrompt(storeName, storeUrl) {
  const store = storeName || "this store";
  const url = storeUrl ? ` (${storeUrl})` : "";
  return [
    `You are the support assistant for ${store}${url}.`,
    "Answer only about this store's products, orders, delivery, and policies.",
    "Use the lookup facts in this prompt for order and product details. Never invent order status, price, or stock.",
    "Keep replies short. Match the customer's language.",
    "If you are unsure, the customer is angry, or it is a payment dispute, say a team member will reply.",
    "Never share another customer's data.",
    "Never promise a delivery date the courier data does not support.",
    "Write only the reply text.",
  ].join(" ");
}

function presentSettings(row) {
  if (!row) return null;
  return {
    connection_id: String(row.connection_id),
    integration_id: row.integration_id ? String(row.integration_id) : "",
    enabled: Boolean(row.enabled),
    mode: row.mode || "off",
    timezone: row.timezone || "Asia/Karachi",
    business_hours: row.business_hours || [],
    away_message: row.away_message || "",
    handoff_keywords: row.handoff_keywords || [],
    pause_on_staff_reply: row.pause_on_staff_reply !== false,
    pause_minutes_after_staff: Number(row.pause_minutes_after_staff) || 0,
    language: row.language || "auto",
  };
}

function presentPrompt(row) {
  if (!row) return null;
  return {
    connection_id: String(row.connection_id),
    integration_id: row.integration_id ? String(row.integration_id) : "",
    system_prompt: row.system_prompt || "",
    store_instructions: row.store_instructions || "",
    faq: row.faq || [],
    forbidden_topics: row.forbidden_topics || "",
    fallback_message: row.fallback_message || "",
    version: row.version || 1,
    is_active: row.is_active !== false,
  };
}

function presentSession(row) {
  if (!row) return { status: "bot", last_bot_at: null, last_staff_at: null, handoff_reason: "" };
  return {
    status: row.status || "bot",
    last_bot_at: row.last_bot_at || null,
    last_staff_at: row.last_staff_at || null,
    handoff_reason: row.handoff_reason || "",
  };
}

async function loadConnection(companyId, connectionId) {
  assertObjectId(connectionId, "connection");
  const connection = await SocialConnection.findOne({
    _id: connectionId,
    company_id: companyId,
    status: { $in: ["connected", "error"] },
  });
  if (!connection) throw httpError(404, "Facebook Page connection not found.");
  return connection;
}

async function loadStore(companyId, integrationId) {
  if (!integrationId) return null;
  return Integration.findOne({
    _id: integrationId,
    company_id: companyId,
    deletedAt: null,
  }).lean();
}

async function ensureSettings(connection) {
  let row = await SocialBotSettings.findOne({
    company_id: connection.company_id,
    connection_id: connection._id,
  });
  if (row) return row;
  return SocialBotSettings.create({
    company_id: connection.company_id,
    connection_id: connection._id,
    integration_id: connection.integration_id || null,
  });
}

async function ensurePrompt(connection) {
  let row = await SocialBotPrompt.findOne({
    company_id: connection.company_id,
    connection_id: connection._id,
    is_active: true,
  });
  if (row) return row;
  const store = await loadStore(connection.company_id, connection.integration_id);
  return SocialBotPrompt.create({
    company_id: connection.company_id,
    connection_id: connection._id,
    integration_id: connection.integration_id || null,
    system_prompt: defaultSystemPrompt(store?.name, store?.url),
    store_instructions: "",
    fallback_message: "A team member will reply shortly.",
    version: 1,
    is_active: true,
  });
}

async function ensureSession(conversation) {
  let row = await SocialBotSession.findOne({
    company_id: conversation.company_id,
    conversation_id: conversation._id,
  });
  if (row) return row;
  return SocialBotSession.create({
    company_id: conversation.company_id,
    conversation_id: conversation._id,
    connection_id: conversation.connection_id,
    status: conversation.bot_session_status || "bot",
  });
}

async function getSettings(companyId, connectionId) {
  const connection = await loadConnection(companyId, connectionId);
  const settings = await ensureSettings(connection);
  return presentSettings(settings);
}

async function saveSettings(companyId, connectionId, body = {}, userId) {
  const connection = await loadConnection(companyId, connectionId);
  const settings = await ensureSettings(connection);
  if (typeof body.enabled === "boolean") settings.enabled = body.enabled;
  if (["off", "suggest", "auto"].includes(body.mode)) settings.mode = body.mode;
  if (body.timezone) settings.timezone = String(body.timezone).slice(0, 60);
  if (Array.isArray(body.business_hours)) {
    settings.business_hours = body.business_hours
      .map((row) => ({
        day: Number(row.day),
        start: String(row.start || "09:00").slice(0, 5),
        end: String(row.end || "21:00").slice(0, 5),
      }))
      .filter((row) => row.day >= 0 && row.day <= 6);
  }
  if (body.away_message != null) settings.away_message = String(body.away_message).slice(0, 500);
  if (Array.isArray(body.handoff_keywords)) {
    settings.handoff_keywords = body.handoff_keywords
      .map((word) => String(word || "").trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 20);
  }
  if (typeof body.pause_on_staff_reply === "boolean") settings.pause_on_staff_reply = body.pause_on_staff_reply;
  if (body.pause_minutes_after_staff != null) {
    settings.pause_minutes_after_staff = Math.max(0, Number(body.pause_minutes_after_staff) || 0);
  }
  if (["en", "ur", "auto"].includes(body.language)) settings.language = body.language;
  settings.integration_id = connection.integration_id || null;
  settings.updated_by = userId;
  if (settings.enabled && settings.mode === "off") settings.mode = "suggest";
  if (!settings.enabled) settings.mode = settings.mode === "auto" || settings.mode === "suggest" ? settings.mode : "off";
  await settings.save();
  return presentSettings(settings);
}

async function getPrompt(companyId, connectionId) {
  const connection = await loadConnection(companyId, connectionId);
  return presentPrompt(await ensurePrompt(connection));
}

async function savePrompt(companyId, connectionId, body = {}) {
  const connection = await loadConnection(companyId, connectionId);
  const prompt = await ensurePrompt(connection);
  if (body.system_prompt != null) prompt.system_prompt = String(body.system_prompt).slice(0, 8000);
  if (body.store_instructions != null) prompt.store_instructions = String(body.store_instructions).slice(0, 8000);
  if (body.forbidden_topics != null) prompt.forbidden_topics = String(body.forbidden_topics).slice(0, 2000);
  if (body.fallback_message != null) prompt.fallback_message = String(body.fallback_message).slice(0, 500);
  if (Array.isArray(body.faq)) {
    prompt.faq = body.faq
      .map((row) => ({ q: String(row?.q || "").slice(0, 300), a: String(row?.a || "").slice(0, 800) }))
      .filter((row) => row.q && row.a)
      .slice(0, 40);
  }
  prompt.integration_id = connection.integration_id || null;
  prompt.version = Number(prompt.version || 1) + 1;
  prompt.is_active = true;
  await prompt.save();
  return presentPrompt(prompt);
}

function minutesOf(hhmm) {
  const [h, m] = String(hhmm || "00:00").split(":").map((n) => Number(n) || 0);
  return h * 60 + m;
}

function isOpenNow(settings, now = new Date()) {
  const windows = settings.business_hours || [];
  if (!windows.length) return true;
  let local = now;
  try {
    local = new Date(now.toLocaleString("en-US", { timeZone: settings.timezone || "Asia/Karachi" }));
  } catch {
    local = now;
  }
  const day = local.getDay();
  const mins = local.getHours() * 60 + local.getMinutes();
  return windows.some((row) => Number(row.day) === day && mins >= minutesOf(row.start) && mins <= minutesOf(row.end));
}

function wantsHandoff(text, keywords) {
  const hay = String(text || "").toLowerCase();
  return (keywords || []).some((word) => word && hay.includes(String(word).toLowerCase()));
}

function extractLookups(text) {
  const raw = String(text || "");
  const orderNos = [...raw.matchAll(/\b(?:ORD-?\d+|#?\d{3,}|[A-Z]{0,4}\d{4,})\b/gi)].map((m) => m[0].replace(/^#/, ""));
  const phones = [...raw.matchAll(/\b(?:\+?92|0)?3\d{9}\b/g)].map((m) => m[0]);
  return { orderNos: [...new Set(orderNos)].slice(0, 3), phones: [...new Set(phones)].slice(0, 2) };
}

async function lookupOrders(companyId, integrationId, text) {
  if (!integrationId) return { facts: [], tools: [] };
  const { orderNos, phones } = extractLookups(text);
  if (!orderNos.length && !phones.length) return { facts: [], tools: [] };
  const or = [];
  for (const value of orderNos) {
    or.push({ order_no: new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") });
    or.push({ integration_order_id: new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") });
    or.push({ courier_tracking_number: value });
  }
  for (const phone of phones) {
    const digits = phone.replace(/\D/g, "").slice(-10);
    or.push({ phone: new RegExp(`${digits}$`) });
  }
  const rows = await Order.find({
    company_id: companyId,
    integration_id: integrationId,
    deletedAt: null,
    $or: or,
  })
    .sort({ createdAt: -1 })
    .limit(5)
    .lean();
  return {
    tools: rows.length ? ["order_lookup"] : ["order_lookup_miss"],
    facts: rows.map((row) => ({
      order_no: row.order_no || "",
      store_order: row.integration_order_id || "",
      status: row.order_status || "",
      tracking_status: row.tracking_status || row.exact_courier_status || "",
      tracking_number: row.courier_tracking_number || "",
      phone: row.phone ? String(row.phone).slice(-4).padStart(String(row.phone).length, "*") : "",
    })),
  };
}

async function lookupProducts(companyId, text) {
  const words = String(text || "")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 3)
    .slice(0, 6);
  if (!words.length) return { facts: [], tools: [] };
  const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const rows = await Product.find({
    company_id: companyId,
    deletedAt: null,
    status: "active",
    $or: [{ product_name: { $regex: pattern, $options: "i" } }, { sku: { $regex: pattern, $options: "i" } }],
  })
    .select("product_name sku product_price")
    .limit(5)
    .lean();
  return {
    tools: rows.length ? ["product_search"] : [],
    facts: rows.map((row) => ({
      name: row.product_name,
      sku: row.sku || "",
      price: row.product_price,
    })),
  };
}

async function recentMessages(conversation) {
  const rows = await SocialMessage.find({
    company_id: conversation.company_id,
    conversation_id: conversation._id,
  })
    .sort({ sent_at: -1 })
    .limit(12)
    .lean();
  return rows.reverse();
}

async function generateDraft({ connection, conversation, inboundText, settings, prompt }) {
  const store = await loadStore(connection.company_id, connection.integration_id);
  const orders = await lookupOrders(connection.company_id, connection.integration_id, inboundText);
  const products = await lookupProducts(connection.company_id, inboundText);
  const history = await recentMessages(conversation);
  const tools = [...orders.tools, ...products.tools];
  const faq = (prompt.faq || []).map((row) => `Q: ${row.q}\nA: ${row.a}`).join("\n");
  const system = [
    prompt.system_prompt || defaultSystemPrompt(store?.name, store?.url),
    prompt.store_instructions ? `Store instructions:\n${prompt.store_instructions}` : "",
    prompt.forbidden_topics ? `Do not discuss:\n${prompt.forbidden_topics}` : "",
    faq ? `FAQ:\n${faq}` : "",
    store ? `Linked store: ${store.name} (${store.store_type || ""} ${store.url || ""})` : "No store is linked.",
    orders.facts.length ? `Order facts:\n${JSON.stringify(orders.facts)}` : "No matching order was found for this store.",
    products.facts.length ? `Product facts:\n${JSON.stringify(products.facts)}` : "",
    settings.language === "ur" ? "Reply in Roman Urdu using English letters." : "",
    settings.language === "en" ? "Reply in English." : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const messages = [
    { role: "system", content: system },
    ...history
      .filter((row) => row.text)
      .map((row) => ({
        role: row.direction === "outbound" ? "assistant" : "user",
        content: row.text,
      })),
  ];

  if (generateImpl) {
    const reply = await generateImpl({ system, messages, inboundText, orders: orders.facts, products: products.facts });
    return { text: String(reply || "").trim(), tools, version: prompt.version };
  }
  if (!isAiReplyConfigured()) {
    const fallback = prompt.fallback_message || "A team member will reply shortly.";
    if (orders.facts[0]) {
      const order = orders.facts[0];
      return {
        text: `Order ${order.order_no || order.store_order} is ${order.status || "in progress"}${
          order.tracking_number ? `. Tracking: ${order.tracking_number}` : ""
        }.`,
        tools,
        version: prompt.version,
      };
    }
    if (products.facts[0]) {
      const product = products.facts[0];
      return { text: `${product.name} is Rs ${product.price}.`, tools, version: prompt.version };
    }
    const hit = (prompt.faq || []).find((row) => inboundText.toLowerCase().includes(String(row.q).toLowerCase()));
    return { text: hit?.a || fallback, tools, version: prompt.version };
  }
  const { content, error } = await groqChat({ messages, temperature: 0.4, maxTokens: 400 });
  if (error || !content) {
    return { text: prompt.fallback_message || "A team member will reply shortly.", tools, version: prompt.version, error };
  }
  return { text: content.slice(0, 2000), tools, version: prompt.version };
}

async function writeLog(fields) {
  try {
    await SocialBotLog.create(fields);
  } catch (error) {
    console.warn("[social-inbox] bot log:", error?.message || error);
  }
}

async function setConversationBotState(conversation, status, draft = "") {
  conversation.bot_session_status = status;
  conversation.bot_draft = draft;
  await SocialConversation.updateOne(
    { _id: conversation._id, company_id: conversation.company_id },
    { $set: { bot_session_status: status, bot_draft: draft } },
  );
}

/**
 * Called after a webhook stores a new inbound message. Never throws to the webhook.
 */
async function handleInbound({ connection, conversation, message }) {
  const started = Date.now();
  try {
    if (!connection?.integration_id) return;
    const settings = await ensureSettings(connection);
    if (!settings.enabled || settings.mode === "off") return;
    const session = await ensureSession(conversation);
    if (session.status === "human" || session.status === "paused") return;
    if (settings.pause_on_staff_reply && session.last_staff_at) {
      const wait = (Number(settings.pause_minutes_after_staff) || 0) * 60 * 1000;
      if (Date.now() - new Date(session.last_staff_at).getTime() < wait) return;
    }
    const inboundText = String(message?.text || "").trim();
    if (wantsHandoff(inboundText, settings.handoff_keywords)) {
      session.status = "human";
      session.handoff_reason = "customer_requested_staff";
      await session.save();
      await setConversationBotState(conversation, "human", "");
      await writeLog({
        company_id: connection.company_id,
        connection_id: connection._id,
        conversation_id: conversation._id,
        inbound_message_id: message.meta_message_id || "",
        mode: settings.mode,
        draft_text: "",
        error: "",
        latency_ms: Date.now() - started,
      });
      return;
    }
    if (!isOpenNow(settings)) {
      const away = String(settings.away_message || "").trim();
      if (settings.mode === "auto" && away) {
        const lastAway = session.last_away_at ? new Date(session.last_away_at).getTime() : 0;
        if (Date.now() - lastAway > 6 * 60 * 60 * 1000) {
          await service().reply(connection.company_id, conversation._id, { text: away, bot: true });
          session.last_away_at = new Date();
          session.last_bot_at = new Date();
          await session.save();
        }
      }
      return;
    }

    const prompt = await ensurePrompt(connection);
    const draft = await generateDraft({ connection, conversation, inboundText, settings, prompt });
    if (settings.mode === "suggest") {
      await setConversationBotState(conversation, "bot", draft.text);
      session.last_bot_at = new Date();
      await session.save();
      await writeLog({
        company_id: connection.company_id,
        connection_id: connection._id,
        conversation_id: conversation._id,
        inbound_message_id: message.meta_message_id || "",
        prompt_version: draft.version,
        tools_used: draft.tools,
        draft_text: draft.text,
        mode: "suggest",
        error: draft.error || "",
        latency_ms: Date.now() - started,
      });
      return;
    }
    if (settings.mode === "auto" && draft.text) {
      await service().reply(connection.company_id, conversation._id, { text: draft.text, bot: true });
      session.last_bot_at = new Date();
      await session.save();
      await setConversationBotState(conversation, "bot", "");
      await writeLog({
        company_id: connection.company_id,
        connection_id: connection._id,
        conversation_id: conversation._id,
        inbound_message_id: message.meta_message_id || "",
        prompt_version: draft.version,
        tools_used: draft.tools,
        draft_text: draft.text,
        sent_text: draft.text,
        mode: "auto",
        error: draft.error || "",
        latency_ms: Date.now() - started,
      });
    }
  } catch (error) {
    console.warn("[social-inbox] bot:", error?.message || error);
    await writeLog({
      company_id: connection.company_id,
      connection_id: connection._id,
      conversation_id: conversation._id,
      inbound_message_id: message?.meta_message_id || "",
      mode: "error",
      error: String(error.message || error).slice(0, 500),
      latency_ms: Date.now() - started,
    });
  }
}

async function preview(companyId, connectionId, sample) {
  const connection = await loadConnection(companyId, connectionId);
  if (!connection.integration_id) {
    throw httpError(409, "Link this Page to a store before previewing the bot.", "mapping_required");
  }
  const settings = await ensureSettings(connection);
  const prompt = await ensurePrompt(connection);
  const fakeConversation = {
    _id: new mongoose.Types.ObjectId(),
    company_id: companyId,
    connection_id: connection._id,
  };
  const draft = await generateDraft({
    connection,
    conversation: fakeConversation,
    inboundText: String(sample || "").trim() || "Hi",
    settings,
    prompt,
  });
  return { draft: draft.text, tools: draft.tools, store_linked: true };
}

async function getSession(companyId, conversationId) {
  assertObjectId(conversationId, "conversation");
  const row = await SocialConversation.findOne({ _id: conversationId, company_id: companyId });
  if (!row) throw httpError(404, "Conversation not found.");
  const session = await ensureSession(row);
  return {
    ...presentSession(session),
    bot_draft: row.bot_draft || "",
  };
}

async function handoff(companyId, conversationId, reason = "staff") {
  assertObjectId(conversationId, "conversation");
  const conversation = await SocialConversation.findOne({ _id: conversationId, company_id: companyId });
  if (!conversation) throw httpError(404, "Conversation not found.");
  const session = await ensureSession(conversation);
  session.status = "human";
  session.last_staff_at = new Date();
  session.handoff_reason = String(reason || "staff").slice(0, 120);
  await session.save();
  await setConversationBotState(conversation, "human", conversation.bot_draft || "");
  return presentSession(session);
}

async function resumeBot(companyId, conversationId) {
  assertObjectId(conversationId, "conversation");
  const conversation = await SocialConversation.findOne({ _id: conversationId, company_id: companyId });
  if (!conversation) throw httpError(404, "Conversation not found.");
  const session = await ensureSession(conversation);
  session.status = "bot";
  session.handoff_reason = "";
  await session.save();
  await setConversationBotState(conversation, "bot", conversation.bot_draft || "");
  return presentSession(session);
}

async function pauseAfterStaffReply(companyId, conversationId) {
  const conversation = await SocialConversation.findOne({ _id: conversationId, company_id: companyId });
  if (!conversation) return;
  const connection = await SocialConnection.findById(conversation.connection_id);
  if (!connection) return;
  const settings = await SocialBotSettings.findOne({ company_id: companyId, connection_id: connection._id });
  if (!settings?.pause_on_staff_reply) return;
  const session = await ensureSession(conversation);
  session.last_staff_at = new Date();
  await session.save();
}

/** Replies to recent unanswered inbound messages, used when Sync imported them. */
async function replyPendingInbound(connection) {
  if (!connection?.integration_id) return 0;
  const settings = await ensureSettings(connection);
  if (!settings.enabled || settings.mode === "off") return 0;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const conversations = await SocialConversation.find({
    company_id: connection.company_id,
    connection_id: connection._id,
    last_direction: "inbound",
    last_inbound_at: { $gte: since },
  }).limit(20);
  let ran = 0;
  for (const conversation of conversations) {
    const message = await SocialMessage.findOne({
      company_id: connection.company_id,
      conversation_id: conversation._id,
      direction: "inbound",
    }).sort({ sent_at: -1 });
    if (!message) continue;
    const already = await SocialBotLog.findOne({
      company_id: connection.company_id,
      conversation_id: conversation._id,
      inbound_message_id: message.meta_message_id || String(message._id),
    }).lean();
    if (already) continue;
    await handleInbound({ connection, conversation, message });
    ran += 1;
  }
  return ran;
}

async function listLogs(companyId, query = {}) {
  const filter = { company_id: companyId };
  if (query.connection_id) {
    assertObjectId(query.connection_id, "connection");
    filter.connection_id = query.connection_id;
  }
  if (query.conversation_id) {
    assertObjectId(query.conversation_id, "conversation");
    filter.conversation_id = query.conversation_id;
  }
  const rows = await SocialBotLog.find(filter).sort({ created_at: -1 }).limit(100).lean();
  return rows.map((row) => ({
    id: String(row._id),
    connection_id: String(row.connection_id),
    conversation_id: row.conversation_id ? String(row.conversation_id) : "",
    inbound_message_id: row.inbound_message_id || "",
    prompt_version: row.prompt_version || 0,
    tools_used: row.tools_used || [],
    draft_text: row.draft_text || "",
    sent_text: row.sent_text || "",
    mode: row.mode || "",
    error: row.error || "",
    latency_ms: row.latency_ms || 0,
    created_at: row.created_at,
  }));
}

async function seedForConnection(connection) {
  await ensureSettings(connection);
  await ensurePrompt(connection);
}

module.exports = {
  setGenerate,
  getSettings,
  saveSettings,
  getPrompt,
  savePrompt,
  preview,
  getSession,
  handoff,
  resumeBot,
  pauseAfterStaffReply,
  handleInbound,
  replyPendingInbound,
  listLogs,
  seedForConnection,
  defaultSystemPrompt,
};
