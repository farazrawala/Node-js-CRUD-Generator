/**
 * Social inbox use cases: connect, sync, webhook ingest, reply.
 * Every function takes the company id from the authenticated user.
 * @module src/socialInbox/service
 */

const mongoose = require("mongoose");
const {
  OAUTH_SCOPES,
  PAGE_SUBSCRIBED_FIELDS,
  CONNECTION_FEATURES_VERSION,
  env,
  graphVersion,
  assertConfigured,
  missingConfig,
  webhookCallbackUrl,
} = require("./config");
const { encryptToken, decryptToken } = require("./tokenCrypto");
const { signState, verifyState } = require("./signatures");
const graph = require("./graph");
const { appCredentials } = require("./appCredentials");
const {
  SocialConnection,
  SocialConversation,
  SocialMessage,
  SocialOAuthPending,
} = require("./models");
const {
  mapGraphMessage,
  customerParticipant,
  mapWebhookMessage,
  mapFacebookCommentChange,
  mapInstagramCommentChange,
  presentConnection,
  presentConversation,
  presentMessage,
  replyWindow,
} = require("./mappers");
const { upsertConversation, upsertMessage, touchConversation, isDuplicateKey } = require("./store");
const comments = require("./comments");
const Integration = require("../../models/integration");

const PENDING_TTL_MS = 15 * 60 * 1000;
const bot = () => require("./bot");

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function assertObjectId(id, label = "id") {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, `Unknown ${label}.`);
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function warn(scope, error) {
  // Message only: Graph errors never echo tokens, and payloads stay out of logs.
  console.warn(`[social-inbox] ${scope}:`, error?.message || String(error));
}

// ---- status / connect ------------------------------------------------------

async function storeMap(companyId, ids) {
  const unique = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!unique.length) return new Map();
  const rows = await Integration.find({
    _id: { $in: unique },
    company_id: companyId,
    deletedAt: null,
  })
    .select("name store_type url")
    .lean();
  return new Map(rows.map((row) => [String(row._id), row]));
}

async function connectionMap(companyId) {
  const rows = await SocialConnection.find({
    company_id: companyId,
    status: { $in: ["connected", "error"] },
  }).lean();
  const stores = await storeMap(
    companyId,
    rows.map((row) => row.integration_id),
  );
  return new Map(
    rows.map((row) => {
      const store = row.integration_id ? stores.get(String(row.integration_id)) : null;
      return [
        String(row._id),
        {
          ...row,
          page_name: row.page_name || "",
          integration_name: store?.name || "",
          store_type: store?.store_type || "",
          store_url: store?.url || "",
        },
      ];
    }),
  );
}

function attachStore(row, connections) {
  const connection = connections.get(String(row.connection_id));
  if (!connection) return row;
  return {
    ...row,
    page_name: connection.page_name || "",
    integration_id: connection.integration_id || null,
    integration_name: connection.integration_name || "",
  };
}

async function enrichConnections(companyId, rows) {
  const stores = await storeMap(
    companyId,
    rows.map((row) => row.integration_id),
  );
  return rows.map((row) => {
    const store = row.integration_id ? stores.get(String(row.integration_id)) : null;
    return presentConnection({
      ...row,
      integration_name: store?.name || "",
      store_type: store?.store_type || "",
      store_url: store?.url || "",
    });
  });
}

async function requireCompanyIntegration(companyId, integrationId) {
  if (!integrationId) {
    throw httpError(400, "Choose the store this Facebook Page belongs to.", "integration_required");
  }
  assertObjectId(integrationId, "store");
  const store = await Integration.findOne({
    _id: integrationId,
    company_id: companyId,
    deletedAt: null,
  }).lean();
  if (!store) throw httpError(404, "That store was not found for this company.");
  const taken = await SocialConnection.findOne({
    company_id: companyId,
    integration_id: store._id,
    status: "connected",
  }).lean();
  return { store, taken };
}

async function getStatus(companyId) {
  const rows = await SocialConnection.find({
    company_id: companyId,
    status: { $in: ["connected", "error"] },
  })
    .sort({ connected_at: -1 })
    .lean();
  const missing = missingConfig(await appCredentials(companyId));
  for (const row of rows) {
    if (row.status === "connected" && !row.webhook_subscribed) {
      resubscribe(companyId, row._id).catch((error) => warn("auto resubscribe", error));
    }
  }
  return {
    configured: missing.length === 0,
    missing_config: missing,
    webhook_url: webhookCallbackUrl(),
    connections: await enrichConnections(companyId, rows),
  };
}

