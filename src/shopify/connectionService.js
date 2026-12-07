/**
 * Shopify store connections for one OrdersHub company.
 * Access tokens stay encrypted and are omitted from API output.
 * @module src/shopify/connectionService
 */

const crypto = require("crypto");
const Integration = require("../../models/integration");
const { coalesceObjectId } = require("../../utils/modelHelper");
const {
  DEFAULT_SYNC_SETTINGS,
  INVENTORY_DIRECTIONS,
  installedScopes,
} = require("./constants");
const { normalizeShopDomain } = require("./shopDomain");
const { encryptToken, decryptToken } = require("./tokenCrypto");
const {
  exchangeAuthorizationCode,
  expiryFrom,
} = require("./oauthToken");
const {
  clientForConnection,
  clientForToken,
} = require("./client");
const {
  ShopifyConnection,
  ShopifyOauthState,
} = require("./models");
const { presentRecord } = require("./present");
const { assertSameCompany } = require("./tenancy");

const OAUTH_SECRET_PLACEHOLDER = "oauth-managed";

function pluginBaseUrl() {
  return String(process.env.ORDEXA_APP_URL || "http://localhost:51879")
    .trim()
    .replace(/\/$/, "");
}

function pluginSharedSecret() {
  const secret = String(
    process.env.ORDEXA_SHARED_SECRET || process.env.POS_SHARED_SECRET || "",
  ).trim();
  if (!secret) {
    throw httpError(
      "Set ORDEXA_SHARED_SECRET to the same value as the Shopify plugin POS_SHARED_SECRET.",
      500,
    );
  }
  return secret;
}

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sanitizeSettings(input = {}, current = {}) {
  const next = {
    ...DEFAULT_SYNC_SETTINGS,
    ...(current || {}),
  };
  if (typeof input.product_sync_enabled === "boolean") {
    next.product_sync_enabled = input.product_sync_enabled;
  }
  if (INVENTORY_DIRECTIONS.includes(input.inventory_sync_direction)) {
    next.inventory_sync_direction = input.inventory_sync_direction;
  }
  if (typeof input.order_import_enabled === "boolean") {
    next.order_import_enabled = input.order_import_enabled;
  }
  if (typeof input.fulfillment_sync_enabled === "boolean") {
    next.fulfillment_sync_enabled = input.fulfillment_sync_enabled;
  }
  if (input.auto_sync_interval_minutes != null) {
    const minutes = Number(input.auto_sync_interval_minutes);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) {
      throw httpError(
        "Automatic synchronization interval must be between 0 and 1440 minutes.",
        400,
      );
    }
    next.auto_sync_interval_minutes = Math.round(minutes);
  }
  return next;
}

async function listConnections(companyId) {
  const rows = await ShopifyConnection.find({ company_id: companyId })
    .sort({ updated_at: -1 })
    .lean();
  return rows.map(presentRecord);
}

async function getConnection(companyId, id) {
  const connection = await ShopifyConnection.findOne({
    _id: id,
    company_id: companyId,
  }).select("+access_token_enc +refresh_token_enc");
  if (!connection) throw httpError("Shopify store was not found.", 404);
  assertSameCompany(connection, companyId);
  return connection;
}

async function beginConnect({ companyId, userId, shopInput }) {
  const shop = normalizeShopDomain(shopInput);
  if (!shop) {
    throw httpError(
      "Enter a Shopify store URL, for example mystore.myshopify.com.",
      400,
    );
  }
  const taken = await ShopifyConnection.findOne({
    shop_domain: shop,
    status: "connected",
    company_id: { $ne: companyId },
  })
    .select("_id")
    .lean();
  if (taken) {
    throw httpError(
      "This Shopify store is already connected to another OrdersHub company.",
      409,
    );
  }

  const state = crypto.randomBytes(24).toString("hex");
  await ShopifyOauthState.create({
    company_id: companyId,
    shop_domain: shop,
    shopify_id: state,
    state,
    user_id: coalesceObjectId(userId) || undefined,
    expires_at: new Date(Date.now() + 15 * 60 * 1000),
  });

  const install = new URL("/auth", `${pluginBaseUrl()}/`);
  install.searchParams.set("shop", shop);
  return {
    shop,
    authorizeUrl: install.toString(),
  };
}

async function upsertIntegration({
  companyId,
  userId,
  shop,
  shopName,
  tokenData,
}) {
  const token_expiry = expiryFrom(tokenData);
  const set = {
    store_type: "shopify",
    name: shopName || shop,
    url: shop,
    key: process.env.SHOPIFY_API_KEY || "22be2c64e086e194501a7167ac2dbc04",
    secret: OAUTH_SECRET_PLACEHOLDER,
    token: encryptToken(tokenData.access_token),
    refresh_token: tokenData.refresh_token
      ? encryptToken(tokenData.refresh_token)
      : "",
    token_expiry,
    auth_mode: "oauth",
    description: "Shopify OAuth connection",
    status: "active",
    deletedAt: null,
    updated_by: coalesceObjectId(userId) || undefined,
  };
  const existing = await Integration.findOne({
    company_id: companyId,
    store_type: "shopify",
    url: shop,
  });
  if (existing) {
    await Integration.updateOne({ _id: existing._id }, { $set: set });
    return existing._id;
  }
  const created = await Integration.create({
    ...set,
    company_id: companyId,
    created_by: coalesceObjectId(userId) || undefined,
  });
  return created._id;
}

async function saveOauthConnection({
  companyId,
  userId,
  domain,
  tokenData,
}) {
  const taken = await ShopifyConnection.findOne({
    shop_domain: domain,
    status: "connected",
    company_id: { $ne: companyId },
  })
    .select("_id")
    .lean();
  if (taken) {
    throw httpError(
      "This Shopify store is already connected to another OrdersHub company.",
      409,
    );
  }

  const client = await clientForToken(domain, tokenData.access_token);
  let shopName = domain;
  let shopifyId = domain;
  try {
    const data = await client.query(`query ShopIdentity {
      shop { id name myshopifyDomain }
    }`);
    shopName = data?.shop?.name || domain;
    shopifyId = String(data?.shop?.id || domain);
  } catch (error) {
    console.warn("[shopify] shop identity lookup failed:", error?.message || error);
  }

  const integrationId = await upsertIntegration({
    companyId,
    userId,
    shop: domain,
    shopName,
    tokenData,
  });

  const scopes = String(tokenData.scope || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  try {
    return await ShopifyConnection.findOneAndUpdate(
      { company_id: companyId, shop_domain: domain },
      {
        $set: {
          shopify_id: shopifyId,
          shop_name: shopName,
          integration_id: integrationId,
          status: "connected",
          granted_scopes: scopes.length ? scopes : installedScopes(),
          access_token_enc: encryptToken(tokenData.access_token),
          refresh_token_enc: tokenData.refresh_token
            ? encryptToken(tokenData.refresh_token)
            : "",
          token_expires_at: expiryFrom(tokenData),
          installed_by: userId || undefined,
          installed_at: new Date(),
          uninstalled_at: null,
          last_error: "",
        },
        $setOnInsert: {
          company_id: companyId,
          shop_domain: domain,
          sync_settings: { ...DEFAULT_SYNC_SETTINGS },
        },
      },
      { upsert: true, new: true },
    );
  } catch (error) {
    if (error?.code === 11000) {
      throw httpError(
        "This Shopify store is already connected to another OrdersHub company.",
        409,
      );
    }
    throw error;
  }
}

async function completeOrdexaHandoff({ companyId, userId, shop, code }) {
  const domain = normalizeShopDomain(shop);
  if (!domain) throw httpError("Shopify returned an invalid shop domain.", 400);
  if (!code || String(code).length < 20) {
    throw httpError("The Shopify plugin handoff code is missing.", 400);
  }

  const pending = await ShopifyOauthState.findOneAndDelete({
    company_id: companyId,
    shop_domain: domain,
    expires_at: { $gt: new Date() },
  });
  if (!pending) {
    throw httpError("Shopify authorization expired. Start the connection again.", 400);
  }

  const response = await fetch(`${pluginBaseUrl()}/shopify/token-exchange`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-pos-shared-secret": pluginSharedSecret(),
    },
    body: JSON.stringify({ shop: domain, code: String(code) }),
  });
  const tokenData = await response.json().catch(() => ({}));
  if (!response.ok || !tokenData.access_token) {
    throw httpError(
      tokenData.error || "The Shopify plugin did not return an access token.",
      response.status === 401 ? 401 : 502,
    );
  }

  return saveOauthConnection({
    companyId,
    userId: pending.user_id || userId,
    domain,
    tokenData,
  });
}