async function listIntegrations(companyId) {
  const [stores, connections] = await Promise.all([
    Integration.find({ company_id: companyId, deletedAt: null, status: "active" })
      .select("name store_type url")
      .sort({ name: 1 })
      .lean(),
    SocialConnection.find({
      company_id: companyId,
      status: "connected",
      integration_id: { $ne: null },
    })
      .select("integration_id page_id page_name")
      .lean(),
  ]);
  const linked = new Map(connections.map((row) => [String(row.integration_id), row]));
  return stores.map((store) => {
    const page = linked.get(String(store._id));
    return {
      id: String(store._id),
      name: store.name,
      store_type: store.store_type,
      url: store.url,
      already_linked_page_id: page ? page.page_id : null,
      already_linked_page_name: page ? page.page_name : null,
    };
  });
}

/** Throws a 503 naming what is missing, else returns the company's app id and secret. */
async function requireApp(companyId) {
  assertConfigured(["META_OAUTH_REDIRECT_URL"]);
  const app = await appCredentials(companyId);
  if (!app.appId || !app.appSecret) {
    throw httpError(
      503,
      "Add the Meta App ID and App Secret on the Company page.",
      "social_inbox_not_configured",
    );
  }
  return app;
}

/**
 * Where the browser goes after Facebook login: the POS page the user started
 * from. Only http(s) URLs ending in /social-inbox/settings are accepted.
 */