async function completeCallback({ shop, code, state }) {
  const domain = normalizeShopDomain(shop);
  if (!domain) throw httpError("Shopify returned an invalid shop domain.", 400);

  const pending = await ShopifyOauthState.findOneAndDelete({
    state: String(state || ""),
    shop_domain: domain,
    expires_at: { $gt: new Date() },
  });
  if (!pending) {
    throw httpError("Shopify authorization expired. Start the connection again.", 400);
  }

  const tokenData = await exchangeAuthorizationCode(domain, code);
  return saveOauthConnection({
    companyId: pending.company_id,
    userId: pending.user_id,
    domain,
    tokenData,
  });
}

async function disconnect(companyId, id) {
  const connection = await getConnection(companyId, id);
  const token = decryptToken(connection.access_token_enc);
  if (token && connection.status === "connected") {
    try {
      await fetch(
        `https://${connection.shop_domain}/admin/api_permissions/current.json`,
        {
          method: "DELETE",
          headers: { "X-Shopify-Access-Token": token },
        },
      );
    } catch (error) {
      console.warn("[shopify] token revoke failed:", error?.message || error);
    }
  }
  connection.status = "disconnected";
  connection.access_token_enc = "";
  connection.refresh_token_enc = "";
  connection.token_expires_at = null;
  connection.uninstalled_at = new Date();
  await connection.save();
  if (connection.integration_id) {
    await Integration.updateOne(
      { _id: connection.integration_id, company_id: companyId },
      {
        $set: {
          status: "inactive",
          token: "",
          refresh_token: "",
          token_expiry: null,
        },
      },
    );
  }
  return presentRecord(connection);
}

async function markUninstalled(shopDomain) {
  const shop = normalizeShopDomain(shopDomain);
  if (!shop) return null;
  const connection = await ShopifyConnection.findOne({
    shop_domain: shop,
    status: "connected",
  }).select("+access_token_enc +refresh_token_enc");
  if (!connection) return null;
  connection.status = "uninstalled";
  connection.access_token_enc = "";
  connection.refresh_token_enc = "";
  connection.uninstalled_at = new Date();
  connection.last_error = "App uninstalled in Shopify.";
  await connection.save();
  if (connection.integration_id) {
    await Integration.updateOne(
      { _id: connection.integration_id, company_id: connection.company_id },
      { $set: { status: "inactive", token: "", refresh_token: "" } },
    );
  }
  return connection;
}

async function updateSettings(companyId, id, input) {
  const connection = await getConnection(companyId, id);
  connection.sync_settings = sanitizeSettings(
    input,
    connection.sync_settings?.toObject?.() || connection.sync_settings,
  );
  await connection.save();
  return presentRecord(connection);
}

async function loadActiveConnection(companyId, id) {
  const connection = await getConnection(companyId, id);
  if (connection.status !== "connected") {
    throw httpError("Reconnect this Shopify store before synchronizing.", 409);
  }
  return connection;
}

async function adminClient(connection) {
  assertSameCompany(connection, connection.company_id);
  return clientForConnection(connection);
}

module.exports = {
  sanitizeSettings,
  listConnections,
  getConnection,
  beginConnect,
  completeCallback,
  completeOrdexaHandoff,
  disconnect,
  markUninstalled,
  updateSettings,
  loadActiveConnection,
  adminClient,
  presentRecord,
};