function cleanReturnTo(raw) {
  try {
    const url = new URL(String(raw || ""));
    if (!/^https?:$/.test(url.protocol)) return "";
    if (url.protocol === "http:" && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) return "";
    if (!url.pathname.endsWith("/social-inbox/settings")) return "";
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}

async function buildConnectUrl({ companyId, userId, returnTo }) {
  const app = await requireApp(companyId);
  const payload = { company_id: String(companyId), user_id: String(userId) };
  const back = cleanReturnTo(returnTo);
  if (back) payload.return_to = back;
  const state = signState(payload, app.appSecret);
  const url = new URL(`https://www.facebook.com/${graphVersion()}/dialog/oauth`);
  url.searchParams.set("client_id", app.appId);
  url.searchParams.set("redirect_uri", env("META_OAUTH_REDIRECT_URL"));
  url.searchParams.set("state", state);
  url.searchParams.set("response_type", "code");
  const configId = env("META_LOGIN_CONFIG_ID");
  if (configId) {
    // Facebook Login for Business: the configuration carries the permissions.
    url.searchParams.set("config_id", configId);
  } else {
    url.searchParams.set("scope", OAUTH_SCOPES.join(","));
  }
  return url.toString();
}

function pageSummary(page) {
  return {
    id: String(page.id),
    name: String(page.name || ""),
    instagram_business_account_id: String(page.instagram_business_account?.id || ""),
    instagram_username: String(page.instagram_business_account?.username || ""),
  };
}

async function subscribePage(pageId, pageToken) {
  await graph.graphPost(`${pageId}/subscribed_apps`, {
    token: pageToken,
    params: { subscribed_fields: PAGE_SUBSCRIBED_FIELDS.join(",") },
  });
}

async function savePageConnection({ companyId, userId, facebookUserId, page, tokenExpiresAt }) {
  if (!page?.access_token) {
    throw httpError(400, "Facebook did not return a token for this Page. Grant Page access and try again.");
  }
  const summary = pageSummary(page);
  const connection = await SocialConnection.findOneAndUpdate(
    { company_id: companyId, page_id: summary.id },
    {
      $set: {
        facebook_user_id: facebookUserId || "",
        page_name: summary.name,
        page_access_token: encryptToken(page.access_token),
        instagram_business_account_id: summary.instagram_business_account_id,
        instagram_username: summary.instagram_username,
        status: "connected",
        token_expires_at: tokenExpiresAt || null,
        connected_by: userId,
        connected_at: new Date(),
        disconnected_at: null,
        last_error: "",
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  try {
    await subscribePage(summary.id, page.access_token);
    connection.features_version = CONNECTION_FEATURES_VERSION;
    connection.webhook_subscribed = true;
    connection.webhook_subscribed_at = new Date();
    connection.last_webhook_error = "";
    await connection.save();
  } catch (error) {
    warn("subscribe page", error);
    connection.webhook_subscribed = false;
    connection.last_webhook_error = String(error.message || "Webhook subscription failed").slice(0, 500);
    connection.last_error = `Webhook subscription failed: ${error.message}`;
    await connection.save();
  }
  return connection;
}

async function mapConnection(companyId, connectionId, integrationId) {
  assertObjectId(connectionId, "connection");
  const connection = await SocialConnection.findOne({
    _id: connectionId,
    company_id: companyId,
    status: { $in: ["connected", "error"] },
  });
  if (!connection) throw httpError(404, "Facebook Page connection not found.");
  const { store, taken } = await requireCompanyIntegration(companyId, integrationId);
  if (taken && String(taken._id) !== String(connection._id)) {
    throw httpError(
      409,
      `${store.name} is already linked to ${taken.page_name || "another Page"}.`,
      "integration_already_linked",
    );
  }
  connection.integration_id = store._id;
  try {
    await connection.save();
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw httpError(409, `${store.name} is already linked to another Page.`, "integration_already_linked");
    }
    throw error;
  }
  await bot().seedForConnection(connection);
  const [presented] = await enrichConnections(companyId, [connection.toObject()]);
  return presented;
}

async function resubscribe(companyId, connectionId) {
  const { connection, token } = await loadConnectionWithToken(companyId, connectionId);
  try {
    await subscribePage(connection.page_id, token);
    connection.webhook_subscribed = true;
    connection.webhook_subscribed_at = new Date();
    connection.last_webhook_error = "";
    connection.features_version = CONNECTION_FEATURES_VERSION;
    if (connection.last_error && /Webhook subscription failed/i.test(connection.last_error)) {
      connection.last_error = "";
    }
    await connection.save();
  } catch (error) {
    connection.webhook_subscribed = false;
    connection.last_webhook_error = String(error.message || "Webhook subscription failed").slice(0, 500);
    await connection.save();
    throw httpError(400, `Could not subscribe this Page to live messages: ${error.message}`);
  }
  const [presented] = await enrichConnections(companyId, [connection.toObject()]);
  return presented;
}

/**
 * OAuth callback. Returns { result: "connected", connection } or
 * { result: "pick", pendingId } when the user manages several Pages.
 */
/** Company named in an unverified state; only used to pick the secret that verifies it. */
function stateCompanyId(state) {
  try {
    const body = String(state || "").split(".")[0];
    const id = JSON.parse(Buffer.from(body, "base64url").toString("utf8")).company_id;
    return mongoose.isValidObjectId(id) ? id : null;
  } catch {
    return null;
  }
}

async function completeCallback(query) {
  if (query.error) {
    throw httpError(400, String(query.error_description || "Facebook login was cancelled."));
  }
  const app = await requireApp(stateCompanyId(query.state));
  const state = verifyState(query.state, app.appSecret);
  if (!state) throw httpError(400, "The Facebook login link expired or was changed. Start again.");
  try {
    return await finishCallback(query, app, state);
  } catch (error) {
    error.returnTo = state.return_to || "";
    throw error;
  }
}

async function finishCallback(query, app, state) {
  if (!query.code) throw httpError(400, "Facebook did not return an authorization code.");

  const short = await graph.exchangeCode(String(query.code), app);
  const long = await graph.exchangeLongLived(short.access_token, app).catch((error) => {
    warn("long-lived exchange", error);
    return short;
  });
  const userToken = long.access_token || short.access_token;
  const tokenExpiresAt = long.expires_in
    ? new Date(Date.now() + Number(long.expires_in) * 1000)
    : null;
  const me = await graph.getMe(userToken);
  const pages = await graph.listPages(userToken);
  if (!pages.length) {
    throw httpError(400, "No Facebook Pages were shared. Choose at least one Page when Facebook asks.");
  }

  const companyId = new mongoose.Types.ObjectId(String(state.company_id));
  const userId = new mongoose.Types.ObjectId(String(state.user_id));

  if (pages.length === 1) {
    const connection = await savePageConnection({
      companyId,
      userId,
      facebookUserId: me.id,
      page: pages[0],
      tokenExpiresAt: null,
    });
    syncConnection(companyId, connection._id).catch((error) => warn("initial sync", error));
    return { result: "connected", connection, returnTo: state.return_to || "" };
  }

  const pending = await SocialOAuthPending.create({
    company_id: companyId,
    user_id: userId,
    facebook_user_id: String(me.id || ""),
    user_token: encryptToken(userToken),
    token_expires_at: tokenExpiresAt,
    pages: pages.map(pageSummary),
    expires_at: new Date(Date.now() + PENDING_TTL_MS),
  });
  return { result: "pick", pendingId: String(pending._id), returnTo: state.return_to || "" };
}

async function loadPending(companyId, pendingId) {
  assertObjectId(pendingId, "Page selection");
  const pending = await SocialOAuthPending.findOne({
    _id: pendingId,
    company_id: companyId,
    expires_at: { $gt: new Date() },
  }).select("+user_token");
  if (!pending) throw httpError(404, "This Page selection expired. Connect Facebook again.");
  return pending;
}

async function getPendingPages(companyId, pendingId) {
  const pending = await loadPending(companyId, pendingId);
  return { pending_id: String(pending._id), pages: pending.pages };
}

async function connectPendingPage(companyId, userId, pendingId, pageId, integrationId) {
  const pending = await loadPending(companyId, pendingId);
  if (!pending.pages.some((page) => page.id === String(pageId))) {
    throw httpError(400, "That Page was not part of this Facebook login.");
  }
  const pages = await graph.listPages(decryptToken(pending.user_token));
  const page = pages.find((row) => String(row.id) === String(pageId));
  if (!page) throw httpError(400, "Facebook no longer lists that Page for this login.");
  const connection = await savePageConnection({
    companyId,
    userId: userId || pending.user_id,
    facebookUserId: pending.facebook_user_id,
    page,
    tokenExpiresAt: null,
  });
  await SocialOAuthPending.deleteOne({ _id: pending._id });
  if (integrationId) await mapConnection(companyId, connection._id, integrationId);
  syncConnection(companyId, connection._id).catch((error) => warn("initial sync", error));
  const fresh = await SocialConnection.findById(connection._id).lean();
  const [presented] = await enrichConnections(companyId, [fresh]);
  return presented;
}

async function disconnect(companyId, connectionId) {
  const filter = { company_id: companyId, status: { $in: ["connected", "error"] } };
  if (connectionId) {
    assertObjectId(connectionId, "connection");
    filter._id = connectionId;
  }
  const rows = await SocialConnection.find(filter).select("+page_access_token");
  if (!rows.length) throw httpError(404, "No connected Facebook Page.");
  for (const row of rows) {
    const othersUsingPage = await SocialConnection.countDocuments({
      page_id: row.page_id,
      status: "connected",
      _id: { $ne: row._id },
    });
    if (!othersUsingPage && row.page_access_token) {
      try {
        await graph.graphDelete(`${row.page_id}/subscribed_apps`, {
          token: decryptToken(row.page_access_token),
        });
      } catch (error) {
        warn("unsubscribe page", error);
      }
    }
    row.status = "disconnected";
    row.page_access_token = "";
    row.disconnected_at = new Date();
    row.integration_id = null;
    row.webhook_subscribed = false;
    await row.save();
  }
  return rows.map((row) => presentConnection(row.toObject()));
}

// ---- sync ------------------------------------------------------------------

async function loadConnectionWithToken(companyId, connectionId) {
  const connection = await SocialConnection.findOne({
    _id: connectionId,
    company_id: companyId,
    status: { $in: ["connected", "error"] },
  }).select("+page_access_token");
  if (!connection || !connection.page_access_token) {
    throw httpError(409, "This Facebook Page is not connected. Reconnect it in Social inbox settings.");
  }
  return { connection, token: decryptToken(connection.page_access_token) };
}

function ownIdsOf(connection) {
  return new Set(
    [connection.page_id, connection.instagram_business_account_id].filter(Boolean).map(String),
  );
}

async function fetchProfile(platform, customerId, token) {
  try {
    if (platform === "instagram") {
      const body = await graph.graphGet(customerId, {
        fields: "name,username,profile_pic",
        access_token: token,
      });
      return { name: body.name || body.username || "", avatar: body.profile_pic || "" };
    }
    const body = await graph.graphGet(customerId, {
      fields: "first_name,last_name,profile_pic",
      access_token: token,
    });
    const name = [body.first_name, body.last_name].filter(Boolean).join(" ");
    return { name, avatar: body.profile_pic || "" };
  } catch (error) {
    warn("profile lookup", error);
    return { name: "", avatar: "" };
  }
}

async function syncPlatform(connection, token, platform, { maxConversations, messagesPerConversation }) {
  const ownIds = ownIdsOf(connection);
  const fields = [
    "id",
    "updated_time",
    "participants",
    platform === "messenger" ? "unread_count" : null,
    `messages.limit(${messagesPerConversation}){id,created_time,from,to,message,attachments}`,
  ]
    .filter(Boolean)
    .join(",");
  const conversations = await graph.graphGetAll(
    `${connection.page_id}/conversations`,
    { platform, fields, limit: 25, access_token: token },
    { maxPages: Math.ceil(maxConversations / 25) },
  );

  let conversationCount = 0;
  let messageCount = 0;
  for (const raw of conversations.slice(0, maxConversations)) {
    const customer = customerParticipant(raw, ownIds);
    if (!customer) continue;
    const { conversation } = await upsertConversation({
      companyId: connection.company_id,
      connectionId: connection._id,
      platform,
      customerId: customer.id,
      metaConversationId: raw.id,
      customerName: customer.name,
    });
    conversationCount += 1;
    let current = conversation;
    const messages = (raw.messages?.data || [])
      .map((row) => mapGraphMessage(row, ownIds))
      .filter(Boolean)
      .sort((a, b) => a.sent_at - b.sent_at);
    for (const data of messages) {
      const { message, inserted } = await upsertMessage(current, data);
      if (inserted) messageCount += 1;
      current = await touchConversation(current, message);
    }
    if (platform === "messenger" && Number.isFinite(raw.unread_count)) {
      await SocialConversation.updateOne(
        { _id: current._id, company_id: connection.company_id },
        { $set: { unread_count: Math.max(0, raw.unread_count) } },
      );
    }
  }
  return { conversations: conversationCount, new_messages: messageCount };
}

async function syncConnection(companyId, connectionId, options = {}) {
  const { connection, token } = await loadConnectionWithToken(companyId, connectionId);
  const live = Boolean(options.live);
  const limits = {
    maxConversations: live ? 12 : 50,
    messagesPerConversation: live ? 8 : 25,
    ...options,
  };
  const result = { connection_id: String(connection._id), page_name: connection.page_name };
  const errors = [];
  for (const platform of ["messenger", "instagram"]) {
    if (platform === "instagram" && !connection.instagram_business_account_id) continue;
    try {
      const platformLimits =
        platform === "instagram"
          ? { ...limits, maxConversations: Math.min(limits.maxConversations, 15), messagesPerConversation: Math.min(limits.messagesPerConversation, 8) }
          : limits;
      result[platform] = await syncPlatform(connection, token, platform, platformLimits);
    } catch (error) {
      warn(`sync ${platform}`, error);
      errors.push(`${platform}: ${error.message}`);
      result[platform] = { error: error.message };
      if (Number(error.meta?.code) === 190) connection.status = "error";
    }
  }
  // Post comments. A missing comment permission must not break message sync.
  // Live catch-up skips comments so a missed webhook can be filled quickly.
  if (connection.status !== "error" && !live && !options.skipComments) {
    const commentSync = await comments.syncComments(connection, token);
    result.comments = commentSync.result;
    errors.push(...commentSync.errors);
  }
  connection.last_sync_at = new Date();
  connection.last_error = errors.join(" | ").slice(0, 1000);
  if (!errors.length && connection.status === "error") connection.status = "connected";
  await connection.save();
  try {
    result.bot_replies = await bot().replyPendingInbound(connection);
  } catch (error) {
    warn("bot after sync", error);
  }
  return result;
}

async function syncCompany(companyId, connectionId, options = {}) {
  const filter = { company_id: companyId, status: { $in: ["connected", "error"] } };
  if (connectionId) {
    assertObjectId(connectionId, "connection");
    filter._id = connectionId;
  }
  const rows = await SocialConnection.find(filter).select("_id").lean();
  if (!rows.length) throw httpError(409, "Connect a Facebook Page before syncing.");
  const results = [];
  for (const row of rows) results.push(await syncConnection(companyId, row._id, options));
  return results;
}

const LIVE_WEBHOOK_FRESH_MS = 2 * 60 * 1000;

/**
 * Pulls recent conversations when Meta has not delivered a webhook lately.
 * Used by the background job and by the inbox while a Page is waiting for
 * its first live event. Bot replies still run through syncConnection.
 */
async function liveCatchUp({ companyId, connectionId, limit = 10 } = {}) {
  const staleBefore = new Date(Date.now() - LIVE_WEBHOOK_FRESH_MS);
  const filter = {
    status: "connected",
    $or: [{ last_webhook_at: null }, { last_webhook_at: { $lt: staleBefore } }],
  };
  if (companyId) filter.company_id = companyId;
  if (connectionId) {
    assertObjectId(connectionId, "connection");
    filter._id = connectionId;
  }
  const rows = await SocialConnection.find(filter)
    .sort({ last_sync_at: 1, _id: 1 })
    .limit(Math.min(20, Math.max(1, Number(limit) || 10)))
    .select("_id company_id")
    .lean();
  const results = [];
  for (const row of rows) {
    try {
      results.push(await syncConnection(row.company_id, row._id, { live: true }));
    } catch (error) {
      warn("live catch-up", error);
      results.push({ connection_id: String(row._id), error: error.message });
    }
  }
  return { ran: results.length, results };
}

// ---- webhook ---------------------------------------------------------------

async function applyDelivery(conversation, event) {
  const mids = (event.delivery?.mids || []).map(String);
  if (mids.length) {
    await SocialMessage.updateMany(
      {
        company_id: conversation.company_id,
        meta_message_id: { $in: mids },
        status: { $in: ["sending", "sent"] },
      },
      { $set: { status: "delivered" } },
    );
  }
  const watermark = Number(event.delivery?.watermark);
  if (watermark) {
    await SocialMessage.updateMany(
      {
        company_id: conversation.company_id,
        conversation_id: conversation._id,
        direction: "outbound",
        status: { $in: ["sending", "sent"] },
        sent_at: { $lte: new Date(watermark) },
      },
      { $set: { status: "delivered" } },
    );
  }
}

async function applyRead(conversation, event) {
  let until = Number(event.read?.watermark) ? new Date(Number(event.read.watermark)) : null;
  if (!until && event.read?.mid) {
    const target = await SocialMessage.findOne({
      company_id: conversation.company_id,
      meta_message_id: String(event.read.mid),
    }).lean();
    until = target?.sent_at || new Date(Number(event.timestamp) || Date.now());
  }
  if (!until) return;
  await SocialMessage.updateMany(
    {
      company_id: conversation.company_id,
      conversation_id: conversation._id,
      direction: "outbound",
      status: { $in: ["sending", "sent", "delivered"] },
      sent_at: { $lte: until },
    },
    { $set: { status: "read" } },
  );
}

async function handleEvent(connection, platform, ownId, event) {
  const data = mapWebhookMessage(event, ownId);
  const customerId = data
    ? data.customer_id
    : String(event.sender?.id || "") === String(ownId)
      ? String(event.recipient?.id || "")
      : String(event.sender?.id || "");
  if (!customerId) return;

  if (!data) {
    if (!event.delivery && !event.read) return;
    const conversation = await SocialConversation.findOne({
      company_id: connection.company_id,
      connection_id: connection._id,
      platform,
      customer_id: customerId,
    });
    if (!conversation) return;
    if (event.delivery) await applyDelivery(conversation, event);
    if (event.read) await applyRead(conversation, event);
    return;
  }

  let { conversation, created } = await upsertConversation({
    companyId: connection.company_id,
    connectionId: connection._id,
    platform,
    customerId,
  });
  if (created || !conversation.customer_name) {
    const fresh = await SocialConnection.findById(connection._id).select("+page_access_token");
    const token = fresh?.page_access_token ? decryptToken(fresh.page_access_token) : null;
    if (token) {
      const profile = await fetchProfile(platform, customerId, token);
      if (profile.name || profile.avatar) {
        ({ conversation } = await upsertConversation({
          companyId: connection.company_id,
          connectionId: connection._id,
          platform,
          customerId,
          customerName: profile.name,
          customerAvatar: profile.avatar,
        }));
      }
    }
  }
  const { message, inserted } = await upsertMessage(conversation, data);
  const fresh = await touchConversation(conversation, message, { countUnread: inserted });
  if (inserted && data.direction === "inbound") {
    setImmediate(() => {
      bot()
        .handleInbound({ connection, conversation: fresh || conversation, message })
        .catch((error) => warn("bot inbound", error));
    });
  }
}

/**
 * Ingests a verified webhook body. Page events (Messenger) arrive with
 * object "page"; Instagram Direct events arrive with object "instagram".
 */
async function ingestWebhook(body, isTrusted = async () => true) {
  const object = String(body?.object || "");
  if (object !== "page" && object !== "instagram") return { handled: 0 };
  const platformOf = object === "instagram" ? "instagram" : "messenger";
  let handled = 0;
  for (const entry of body.entry || []) {
    const entryId = String(entry.id || "");
    if (!entryId) continue;
    const connections = await SocialConnection.find(
      object === "instagram"
        ? { instagram_business_account_id: entryId, status: "connected" }
        : { page_id: entryId, status: "connected" },
    ).lean();
    // Only companies whose app secret signed this request may receive it.
    const trusted = [];
    for (const connection of connections) {
      if (await isTrusted(connection.company_id)) trusted.push(connection);
    }
    if (!trusted.length) {
      if (connections.length) {
        await SocialConnection.updateMany(
          { _id: { $in: connections.map((row) => row._id) } },
          { $set: { last_webhook_error: "Meta webhook reached the server, but the app secret did not match." } },
        );
      }
      continue;
    }
    await SocialConnection.updateMany(
      { _id: { $in: trusted.map((row) => row._id) } },
      { $set: { last_webhook_at: new Date(), last_webhook_error: "" } },
    );
    const ownIds = new Set(
      [trusted[0].page_id, trusted[0].instagram_business_account_id].filter(Boolean).map(String),
    );
    ownIds.add(entryId);
    for (const change of entry.changes || []) {
      const data =
        object === "instagram"
          ? mapInstagramCommentChange(change, ownIds)
          : mapFacebookCommentChange(change, ownIds);
      if (!data) continue;
      for (const connection of trusted) {
        try {
          await comments.ingestCommentChange(connection, data);
          handled += 1;
        } catch (error) {
          warn("webhook comment", error);
        }
      }
    }
    for (const event of entry.messaging || []) {
      for (const connection of trusted) {
        try {
          await handleEvent(connection, platformOf, entryId, event);
          handled += 1;
        } catch (error) {
          warn("webhook event", error);
        }
      }
    }
  }
  return { handled };
}

// ---- inbox reads -----------------------------------------------------------

async function connectedIds(companyId) {
  const rows = await SocialConnection.find({
    company_id: companyId,
    status: { $in: ["connected", "error"] },
  })
    .select("_id")
    .lean();
  return rows.map((row) => row._id);
}

async function scopedConnectionIds(companyId, query = {}) {
  const connections = await connectionMap(companyId);
  let ids = [...connections.values()].map((row) => row._id);
  if (query.connection_id) {
    assertObjectId(query.connection_id, "connection");
    ids = ids.filter((id) => String(id) === String(query.connection_id));
  }
  if (query.integration_id) {
    assertObjectId(query.integration_id, "store");
    ids = [...connections.values()]
      .filter((row) => String(row.integration_id || "") === String(query.integration_id))
      .map((row) => row._id);
  }
  return { ids, connections };
}

async function listConversations(companyId, query = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 30));
  const { ids, connections } = await scopedConnectionIds(companyId, query);
  const filter = { company_id: companyId, connection_id: { $in: ids } };
  if (query.platform === "messenger" || query.platform === "instagram") {
    filter.platform = query.platform;
  }
  const search = String(query.search || "").trim();
  if (search) filter.customer_name = { $regex: escapeRegex(search.slice(0, 100)), $options: "i" };

  const [rows, total, unread] = await Promise.all([
    SocialConversation.find(filter)
      .sort({ last_message_at: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    SocialConversation.countDocuments(filter),
    SocialConversation.aggregate([
      { $match: { company_id: filter.company_id, connection_id: filter.connection_id } },
      { $group: { _id: "$platform", unread: { $sum: "$unread_count" } } },
    ]),
  ]);
  const unreadBy = Object.fromEntries(unread.map((row) => [row._id, row.unread]));
  return {
    data: rows.map((row) => presentConversation(attachStore(row, connections))),
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
    unread: {
      all: (unreadBy.messenger || 0) + (unreadBy.instagram || 0),
      messenger: unreadBy.messenger || 0,
      instagram: unreadBy.instagram || 0,
    },
  };
}

async function loadConversation(companyId, conversationId) {
  assertObjectId(conversationId, "conversation");
  const conversation = await SocialConversation.findOne({
    _id: conversationId,
    company_id: companyId,
  });
  if (!conversation) throw httpError(404, "Conversation not found.");
  return conversation;
}

async function listMessages(companyId, conversationId, query = {}) {
  const conversation = await loadConversation(companyId, conversationId);
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(query.limit, 10) || 50));
  const filter = { company_id: companyId, conversation_id: conversation._id };
  const [rows, total] = await Promise.all([
    SocialMessage.find(filter)
      .sort({ sent_at: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    SocialMessage.countDocuments(filter),
  ]);
  const connections = await connectionMap(companyId);
  return {
    conversation: presentConversation(attachStore(conversation.toObject(), connections)),
    data: rows.reverse().map(presentMessage),
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
  };
}

async function markRead(companyId, conversationId) {
  const conversation = await loadConversation(companyId, conversationId);
  conversation.unread_count = 0;
  await conversation.save();
  return presentConversation(conversation.toObject());
}

// ---- reply -----------------------------------------------------------------

function buildMessagePayload({ text, imageUrl }) {
  if (imageUrl) {
    return { attachment: { type: "image", payload: { url: imageUrl, is_reusable: false } } };
  }
  return { text };
}

async function sendOne({ connection, token, conversation, text, imageUrl, file, replyToMid, userId, bot: fromBot }) {
  const pending = await SocialMessage.create({
    company_id: conversation.company_id,
    conversation_id: conversation._id,
    platform: conversation.platform,
    direction: "outbound",
    text: text || "",
    attachments: imageUrl
      ? [{ type: "image", url: imageUrl }]
      : file
        ? [{ type: "image", name: file.name, mime_type: file.mimetype }]
        : [],
    sender_id:
      conversation.platform === "instagram"
        ? connection.instagram_business_account_id
        : connection.page_id,
    recipient_id: conversation.customer_id,
    sent_at: new Date(),
    status: "sending",
    reply_to_mid: replyToMid || "",
    sent_by: userId,
    sent_by_bot: Boolean(fromBot),
  });

  let result;
  try {
    const recipient = JSON.stringify({ id: conversation.customer_id });
    if (file) {
      const form = new FormData();
      form.append("recipient", recipient);
      form.append("messaging_type", "RESPONSE");
      form.append(
        "message",
        JSON.stringify({ attachment: { type: "image", payload: { is_reusable: false } } }),
      );
      form.append(
        "filedata",
        new Blob([file.data], { type: file.mimetype || "image/jpeg" }),
        file.name || "image.jpg",
      );
      result = await graph.graphPost(`${connection.page_id}/messages`, { token, form });
    } else {
      const json = {
        recipient: { id: conversation.customer_id },
        messaging_type: "RESPONSE",
        message: buildMessagePayload({ text, imageUrl }),
      };
      if (replyToMid) json.reply_to = { mid: replyToMid };
      result = await graph.graphPost(`${connection.page_id}/messages`, { token, json });
    }
  } catch (error) {
    pending.status = "failed";
    pending.error_message = String(error.message || "Send failed").slice(0, 500);
    await pending.save();
    error.failedMessage = presentMessage(pending.toObject());
    throw error;
  }

  const mid = String(result?.message_id || "");
  let saved = pending;
  if (mid) {
    pending.meta_message_id = mid;
    pending.status = "sent";
    try {
      await pending.save();
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      // The echo webhook stored this message first: keep that row.
      await SocialMessage.deleteOne({ _id: pending._id });
      saved = await SocialMessage.findOne({
        company_id: conversation.company_id,
        meta_message_id: mid,
      });
    }
  } else {
    pending.status = "sent";
    await pending.save();
  }
  await touchConversation(conversation, saved);
  return presentMessage(saved.toObject());
}

/**
 * Sends a reply with the company's own Page token. A conversation id from
 * another company is not found.
 */
async function reply(companyId, conversationId, { text, imageUrl, file, replyToMid, userId, bot: fromBot }) {
  const conversation = await loadConversation(companyId, conversationId);
  const cleanText = String(text || "").trim();
  const cleanUrl = String(imageUrl || "").trim();
  if (!cleanText && !cleanUrl && !file) throw httpError(400, "Type a message or attach an image.");
  if (cleanText.length > 2000) throw httpError(400, "Messages can be at most 2000 characters.");
  if (cleanUrl && !/^https:\/\//i.test(cleanUrl)) {
    throw httpError(400, "Image links must start with https://.");
  }
  if (file) {
    if (!String(file.mimetype || "").startsWith("image/")) {
      throw httpError(400, "Only image attachments are supported.");
    }
    if (conversation.platform === "instagram") {
      throw httpError(400, "Instagram image replies need a public https image link instead of a file upload.");
    }
  }
  if (!replyWindow(conversation.last_inbound_at).can_reply) {
    throw httpError(
      422,
      "Meta only allows replies within 24 hours of the customer's last message. Wait for the customer to message again.",
      "reply_window_closed",
    );
  }

  const { connection, token } = await loadConnectionWithToken(companyId, conversation.connection_id);
  const messages = [];
  if (file || cleanUrl) {
    messages.push(
      await sendOne({
        connection,
        token,
        conversation,
        imageUrl: cleanUrl,
        file,
        replyToMid,
        userId,
        bot: fromBot,
      }),
    );
  }
  if (cleanText) {
    messages.push(
      await sendOne({
        connection,
        token,
        conversation,
        text: cleanText,
        replyToMid: messages.length ? "" : replyToMid,
        userId,
        bot: fromBot,
      }),
    );
  }
  if (!fromBot) {
    await bot()
      .pauseAfterStaffReply(companyId, conversation._id)
      .catch((error) => warn("bot pause", error));
    await SocialConversation.updateOne(
      { _id: conversation._id, company_id: companyId },
      { $set: { bot_draft: "" } },
    );
  }
  return messages;
}

async function catchUp({ limit = 5 } = {}) {
  const rows = await SocialConnection.find({ status: "connected" })
    .sort({ last_sync_at: 1, _id: 1 })
    .limit(Math.min(20, Math.max(1, Number(limit) || 5)))
    .select("_id company_id")
    .lean();
  const results = [];
  for (const row of rows) {
    try {
      results.push(
        await syncConnection(row.company_id, row._id, {
          maxConversations: 15,
          messagesPerConversation: 10,
        }),
      );
    } catch (error) {
      warn("catch-up", error);
      results.push({ connection_id: String(row._id), error: error.message });
    }
  }
  return { ran: results.length, results };
}

module.exports = {
  httpError,
  cleanReturnTo,
  getStatus,
  listIntegrations,
  mapConnection,
  resubscribe,
  buildConnectUrl,
  completeCallback,
  getPendingPages,
  connectPendingPage,
  savePageConnection,
  loadConnectionWithToken,
  disconnect,
  syncConnection,
  syncCompany,
  catchUp,
  liveCatchUp,
  ingestWebhook,
  listConversations,
  listMessages,
  markRead,
  reply,
  connectionMap,
  attachStore,
  scopedConnectionIds,
};
