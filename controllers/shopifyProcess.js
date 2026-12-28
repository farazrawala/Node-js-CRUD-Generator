const mongoose = require("mongoose");
const {
  extractShopifyImageUrls,
  syncFetchProductImages,
} = require("../utils/fetchProductImages");
const {
  extractShopifyBarcode,
  resolveFetchProductBarcode,
} = require("../utils/fetchProductBarcode");
const Category = require("../models/category");
const Brand = require("../models/brands");
const Company = require("../models/company");
const Product = require("../models/product");
const Order = require("../models/order");
const OrderItem = require("../models/order_item");
const { recordOrderStatusUpdate } = require("../utils/orderStatusHistory");
const SyncCategory = require("../models/sync_category");
const SyncProduct = require("../models/sync_product");
const WarehouseInventory = require("../models/warehouse_inventory");
const { generateTransactionNumber } = require("../utils/transactionNumber");
const { invalidateModuleListCaches } = require("../utils/redisCache");
require("@shopify/shopify-api/adapters/node");
const { shopifyApi, ApiVersion } = require("@shopify/shopify-api");
const {
  categorySlugFromName,
  resolveCompanyId,
  resolveIntegrationId,
  upsertSyncCategoryMapping,
  upsertSyncBrandMapping,
  resolveBatchPagination,
  resolveLatestOrderBatchLimit,
  findExistingCategoryByName,
  findExistingCategory,
  findExistingBrand,
  findExistingProduct,
  findExistingProductBySku,
  findExistingProductByName,
  findPosProductBySyncReference,
  upsertSyncProductMapping,
  finishFetchCategoryBatch,
  finishFetchBrandBatch,
  finishFetchProductBatch,
  finishFetchOrderBatch,
  finishFetchLatestOrderBatch,
  failFetchCategoryBatch,
  failFetchBrandBatch,
  failFetchProductBatch,
  failFetchOrderBatch,
  markProcessOutcome,
  coalesceObjectId,
  orderExternalRef,
  findExistingOrderByExternalRef,
  findExistingImportedOrder,
  createImportedPosOrderOrGetExisting,
  extractShopifyFulfillmentTracking,
  buildPosTrackingFieldsFromShopify,
  resolveCompanyCourierId,
  upsertImportedCourierShipmentFromTracking,
  resolveIntegrationOrderId,
  resolvePosProductForRemoteLine,
  buildPosOrderLineItemsFromRemote,
  backfillPosOrderLinesIfEmpty,
  resolveFetchOrderImportStatus,
  mapShopifyOrderStatus,
  resolveOrderWebsiteStatus,
  createFetchOrderStats,
  createPullOrderStats,
  recordOrderSkip,
  formatFetchOrderBatchRemarks,
  formatFetchLatestOrderRemarks,
  formatPullOrderBatchRemarks,
  logFetchOrderImported,
  logFetchOrderBatchFailed,
  fallbackRemoteOrderLinesSubtotal,
  findOrCreatePosCustomerFromBilling,
  shopifyOrderContact,
  mapRemoteOrderAddressFields,
  isIncompleteOrderAddress,
  applyIncompleteAddressTagIfNeeded,
  remoteOrderCustomerNote,
  resolveSyncStockTotals,
  syncStockQuantity,
  formatSyncStockFieldRemark,
  applyFetchOrderOutboundInventory,
  updatePosOrderFromRemote,
  resolveShopifyPosPaymentAccountId,
  resolveRemoteOrderIdFromPosOrder,
  finishPullOrderBatch,
  failPullOrderBatch,
  resolvePosOrderTrackingForPush,
  mapPosOrderStatusToShopifyFulfillmentAction,
  mapTrackingStatusToShopifyFulfillmentEvent,
} = require("../utils/processHelpers");
const {
  resolvePosProductSku,
  resolveSyncProductPrice,
  buildShopifyProductSyncPayload,
  buildShopifyImageResources,
  buildShopifyVariantSyncPayload,
  buildShopifyVariableOptionPlan,
  formatShopifyVariantOptionValue,
  hasSyncPayloadFields,
  isIntegrationSyncEnabled,
  formatProductSyncFieldRemarks,
} = require("../utils/integrationProductSync");
const {
  isShopifyAuthError,
  formatShopifyErrorPayload,
  formatShopifyFulfillmentScopeError,
  resolveShopifyClientCredentials,
  refreshShopifyAccessToken,
} = require("../utils/shopifyTokenRefresh");
const {
  pairPosLinesToRemoteLines,
} = require("../utils/shopifyOrderLineRematch");

function toPlainIntegration(integration) {
  if (!integration) return null;
  if (typeof integration.toObject === "function") {
    return integration.toObject();
  }
  return { ...integration };
}

function buildShopifyClient(integration, { requireToken = true } = {}) {
  const rawUrl =
    typeof integration.url === "string" ? integration.url.trim() : "";
  let shopDomain = rawUrl.replace(/^https?:\/\//i, "").replace(/\/$/, "");

  if (!shopDomain) {
    return { error: "Shopify store URL is missing from the integration." };
  }

  if (!/\.myshopify\.com$/i.test(shopDomain)) {
    if (/^[a-z0-9][a-z0-9-]*$/i.test(shopDomain)) {
      shopDomain = `${shopDomain}.myshopify.com`;
    } else {
      return {
        error:
          "Invalid Shopify store URL. Provide the myshopify.com domain or the shop name.",
      };
    }
  }

  const resolved = resolveShopifyClientCredentials(integration);
  const apiKey = resolved.clientId;
  // Rest custom-app calls only need the access token; keep a placeholder if
  // secret was misfiled as the Admin API token so the SDK can still init.
  const apiSecret = resolved.clientSecret || "unused-when-using-admin-token";
  const accessToken = resolved.accessToken;

  if (!apiKey) {
    return {
      error:
        "Incomplete Shopify credentials. Please verify key (Client ID / API key).",
    };
  }

  if (requireToken && !accessToken) {
    return {
      error:
        "Incomplete Shopify credentials. Set Admin API access token in integration.token (or put Client Secret in secret so it can be refreshed).",
    };
  }

  const shopify = shopifyApi({
    apiKey,
    apiSecretKey: apiSecret,
    adminApiAccessToken: accessToken || "pending-refresh",
    scopes: [
      "read_products",
      "write_products",
      "read_inventory",
      "write_inventory",
      "read_locations",
      "read_orders",
      "write_orders",
      "read_merchant_managed_fulfillment_orders",
      "write_merchant_managed_fulfillment_orders",
    ],
    hostName: shopDomain,
    apiVersion: ApiVersion.October24,
    isCustomStoreApp: true,
  });

  const session = shopify.session.customAppSession(shopDomain);
  session.accessToken = accessToken;

  return {
    client: accessToken ? new shopify.clients.Rest({ session }) : null,
    graphql: accessToken ? new shopify.clients.Graphql({ session }) : null,
    shopDomain,
    accessToken: accessToken || null,
  };
}

async function obtainAndPersistShopifyToken(integration, process) {
  const integrationId =
    resolveIntegrationId(process) ||
    integration?._id ||
    integration?.id ||
    null;
  const refreshed = await refreshShopifyAccessToken(integration, integrationId);
  const next = refreshed.integration || {
    ...toPlainIntegration(integration),
    token: refreshed.access_token,
  };

  if (process?.integration_id && typeof process.integration_id === "object") {
    process.integration_id.token = refreshed.access_token;
    if (next.key) process.integration_id.key = next.key;
    if (Object.prototype.hasOwnProperty.call(next, "secret")) {
      process.integration_id.secret = next.secret;
    }
  }

  console.warn(
    refreshed.repaired_from_secret ?
      `Shopify access token recovered from integration.secret and saved on integration ${integrationId}.`
    : `Shopify access token refreshed and saved on integration ${integrationId}.`,
  );

  return next;
}

/**
 * Run a Shopify Admin API call; on missing/expired token refresh in DB and retry once.
 */
async function runWithShopifyClient(integration, process, handler) {
  let activeIntegration = toPlainIntegration(integration);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const resolved = resolveShopifyClientCredentials(activeIntegration);
    activeIntegration = {
      ...activeIntegration,
      token: resolved.accessToken || activeIntegration.token,
      // Prefer real client secret when available for refresh; keep original otherwise.
      secret: resolved.clientSecret || activeIntegration.secret,
      key: resolved.clientId || activeIntegration.key,
    };

    if (!resolved.accessToken && resolved.canRefreshWithClientCredentials) {
      try {
        activeIntegration = await obtainAndPersistShopifyToken(
          activeIntegration,
          process,
        );
      } catch (refreshError) {
        throw new Error(
          `Shopify token missing and refresh failed: ${refreshError.message || refreshError}`,
        );
      }
    } else if (!resolved.accessToken && resolved.secretHeldAccessToken) {
      // Should be covered by resolve, but keep a safe path.
      activeIntegration = await obtainAndPersistShopifyToken(
        activeIntegration,
        process,
      );
    }

    const { client, graphql, error } = buildShopifyClient(activeIntegration);
    if (error || !client) {
      throw new Error(error || "Failed to build Shopify client.");
    }

    try {
      return await handler(client, activeIntegration, graphql);
    } catch (apiError) {
      if (attempt === 0 && isShopifyAuthError(apiError)) {
        try {
          activeIntegration = await obtainAndPersistShopifyToken(
            activeIntegration,
            process,
          );
          console.warn(
            "Shopify auth failed; obtained/repaired access token and retrying request.",
          );
          continue;
        } catch (refreshError) {
          console.error(
            "Shopify token refresh failed:",
            refreshError.message || refreshError,
          );
          throw new Error(
            `Shopify auth failed and token refresh failed: ${refreshError.message || refreshError}`,
          );
        }
      }
      throw apiError;
    }
  }

  throw new Error("Shopify request failed after token refresh retry.");
}

/**
 * Extract a human-readable detail string from a Shopify client error.
 * Handles HttpResponseError (status + body), JSON-parse failures on empty
 * bodies ("...end of input at position 0"), and plain Error messages.
 */
function describeShopifyError(error) {
  const status =
    error?.response?.code ?? error?.response?.statusCode ?? error?.code ?? null;

  const body = error?.response?.body ?? error?.response?.data ?? null;

  let bodyText = "";
  if (body != null) {
    if (typeof body === "string") {
      bodyText = body;
    } else {
      try {
        bodyText = JSON.stringify(body);
      } catch {
        bodyText = String(body);
      }
    }
  }

  const message = error?.message || "";
  const parts = [];
  if (status != null) parts.push(`status=${status}`);
  if (bodyText) parts.push(`body=${bodyText}`);
  if (message) parts.push(`message=${message}`);

  return parts.join(" | ") || String(error);
}

/**
 * Replace Shopify product images with the POS featured + gallery files.
 * Shopify PUT product.images appends and leaves the old featured image in
 * place — delete then upload (local file as attachment when present).
 */
async function replaceShopifyProductImages(
  client,
  shopifyProductId,
  product,
  integration,
) {
  if (!client || !shopifyProductId) return;
  if (!isIntegrationSyncEnabled(integration, "sync_product_image")) return;

  const images = buildShopifyImageResources(product);
  if (!images.length) return;

  let existing = [];
  try {
    const resp = await client.get({
      path: `products/${shopifyProductId}`,
    });
    existing =
      Array.isArray(resp?.body?.product?.images) ?
        resp.body.product.images
      : [];
  } catch (err) {
    if (isShopifyAuthError(err)) throw err;
    console.warn(
      `Failed to list Shopify images for product ${shopifyProductId}:`,
      describeShopifyError(err),
    );
  }

  for (const image of existing) {
    if (!image?.id) continue;
    try {
      await client.delete({
        path: `products/${shopifyProductId}/images/${image.id}`,
      });
    } catch (err) {
      if (isShopifyAuthError(err)) throw err;
      console.warn(
        `Failed to delete Shopify image ${image.id}:`,
        describeShopifyError(err),
      );
    }
  }

  for (const image of images) {
    await client.post({
      path: `products/${shopifyProductId}/images`,
      data: { image },
      type: "application/json",
    });
  }
}

function validateShopifyIntegration(integration, res) {
  if (!integration || integration.store_type !== "shopify") {
    res.status(400).json({
      success: false,
      message: "Shopify integration details are missing or invalid.",
    });
    return false;
  }
  if (
    integration.deletedAt ||
    String(integration.status || "").toLowerCase() !== "active"
  ) {
    res.status(400).json({
      success: false,
      skipped: true,
      code: "INTEGRATION_INACTIVE",
      message: "Shopify integration is inactive. Sync skipped.",
    });
    return false;
  }
  return true;
}

function mapShopifyProductType(productType) {
  return String(productType || "").toLowerCase() === "variable" ?
      "Variable"
    : "Single";
}

function isShopifyVariableProduct(remoteProduct) {
  const variants =
    Array.isArray(remoteProduct?.variants) ? remoteProduct.variants : [];
  if (variants.length > 1) {
    return true;
  }
  const options =
    Array.isArray(remoteProduct?.options) ? remoteProduct.options : [];
  return options.some((opt) => {
    const values = Array.isArray(opt?.values) ? opt.values : [];
    return values.filter(Boolean).length > 1;
  });
}

function formatShopifyVariantLabel(variant) {
  const parts = [variant?.option1, variant?.option2, variant?.option3]
    .map((value) => String(value || "").trim())
    .filter((value) => value && value.toLowerCase() !== "default title");
  return parts.join(" / ");
}

function buildShopifyVariationProductName(parentName, variant) {
  const label = formatShopifyVariantLabel(variant);
  if (!label) {
    return parentName;
  }
  return `${parentName} [${label}]`;
}

function buildShopifyVariationSku(parentSku, shopifyProductId, variantId) {
  const base =
    String(parentSku || "").trim() ||
    (shopifyProductId ? `shopify-${shopifyProductId}` : "shopify-var");
  return `${base}-var-${variantId}`;
}

async function recordShopifyProductSyncMapping(
  process,
  companyId,
  posProductId,
  websiteProductId,
  stats,
) {
  try {
    const row = await upsertSyncProductMapping({
      productId: posProductId,
      integrationId: resolveIntegrationId(process),
      companyId,
      referenceId: websiteProductId,
      createdBy: process.created_by?._id || process.created_by,
    });
    if (row && stats) {
      stats.sync_product_mapped = (stats.sync_product_mapped || 0) + 1;
    }
    return row;
  } catch (error) {
    console.warn(
      `sync_product mapping failed for Shopify product ${websiteProductId}:`,
      error?.message || error,
    );
    return null;
  }
}

async function findPosProductForShopifyImport({
  process,
  companyId,
  shopifyReferenceId,
  sku,
  name,
}) {
  const integrationId = resolveIntegrationId(process);
  if (shopifyReferenceId && integrationId) {
    const bySync = await findPosProductBySyncReference(
      integrationId,
      companyId,
      shopifyReferenceId,
    );
    if (bySync) {
      return bySync;
    }
  }

  // A known Shopify product/variant id is the identity. SKU can be shared by
  // different colors, so it must not reuse another product's POS row.
  if (sku && !shopifyReferenceId) {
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

async function resolveUniqueShopifyImportSku(
  sku,
  companyId,
  shopifyReferenceId,
  existingProductId = null,
) {
  const trimmed = String(sku || "").trim();
  if (!trimmed) {
    return trimmed;
  }
  const owner = await findExistingProductBySku(trimmed, companyId);
  if (!owner?._id) {
    return trimmed;
  }
  if (
    existingProductId &&
    String(owner._id) === String(existingProductId)
  ) {
    return trimmed;
  }

  const ref = String(shopifyReferenceId || "").trim();
  const composite = ref.match(/^(\d+):(\d+)$/);
  const generated = composite
    ? `shopify-${composite[1]}-var-${composite[2]}`
    : /^\d+$/.test(ref)
      ? `shopify-${ref}`
      : `${trimmed}-${String(owner._id)}`;
  const generatedOwner = await findExistingProductBySku(generated, companyId);
  if (
    !generatedOwner?._id ||
    (existingProductId && String(generatedOwner._id) === String(existingProductId))
  ) {
    return generated;
  }
  return `${generated}-${String(owner._id)}`;
}

async function syncShopifyVariantWarehouseStock({
  warehouseId,
  companyId,
  process,
  posId,
  variant,
  client,
  stats,
}) {
  if (!warehouseId || !variant || !posId) {
    return;
  }
  const stockQty = await resolveShopifyVariantStockQuantity(variant, client);
  const stockResult = await syncShopifyProductWarehouseStock({
    productId: posId,
    companyId,
    warehouseId,
    targetQty: stockQty,
    userId: coalesceObjectId(process.created_by?._id || process.created_by),
  });
  if (stockResult.synced) {
    stats.stock_synced = (stats.stock_synced || 0) + 1;
    if (!stockResult.unchanged) {
      stats.stock_updated = (stats.stock_updated || 0) + 1;
    }
  }
}

function mapShopifyVariantPrice(variant) {
  if (variant?.price == null || variant.price === "") {
    return 0;
  }
  const price = Number(variant.price);
  return Number.isFinite(price) && price >= 0 ? price : 0;
}

function roundImportQty(value) {
  return Math.round(Number(value) * 100) / 100;
}

function mapShopifyVariantInventoryQuantity(variant) {
  if (!variant) {
    return 0;
  }
  const raw = variant.inventory_quantity;
  if (raw == null || raw === "") {
    return 0;
  }
  const qty = Number(raw);
  return Number.isFinite(qty) ? Math.max(0, roundImportQty(qty)) : 0;
}

/** When Shopify token lacks read_inventory, skip inventory_levels for the rest of the process. */
let shopifyInventoryLevelsUnavailable = false;

function isShopifyInventoryScopeError(error) {
  const body = error?.response?.body;
  const text = JSON.stringify(
    body || error?.message || error || "",
  ).toLowerCase();
  return text.includes("read_inventory") || text.includes("inventory scope");
}

/** Prefer summed `inventory_levels.available`; fall back to variant `inventory_quantity`. */
async function resolveShopifyVariantStockQuantity(variant, client) {
  if (!variant) {
    return 0;
  }
  if (
    variant.inventory_management != null &&
    variant.inventory_management !== "shopify"
  ) {
    return 0;
  }

  const itemId = variant.inventory_item_id;
  if (client && itemId && !shopifyInventoryLevelsUnavailable) {
    try {
      const response = await client.get({
        path: "inventory_levels",
        query: { inventory_item_ids: String(itemId), limit: 250 },
      });
      const levels =
        Array.isArray(response?.body?.inventory_levels) ?
          response.body.inventory_levels
        : [];
      if (levels.length > 0) {
        const total = levels.reduce(
          (sum, row) => sum + (Number(row.available) || 0),
          0,
        );
        return Math.max(0, roundImportQty(total));
      }
    } catch (error) {
      if (isShopifyInventoryScopeError(error)) {
        shopifyInventoryLevelsUnavailable = true;
        console.warn(
          "[shopify fetch_product] read_inventory scope missing — using variant inventory_quantity for stock.",
        );
      } else {
        console.warn(
          `Shopify inventory_levels lookup failed for item ${itemId}:`,
          error?.response?.body || error?.message || error,
        );
      }
    }
  }

  return mapShopifyVariantInventoryQuantity(variant);
}

/** Per-run flags so a 403 on one job does not disable stock for every later sync. */
let shopifyInventoryWriteUnavailable = false;

function resetShopifyInventorySyncFlags() {
  shopifyInventoryLevelsUnavailable = false;
  shopifyInventoryWriteUnavailable = false;
}

/** POS qty for sync push: max(origin_qty, warehouse_inventory.quantity) plus source field. */
async function resolveShopifyStockTotals(productIds, companyId) {
  return resolveSyncStockTotals(productIds, companyId);
}

function shopifyGidNumericId(gid) {
  const raw = String(gid || "").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return raw;
  const last = raw.split("/").pop();
  return last && /^\d+$/.test(last) ? last : null;
}

function shopifyGraphqlData(result) {
  return result?.data || result?.body?.data || null;
}

function shopifyOrderGid(remoteOrder) {
  const fromAdmin = String(remoteOrder?.admin_graphql_api_id || "").trim();
  if (fromAdmin) return fromAdmin;
  const numericId = shopifyGidNumericId(remoteOrder?.id);
  return numericId ? `gid://shopify/Order/${numericId}` : null;
}

/** REST `fields` often omits `note`; fill it from GraphQL when missing. */
async function attachShopifyOrderNote(graphql, remoteOrder) {
  if (!remoteOrder || typeof remoteOrder !== "object") return remoteOrder;
  if (String(remoteOrder.note ?? "").trim()) return remoteOrder;
  if (!graphql) return remoteOrder;
  const gid = shopifyOrderGid(remoteOrder);
  if (!gid) return remoteOrder;
  try {
    const result = await graphql.request(
      `query OrderNote($id: ID!) {
        order(id: $id) { note }
      }`,
      { variables: { id: gid } },
    );
    const note = shopifyGraphqlData(result)?.order?.note;
    if (note != null && String(note).trim() !== "") {
      remoteOrder.note = String(note).trim();
    }
  } catch (err) {
    console.warn(
      "[shopify] GraphQL order note lookup failed:",
      err?.message || err,
    );
  }
  return remoteOrder;
}

function shopifyProductGid(productId) {
  const numeric = shopifyGidNumericId(productId);
  return numeric ? `gid://shopify/Product/${numeric}` : null;
}

function shopifySkuSearchQuery(sku) {
  const trimmed = String(sku || "").trim();
  if (!trimmed) return null;
  const escaped = trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `sku:"${escaped}"`;
}

/**
 * Shopify REST `GET /variants.json?sku=` ignores `sku` and returns the first
 * page of store variants. Lookup must use GraphQL and then exact-match SKU.
 */
async function findShopifyProductIdByExactSku(graphql, sku) {
  const query = shopifySkuSearchQuery(sku);
  if (!graphql || !query) return null;
  const wanted = String(sku).trim().toLowerCase();
  try {
    const result = await graphql.request(
      `query ProductVariantsBySku($query: String!) {
        productVariants(first: 10, query: $query) {
          nodes {
            sku
            product { id legacyResourceId }
          }
        }
      }`,
      { variables: { query } },
    );
    const nodes = shopifyGraphqlData(result)?.productVariants?.nodes || [];
    const match = nodes.find(
      (row) =>
        String(row?.sku || "")
          .trim()
          .toLowerCase() === wanted,
    );
    return (
      shopifyGidNumericId(match?.product?.legacyResourceId) ||
      shopifyGidNumericId(match?.product?.id) ||
      null
    );
  } catch (err) {
    if (isShopifyAuthError(err)) throw err;
    console.warn(
      `Shopify GraphQL SKU lookup failed for "${sku}":`,
      describeShopifyError(err),
    );
    return null;
  }
}

async function findShopifyProductIdByExactSkus(graphql, skus = []) {
  const seen = new Set();
  for (const sku of skus) {
    const trimmed = String(sku || "").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const productId = await findShopifyProductIdByExactSku(graphql, trimmed);
    if (productId) return productId;
  }
  return null;
}

async function isShopifyProductMappedToOtherPosProduct({
  shopifyProductId,
  integrationId,
  companyId,
  allowedPosProductIds = [],
}) {
  const remoteId = String(shopifyProductId || "").trim();
  if (!remoteId || !integrationId || !companyId) return false;
  const allowed = new Set(
    (allowedPosProductIds || [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  const rows = await SyncProduct.find({
    integration_id: integrationId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
    $or: [
      { refference_id: remoteId },
      { refference_id: { $regex: `^${remoteId}:` } },
    ],
  })
    .select("product_id")
    .lean();
  return rows.some((row) => {
    const posId = String(row?.product_id || "").trim();
    return Boolean(posId) && !allowed.has(posId);
  });
}

/**
 * REST PUT products (API 2024-10) often keeps title/handle but ignores
 * `body_html`. GraphQL `productUpdate.descriptionHtml` is the write that
 * actually updates the Admin description editor.
 */
async function pushShopifyProductDescriptionHtml(
  graphql,
  shopifyProductId,
  bodyHtml,
) {
  if (!graphql || bodyHtml == null) return false;
  const productGid = shopifyProductGid(shopifyProductId);
  if (!productGid) return false;

  const result = await graphql.request(
    `mutation ProductUpdateDescription($product: ProductUpdateInput!) {
      productUpdate(product: $product) {
        product { id descriptionHtml }
        userErrors { field message }
      }
    }`,
    {
      variables: {
        product: {
          id: productGid,
          descriptionHtml: String(bodyHtml),
        },
      },
    },
  );

  const data = shopifyGraphqlData(result);
  const gqlErrors = result?.errors || result?.body?.errors || [];
  const errors = [
    ...(Array.isArray(gqlErrors) ? gqlErrors : []),
    ...(data?.productUpdate?.userErrors || []),
  ];
  if (errors.length) {
    throw new Error(
      `Shopify description update failed: ${errors
        .map((row) => row?.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }
  if (!data?.productUpdate?.product) {
    throw new Error(
      "Shopify description update failed: empty productUpdate response.",
    );
  }
  return true;
}

function shopifyInventoryItemGid(inventoryItemId) {
  const raw = String(inventoryItemId || "").trim();
  if (!raw) return null;
  if (raw.startsWith("gid://")) return raw;
  const numeric = shopifyGidNumericId(raw);
  return numeric ? `gid://shopify/InventoryItem/${numeric}` : null;
}

async function resolveShopifyLocationFromRest(client) {
  if (!client) return null;
  try {
    const resp = await client.get({ path: "locations" });
    const locations =
      Array.isArray(resp?.body?.locations) ? resp.body.locations : [];
    const active = locations.find((loc) => loc?.active) || locations[0];
    return active?.id != null ? String(active.id) : null;
  } catch (error) {
    console.warn(
      "Shopify REST locations lookup failed:",
      describeShopifyError(error),
    );
    return null;
  }
}

async function resolveShopifyLocationFromGraphql(graphql) {
  if (!graphql) return null;
  const queries = [
    `query { locations(first: 20) { nodes { id isActive } } }`,
    `query { shop { primaryLocation { id } } }`,
  ];
  for (const query of queries) {
    try {
      const result = await graphql.request(query);
      const nodes = result?.data?.locations?.nodes;
      if (Array.isArray(nodes) && nodes.length) {
        const active = nodes.find((row) => row?.isActive) || nodes[0];
        const id = shopifyGidNumericId(active?.id);
        if (id) return id;
      }
      const primaryId = shopifyGidNumericId(
        result?.data?.shop?.primaryLocation?.id,
      );
      if (primaryId) return primaryId;
    } catch (error) {
      console.warn(
        "Shopify GraphQL location lookup failed:",
        describeShopifyError(error),
      );
    }
  }
  return null;
}

async function resolveShopifyLocationFromInventoryItem(
  client,
  inventoryItemId,
) {
  if (!client || !inventoryItemId) return null;
  try {
    const response = await client.get({
      path: "inventory_levels",
      query: { inventory_item_ids: String(inventoryItemId), limit: 50 },
    });
    const levels =
      Array.isArray(response?.body?.inventory_levels) ?
        response.body.inventory_levels
      : [];
    const row = levels.find((level) => level?.location_id != null) || levels[0];
    return row?.location_id != null ? String(row.location_id) : null;
  } catch (error) {
    console.warn(
      "Shopify inventory_levels location lookup failed:",
      describeShopifyError(error),
    );
    return null;
  }
}

async function resolveShopifyLocationFromVariantGraphql(graphql, variant) {
  const itemGid = shopifyInventoryItemGid(variant?.inventory_item_id);
  if (!graphql || !itemGid) return null;
  try {
    const result = await graphql.request(
      `query InventoryItemLocation($id: ID!) {
        inventoryItem(id: $id) {
          inventoryLevels(first: 10) {
            nodes { location { id } }
          }
        }
      }`,
      { variables: { id: itemGid } },
    );
    const nodes =
      shopifyGraphqlData(result)?.inventoryItem?.inventoryLevels?.nodes || [];
    const locationGid = nodes.find((row) => row?.location?.id)?.location?.id;
    return shopifyGidNumericId(locationGid);
  } catch (error) {
    console.warn(
      "Shopify inventoryItem location query failed:",
      describeShopifyError(error),
    );
    return null;
  }
}

async function resolveShopifyVariantLocation(client, graphql, variant) {
  const fromItemGraphql = await resolveShopifyLocationFromVariantGraphql(
    graphql,
    variant,
  );
  if (fromItemGraphql) return fromItemGraphql;

  const fromItemRest = await resolveShopifyLocationFromInventoryItem(
    client,
    variant?.inventory_item_id,
  );
  if (fromItemRest) return fromItemRest;

  return resolveShopifyPrimaryLocationId(client, graphql, [
    variant?.inventory_item_id,
  ]);
}

/**
 * Location IDs already stocked for this inventory item. Used so stock sync
 * updates the existing level instead of connecting a second location (which
 * doubles Available across "All locations").
 */
async function listShopifyInventoryLevelLocationIds(
  client,
  graphql,
  inventoryItemId,
) {
  const ids = [];
  const seen = new Set();
  const add = (value) => {
    const numeric = shopifyGidNumericId(value);
    if (!numeric || seen.has(numeric)) return;
    seen.add(numeric);
    ids.push(numeric);
  };

  const itemGid = shopifyInventoryItemGid(inventoryItemId);
  if (graphql && itemGid) {
    try {
      const result = await graphql.request(
        `query InventoryItemLevels($id: ID!) {
          inventoryItem(id: $id) {
            inventoryLevels(first: 50) {
              nodes { location { id } }
            }
          }
        }`,
        { variables: { id: itemGid } },
      );
      const nodes =
        shopifyGraphqlData(result)?.inventoryItem?.inventoryLevels?.nodes || [];
      for (const row of nodes) {
        add(row?.location?.id);
      }
    } catch (error) {
      if (isShopifyAuthError(error)) throw error;
      console.warn(
        `Shopify inventoryItem levels query failed for item ${inventoryItemId}:`,
        describeShopifyError(error),
      );
    }
  }

  const itemNumeric = shopifyGidNumericId(inventoryItemId);
  if (client && itemNumeric) {
    try {
      const response = await client.get({
        path: "inventory_levels",
        query: { inventory_item_ids: itemNumeric, limit: 50 },
      });
      const levels =
        Array.isArray(response?.body?.inventory_levels) ?
          response.body.inventory_levels
        : [];
      for (const row of levels) {
        add(row?.location_id);
      }
    } catch (error) {
      if (isShopifyAuthError(error)) throw error;
      console.warn(
        "Shopify inventory_levels list failed:",
        describeShopifyError(error),
      );
    }
  }

  return ids;
}

/**
 * Prefer a location already attached to inventory items (read_inventory).
 * GET /locations needs read_locations, which this app version does not have.
 */
async function resolveShopifyPrimaryLocationId(
  client,
  graphql = null,
  inventoryItemIds = [],
) {
  const itemIds = (
    Array.isArray(inventoryItemIds) ? inventoryItemIds : [inventoryItemIds]
  )
    .map((id) => (id != null ? String(id) : ""))
    .filter(Boolean);
  for (const itemId of itemIds) {
    const fromItem = await resolveShopifyLocationFromInventoryItem(
      client,
      itemId,
    );
    if (fromItem) return fromItem;
    const fromItemGraphql = await resolveShopifyLocationFromVariantGraphql(
      graphql,
      { inventory_item_id: itemId },
    );
    if (fromItemGraphql) return fromItemGraphql;
  }

  const fromGraphql = await resolveShopifyLocationFromGraphql(graphql);
  if (fromGraphql) return fromGraphql;

  return resolveShopifyLocationFromRest(client);
}

async function setShopifyVariantInventoryGraphql(
  graphql,
  variant,
  locationQuantities,
) {
  const inventoryItemId = variant?.inventory_item_id;
  const itemGid = shopifyInventoryItemGid(inventoryItemId);
  const quantities = [];
  if (locationQuantities instanceof Map) {
    for (const [locationId, quantity] of locationQuantities.entries()) {
      const locGid = shopifyGidNumericId(locationId);
      if (!locGid) continue;
      quantities.push({
        inventoryItemId: itemGid,
        locationId: `gid://shopify/Location/${locGid}`,
        quantity: Math.max(0, Math.round(Number(quantity) || 0)),
      });
    }
  }
  if (!graphql || !itemGid || !quantities.length) return false;
  try {
    const result = await graphql.request(
      `mutation InventorySetQuantities($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) {
          userErrors { field message }
        }
      }`,
      {
        variables: {
          input: {
            name: "available",
            reason: "correction",
            ignoreCompareQuantity: true,
            quantities,
          },
        },
      },
    );
    const payload = shopifyGraphqlData(result)?.inventorySetQuantities;
    const errors = payload?.userErrors || [];
    if (errors.length) {
      console.warn(
        "Shopify inventorySetQuantities:",
        errors.map((row) => row.message).join("; "),
      );
      return false;
    }
    if (result?.errors?.length) {
      console.warn(
        "Shopify inventorySetQuantities:",
        result.errors.map((row) => row.message || String(row)).join("; "),
      );
      return false;
    }
    return Boolean(payload);
  } catch (error) {
    console.warn(
      `Shopify GraphQL inventory set failed for item ${inventoryItemId}:`,
      describeShopifyError(error),
    );
    return false;
  }
}

async function setShopifyInventoryLevelsRest(
  client,
  inventoryItemId,
  locationQuantities,
) {
  const itemNumeric = Number(
    shopifyGidNumericId(inventoryItemId) || inventoryItemId,
  );
  if (!client || !itemNumeric || !(locationQuantities instanceof Map)) {
    return false;
  }
  let wrote = false;
  for (const [locationId, quantity] of locationQuantities.entries()) {
    const locationNumeric = Number(shopifyGidNumericId(locationId) || locationId);
    if (!locationNumeric) continue;
    await client.post({
      path: "inventory_levels/set",
      data: {
        location_id: locationNumeric,
        inventory_item_id: itemNumeric,
        available: Math.max(0, Math.round(Number(quantity) || 0)),
      },
      type: "application/json",
    });
    wrote = true;
  }
  return wrote;
}

async function enableShopifyInventoryItemTracked({
  client,
  graphql,
  variant,
  locationId = null,
}) {
  const inventoryItemId = variant?.inventory_item_id;
  if (!inventoryItemId) return false;
  const itemGid = shopifyInventoryItemGid(inventoryItemId);
  const itemNumeric = Number(
    shopifyGidNumericId(inventoryItemId) || inventoryItemId,
  );
  const locationGid =
    locationId ?
      `gid://shopify/Location/${shopifyGidNumericId(locationId)}`
    : null;

  if (client && itemNumeric) {
    try {
      await client.put({
        path: `inventory_items/${itemNumeric}`,
        data: { inventory_item: { id: itemNumeric, tracked: true } },
        type: "application/json",
      });
    } catch (error) {
      console.warn(
        `Failed to mark Shopify inventory item ${inventoryItemId} tracked:`,
        describeShopifyError(error),
      );
    }
  }

  if (graphql && itemGid) {
    try {
      const result = await graphql.request(
        `mutation InventoryItemTracked($id: ID!) {
          inventoryItemUpdate(id: $id, input: { tracked: true }) {
            inventoryItem { id tracked }
            userErrors { field message }
          }
        }`,
        { variables: { id: itemGid } },
      );
      const errors =
        shopifyGraphqlData(result)?.inventoryItemUpdate?.userErrors || [];
      if (errors.length) {
        console.warn(
          "Shopify inventoryItemUpdate:",
          errors.map((row) => row.message).join("; "),
        );
      }
    } catch (error) {
      console.warn(
        `Shopify GraphQL inventoryItemUpdate failed for item ${inventoryItemId}:`,
        describeShopifyError(error),
      );
    }
  }

  if (graphql && itemGid && locationGid) {
    try {
      const result = await graphql.request(
        `mutation InventoryActivate($inventoryItemId: ID!, $updates: [InventoryBulkToggleActivationInput!]!) {
          inventoryBulkToggleActivation(
            inventoryItemId: $inventoryItemId
            inventoryItemUpdates: $updates
          ) {
            userErrors { field message }
          }
        }`,
        {
          variables: {
            inventoryItemId: itemGid,
            updates: [{ locationId: locationGid, activate: true }],
          },
        },
      );
      const errors =
        shopifyGraphqlData(result)?.inventoryBulkToggleActivation?.userErrors ||
        [];
      if (errors.length) {
        console.warn(
          "Shopify inventoryBulkToggleActivation:",
          errors.map((row) => row.message).join("; "),
        );
      }
    } catch (error) {
      console.warn(
        `Shopify inventory activate failed for item ${inventoryItemId}:`,
        describeShopifyError(error),
      );
    }
  }

  if (client && itemNumeric && locationId) {
    try {
      await client.post({
        path: "inventory_levels/connect",
        data: {
          location_id: Number(shopifyGidNumericId(locationId)),
          inventory_item_id: itemNumeric,
        },
        type: "application/json",
      });
    } catch (error) {
      const text = JSON.stringify(
        error?.response?.body || error?.message || "",
      ).toLowerCase();
      if (!text.includes("already") && !text.includes("stocked")) {
        console.warn(
          `Shopify inventory_levels/connect failed for item ${inventoryItemId}:`,
          describeShopifyError(error),
        );
      }
    }
  }

  variant.inventory_management = "shopify";
  return true;
}

/**
 * Set a Shopify variant's available inventory to the POS quantity.
 * Writes the qty to one location and zeros every other stocked location so
 * Admin "All locations" does not double (80 + 80 = 160).
 */
async function setShopifyVariantInventory({
  client,
  graphql,
  variant,
  quantity,
  locationId,
}) {
  if (shopifyInventoryWriteUnavailable || !variant?.id) {
    return false;
  }
  const inventoryItemId = variant?.inventory_item_id;
  if (!inventoryItemId) {
    return false;
  }
  const available = Math.max(0, Math.round(Number(quantity) || 0));
  const existingLocationIds = await listShopifyInventoryLevelLocationIds(
    client,
    graphql,
    inventoryItemId,
  );
  const requestedId = shopifyGidNumericId(locationId);
  const targetLocationId =
    (requestedId && existingLocationIds.includes(requestedId) ?
      requestedId
    : existingLocationIds[0]) || requestedId;
  if (!targetLocationId) {
    return false;
  }

  await enableShopifyInventoryItemTracked({
    client,
    graphql,
    variant,
    locationId: targetLocationId,
  });

  const locationQuantities = new Map();
  for (const loc of existingLocationIds) {
    locationQuantities.set(String(loc), 0);
  }
  locationQuantities.set(String(targetLocationId), available);

  const graphqlSet = await setShopifyVariantInventoryGraphql(
    graphql,
    variant,
    locationQuantities,
  );
  if (graphqlSet) return true;

  try {
    try {
      return await setShopifyInventoryLevelsRest(
        client,
        inventoryItemId,
        locationQuantities,
      );
    } catch (setError) {
      const setText = JSON.stringify(
        setError?.response?.body || setError?.message || "",
      ).toLowerCase();
      if (
        setText.includes("not stocked") ||
        setText.includes("not found") ||
        setText.includes("tracking enabled")
      ) {
        await enableShopifyInventoryItemTracked({
          client,
          graphql,
          variant,
          locationId: targetLocationId,
        });
        const retryGraphql = await setShopifyVariantInventoryGraphql(
          graphql,
          variant,
          locationQuantities,
        );
        if (retryGraphql) return true;
        return await setShopifyInventoryLevelsRest(
          client,
          inventoryItemId,
          locationQuantities,
        );
      }
      throw setError;
    }
  } catch (error) {
    const text = JSON.stringify(
      error?.response?.body || error?.message || error || "",
    ).toLowerCase();
    if (
      isShopifyInventoryScopeError(error) ||
      text.includes("write_inventory")
    ) {
      shopifyInventoryWriteUnavailable = true;
      console.warn(
        "[shopify sync] write_inventory scope missing — skipping REST stock sync.",
      );
    } else {
      console.warn(
        `Shopify inventory set failed for item ${inventoryItemId}:`,
        describeShopifyError(error),
      );
    }
  }

  return false;
}

async function resolveCompanyDefaultWarehouseId(companyId) {
  const cid = coalesceObjectId(companyId);
  if (!cid) {
    return null;
  }
  const company = await Company.findOne({
    _id: cid,
    status: "active",
    deletedAt: null,
  })
    .select("warehouse_id default_account_receivable_account")
    .lean();
  const wid = company?.warehouse_id;
  if (wid != null && mongoose.Types.ObjectId.isValid(String(wid))) {
    return coalesceObjectId(wid);
  }
  return null;
}


/** Set POS warehouse qty to match Shopify (absolute sync, not delta-only on create). */
async function syncShopifyProductWarehouseStock({
  productId,
  companyId,
  warehouseId,
  targetQty,
  userId = null,
}) {
  const target = Math.max(0, roundImportQty(targetQty));
  const filter = WarehouseInventory.activeRowFilter(
    productId,
    warehouseId,
    companyId,
  );
  if (!filter) {
    return { synced: false, reason: "invalid_ids" };
  }

  const row = await WarehouseInventory.findOne(filter)
    .select("quantity")
    .lean();
  const current = row ? Number(row.quantity) || 0 : 0;
  const delta = roundImportQty(target - current);
  if (delta === 0) {
    return { synced: true, unchanged: true, quantity: current };
  }

  await WarehouseInventory.applyQuantityDelta({
    productId,
    warehouseId,
    companyId,
    qtyDelta: delta,
    userId,
    logContext: {
      reference_type: "shopify_import",
      reference_id: String(productId),
    },
  });
  return {
    synced: true,
    unchanged: false,
    quantity: target,
    previous: current,
  };
}

function buildPosFieldsFromShopify(
  remoteProduct,
  variant,
  productPrice,
  productTypeOverride,
) {
  const fields = {
    product_name: String(remoteProduct?.title || "").trim(),
    product_price: productPrice,
    product_description: remoteProduct?.body_html || "",
    product_type:
      productTypeOverride || mapShopifyProductType(remoteProduct?.product_type),
  };

  if (variant?.weight != null && variant.weight !== "") {
    fields.weight = Number(variant.weight);
  }

  return fields;
}

async function ensurePosCategoryByName(
  name,
  { companyId, process, referenceId, stats },
) {
  const trimmed = String(name || "").trim();
  if (!trimmed) {
    return null;
  }

  const slug = categorySlugFromName(trimmed);
  const integrationId = resolveIntegrationId(process);

  if (referenceId && integrationId) {
    const syncRow = await SyncCategory.findOne({
      integration_id: integrationId,
      company_id: companyId,
      refference_id: String(referenceId),
      deletedAt: null,
    }).lean();
    if (syncRow?.category_id) {
      return coalesceObjectId(syncRow.category_id);
    }
  }

  const existing =
    (await findExistingCategoryByName(trimmed, companyId)) ||
    (await findExistingCategory(trimmed, slug, companyId));

  if (existing) {
    const posId = coalesceObjectId(existing._id);
    if (referenceId) {
      await upsertSyncCategoryMapping({
        categoryId: posId,
        integrationId,
        companyId,
        referenceId,
        createdBy: process.created_by?._id || process.created_by,
      });
    }
    stats.categories_found = (stats.categories_found || 0) + 1;
    return posId;
  }

  const created = await Category.create({
    name: trimmed,
    slug,
    description: trimmed,
    company_id: companyId,
    status: "active",
    isActive: true,
    created_by: coalesceObjectId(process.created_by?._id || process.created_by),
  });
  const posId = coalesceObjectId(created._id);
  if (referenceId) {
    await upsertSyncCategoryMapping({
      categoryId: posId,
      integrationId,
      companyId,
      referenceId,
      createdBy: process.created_by?._id || process.created_by,
    });
  }
  stats.categories_inserted = (stats.categories_inserted || 0) + 1;
  return posId;
}

async function resolvePosCategoryIdsFromShopifyProduct(
  remoteProduct,
  client,
  categoryCtx,
) {
  const posIds = [];
  const seen = new Set();
  const shopifyId = remoteProduct?.id;

  const addPosId = (posId) => {
    if (!posId) {
      return;
    }
    const key = String(posId);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    posIds.push(posId);
  };

  if (shopifyId) {
    try {
      const collectsResponse = await client.get({
        path: "collects",
        query: { product_id: shopifyId, limit: 250 },
      });
      const collects =
        Array.isArray(collectsResponse?.body?.collects) ?
          collectsResponse.body.collects
        : [];

      for (const collect of collects) {
        const collectionId = collect?.collection_id;
        if (!collectionId) {
          continue;
        }

        let collectionTitle = "";
        try {
          const collectionResponse = await client.get({
            path: `custom_collections/${collectionId}`,
          });
          collectionTitle = String(
            collectionResponse?.body?.custom_collection?.title || "",
          ).trim();
        } catch (error) {
          console.warn(
            `Shopify collection ${collectionId} lookup failed:`,
            error?.response?.body || error?.message || error,
          );
        }

        if (!collectionTitle) {
          continue;
        }

        const posId = await ensurePosCategoryByName(collectionTitle, {
          ...categoryCtx,
          referenceId: collectionId,
        });
        addPosId(posId);
      }
    } catch (error) {
      console.warn(
        `Shopify collects lookup failed for product ${shopifyId}:`,
        error?.response?.body || error?.message || error,
      );
    }
  }

  if (posIds.length === 0) {
    const productType = String(remoteProduct?.product_type || "").trim();
    if (productType) {
      const posId = await ensurePosCategoryByName(productType, categoryCtx);
      addPosId(posId);
    }
  }

  return posIds;
}

async function upsertShopifyProductRow({
  remoteProduct,
  variant,
  name,
  sku,
  productType,
  productPrice,
  categoryIds,
  parentProductId,
  companyId,
  process,
  stats,
  shopifyReferenceId,
  isVariation = false,
  warehouseId = null,
  client = null,
  createStatus = "active",
}) {
  const trimmedName = String(name || "").trim();
  if (!trimmedName) {
    return null;
  }

  const categoryField = categoryIds
    .map((id) => coalesceObjectId(id))
    .filter(Boolean);
  const existing = await findPosProductForShopifyImport({
    process,
    companyId,
    shopifyReferenceId,
    sku,
    name: trimmedName,
  });

  const uniqueSku = await resolveUniqueShopifyImportSku(
    sku,
    companyId,
    shopifyReferenceId,
    existing?._id,
  );

  const payload = {
    ...buildPosFieldsFromShopify(
      remoteProduct,
      variant,
      productPrice,
      productType,
    ),
    product_name: trimmedName,
    sku: uniqueSku,
    product_code: uniqueSku,
    category_id: categoryField,
  };

  if (parentProductId) {
    payload.parent_product_id = coalesceObjectId(parentProductId);
  }

  if (isIntegrationSyncEnabled(process?.integration_id, "sync_product_barcode")) {
    const barcode = await resolveFetchProductBarcode({
      remoteBarcode: extractShopifyBarcode(variant),
      existingProduct: existing,
      companyId,
      stats,
    });
    const existingHasBarcode = Boolean(String(existing?.barcode || "").trim());
    if (barcode && (!existing || !existingHasBarcode)) {
      payload.barcode = barcode;
    }
  }

  let posId;

  if (existing) {
    posId = coalesceObjectId(existing._id);
    await Product.updateOne({ _id: posId }, { $set: payload });
    if (isVariation) {
      stats.variations_updated = (stats.variations_updated || 0) + 1;
    } else {
      stats.updated = (stats.updated || 0) + 1;
    }
  } else {
    const created = await Product.create({
      ...payload,
      unit: "Piece",
      company_id: companyId,
      status: createStatus,
      created_by: coalesceObjectId(
        process.created_by?._id || process.created_by,
      ),
    });
    posId = coalesceObjectId(created._id);
    if (isVariation) {
      stats.variations_inserted = (stats.variations_inserted || 0) + 1;
    } else {
      stats.inserted += 1;
    }
  }

  if (shopifyReferenceId) {
    await recordShopifyProductSyncMapping(
      process,
      companyId,
      posId,
      shopifyReferenceId,
      stats,
    );
  }

  if (categoryField.length) {
    stats.products_category_linked = (stats.products_category_linked || 0) + 1;
  }

  await syncShopifyVariantWarehouseStock({
    warehouseId,
    companyId,
    process,
    posId,
    variant,
    client,
    stats,
  });

  const imageUrls = extractShopifyImageUrls(remoteProduct, {
    variant,
    isVariation,
  });
  if (imageUrls.length) {
    await syncFetchProductImages(posId, imageUrls, existing);
  }

  return posId;
}

async function importShopifyVariableProductToPos(
  remoteProduct,
  {
    companyId,
    process,
    stats,
    productPrice,
    categoryIds = [],
    warehouseId = null,
    client = null,
    createStatus = "active",
  },
) {
  const shopifyProductId = Number(remoteProduct?.id);
  const parentName = String(remoteProduct?.title || "").trim();
  if (!shopifyProductId || !parentName) {
    return null;
  }

  let variants =
    Array.isArray(remoteProduct?.variants) ? remoteProduct.variants : [];
  if (client && shopifyProductId) {
    variants = await loadShopifyProductVariants(
      client,
      shopifyProductId,
      variants,
    );
  }
  stats.variations_fetched = (stats.variations_fetched || 0) + variants.length;

  const parentSku = `shopify-${shopifyProductId}`;

  const variantPrices = variants
    .map((row) => mapShopifyVariantPrice(row))
    .filter((price) => price > 0);
  const parentDisplayPrice =
    variantPrices.length > 0 ? Math.min(...variantPrices) : productPrice;

  const parentPosId = await upsertShopifyProductRow({
    remoteProduct,
    variant: null,
    name: parentName,
    sku: parentSku,
    productType: "Variable",
    productPrice: parentDisplayPrice,
    categoryIds,
    parentProductId: null,
    companyId,
    process,
    stats,
    shopifyReferenceId: String(shopifyProductId),
    isVariation: false,
    warehouseId: null,
    client,
    createStatus,
  });

  if (!parentPosId) {
    return null;
  }

  for (const variant of variants) {
    const variantId = Number(variant?.id);
    if (!variantId) {
      continue;
    }

    const variationName = buildShopifyVariationProductName(parentName, variant);
    const variationSku =
      String(variant?.sku || "").trim() ||
      buildShopifyVariationSku(parentSku, shopifyProductId, variantId);
    const variationPrice = mapShopifyVariantPrice(variant);
    const resolvedVariationPrice =
      variationPrice > 0 ? variationPrice : parentDisplayPrice;

    await upsertShopifyProductRow({
      remoteProduct,
      variant,
      name: variationName,
      sku: variationSku,
      productType: "Single",
      productPrice: resolvedVariationPrice,
      categoryIds,
      parentProductId: parentPosId,
      companyId,
      process,
      stats,
      shopifyReferenceId: `${shopifyProductId}:${variantId}`,
      isVariation: true,
      warehouseId,
      client,
      createStatus,
    });
  }

  return parentPosId;
}

async function importShopifyProductToPos(
  remoteProduct,
  {
    companyId,
    process,
    stats,
    productPrice,
    categoryIds = [],
    warehouseId = null,
    client = null,
    createStatus = "active",
  },
) {
  const shopifyId = Number(remoteProduct?.id);
  const name = String(remoteProduct?.title || "").trim();
  if (!name) {
    return null;
  }

  if (isShopifyVariableProduct(remoteProduct)) {
    return importShopifyVariableProductToPos(remoteProduct, {
      companyId,
      process,
      stats,
      productPrice,
      categoryIds,
      warehouseId,
      client,
      createStatus,
    });
  }

  const variant =
    Array.isArray(remoteProduct?.variants) ? remoteProduct.variants[0] : null;
  const sku =
    String(variant?.sku || "").trim() ||
    (shopifyId ? `shopify-${shopifyId}` : "");
  const price =
    productPrice !== undefined ? productPrice : mapShopifyVariantPrice(variant);

  return upsertShopifyProductRow({
    remoteProduct,
    variant,
    name,
    sku,
    productType: "Single",
    productPrice: price,
    categoryIds,
    parentProductId: null,
    companyId,
    process,
    stats,
    shopifyReferenceId: shopifyId ? String(shopifyId) : "",
    isVariation: false,
    warehouseId,
    client,
    createStatus,
  });
}

/**
 * Import categories from Shopify into POS (batch).
 */
async function fetch_category(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { limit, offset } = resolveBatchPagination(process);

  try {
    return await runWithShopifyClient(integration, process, async (client) => {
      const query = { limit, order: "id asc" };
      if (offset > 0) {
        query.since_id = offset;
      }

      const listResponse = await client.get({
        path: "custom_collections",
        query,
      });
      const remoteCategories =
        Array.isArray(listResponse?.body?.custom_collections) ?
          listResponse.body.custom_collections
        : [];

      let inserted = 0;
      let skipped = 0;

      for (const remote of remoteCategories) {
        const name = String(remote?.title || "").trim();
        if (!name) {
          skipped += 1;
          continue;
        }

        const existing = await findExistingCategoryByName(name, companyId);
        if (existing) {
          skipped += 1;
          await upsertSyncCategoryMapping({
            categoryId: existing._id,
            integrationId: resolveIntegrationId(process),
            companyId,
            referenceId: remote.id,
            createdBy: process.created_by?._id || process.created_by,
          });
          continue;
        }

        const created = await Category.create({
          name,
          slug: categorySlugFromName(name),
          description: remote.body_html || "",
          company_id: companyId,
          status: "active",
          isActive: remote.published !== false,
          created_by: coalesceObjectId(
            process.created_by?._id || process.created_by,
          ),
        });
        await upsertSyncCategoryMapping({
          categoryId: created._id,
          integrationId: resolveIntegrationId(process),
          companyId,
          referenceId: remote.id,
          createdBy: process.created_by?._id || process.created_by,
        });
        inserted += 1;
      }

      const fetched = remoteCategories.length;
      const isComplete = fetched < limit;
      const lastRemoteId =
        fetched > 0 ? remoteCategories[fetched - 1]?.id : offset;
      const remarks =
        isComplete ?
          `Category import completed: batch fetched ${fetched}, inserted ${inserted}, skipped ${skipped}. Total processed ${(Number(process.count) || 0) + inserted + skipped}.`
        : `Batch complete: fetched ${fetched}, inserted ${inserted}, skipped ${skipped}. Call execute-process again for the next batch.`;

      return finishFetchCategoryBatch(req, res, process, {
        fetched,
        inserted,
        skipped,
        isComplete,
        nextOffset: lastRemoteId || 0,
        remarks,
      });
    });
  } catch (error) {
    console.error(
      "Shopify category fetch failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );
    const errorMessage = formatShopifyErrorPayload(
      error,
      "Failed to fetch categories from Shopify.",
    );
    return failFetchCategoryBatch(process, res, errorMessage, errorMessage);
  }
}

/**
 * Push one POS product to Shopify.
 */
/**
 * Resolve the "root" product to sync. If a variable parent is passed it's
 * returned as-is; if a variation child is passed, its variable parent is
 * returned so the whole product (with all variants) syncs together.
 */
async function resolveShopifySyncRootProduct(product, companyId) {
  const productId = coalesceObjectId(product?._id);
  if (!productId) {
    return { rootProduct: product };
  }

  if (
    typeof product?.product_type === "string" &&
    product.product_type.toLowerCase() === "variable"
  ) {
    return { rootProduct: product };
  }

  const parentId = coalesceObjectId(product?.parent_product_id);
  if (!parentId || String(parentId) === String(productId)) {
    return { rootProduct: product };
  }

  const parent = await Product.findOne({
    _id: parentId,
    company_id: companyId,
    deletedAt: null,
  }).lean();

  if (
    parent &&
    typeof parent.product_type === "string" &&
    parent.product_type.toLowerCase() === "variable"
  ) {
    return { rootProduct: parent };
  }

  return { rootProduct: product };
}

/** Load the POS variation children (Single products) of a variable parent. */
async function loadPosVariationChildren(parentProductId, companyId) {
  const parentId = coalesceObjectId(parentProductId);
  if (!parentId) {
    return [];
  }

  return Product.find({
    company_id: companyId,
    parent_product_id: parentId,
    deletedAt: null,
    product_type: "Single",
    _id: { $ne: parentId },
  })
    .sort({ product_name: 1 })
    .lean();
}

/** Split a stored Shopify sync reference of the form `productId:variantId`. */
function parseShopifySyncReference(referenceId) {
  const raw = String(referenceId || "").trim();
  if (!raw) {
    return { productId: null, variantId: null };
  }
  if (raw.includes(":")) {
    const [productId, variantId] = raw.split(":");
    return {
      productId: String(productId || "").trim() || null,
      variantId: String(variantId || "").trim() || null,
    };
  }
  return { productId: raw, variantId: null };
}

function shopifyVariantOptionKey(variant) {
  return [variant?.option1, variant?.option2, variant?.option3]
    .map((value) =>
      String(value || "")
        .trim()
        .toLowerCase(),
    )
    .join("|");
}

/**
 * REST product payloads can omit variants; list them from
 * /products/{id}/variants so matching/deletes see the full set.
 */
async function listShopifyProductVariants(client, shopifyProductId) {
  if (!client || !shopifyProductId) return [];
  const variants = [];
  let request = {
    path: `products/${shopifyProductId}/variants`,
    query: { limit: 250 },
  };
  for (let page = 0; page < 20; page += 1) {
    const resp = await client.get(request);
    const batch = Array.isArray(resp?.body?.variants) ? resp.body.variants : [];
    variants.push(...batch);
    const nextPage = resp?.pageInfo?.nextPage;
    if (!nextPage || !batch.length) break;
    request = {
      path: nextPage.path || request.path,
      query: nextPage.query || { limit: 250 },
    };
  }
  return variants;
}

async function loadShopifyProductVariants(
  client,
  shopifyProductId,
  fallbackVariants = [],
) {
  if (client && shopifyProductId) {
    try {
      const listed = await listShopifyProductVariants(client, shopifyProductId);
      if (listed.length) return listed;
    } catch (err) {
      if (isShopifyAuthError(err)) throw err;
      console.warn(
        `Failed to list Shopify variants for product ${shopifyProductId}:`,
        describeShopifyError(err),
      );
    }
  }
  return Array.isArray(fallbackVariants) ? [...fallbackVariants] : [];
}

function shopifyVariantGid(variantId) {
  const numeric = shopifyGidNumericId(variantId);
  return numeric ? `gid://shopify/ProductVariant/${numeric}` : null;
}

/**
 * Drop Shopify variants that are not mapped to a POS child. Sync previously
 * updated/created matching variants and left the rest in place (e.g. 5 POS
 * children on a product that already had 38 store variants).
 */
async function deleteShopifyUnusedProductVariants({
  client,
  graphql,
  shopifyProductId,
  keepVariantIds,
}) {
  const keep = new Set(
    [...(keepVariantIds || [])].map((id) => String(id || "").trim()).filter(Boolean),
  );
  if (!client || !shopifyProductId || keep.size === 0) return 0;

  const variants = await loadShopifyProductVariants(client, shopifyProductId);
  const extras = variants.filter(
    (row) => row?.id && !keep.has(String(row.id)),
  );
  if (!extras.length) return 0;

  // Shopify requires at least one variant on a product.
  if (variants.length - extras.length < 1) {
    extras.pop();
  }
  if (!extras.length) return 0;

  const extraGids = extras
    .map((row) => shopifyVariantGid(row.id))
    .filter(Boolean);

  if (graphql && extraGids.length) {
    try {
      const productGid = shopifyProductGid(shopifyProductId);
      const result = await graphql.request(
        `mutation ProductVariantsBulkDelete($productId: ID!, $variantsIds: [ID!]!) {
          productVariantsBulkDelete(productId: $productId, variantsIds: $variantsIds) {
            userErrors { field message }
          }
        }`,
        {
          variables: {
            productId: productGid,
            variantsIds: extraGids,
          },
        },
      );
      const errors =
        shopifyGraphqlData(result)?.productVariantsBulkDelete?.userErrors || [];
      if (!errors.length) {
        return extras.length;
      }
      console.warn(
        "Shopify productVariantsBulkDelete:",
        errors.map((row) => row.message).join("; "),
      );
    } catch (err) {
      if (isShopifyAuthError(err)) throw err;
      console.warn(
        `Shopify productVariantsBulkDelete failed for ${shopifyProductId}:`,
        describeShopifyError(err),
      );
    }
  }

  let deleted = 0;
  for (const row of extras) {
    try {
      await client.delete({ path: `variants/${row.id}` });
      deleted += 1;
    } catch (err) {
      if (isShopifyAuthError(err)) throw err;
      console.warn(
        `Failed to delete extra Shopify variant ${row.id}:`,
        describeShopifyError(err),
      );
    }
  }
  return deleted;
}

function shopifyVariantCombinedLabel(variant) {
  return formatShopifyVariantOptionValue(
    [variant?.option1, variant?.option2, variant?.option3]
      .map((value) => String(value || "").trim())
      .filter((value) => value && value.toLowerCase() !== "default title")
      .join("-"),
  );
}

async function deleteShopifyExtraProductOptions(
  graphql,
  shopifyProductId,
  keepCount = 1,
) {
  if (!graphql || !shopifyProductId) return;
  const productGid = `gid://shopify/Product/${shopifyProductId}`;
  let options = [];
  try {
    const listed = await graphql.request(
      `query ProductOptions($id: ID!) {
        product(id: $id) { options { id name } }
      }`,
      { variables: { id: productGid } },
    );
    options = listed?.data?.product?.options || [];
  } catch (err) {
    console.warn(
      `Failed to list Shopify product options for ${shopifyProductId}:`,
      describeShopifyError(err),
    );
    return;
  }

  const extras = options.slice(Math.max(1, keepCount)).filter((row) => row?.id);
  if (!extras.length) return;

  try {
    const result = await graphql.request(
      `mutation ProductOptionsDelete($productId: ID!, $options: [ID!]!) {
        productOptionsDelete(productId: $productId, options: $options, strategy: FORCE) {
          deletedOptionsIds
          userErrors { field message }
        }
      }`,
      {
        variables: {
          productId: productGid,
          options: extras.map((row) => row.id),
        },
      },
    );
    const errors = result?.data?.productOptionsDelete?.userErrors || [];
    if (errors.length) {
      console.warn(
        "Shopify productOptionsDelete:",
        errors.map((row) => row.message).join("; "),
      );
    }
  } catch (err) {
    if (isShopifyAuthError(err)) throw err;
    console.warn(
      `Failed to delete extra Shopify options for product ${shopifyProductId}:`,
      describeShopifyError(err),
    );
  }
}

function isDefaultShopifyVariant(variant) {
  const option1 = String(variant?.option1 || "")
    .trim()
    .toLowerCase();
  return !option1 || option1 === "default title";
}

function buildShopifyVariantWritePayload(
  child,
  integration,
  optionFields,
  { mode, syncRow, quantity } = {},
) {
  const payload = {
    ...(buildShopifyVariantSyncPayload(child, integration, {
      mode,
      syncRow,
    }) || {}),
    ...(optionFields || {}),
  };
  const sku = resolvePosProductSku(child);
  if (sku) payload.sku = sku;
  payload.inventory_management = "shopify";
  if (
    mode === "create" &&
    quantity != null &&
    Number.isFinite(Number(quantity))
  ) {
    payload.inventory_quantity = Math.max(0, Math.round(Number(quantity)));
  }
  return payload;
}

/**
 * Push a variable POS product to Shopify: create the parent if needed, then
 * create/update a Shopify variant for every POS child.
 */
async function syncShopifyVariableProductToStore(
  req,
  res,
  process,
  { client, graphql, integration, parentProduct, companyId, integrationId },
) {
  const parentId = coalesceObjectId(parentProduct._id);
  const parentSku = resolvePosProductSku(parentProduct);

  const children = await loadPosVariationChildren(parentId, companyId);
  const childIds = children
    .map((row) => coalesceObjectId(row._id))
    .filter(Boolean);

  const stockSyncEnabled = isIntegrationSyncEnabled(
    integration,
    "sync_product_stock",
  );
  const childStockTotals = await resolveShopifyStockTotals(childIds, companyId);

  const syncRows = await SyncProduct.find({
    integration_id: integrationId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
    product_id: { $in: [parentId, ...childIds] },
  }).lean();

  const parentSyncRow = syncRows.find(
    (row) => String(row.product_id) === String(parentId),
  );
  const childSyncByProductId = new Map(
    syncRows
      .filter((row) => String(row.product_id) !== String(parentId))
      .map((row) => [String(row.product_id), row]),
  );

  const { options: shopifyOptions, variantOptionsByChildId } =
    buildShopifyVariableOptionPlan(children, parentSku);

  const stats = {
    variations_updated: 0,
    variations_created: 0,
    variations_skipped: 0,
    variations_unmatched: 0,
    variations_deleted: 0,
    inventory_updated: 0,
  };

  // Resolve the Shopify product id from the parent mapping, then any child
  // mapping, then finally by looking up a known SKU on Shopify.
  let shopifyProductId =
    parseShopifySyncReference(parentSyncRow?.refference_id).productId || null;
  if (!shopifyProductId) {
    for (const row of syncRows) {
      const pid = parseShopifySyncReference(row?.refference_id).productId;
      if (pid) {
        shopifyProductId = pid;
        break;
      }
    }
  }

  let remoteParent = null;
  if (shopifyProductId) {
    try {
      const resp = await client.get({ path: `products/${shopifyProductId}` });
      remoteParent = resp?.body?.product || null;
    } catch (err) {
      if (isShopifyAuthError(err)) throw err;
      console.warn(
        `Shopify parent ${shopifyProductId} not found; will try SKU lookup:`,
        describeShopifyError(err),
      );
      shopifyProductId = null;
      remoteParent = null;
    }
  }

  if (!remoteParent) {
    const skuCandidates = [
      parentSku,
      ...children.map((c) => resolvePosProductSku(c)),
    ].filter(Boolean);
    const foundId = await findShopifyProductIdByExactSkus(
      graphql,
      skuCandidates,
    );
    if (foundId) {
      const ownedByOther = await isShopifyProductMappedToOtherPosProduct({
        shopifyProductId: foundId,
        integrationId,
        companyId,
        allowedPosProductIds: [parentId, ...childIds],
      });
      if (!ownedByOther) {
        try {
          const resp = await client.get({ path: `products/${foundId}` });
          remoteParent = resp?.body?.product || null;
          if (remoteParent) shopifyProductId = foundId;
        } catch (err) {
          if (isShopifyAuthError(err)) throw err;
          console.warn(
            `Shopify parent ${foundId} from SKU lookup not found:`,
            describeShopifyError(err),
          );
          shopifyProductId = null;
          remoteParent = null;
        }
      }
    }
  }

  let productFieldsPayload = null;
  if (!remoteParent || !shopifyProductId) {
    if (!children.length) {
      await markProcessOutcome(
        process._id,
        "failed",
        `Failed to sync Product Name : ${parentProduct.product_name} to Shopify — no variation children found.`,
      );
      return res.status(400).json({
        success: false,
        message: `Variable product "${parentProduct.product_name}" has no child products to sync.`,
      });
    }

    const createPayload = buildShopifyProductSyncPayload(
      parentProduct,
      integration,
      { mode: "create", syncRow: parentSyncRow },
    );
    productFieldsPayload = createPayload;
    if (!createPayload.title) {
      createPayload.title =
        parentProduct.product_name || parentSku || "Product";
    }

    const createdVariants = children.map((child) =>
      buildShopifyVariantWritePayload(
        child,
        integration,
        variantOptionsByChildId.get(String(child._id)) || {},
        {
          mode: "create",
          syncRow: childSyncByProductId.get(String(child._id)),
          quantity: syncStockQuantity(childStockTotals, child._id),
        },
      ),
    );

    const createdResponse = await client.post({
      path: "products",
      data: {
        product: {
          ...createPayload,
          status: createPayload.status || "active",
          options: shopifyOptions,
          variants: createdVariants,
        },
      },
      type: "application/json",
    });
    remoteParent = createdResponse?.body?.product || null;
    shopifyProductId =
      remoteParent?.id != null ? String(remoteParent.id) : null;
    if (!shopifyProductId) {
      throw new Error(
        "Shopify did not return a product id for the variable parent.",
      );
    }
  } else {
    const parentUpdatePayload = buildShopifyProductSyncPayload(
      parentProduct,
      integration,
      { mode: "update", syncRow: parentSyncRow },
    );
    productFieldsPayload = parentUpdatePayload;
    if (hasSyncPayloadFields(parentUpdatePayload)) {
      const updatedResponse = await client.put({
        path: `products/${shopifyProductId}`,
        data: {
          product: { ...parentUpdatePayload, id: shopifyProductId },
        },
        type: "application/json",
      });
      remoteParent = updatedResponse?.body?.product || remoteParent;
    }
  }

  await replaceShopifyProductImages(
    client,
    shopifyProductId,
    parentProduct,
    integration,
  );
  await recordShopifyProductSyncMapping(
    process,
    companyId,
    parentId,
    shopifyProductId,
  );

  const remoteVariants = await loadShopifyProductVariants(
    client,
    shopifyProductId,
    remoteParent?.variants,
  );
  const usedVariantIds = new Set();
  let locationId = null;
  let stockSkipReason = "";
  if (stockSyncEnabled) {
    locationId = await resolveShopifyPrimaryLocationId(
      client,
      graphql,
      remoteVariants.map((row) => row?.inventory_item_id).filter(Boolean),
    );
    if (!locationId) {
      stockSkipReason = "no Shopify location";
    }
  }

  const takeMatchingVariant = (child, childSyncRow, optionFields) => {
    const childSku = resolvePosProductSku(child);
    const optionKey = shopifyVariantOptionKey(optionFields);
    const refVariantId = parseShopifySyncReference(
      childSyncRow?.refference_id,
    ).variantId;

    const unused = () =>
      remoteVariants.filter((row) => !usedVariantIds.has(String(row.id)));

    if (refVariantId) {
      const byRef = unused().find(
        (row) => String(row.id) === String(refVariantId),
      );
      if (byRef) return byRef;
    }
    if (childSku) {
      const skuKey = String(childSku).trim().toLowerCase();
      const bySku = unused().find(
        (row) =>
          String(row.sku || "")
            .trim()
            .toLowerCase() === skuKey,
      );
      if (bySku) return bySku;
    }
    if (optionKey) {
      const byOptions = unused().find(
        (row) => shopifyVariantOptionKey(row) === optionKey,
      );
      if (byOptions) return byOptions;
    }
    const wanted = formatShopifyVariantOptionValue(optionFields?.option1);
    if (wanted) {
      const byCombined = unused().find(
        (row) => shopifyVariantCombinedLabel(row) === wanted,
      );
      if (byCombined) return byCombined;
    }
    return (
      unused().find((row) => isDefaultShopifyVariant(row)) ||
      (unused().length === 1 ? unused()[0] : null)
    );
  };

  for (const child of children) {
    try {
      const childId = coalesceObjectId(child._id);
      const childSyncRow = childSyncByProductId.get(String(child._id)) || null;
      const optionFields = variantOptionsByChildId.get(String(child._id)) || {};
      let variant = takeMatchingVariant(child, childSyncRow, optionFields);
      const childQty = syncStockQuantity(childStockTotals, child._id);
      const variantPayload = buildShopifyVariantWritePayload(
        child,
        integration,
        optionFields,
        {
          mode: variant?.id ? "update" : "create",
          syncRow: childSyncRow,
          quantity: childQty,
        },
      );

      if (variant?.id) {
        const updated = await client.put({
          path: `variants/${variant.id}`,
          data: { variant: { ...variantPayload, id: variant.id } },
          type: "application/json",
        });
        variant = updated?.body?.variant || variant;
        usedVariantIds.add(String(variant.id));
        stats.variations_updated += 1;
      } else {
        const created = await client.post({
          path: `products/${shopifyProductId}/variants`,
          data: { variant: variantPayload },
          type: "application/json",
        });
        variant = created?.body?.variant || null;
        if (!variant?.id) {
          stats.variations_unmatched += 1;
          continue;
        }
        remoteVariants.push(variant);
        usedVariantIds.add(String(variant.id));
        stats.variations_created += 1;
      }

      await enableShopifyInventoryItemTracked({
        client,
        graphql,
        variant,
      });

      if (stockSyncEnabled) {
        const variantLocationId =
          locationId ||
          (await resolveShopifyVariantLocation(client, graphql, variant));
        if (variantLocationId) {
          locationId = variantLocationId;
          stockSkipReason = "";
          const inventorySet = await setShopifyVariantInventory({
            client,
            graphql,
            variant,
            quantity: childQty,
            locationId: variantLocationId,
          });
          if (inventorySet) {
            stats.inventory_updated += 1;
          } else if (!stockSkipReason) {
            stockSkipReason = "inventory write failed";
          }
        } else if (!stockSkipReason) {
          stockSkipReason = "no Shopify location";
        }
      }

      await recordShopifyProductSyncMapping(
        process,
        companyId,
        childId,
        `${shopifyProductId}:${variant.id}`,
      );
    } catch (error) {
      console.error(
        `Failed to sync Shopify variation for POS product ${child._id} (${child.product_name}):`,
        describeShopifyError(error),
      );
      stats.variations_skipped += 1;
    }
  }

  stats.variations_deleted = await deleteShopifyUnusedProductVariants({
    client,
    graphql,
    shopifyProductId,
    keepVariantIds: usedVariantIds,
  });

  await deleteShopifyExtraProductOptions(
    graphql,
    shopifyProductId,
    shopifyOptions.length || 1,
  );

  if (shopifyOptions[0]) {
    try {
      const refreshed = await client.get({
        path: `products/${shopifyProductId}`,
      });
      const current = refreshed?.body?.product || {};
      const currentOptions =
        Array.isArray(current.options) ? current.options : [];
      const currentVariants = await loadShopifyProductVariants(
        client,
        shopifyProductId,
        current.variants,
      );
      const keepOption = currentOptions[0];
      if (keepOption?.id && currentVariants.length) {
        await client.put({
          path: `products/${shopifyProductId}`,
          data: {
            product: {
              id: shopifyProductId,
              options: [
                {
                  id: keepOption.id,
                  name: shopifyOptions[0].name,
                  values: shopifyOptions[0].values,
                },
              ],
              variants: currentVariants.map((row) => ({
                id: row.id,
                option1: row.option1,
              })),
            },
          },
          type: "application/json",
        });
      }
    } catch (err) {
      if (isShopifyAuthError(err)) throw err;
      console.warn(
        `Failed to rename Shopify options for product ${shopifyProductId}:`,
        describeShopifyError(err),
      );
    }
  }

  if (
    productFieldsPayload &&
    Object.prototype.hasOwnProperty.call(productFieldsPayload, "body_html")
  ) {
    await pushShopifyProductDescriptionHtml(
      graphql,
      shopifyProductId,
      productFieldsPayload.body_html,
    );
  }

  const qtyFieldRemark = formatSyncStockFieldRemark(childStockTotals, childIds);
  const variantsTouched =
    Number(stats.variations_created || 0) +
    Number(stats.variations_updated || 0);
  const stockRemark =
    stats.inventory_updated > 0 || !stockSkipReason ?
      `stock updated ${stats.inventory_updated}`
    : `stock updated ${stats.inventory_updated} (${stockSkipReason})`;
  const remarks =
    `Product Name : ${parentProduct.product_name} synced to Shopify ` +
    `(product ${shopifyProductId}, variants updated ${variantsTouched}, ` +
    `deleted ${stats.variations_deleted}, ${stockRemark}, skipped ${stats.variations_skipped}, ` +
    `unmatched ${stats.variations_unmatched}, ${qtyFieldRemark}). ` +
    formatProductSyncFieldRemarks(integration);

  await markProcessOutcome(process._id, "completed", remarks);

  return res.status(200).json({
    success: true,
    data: {
      shopify_product_id: shopifyProductId,
      ...stats,
      variation_count: children.length,
    },
    message: remarks,
  });
}

async function sync_product(req, res, process) {
  const integration = process?.integration_id;
  const product = process?.product_id;

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!product) {
    return res.status(400).json({
      success: false,
      message: "Product details are missing from the process payload.",
    });
  }

  const sku = resolvePosProductSku(product);
  if (!sku) {
    return res.status(400).json({
      success: false,
      message: "Product SKU or identifier is required to sync with Shopify.",
    });
  }

  const companyId = resolveCompanyId(process);
  const integrationId = resolveIntegrationId(process);
  const productId = coalesceObjectId(product._id);

  try {
    resetShopifyInventorySyncFlags();
    return await runWithShopifyClient(
      integration,
      process,
      async (client, _active, graphql) => {
        const { rootProduct } = await resolveShopifySyncRootProduct(
          product,
          companyId,
        );

        if (
          typeof rootProduct?.product_type === "string" &&
          rootProduct.product_type.toLowerCase() === "variable"
        ) {
          try {
            return await syncShopifyVariableProductToStore(req, res, process, {
              client,
              graphql,
              integration,
              parentProduct: rootProduct,
              companyId,
              integrationId,
            });
          } catch (error) {
            if (isShopifyAuthError(error)) throw error;
            const detail = describeShopifyError(error);
            console.error(
              `Shopify variable product sync failed for "${rootProduct.product_name}":`,
              detail,
            );
            await markProcessOutcome(
              process._id,
              "failed",
              `Failed to sync Product Name : ${rootProduct.product_name} to Shopify — ${detail}`,
            );
            return res.status(500).json({
              success: false,
              message: detail,
              detail,
            });
          }
        }

        const syncRow = await SyncProduct.findOne({
          product_id: productId,
          integration_id: integrationId,
          company_id: companyId,
          status: "active",
          deletedAt: null,
        }).lean();

        let step = "init";
        try {
          let remoteProduct = null;
          let remoteId =
            (
              syncRow?.refference_id != null &&
              String(syncRow.refference_id).trim() !== ""
            ) ?
              String(syncRow.refference_id).trim()
            : null;

          if (remoteId) {
            try {
              step = `GET products/${remoteId}`;
              const productResponse = await client.get({
                path: `products/${remoteId}`,
              });
              remoteProduct = productResponse?.body?.product || null;
            } catch (fetchErr) {
              if (isShopifyAuthError(fetchErr)) throw fetchErr;
              console.warn(
                `Shopify product ${remoteId} not found; will try SKU lookup:`,
                describeShopifyError(fetchErr),
              );
              remoteId = null;
            }
          }

          if (!remoteProduct) {
            step = `GraphQL productVariants sku=${sku}`;
            const foundId = await findShopifyProductIdByExactSku(graphql, sku);
            if (foundId) {
              const ownedByOther =
                await isShopifyProductMappedToOtherPosProduct({
                  shopifyProductId: foundId,
                  integrationId,
                  companyId,
                  allowedPosProductIds: [productId],
                });
              if (!ownedByOther) {
                try {
                  step = `GET products/${foundId} (via variant SKU)`;
                  const productResponse = await client.get({
                    path: `products/${foundId}`,
                  });
                  remoteProduct = productResponse?.body?.product || null;
                  if (remoteProduct) remoteId = foundId;
                } catch (fetchErr) {
                  if (isShopifyAuthError(fetchErr)) throw fetchErr;
                  console.warn(
                    "Failed to load Shopify product by variant SKU:",
                    describeShopifyError(fetchErr),
                  );
                }
              }
            }
          }

          if (remoteProduct && remoteId) {
            const updatePayload = buildShopifyProductSyncPayload(
              product,
              integration,
              { mode: "update", syncRow },
            );
            const variantPayload = buildShopifyVariantSyncPayload(
              product,
              integration,
              { mode: "update", syncRow },
            );
            const stockSyncEnabled = isIntegrationSyncEnabled(
              integration,
              "sync_product_stock",
            );

            if (
              !hasSyncPayloadFields(updatePayload) &&
              !variantPayload &&
              !stockSyncEnabled
            ) {
              const keepVariant = remoteProduct?.variants?.[0] || null;
              if (keepVariant?.id) {
                await enableShopifyInventoryItemTracked({
                  client,
                  graphql,
                  variant: keepVariant,
                });
              }
              await recordShopifyProductSyncMapping(
                process,
                companyId,
                productId,
                remoteId,
              );
              await markProcessOutcome(
                process._id,
                "completed",
                `Product Name : ${product.product_name} — no Shopify fields enabled for update.`,
              );
              return res.status(200).json({
                success: true,
                data: remoteProduct,
                message: `Product Name : ${product.product_name} — sync mapping kept; no fields enabled.`,
              });
            }

            let updatedProduct = remoteProduct;
            if (hasSyncPayloadFields(updatePayload)) {
              step = `PUT products/${remoteId}`;
              const updatedResponse = await client.put({
                path: `products/${remoteId}`,
                data: { product: updatePayload },
                type: "application/json",
              });
              updatedProduct = updatedResponse?.body?.product || updatedProduct;
              if (
                Object.prototype.hasOwnProperty.call(updatePayload, "body_html")
              ) {
                await pushShopifyProductDescriptionHtml(
                  graphql,
                  remoteId,
                  updatePayload.body_html,
                );
              }
            }

            const singleVariant =
              updatedProduct?.variants?.[0] ||
              remoteProduct?.variants?.[0] ||
              null;

            if (variantPayload && singleVariant?.id) {
              step = `PUT variants/${singleVariant.id}`;
              const updatedVariant = await client.put({
                path: `variants/${singleVariant.id}`,
                data: {
                  variant: {
                    ...variantPayload,
                    sku,
                    id: singleVariant.id,
                    inventory_management: "shopify",
                  },
                },
                type: "application/json",
              });
              if (updatedVariant?.body?.variant) {
                Object.assign(singleVariant, updatedVariant.body.variant);
              }
            }

            if (singleVariant?.id) {
              await enableShopifyInventoryItemTracked({
                client,
                graphql,
                variant: singleVariant,
              });
            }

            let stockTotals = new Map();
            if (stockSyncEnabled && singleVariant?.id) {
              stockTotals = await resolveShopifyStockTotals(
                [productId],
                companyId,
              );
              const locationId = await resolveShopifyVariantLocation(
                client,
                graphql,
                singleVariant,
              );
              if (locationId) {
                step = `SET inventory for variant ${singleVariant.id}`;
                await setShopifyVariantInventory({
                  client,
                  graphql,
                  variant: singleVariant,
                  quantity: syncStockQuantity(stockTotals, productId),
                  locationId,
                });
              }
            }

            await recordShopifyProductSyncMapping(
              process,
              companyId,
              productId,
              remoteId,
            );

            step = `REPLACE images for product ${remoteId}`;
            await replaceShopifyProductImages(
              client,
              remoteId,
              product,
              integration,
            );

            const updateRemarks =
              `Product Name : ${product.product_name} updated on Shopify` +
              (stockTotals.size ?
                ` (${formatSyncStockFieldRemark(stockTotals, productId)}). `
              : ". ") +
              formatProductSyncFieldRemarks(integration);

            await markProcessOutcome(process._id, "completed", updateRemarks);

            return res.status(200).json({
              success: true,
              data: updatedProduct,
              message: updateRemarks,
            });
          }

          const variantPayload = buildShopifyVariantSyncPayload(
            product,
            integration,
            {
              mode: "create",
              syncRow,
            },
          ) || {
            price: resolveSyncProductPrice(product, syncRow),
            sku,
          };
          if (!variantPayload.sku) variantPayload.sku = sku;
          variantPayload.inventory_management = "shopify";

          const createPayload = buildShopifyProductSyncPayload(
            product,
            integration,
            {
              mode: "create",
              syncRow,
            },
          );
          if (!createPayload.title) {
            createPayload.title = product.product_name || sku;
          }

          step = "POST products";
          const createdProductResponse = await client.post({
            path: "products",
            data: {
              product: {
                ...createPayload,
                status: createPayload.status || "active",
                variants: [variantPayload],
              },
            },
            type: "application/json",
          });

          const createdProduct = createdProductResponse?.body?.product;
          const createdId = createdProduct?.id;
          if (
            createdId &&
            Object.prototype.hasOwnProperty.call(createPayload, "body_html")
          ) {
            await pushShopifyProductDescriptionHtml(
              graphql,
              createdId,
              createPayload.body_html,
            );
          }
          const createdVariant = createdProduct?.variants?.[0] || null;
          if (createdVariant?.id) {
            await enableShopifyInventoryItemTracked({
              client,
              graphql,
              variant: createdVariant,
            });
          }
          await recordShopifyProductSyncMapping(
            process,
            companyId,
            productId,
            createdId,
          );

          if (createdId) {
            step = `REPLACE images for product ${createdId}`;
            await replaceShopifyProductImages(
              client,
              createdId,
              product,
              integration,
            );
          }

          const createRemarks =
            `Product Name : ${product.product_name} created on Shopify. ` +
            formatProductSyncFieldRemarks(integration);

          await markProcessOutcome(
            process._id,
            "completed",
            createRemarks,
          );

          return res.status(201).json({
            success: true,
            data: createdProduct,
            message: createRemarks,
          });
        } catch (error) {
          if (isShopifyAuthError(error)) throw error;
          const detail = describeShopifyError(error);
          console.error(
            `Shopify product sync failed [step: ${step}] for "${product.product_name}" (sku=${sku}):`,
            detail,
          );

          await markProcessOutcome(
            process._id,
            "failed",
            `Failed to sync Product Name : ${product.product_name} to Shopify [step: ${step}] — ${detail}`,
          );

          const errorMessage = formatShopifyErrorPayload(
            error,
            `Failed to sync Product Name : ${product.product_name} to Shopify.`,
          );

          return res.status(500).json({
            success: false,
            step,
            message: errorMessage,
            detail,
            error: errorMessage,
          });
        }
      },
    );
  } catch (error) {
    const errorMessage = formatShopifyErrorPayload(
      error,
      `Failed to sync Product Name : ${product.product_name} to Shopify.`,
    );
    return res.status(500).json({
      success: false,
      message: errorMessage,
      error: errorMessage,
    });
  }
}

/**
 * Push one POS category to Shopify.
 */
async function sync_category(req, res, process) {
  const integration = process?.integration_id;
  const category = process?.category_id;

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!category) {
    return res.status(400).json({
      success: false,
      message:
        "Category is required for sync_category. Set category_id on the process (Admin → Process) or pass ?category_id=<id> on execute-process.",
    });
  }

  try {
    return await runWithShopifyClient(integration, process, async (client) => {
      const title = category.name?.trim();
      if (!title) {
        return res.status(400).json({
          success: false,
          message: "Category name is required to sync with Shopify.",
        });
      }

      const companyId = resolveCompanyId(process);
      const listResponse = await client.get({
        path: "custom_collections",
        query: { title },
      });
      const existing =
        Array.isArray(listResponse?.body?.custom_collections) ?
          listResponse.body.custom_collections
        : [];

      if (existing.length > 0) {
        await upsertSyncCategoryMapping({
          categoryId: category._id,
          integrationId: resolveIntegrationId(process),
          companyId,
          referenceId: existing[0].id,
          createdBy: process.created_by?._id || process.created_by,
        });

        await markProcessOutcome(
          process._id,
          "completed",
          `Category : ${title} already existed on Shopify — skipped creation.`,
        );

        return res.status(200).json({
          success: true,
          data: existing[0],
          message: `Category : ${title} already exists on Shopify.`,
        });
      }

      const createdResponse = await client.post({
        path: "custom_collections",
        data: {
          custom_collection: {
            title,
            body_html: category.description || "",
            published: category.isActive !== false,
          },
        },
        type: "application/json",
      });

      const createdCollection =
        createdResponse?.body?.custom_collection || createdResponse?.body;

      await upsertSyncCategoryMapping({
        categoryId: category._id,
        integrationId: resolveIntegrationId(process),
        companyId,
        referenceId: createdCollection?.id,
        createdBy: process.created_by?._id || process.created_by,
      });

      await markProcessOutcome(
        process._id,
        "completed",
        `Category : ${title} created on Shopify.`,
      );

      return res.status(201).json({
        success: true,
        data: createdCollection,
        message: `Category : ${title} synced to Shopify successfully.`,
      });
    });
  } catch (error) {
    console.error(
      "Shopify category sync failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );

    await markProcessOutcome(
      process._id,
      "failed",
      `Failed to sync Category : ${category.name} to Shopify.`,
    );

    const errorMessage = formatShopifyErrorPayload(
      error,
      `Failed to sync Category : ${category.name} to Shopify.`,
    );

    return res.status(500).json({
      success: false,
      message: errorMessage,
      error: errorMessage,
    });
  }
}

/**
 * Import product vendors from Shopify as POS brands (batch). Store → POS.
 */
async function fetch_brand(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { limit, offset, page } = resolveBatchPagination(process);

  try {
    return await runWithShopifyClient(integration, process, async (client) => {
      const query = { limit, fields: "id,vendor", order: "id asc" };
      if (offset > 0) {
        query.since_id = offset;
      }

      const listResponse = await client.get({ path: "products", query });
      const products =
        Array.isArray(listResponse?.body?.products) ?
          listResponse.body.products
        : [];

      const vendorByKey = new Map();
      for (const product of products) {
        const vendor = String(product?.vendor || "").trim();
        if (vendor) {
          vendorByKey.set(vendor.toLowerCase(), vendor);
        }
      }

      let inserted = 0;
      let skipped = 0;
      let sync_brand_mapped = 0;

      for (const name of vendorByKey.values()) {
        const slug = categorySlugFromName(name);
        const referenceId = `vendor:${slug}`;
        const existing = await findExistingBrand(name, slug, companyId);

        if (existing) {
          skipped += 1;
          const mapped = await upsertSyncBrandMapping({
            brandId: existing._id,
            integrationId: resolveIntegrationId(process),
            companyId,
            referenceId,
            createdBy: process.created_by?._id || process.created_by,
          });
          if (mapped) {
            sync_brand_mapped += 1;
          }
          continue;
        }

        const created = await Brand.create({
          name,
          slug,
          description: name,
          company_id: companyId,
          status: "active",
          created_by: coalesceObjectId(
            process.created_by?._id || process.created_by,
          ),
        });
        inserted += 1;
        const mapped = await upsertSyncBrandMapping({
          brandId: created._id,
          integrationId: resolveIntegrationId(process),
          companyId,
          referenceId,
          createdBy: process.created_by?._id || process.created_by,
        });
        if (mapped) {
          sync_brand_mapped += 1;
        }
      }

      const fetched = products.length;
      const isComplete = fetched < limit;
      const lastRemoteId = fetched > 0 ? products[fetched - 1]?.id : offset;
      const remarks =
        isComplete ?
          `Brand import completed: products scanned ${fetched}, vendors inserted ${inserted}, skipped ${skipped}, sync mapped ${sync_brand_mapped}.`
        : `Batch complete: products scanned ${fetched}, vendors inserted ${inserted}, skipped ${skipped}. Call execute-process again for page ${page + 1}.`;

      return finishFetchBrandBatch(req, res, process, {
        fetched,
        inserted,
        skipped,
        sync_brand_mapped,
        isComplete,
        nextOffset: lastRemoteId || 0,
        remarks,
      });
    });
  } catch (error) {
    console.error(
      "Shopify brand fetch failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );
    const errorMessage = formatShopifyErrorPayload(
      error,
      "Failed to fetch brands from Shopify product vendors.",
    );
    return failFetchBrandBatch(process, res, errorMessage, errorMessage);
  }
}

/**
 * List endpoints sometimes omit nested fulfillments. When Shopify reports a
 * fulfillment status but no tracking is present, load order detail / fulfillments.
 */
async function enrichShopifyOrderFulfillments(remoteOrder, client, graphql) {
  if (!remoteOrder?.id) return remoteOrder;
  if (extractShopifyFulfillmentTracking(remoteOrder)) return remoteOrder;

  // List payloads often omit fulfillments. A tracking number can already be
  // on the Shopify order while fulfillment_status is still empty.
  if (client) {
    try {
      const detailResponse = await client.get({
        path: `orders/${remoteOrder.id}`,
      });
      const full = detailResponse?.body?.order;
      if (Array.isArray(full?.fulfillments) && full.fulfillments.length) {
        remoteOrder.fulfillments = full.fulfillments;
        if (extractShopifyFulfillmentTracking(remoteOrder)) return remoteOrder;
      }

      const fulfillmentsResponse = await client.get({
        path: `orders/${remoteOrder.id}/fulfillments`,
      });
      const list = fulfillmentsResponse?.body?.fulfillments;
      if (Array.isArray(list) && list.length) {
        remoteOrder.fulfillments = list;
        if (extractShopifyFulfillmentTracking(remoteOrder)) return remoteOrder;
      }
    } catch (err) {
      console.warn(
        `[shopify] fulfillments enrich failed for order ${remoteOrder.id}:`,
        err?.message || err,
      );
    }
  }

  await attachShopifyFulfillmentTrackingFromGraphql(graphql, remoteOrder);
  return remoteOrder;
}

/**
 * REST fulfillments often omit the courier and CN that Shopify admin shows.
 * GraphQL `trackingInfo` is the source for "Leopards Courier tracking: KI…".
 */
async function attachShopifyFulfillmentTrackingFromGraphql(graphql, remoteOrder) {
  if (!graphql || !remoteOrder) return remoteOrder;
  if (extractShopifyFulfillmentTracking(remoteOrder)) return remoteOrder;
  const gid = shopifyOrderGid(remoteOrder);
  if (!gid) return remoteOrder;
  const simpleQuery = `query OrderFulfillmentTracking($id: ID!) {
        order(id: $id) {
          fulfillments {
            status
            displayStatus
            createdAt
            updatedAt
            trackingInfo { company number url }
          }
        }
      }`;
  const combinedQuery = `query OrderFulfillmentTracking($id: ID!) {
        order(id: $id) {
          fulfillments {
            status
            displayStatus
            createdAt
            updatedAt
            trackingInfo { company number url }
          }
          fulfillmentOrders(first: 20) {
            nodes {
              fulfillments(first: 10) {
                nodes {
                  status
                  displayStatus
                  createdAt
                  updatedAt
                  trackingInfo { company number url }
                }
              }
            }
          }
        }
      }`;
  try {
    let result;
    try {
      result = await graphql.request(combinedQuery, { variables: { id: gid } });
    } catch (combinedError) {
      result = await graphql.request(simpleQuery, { variables: { id: gid } });
    }
    const orderNode = shopifyGraphqlData(result)?.order;
    const direct = Array.isArray(orderNode?.fulfillments) ? orderNode.fulfillments : [];
    const fromOrders = [];
    const fulfillmentOrders = Array.isArray(orderNode?.fulfillmentOrders?.nodes)
      ? orderNode.fulfillmentOrders.nodes
      : [];
    for (const fulfillmentOrder of fulfillmentOrders) {
      const nested = fulfillmentOrder?.fulfillments?.nodes;
      if (Array.isArray(nested)) fromOrders.push(...nested);
    }
    const nodes = [...direct, ...fromOrders];
    if (!nodes.length) return remoteOrder;
    remoteOrder.fulfillments = nodes.map((node) => {
      const display = String(node?.displayStatus || "")
        .trim()
        .toLowerCase();
      const shipmentStatus = {
        in_transit: "in_transit",
        out_for_delivery: "out_for_delivery",
        delivered: "delivered",
        attempted_delivery: "attempted_delivery",
        confirmed: "confirmed",
        label_printed: "label_printed",
        label_purchased: "label_purchased",
        ready_for_pickup: "ready_for_pickup",
        failure: "failure",
        picked_up: "in_transit",
      }[display] || "";
      const status = String(node?.status || "success").trim().toLowerCase();
      return {
        status: status === "canceled" ? "cancelled" : status,
        shipment_status: shipmentStatus,
        created_at: node?.createdAt,
        updated_at: node?.updatedAt,
        tracking_info: Array.isArray(node?.trackingInfo) ? node.trackingInfo : [],
      };
    });
  } catch (err) {
    console.warn(
      `[shopify] GraphQL fulfillment tracking failed for order ${remoteOrder.id}:`,
      err?.message || err,
    );
  }
  return remoteOrder;
}

/** Products the order import creates wait in POS until someone activates them. */
const ORDER_IMPORT_PRODUCT_STATUS = "inactive";

/** Shopify ids on an order line: `productId:variantId`, or whichever id is present. */
function shopifyOrderLineReferenceId(line) {
  const productId = String(line?.product_id ?? "").trim();
  const variantId = String(line?.variant_id ?? "").trim();
  const productNumeric = /^\d+$/.test(productId) ? productId : "";
  const variantNumeric = /^\d+$/.test(variantId) ? variantId : "";
  if (productNumeric && variantNumeric) return `${productNumeric}:${variantNumeric}`;
  if (productNumeric) return productNumeric;
  if (variantNumeric) return variantNumeric;
  return "";
}

/** Products already saved from an earlier fetch: attach Shopify ids if still missing. */
async function linkExistingShopifyOrderLineProducts(remoteOrder, ctx) {
  const lines = Array.isArray(remoteOrder?.line_items) ? remoteOrder.line_items : [];
  for (const line of lines) {
    if (!shopifyOrderLineReferenceId(line) || !(Number(line?.quantity) > 0)) {
      continue;
    }
    let product = await resolvePosProductForRemoteLine({
      integrationId: resolveIntegrationId(ctx?.process),
      companyId: ctx?.companyId,
      remoteProductId: line?.product_id,
      remoteVariantId: line?.variant_id,
      sku: line?.sku,
      name: line?.name,
      store: "shopify",
    });
    if (!product?._id || isPosVariableProduct(product)) {
      const created = await resolveMissingShopifyOrderLineProduct(
        line,
        product,
        ctx,
      );
      if (created?._id) product = created;
    }
    if (product?._id) {
      await ensureShopifyOrderLineWebsiteId(product, line, ctx);
    }
  }
}

async function resolveShopifyOrderLinePosProduct(line, ctx) {
  let product = await resolvePosProductForRemoteLine({
    integrationId: resolveIntegrationId(ctx?.process),
    companyId: ctx?.companyId,
    remoteProductId: line?.product_id,
    remoteVariantId: line?.variant_id,
    sku: line?.sku,
    name: line?.name,
    store: "shopify",
  });
  if (typeof ctx?.resolveMissingLineProduct === "function") {
    const replacement = await ctx.resolveMissingLineProduct(line, product);
    if (replacement?._id) product = replacement;
  }
  if (!product?._id || isPosVariableProduct(product)) {
    return null;
  }
  return product;
}

/**
 * Existing POS orders keep their saved line products on pull/fetch.
 * Rematch those lines to the Shopify product + variant id so a wrong
 * SKU match from an earlier import can be corrected.
 */
async function rematchExistingShopifyOrderLines(existing, remoteOrder, ctx) {
  if (!existing?._id) {
    return { rematched: 0 };
  }

  const posLines = await OrderItem.find({
    order_id: existing._id,
    status: "active",
    deletedAt: null,
  }).lean();
  if (!posLines.length) {
    return { rematched: 0 };
  }

  const remoteLines = (
    Array.isArray(remoteOrder?.line_items) ? remoteOrder.line_items : []
  ).filter((line) => Number(line?.quantity) > 0);

  const resolvedRemote = [];
  for (const line of remoteLines) {
    const product = await resolveShopifyOrderLinePosProduct(line, ctx);
    resolvedRemote.push({
      line,
      product,
      name: String(line?.name || line?.title || "").trim(),
      qty: Number(line?.quantity) || 0,
      price: Number(line?.price) || 0,
    });
  }

  const pairs = pairPosLinesToRemoteLines(posLines, resolvedRemote);
  let rematched = 0;
  for (const pair of pairs) {
    const product = pair.remote?.product;
    if (!product?._id) continue;
    const nextName = String(
      pair.remote?.name || product.product_name || pair.pos?.name || "Item",
    ).trim();
    const sameProduct = String(pair.pos?.product_id) === String(product._id);
    const sameName = String(pair.pos?.name || "").trim() === nextName;
    if (sameProduct && sameName) continue;

    await OrderItem.updateOne(
      { _id: pair.pos._id },
      {
        $set: {
          product_id: product._id,
          name: nextName,
          origin_company_id:
            coalesceObjectId(product.fetch_from_company_id) ||
            pair.pos.origin_company_id ||
            ctx.companyId,
        },
      },
    );
    rematched += 1;
  }

  if (rematched > 0) {
    await invalidateModuleListCaches(ctx.companyId, "order");
    await invalidateModuleListCaches(ctx.companyId, "order_item");
    if (ctx.stats) {
      ctx.stats.lines_rematched = (ctx.stats.lines_rematched || 0) + rematched;
    }
  }

  return { rematched };
}

/**
 * A product created (or matched) while importing an order still needs its
 * Shopify product and variant ids on sync_product. Variable parents keep the
 * product id written when they were imported; this fills a missing link only.
 */
/** Variable parent keeps the Shopify product id, separate from each variant id. */
async function ensureShopifyParentWebsiteId(parent, shopifyProductId, ctx) {
  if (!parent?._id || !ctx?.process || !shopifyProductId) {
    return;
  }
  const integrationId = resolveIntegrationId(ctx.process);
  const companyId = ctx.companyId;
  if (!integrationId || !companyId) {
    return;
  }
  const mapped = await SyncProduct.findOne({
    product_id: parent._id,
    integration_id: integrationId,
    company_id: companyId,
    deletedAt: null,
  })
    .select("refference_id")
    .lean();
  if (String(mapped?.refference_id || "").trim()) {
    return;
  }
  await recordShopifyProductSyncMapping(
    ctx.process,
    companyId,
    parent._id,
    String(shopifyProductId),
    ctx.stats,
  );
}

async function ensureShopifyOrderLineWebsiteId(posProduct, line, ctx) {
  if (!posProduct?._id || !ctx?.process || isPosVariableProduct(posProduct)) {
    return;
  }
  const referenceId = shopifyOrderLineReferenceId(line);
  const integrationId = resolveIntegrationId(ctx.process);
  const companyId = ctx.companyId;
  if (!referenceId || !integrationId || !companyId) {
    return;
  }
  const mapped = await SyncProduct.findOne({
    product_id: posProduct._id,
    integration_id: integrationId,
    company_id: companyId,
    deletedAt: null,
  })
    .select("refference_id")
    .lean();
  if (String(mapped?.refference_id || "").trim()) {
    return;
  }
  await recordShopifyProductSyncMapping(
    ctx.process,
    companyId,
    posProduct._id,
    referenceId,
    ctx.stats,
  );
}

/**
 * When the order was placed on Shopify. `processed_at` is the date Shopify
 * admin shows; it only differs from `created_at` for orders imported into
 * Shopify with an earlier date.
 */
function shopifyOrderPlacedAt(remoteOrder) {
  for (const value of [remoteOrder?.processed_at, remoteOrder?.created_at]) {
    const date = value ? new Date(value) : null;
    if (date && !Number.isNaN(date.getTime())) {
      return date;
    }
  }
  return null;
}

/** Give an already-imported order (and its lines) Shopify's order date. */
async function syncShopifyOrderPlacedAt(existing, remoteOrder) {
  const placedAt = shopifyOrderPlacedAt(remoteOrder);
  if (!placedAt || !existing?._id) {
    return false;
  }
  if (
    existing.createdAt &&
    new Date(existing.createdAt).getTime() === placedAt.getTime()
  ) {
    return false;
  }
  // Mongoose treats timestamps.createdAt as immutable on updates.
  await Order.collection.updateOne(
    { _id: existing._id },
    { $set: { createdAt: placedAt } },
  );
  await OrderItem.collection.updateMany(
    { order_id: existing._id },
    { $set: { createdAt: placedAt } },
  );
  return true;
}

function isPosVariableProduct(product) {
  return String(product?.product_type || "").trim().toLowerCase() === "variable";
}

/**
 * Shopify product for an order line, or null when Shopify has none (404).
 * Any other failure throws with `shopifyLookupFailed`, so the order import
 * fails and is retried instead of adding a product with no store link.
 */
async function fetchShopifyProductForOrderLine(client, shopifyProductId) {
  if (!client || !shopifyProductId) {
    return null;
  }
  try {
    const response = await client.get({
      path: `products/${shopifyProductId}`,
      // The client waits and retries 429 / 503 responses.
      tries: 4,
    });
    return response?.body?.product || null;
  } catch (error) {
    const status = Number(error?.response?.code ?? error?.response?.statusCode);
    if (status === 404) {
      return null;
    }
    error.shopifyLookupFailed = true;
    throw error;
  }
}

async function findShopifyProductIdByExactTitle(graphql, title) {
  const trimmed = String(title || "").trim();
  if (!graphql || !trimmed) return null;
  const escaped = trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  try {
    const result = await graphql.request(
      `query ProductsByTitle($query: String!) {
        products(first: 10, query: $query) {
          nodes { id legacyResourceId title }
        }
      }`,
      { variables: { query: `title:"${escaped}"` } },
    );
    const nodes = shopifyGraphqlData(result)?.products?.nodes || [];
    const wanted = trimmed.toLowerCase();
    const matches = nodes.filter(
      (row) => String(row?.title || "").trim().toLowerCase() === wanted,
    );
    // Several products share the title: no way to tell which was ordered.
    if (matches.length !== 1) return null;
    return (
      shopifyGidNumericId(matches[0].legacyResourceId) ||
      shopifyGidNumericId(matches[0].id)
    );
  } catch (err) {
    if (isShopifyAuthError(err)) throw err;
    console.warn(
      `Shopify GraphQL title lookup failed for "${trimmed}":`,
      describeShopifyError(err),
    );
    return null;
  }
}

/**
 * Order lines carry no product_id for custom items and for products deleted
 * (or deleted and re-created) on Shopify. Find the product by the line's SKU,
 * then by its exact title, and the variant by SKU or variant title.
 */
async function locateShopifyVariantForUnlinkedLine(line, { client, graphql }) {
  const sku = String(line?.sku || "").trim();
  const title = String(line?.title || "").trim();
  const variantTitle = String(line?.variant_title || "").trim();

  const productId =
    (sku && (await findShopifyProductIdByExactSku(graphql, sku))) ||
    (title && (await findShopifyProductIdByExactTitle(graphql, title))) ||
    null;
  if (!productId) {
    return null;
  }

  const remoteProduct = await fetchShopifyProductForOrderLine(
    client,
    Number(productId),
  );
  const variants =
    Array.isArray(remoteProduct?.variants) ? remoteProduct.variants : [];
  const same = (a, b) =>
    String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
  const variant =
    (sku && variants.find((row) => same(row?.sku, sku))) ||
    (variantTitle && variants.find((row) => same(row?.title, variantTitle))) ||
    (!variantTitle && variants.length === 1 ? variants[0] : null);
  if (!variant?.id) {
    return null;
  }
  return { productId: Number(productId), variantId: Number(variant.id) };
}

/**
 * POS variable parent for a Shopify product: the line's resolved product when
 * it is the parent, else the parent of any variation already mapped to it.
 */
async function resolveShopifyOrderLineParent(
  resolvedProduct,
  shopifyProductId,
  { companyId, process },
) {
  if (resolvedProduct) {
    return isPosVariableProduct(resolvedProduct) ? resolvedProduct : null;
  }

  const integrationId = resolveIntegrationId(process);
  if (!integrationId) {
    return null;
  }
  const sibling = await SyncProduct.findOne({
    integration_id: integrationId,
    company_id: companyId,
    refference_id: { $regex: `^${shopifyProductId}:` },
    status: "active",
    deletedAt: null,
  }).lean();
  if (!sibling?.product_id) {
    return null;
  }

  const child = await Product.findOne({
    _id: coalesceObjectId(sibling.product_id),
    deletedAt: null,
  })
    .select("parent_product_id")
    .lean();
  const parentId = coalesceObjectId(child?.parent_product_id);
  if (!parentId) {
    return null;
  }
  const parent = await Product.findOne({
    _id: parentId,
    company_id: companyId,
    deletedAt: null,
  }).lean();
  return isPosVariableProduct(parent) ? parent : null;
}

/**
 * A Shopify order line for a variant POS doesn't have yet only matches the
 * variable parent (by Shopify product id), or nothing. Add the variation under
 * that parent and map it, so the order line, stock and later orders use it.
 */
async function ensureShopifyOrderLineVariation(line, resolvedProduct, ctx) {
  const shopifyProductId = Number(line?.product_id);
  const variantId = Number(line?.variant_id);
  if (!shopifyProductId || !variantId || !ctx?.process) {
    return null;
  }
  const { companyId, process, client, stats } = ctx;

  const parent = await resolveShopifyOrderLineParent(
    resolvedProduct,
    shopifyProductId,
    ctx,
  );
  if (!parent) {
    return null;
  }
  await ensureShopifyParentWebsiteId(parent, shopifyProductId, ctx);

  const remoteProduct = await fetchShopifyProductForOrderLine(
    client,
    shopifyProductId,
  );

  const parentName =
    String(parent.product_name || "").trim() ||
    String(remoteProduct?.title || "").trim();
  const remoteVariants =
    Array.isArray(remoteProduct?.variants) ? remoteProduct.variants : [];
  // Product deleted on Shopify: build the variant from the order line.
  const variant = remoteVariants.find((row) => Number(row?.id) === variantId) || {
    id: variantId,
    option1: line?.variant_title,
    sku: line?.sku,
    price: line?.price,
  };
  if (!parentName || !formatShopifyVariantLabel(variant)) {
    return null;
  }

  const shopifyReferenceId = `${shopifyProductId}:${variantId}`;
  const variationName = buildShopifyVariationProductName(parentName, variant);
  const remoteSku = String(variant?.sku || "").trim();

  // Variation already in POS: match the Shopify product + variant id first.
  // SKU is not used here because different colors can share one SKU.
  const existing =
    (await findPosProductBySyncReference(
      resolveIntegrationId(process),
      companyId,
      shopifyReferenceId,
    )) ||
    (await findExistingProductByName(variationName, companyId));
  if (existing?._id) {
    if (isPosVariableProduct(existing)) {
      return null;
    }
    const mapped = await SyncProduct.findOne({
      product_id: existing._id,
      integration_id: resolveIntegrationId(process),
      company_id: companyId,
      deletedAt: null,
    }).lean();
    if (!mapped) {
      await recordShopifyProductSyncMapping(
        process,
        companyId,
        existing._id,
        shopifyReferenceId,
        null,
      );
    }
    return existing;
  }

  const parentSku =
    String(parent.sku || "").trim() || `shopify-${shopifyProductId}`;
  const variationPrice = mapShopifyVariantPrice(variant);
  const posId = await upsertShopifyProductRow({
    remoteProduct: remoteProduct || {
      title: parentName,
      body_html: parent.product_description || "",
    },
    variant,
    name: variationName,
    sku:
      remoteSku ||
      buildShopifyVariationSku(parentSku, shopifyProductId, variantId),
    productType: "Single",
    productPrice:
      variationPrice > 0 ? variationPrice : Number(parent.product_price) || 0,
    categoryIds: Array.isArray(parent.category_id) ? parent.category_id : [],
    parentProductId: parent._id,
    companyId,
    process,
    stats: {},
    shopifyReferenceId,
    isVariation: true,
    warehouseId: null,
    client,
    createStatus: ORDER_IMPORT_PRODUCT_STATUS,
  });
  if (!posId) {
    return null;
  }

  if (stats) {
    stats.variations_created = (stats.variations_created || 0) + 1;
  }
  await invalidateModuleListCaches(companyId, "product");
  return Product.findById(posId).lean();
}

/**
 * Nothing in POS matches the order line: import the Shopify product the same
 * way Fetch products does, then use it for the line. When Shopify has no
 * product for the line (custom item, or deleted since), create one from the
 * line itself.
 */
async function importShopifyOrderLineProduct(line, ctx) {
  if (!ctx?.process) {
    return null;
  }
  const { companyId, process, client, stats } = ctx;
  const importStats = { inserted: 0, updated: 0 };

  const remoteProduct = await fetchShopifyProductForOrderLine(
    client,
    Number(line?.product_id),
  );
  if (remoteProduct?.id) {
    const categoryIds = await resolvePosCategoryIdsFromShopifyProduct(
      remoteProduct,
      client,
      { companyId, process, stats: {} },
    );
    const variants =
      Array.isArray(remoteProduct.variants) ? remoteProduct.variants : [];
    await importShopifyProductToPos(remoteProduct, {
      companyId,
      process,
      stats: importStats,
      productPrice: mapShopifyVariantPrice(variants[0]),
      categoryIds,
      warehouseId: null,
      client,
      createStatus: ORDER_IMPORT_PRODUCT_STATUS,
    });
  } else {
    const name = String(line?.name || line?.title || "").trim();
    if (!name) {
      return null;
    }
    const lineReferenceId = shopifyOrderLineReferenceId(line);
    console.warn(
      `[fetch_order] Shopify has no product body for line "${name}" (product_id ${line?.product_id ?? "none"}, variant_id ${line?.variant_id ?? "none"}, sku ${line?.sku || "none"}); adding it to POS${lineReferenceId ? ` linked as ${lineReferenceId}` : " without a store link"}`,
    );
    await upsertShopifyProductRow({
      remoteProduct: { title: name },
      variant: line?.variant_id
        ? {
            id: line.variant_id,
            option1: line?.variant_title,
            sku: line?.sku,
            price: line?.price,
          }
        : null,
      name,
      sku: String(line?.sku || "").trim(),
      productType: "Single",
      productPrice: Number(line?.price) || 0,
      categoryIds: [],
      parentProductId: null,
      companyId,
      process,
      stats: importStats,
      shopifyReferenceId: lineReferenceId,
      isVariation: false,
      warehouseId: null,
      client,
      createStatus: ORDER_IMPORT_PRODUCT_STATUS,
    });
  }

  const created =
    (importStats.inserted || 0) + (importStats.variations_inserted || 0);
  if (stats && created) {
    stats.products_created = (stats.products_created || 0) + created;
  }
  await invalidateModuleListCaches(companyId, "product");

  return resolvePosProductForRemoteLine({
    integrationId: resolveIntegrationId(process),
    companyId,
    remoteProductId: line?.product_id,
    remoteVariantId: line?.variant_id,
    sku: line?.sku,
    name: line?.name,
    store: "shopify",
  });
}

/**
 * Order line hook for buildPosOrderLineItemsFromRemote: add what POS is
 * missing — the variation when only the variable parent matched, or the whole
 * product when nothing did. A failure here only skips the line, as before.
 */
async function resolveMissingShopifyOrderLineProduct(line, resolvedProduct, ctx) {
  if (resolvedProduct && !isPosVariableProduct(resolvedProduct)) {
    await ensureShopifyOrderLineWebsiteId(resolvedProduct, line, ctx);
    return null;
  }
  let orderLine = line;
  try {
    let posProduct = resolvedProduct;
    if (!Number(line?.product_id)) {
      const located = await locateShopifyVariantForUnlinkedLine(line, ctx);
      if (located) {
        orderLine = {
          ...line,
          product_id: located.productId,
          variant_id: located.variantId,
        };
        posProduct = await resolvePosProductForRemoteLine({
          integrationId: resolveIntegrationId(ctx.process),
          companyId: ctx.companyId,
          remoteProductId: located.productId,
          remoteVariantId: located.variantId,
          store: "shopify",
        });
        if (posProduct && !isPosVariableProduct(posProduct)) {
          await ensureShopifyOrderLineWebsiteId(posProduct, orderLine, ctx);
          return posProduct;
        }
      }
    }

    const variation = await ensureShopifyOrderLineVariation(
      orderLine,
      posProduct,
      ctx,
    );
    if (variation || posProduct) {
      const linked =
        variation ||
        (posProduct && !isPosVariableProduct(posProduct) ? posProduct : null);
      if (linked?._id) {
        await ensureShopifyOrderLineWebsiteId(linked, orderLine, ctx);
      }
      return variation || posProduct;
    }
    let created = await importShopifyOrderLineProduct(orderLine, ctx);
    if (created && isPosVariableProduct(created)) {
      const variation = await ensureShopifyOrderLineVariation(
        orderLine,
        created,
        ctx,
      );
      if (variation?._id) {
        created = variation;
      }
    }
    if (created?._id && !isPosVariableProduct(created)) {
      await ensureShopifyOrderLineWebsiteId(created, orderLine, ctx);
    }
    return created;
  } catch (error) {
    if (error?.shopifyLookupFailed || isShopifyAuthError(error)) {
      throw error;
    }
    console.warn(
      `[fetch_order] Could not add POS product for Shopify line ${line?.id} (${line?.name}):`,
      error?.message || error,
    );
    return null;
  }
}

/**
 * Import one Shopify order, then mark a matching abandoned checkout recovered
 * (checkout_id / checkout_token / cart_token / unique email). Recovery is
 * best-effort and never blocks or fails the import.
 */
async function importShopifyOrderToPos(remoteOrder, orderCtx) {
  const result = await importShopifyOrderToPosInner(remoteOrder, orderCtx);
  try {
    const companyId = orderCtx?.companyId;
    const integrationId = resolveIntegrationId(orderCtx?.process);
    const externalRef = orderExternalRef("shopify", remoteOrder?.id);
    if (companyId && integrationId && externalRef) {
      const posOrder = await findExistingImportedOrder(companyId, {
        externalRef,
        integrationId,
        integrationOrderId: resolveIntegrationOrderId("shopify", remoteOrder, remoteOrder?.id),
      });
      if (posOrder?._id) {
        await require("../utils/abandonedCheckoutSync").safeRecoverForOrder({
          companyId,
          integrationId,
          posOrderId: posOrder._id,
          remoteOrder,
        });
      }
    }
  } catch (err) {
    console.warn("[abandoned-checkout] post-import recovery skipped:", err?.message || err);
  }
  return result;
}

async function importShopifyOrderToPosInner(remoteOrder, orderCtx) {
  const allowRemoteProductCreate = orderCtx?.allowRemoteProductCreate !== false;
  const ctx = {
    ...orderCtx,
    resolveMissingLineProduct:
      allowRemoteProductCreate ?
        (line, product) =>
          resolveMissingShopifyOrderLineProduct(line, product, orderCtx)
      : async () => null,
  };
  await enrichShopifyOrderFulfillments(remoteOrder, ctx?.client, ctx?.graphql);
  await attachShopifyOrderNote(ctx?.graphql, remoteOrder);
  const { companyId, process, stats, req } = ctx;
  const logCtx = { req, process, companyId };
  const integrationId = resolveIntegrationId(process);
  const remoteId = remoteOrder?.id;
  const externalRef = orderExternalRef("shopify", remoteId);
  const integrationOrderId = resolveIntegrationOrderId(
    "shopify",
    remoteOrder,
    remoteId,
  );

  if (!externalRef) {
    recordOrderSkip(
      stats,
      {
        store: "shopify",
        remote_id: remoteId,
        order_number: remoteOrder?.order_number,
        reason: "missing_remote_id",
        detail: "Shopify order has no id",
      },
      logCtx,
    );
    return;
  }

  const existing = await findExistingImportedOrder(companyId, {
    externalRef,
    integrationId,
    integrationOrderId,
  });
  if (existing) {
    if (!existing.customer_id) {
      const contact = shopifyOrderContact(remoteOrder);
      const backfillCustomerId = await findOrCreatePosCustomerFromBilling({
        name: contact.name || existing.name || "",
        email: contact.email || existing.email || "",
        phone: contact.phone || existing.phone || "",
        companyId,
        createdBy: process.created_by?._id || process.created_by,
      });
      if (backfillCustomerId) {
        await Order.updateOne(
          { _id: existing._id },
          { $set: { customer_id: backfillCustomerId } },
        );
      }
    }

    const beforeCn = String(existing.courier_tracking_number || "").trim();
    const beforeStatus = String(existing.order_status || "").trim();
    const beforeWebsite = String(existing.order_website_status || "").trim();

    await updatePosOrderFromRemote(existing, remoteOrder, "shopify", {
      companyId,
      process,
      integrationId,
    });

    const refreshed = await Order.findById(existing._id)
      .select(
        "courier_tracking_number order_status order_website_status",
      )
      .lean();
    const afterCn = String(refreshed?.courier_tracking_number || "").trim();
    const trackingOrStatusChanged =
      afterCn !== beforeCn ||
      String(refreshed?.order_status || "").trim() !== beforeStatus ||
      String(refreshed?.order_website_status || "").trim() !== beforeWebsite;
    const remoteTracking = extractShopifyFulfillmentTracking(remoteOrder);
    const trackingNote =
      afterCn && afterCn !== beforeCn
        ? `tracking updated to ${afterCn}`
        : afterCn
          ? "tracking not updated"
          : remoteTracking?.tracking_number
            ? "tracking not updated"
            : "tracking not found on Shopify";
    if (!Array.isArray(stats.tracking_notes)) stats.tracking_notes = [];
    stats.tracking_notes.push(
      `shopify #${remoteOrder?.order_number || remoteId}: ${trackingNote}`,
    );

    const backfill = await backfillPosOrderLinesIfEmpty(
      existing,
      remoteOrder,
      "shopify",
      ctx,
    );
    await linkExistingShopifyOrderLineProducts(remoteOrder, ctx);
    const rematch = await rematchExistingShopifyOrderLines(
      existing,
      remoteOrder,
      ctx,
    );
    const dateFixed = await syncShopifyOrderPlacedAt(existing, remoteOrder);
    if (
      backfill?.backfilled ||
      trackingOrStatusChanged ||
      dateFixed ||
      rematch?.rematched
    ) {
      stats.updated = (stats.updated || 0) + 1;
      return;
    }
    recordOrderSkip(
      stats,
      {
        store: "shopify",
        remote_id: remoteId,
        order_number: remoteOrder?.order_number,
        reason: "already_imported",
        detail:
          `${existing.order_no ? `POS ${existing.order_no}` : `POS order ${existing._id}`}; ${trackingNote}`,
      },
      logCtx,
    );
    return;
  }

  const {
    orderItemsPayload,
    linesSubtotal,
    linesSkipped,
    remoteBillableLines,
  } = await buildPosOrderLineItemsFromRemote(remoteOrder, "shopify", ctx);

  const {
    name: resolvedName,
    email: customerEmail,
    phone: customerPhone,
  } = shopifyOrderContact(remoteOrder);

  const discount = Number(remoteOrder?.total_discounts) || 0;
  const shipment =
    Number(remoteOrder?.total_shipping_price_set?.shop_money?.amount) ||
    Number(remoteOrder?.total_shipping_price_set?.presentment_money?.amount) ||
    0;

  const customerId = await findOrCreatePosCustomerFromBilling({
    name: resolvedName,
    email: customerEmail,
    phone: customerPhone,
    companyId,
    createdBy: process.created_by?._id || process.created_by,
  });

  const addressFields = mapRemoteOrderAddressFields(remoteOrder, "shopify");

  const orderPayload = {
    name: resolvedName || `Shopify #${remoteOrder?.order_number || remoteId}`,
    email: customerEmail,
    phone: customerPhone,
    address: addressFields.address,
    city: addressFields.city,
    state: addressFields.state,
    zip: addressFields.zip,
    country: addressFields.country,
    description: externalRef,
    note: remoteOrderCustomerNote(remoteOrder, "shopify"),
    integration_order_id: integrationOrderId,
    discount,
    shipment,
    lines_subtotal: linesSubtotal,
    amount_received: Number(remoteOrder?.total_price) || 0,
    order_status: resolveFetchOrderImportStatus({
      linesSkipped,
      linesInserted: orderItemsPayload.length,
      remoteBillableLines,
      remoteOrder,
      store: "shopify",
    }),
    order_type: "website",
    order_website_status: resolveOrderWebsiteStatus(remoteOrder, "shopify"),
    transaction_number: generateTransactionNumber(),
    integration_id: integrationId,
    company_id: companyId,
    created_by: coalesceObjectId(process.created_by?._id || process.created_by),
    status: "active",
  };
  const placedAt = shopifyOrderPlacedAt(remoteOrder);
  if (placedAt) {
    orderPayload.createdAt = placedAt;
  }
  const incompleteAddress = isIncompleteOrderAddress(addressFields);
  if (incompleteAddress) {
    orderPayload.tags = ["incomplete_address"];
  }
  const { accountId: paymentAccountId } =
    await resolveShopifyPosPaymentAccountId(companyId, remoteOrder);
  if (paymentAccountId) {
    orderPayload.payment_method_accounts_id = paymentAccountId;
  }
  if (customerId) {
    orderPayload.customer_id = customerId;
  }

  const remoteTracking = extractShopifyFulfillmentTracking(remoteOrder);
  const trackingFields = buildPosTrackingFieldsFromShopify(remoteTracking);
  Object.assign(orderPayload, trackingFields);
  if (remoteTracking?.courier_name) {
    const courierId = await resolveCompanyCourierId(
      companyId,
      remoteTracking.courier_name,
      process.created_by?._id || process.created_by,
    );
    if (courierId) orderPayload.courier_id = courierId;
  }

  const createdResult = await createImportedPosOrderOrGetExisting(orderPayload);
  if (!createdResult.created) {
    // Race: another request inserted the header first. Still backfill lines.
    const raced = createdResult.order;
    if (raced?._id) {
      await updatePosOrderFromRemote(raced, remoteOrder, "shopify", {
        companyId,
        process,
        integrationId,
      });
      const backfill = await backfillPosOrderLinesIfEmpty(
        raced,
        remoteOrder,
        "shopify",
        ctx,
      );
      await linkExistingShopifyOrderLineProducts(remoteOrder, ctx);
      const rematch = await rematchExistingShopifyOrderLines(
        raced,
        remoteOrder,
        ctx,
      );
      await syncShopifyOrderPlacedAt(raced, remoteOrder);
      if (backfill?.backfilled || rematch?.rematched) {
        stats.updated = (stats.updated || 0) + 1;
        return;
      }
    }
    recordOrderSkip(
      stats,
      {
        store: "shopify",
        remote_id: remoteId,
        order_number: remoteOrder?.order_number,
        reason: "already_imported",
        detail:
          raced?.order_no ?
            `POS ${raced.order_no} (duplicate key)`
          : `POS order ${raced?._id} (duplicate key)`,
      },
      logCtx,
    );
    return;
  }
  const order = createdResult.order;

  if (remoteTracking?.tracking_number) {
    await upsertImportedCourierShipmentFromTracking({
      companyId,
      orderId: order._id,
      tracking: remoteTracking,
      createdBy: process.created_by?._id || process.created_by,
    });
  }

  // Belt-and-suspenders: create payload tags have been dropped in some runs;
  // $addToSet after insert always persists the OMS incomplete_address tag.
  if (incompleteAddress) {
    await applyIncompleteAddressTagIfNeeded(order._id, addressFields);
  }

  await recordOrderStatusUpdate({
    orderId: order._id,
    orderStatus: order.order_status || orderPayload.order_status || "placed",
    companyId,
    userId: orderPayload.created_by,
    source: "import",
  });

  for (const item of orderItemsPayload) {
    await OrderItem.create({
      ...item,
      order_id: order._id,
      createdAt: order.createdAt,
    });
    stats.lines_inserted += 1;
  }

  if (orderItemsPayload.length > 0) {
    await applyFetchOrderOutboundInventory({
      req,
      process,
      companyId,
      order,
      lines: orderItemsPayload.map((item) => ({
        product_id: item.product_id,
        qty: item.qty,
        price: item.price,
      })),
      store: "shopify",
      stats,
    });
  }

  stats.inserted += 1;

  if (req) {
    void logFetchOrderImported(req, {
      process,
      companyId,
      store: "shopify",
      remoteId,
      orderNumber: remoteOrder?.order_number,
      posOrderId: order._id,
      posOrderNo: order.order_no,
      lineCount: orderItemsPayload.length,
    });
  }
}

/**
 * Load a Shopify order by REST id, or by order name (#1001) when the POS
 * reference is `integration_order_id` / order_number.
 */
async function fetchShopifyRemoteOrder(client, remoteId) {
  const id = String(remoteId || "").replace(/^#/, "").trim();
  if (!id) return null;

  try {
    const detailResponse = await client.get({
      path: `orders/${id}`,
    });
    if (detailResponse?.body?.order?.id) {
      return detailResponse.body.order;
    }
  } catch (_) {
    // Order number (e.g. 1001) is not the REST id — look up by name.
  }

  const listResponse = await client.get({
    path: "orders",
    query: {
      name: `#${id}`,
      status: "any",
      limit: 1,
    },
  });
  const orders = Array.isArray(listResponse?.body?.orders)
    ? listResponse.body.orders
    : [];
  return orders[0] || null;
}

/**
 * Pull one Shopify order into POS — same path as webhook import so existing
 * empty orders get line-item backfill (create products when missing).
 */
async function pullShopifyOrderToPos(remoteOrder, ctx) {
  await importShopifyOrderToPos(remoteOrder, {
    ...ctx,
    allowRemoteProductCreate: ctx?.allowRemoteProductCreate !== false,
  });
}

/**
 * Pull orders from Shopify into POS (batch or single). Updates existing POS rows.
 */
async function pull_order(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);
  const posOrder = process?.order_id;

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  try {
    return await runWithShopifyClient(integration, process, async (client, _integration, graphql) => {
      const stats = createPullOrderStats();
      const importCtx = { companyId, process, stats, req, graphql, client };

      if (posOrder) {
        const remoteId = resolveRemoteOrderIdFromPosOrder(posOrder, "shopify");
        if (!remoteId) {
          return res.status(400).json({
            success: false,
            message:
              "POS order has no Shopify reference (description or integration_order_id).",
          });
        }

        const remote = await fetchShopifyRemoteOrder(client, remoteId);
        if (!remote?.id) {
          return res.status(404).json({
            success: false,
            message: `Shopify order ${remoteId} not found.`,
          });
        }
        await attachShopifyOrderNote(graphql, remote);
        if (!String(remote.note || "").trim()) {
          console.warn(
            "[shopify pull] Shopify order has no note after REST/GraphQL",
            { remoteId, shopifyId: remote.id, graphql: Boolean(graphql) },
          );
        } else {
          console.log("[shopify pull] received note", {
            remoteId: String(remote.id),
            note: String(remote.note).slice(0, 120),
          });
        }

        try {
          await pullShopifyOrderToPos(remote, importCtx);
        } catch (err) {
          recordOrderSkip(
            stats,
            {
              store: "shopify",
              remote_id: remoteId,
              order_number: remote?.order_number,
              reason: "import_error",
              detail: err?.message || String(err),
            },
            importCtx,
          );
        }

        const {
          inserted,
          updated,
          skipped,
          lines_inserted,
          lines_skipped,
          skipped_orders,
        } = stats;
        const remarks = formatPullOrderBatchRemarks({
          fetched: 1,
          inserted,
          updated,
          skipped,
          lines_inserted,
          lines_skipped,
          skipped_orders,
          tracking_notes: stats.tracking_notes,
          isComplete: true,
          page: 1,
        });

        return finishPullOrderBatch(req, res, process, {
          fetched: 1,
          inserted,
          updated,
          skipped,
          lines_inserted,
          lines_skipped,
          skipped_orders,
          isComplete: true,
          remarks,
        });
      }

      const { limit, offset, page } = resolveBatchPagination(process);
      const query = {
        limit,
        status: "any",
        order: "id asc",
      };
      if (offset > 0) {
        query.since_id = offset;
      }

      // tries: the client retries dropped connections and 429 / 503 answers.
      const listResponse = await client.get({ path: "orders", query, tries: 3 });
      const remoteOrders =
        Array.isArray(listResponse?.body?.orders) ?
          listResponse.body.orders
        : [];

      for (const remote of remoteOrders) {
        try {
          await pullShopifyOrderToPos(remote, importCtx);
        } catch (err) {
          console.error(
            `Failed to pull Shopify order ${remote?.id}:`,
            err?.message || err,
          );
          recordOrderSkip(
            stats,
            {
              store: "shopify",
              remote_id: remote?.id,
              order_number: remote?.order_number,
              reason: "import_error",
              detail: err?.message || String(err),
            },
            importCtx,
          );
        }
      }

      const {
        inserted,
        updated,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
      } = stats;
      const fetched = remoteOrders.length;
      const isComplete = fetched < limit;
      const lastRemoteId = fetched > 0 ? remoteOrders[fetched - 1]?.id : offset;
      const remarks = formatPullOrderBatchRemarks({
        fetched,
        inserted,
        updated,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
        tracking_notes: stats.tracking_notes,
        isComplete,
        page: page + 1,
      });

      return finishPullOrderBatch(req, res, process, {
        fetched,
        inserted,
        updated,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
        isComplete,
        nextOffset: lastRemoteId || 0,
        remarks,
      });
    });
  } catch (error) {
    console.error(
      "Shopify order pull failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );
    const errorMessage = formatShopifyErrorPayload(
      error,
      "Failed to pull orders from Shopify.",
    );
    await logFetchOrderBatchFailed(req, {
      process,
      companyId,
      store: "shopify",
      errorMessage,
    });
    return failPullOrderBatch(process, res, errorMessage, errorMessage);
  }
}

/**
 * Push one POS order status to Shopify via Fulfillment Orders API
 * (hold / release hold / fulfill / cancel).
 */
async function listShopifyFulfillmentOrders(client, remoteOrderId) {
  const response = await client.get({
    path: `orders/${remoteOrderId}/fulfillment_orders`,
  });
  return Array.isArray(response?.body?.fulfillment_orders) ?
      response.body.fulfillment_orders
    : [];
}

function shopifyFulfillmentOrderSupports(fulfillmentOrder, action) {
  const actions =
    Array.isArray(fulfillmentOrder?.supported_actions) ?
      fulfillmentOrder.supported_actions
    : [];
  return actions.includes(action);
}

async function holdShopifyFulfillmentOrders(
  client,
  fulfillmentOrders,
  reasonNotes = "OMS on hold",
) {
  const held = [];
  for (const fo of fulfillmentOrders) {
    const status = String(fo?.status || "").toLowerCase();
    if (status === "closed") {
      continue;
    }
    if (status === "on_hold") {
      held.push(fo.id);
      continue;
    }
    if (!shopifyFulfillmentOrderSupports(fo, "hold")) {
      continue;
    }
    await client.post({
      path: `fulfillment_orders/${fo.id}/hold`,
      data: {
        fulfillment_hold: {
          reason: "other",
          reason_notes: reasonNotes,
        },
      },
      type: "application/json",
    });
    held.push(fo.id);
  }
  return held;
}

async function releaseShopifyFulfillmentHolds(client, fulfillmentOrders) {
  const released = [];
  for (const fo of fulfillmentOrders) {
    const status = String(fo?.status || "").toLowerCase();
    if (status !== "on_hold") {
      continue;
    }
    if (!shopifyFulfillmentOrderSupports(fo, "release_hold")) {
      continue;
    }
    await client.post({
      path: `fulfillment_orders/${fo.id}/release_hold`,
      data: {},
      type: "application/json",
    });
    released.push(fo.id);
  }
  return released;
}

/**
 * OMS processing / confirmed = payment received. Mark pending Shopify orders as paid
 * via GraphQL orderMarkAsPaid (Payment pending → Paid).
 */
async function markShopifyOrderAsPaidIfPending(client, graphql, remoteOrderId) {
  const orderResponse = await client.get({
    path: `orders/${remoteOrderId}`,
    query: {
      fields: "id,financial_status,cancelled_at,total_outstanding,currency,name",
    },
  });
  const order = orderResponse?.body?.order;
  if (!order) {
    return { skipped: true, reason: "order_not_found" };
  }
  if (order.cancelled_at) {
    return { skipped: true, reason: "cancelled" };
  }

  const financial = String(order.financial_status || "")
    .trim()
    .toLowerCase();
  if (financial === "paid") {
    return { skipped: true, reason: "already_paid", financial_status: financial };
  }
  if (!["pending", "authorized", "partially_paid"].includes(financial)) {
    return { skipped: true, reason: `financial_${financial || "unknown"}`, financial_status: financial };
  }

  if (!graphql || typeof graphql.request !== "function") {
    throw new Error(
      "Shopify GraphQL client unavailable for orderMarkAsPaid (write_orders required).",
    );
  }

  const gid =
    /^\d+$/.test(String(remoteOrderId)) ?
      `gid://shopify/Order/${remoteOrderId}`
    : String(remoteOrderId);
  const result = await graphql.request(
    `mutation orderMarkAsPaid($input: OrderMarkAsPaidInput!) {
      orderMarkAsPaid(input: $input) {
        order {
          id
          name
          displayFinancialStatus
          legacyResourceId
        }
        userErrors { field message }
      }
    }`,
    { variables: { input: { id: gid } } },
  );
  const payload = result?.data?.orderMarkAsPaid || result?.body?.data?.orderMarkAsPaid;
  const userErrors = Array.isArray(payload?.userErrors) ? payload.userErrors : [];
  if (userErrors.length) {
    throw new Error(
      userErrors.map((e) => e.message || JSON.stringify(e)).join("; "),
    );
  }

  return {
    skipped: false,
    financial_status_before: financial,
    financial_status:
      String(payload?.order?.displayFinancialStatus || "paid")
        .trim()
        .toLowerCase() || "paid",
    order_name: payload?.order?.name || order.name || null,
  };
}

/**
 * Keep POS `order_website_status` aligned with OMS status after a store push.
 */
async function syncPosWebsiteStatusAfterPush(posOrder, posStatus) {
  const Order = require("../models/order");
  const orderId = coalesceObjectId(posOrder?._id || posOrder?.id);
  if (!orderId) return null;
  const mapped =
    typeof Order.mapPosOrderStatusToWebsiteStatus === "function"
      ? Order.mapPosOrderStatusToWebsiteStatus(posStatus)
      : null;
  if (!mapped) return null;
  await Order.updateOne(
    { _id: orderId },
    { $set: { order_website_status: mapped } },
  );
  return mapped;
}

/**
 * Mirror OMS status onto Shopify (visible in admin):
 * - tag `oms_status:<status>`
 * - note attribute `OMS Status` (Additional details)
 * Retries on Shopify development-store 429 rate limits.
 */
async function syncShopifyOrderOmsStatusTag(client, remoteOrderId, posStatus) {
  const status = String(posStatus || "")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  if (!status) {
    return { updated: false, reason: "empty_status" };
  }

  const omsTag = `oms_status:${status}`;
  const omsLabel = status.replace(/_/g, " ");
  const orderId = Number(remoteOrderId) || remoteOrderId;
  const maxAttempts = 4;

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const orderResponse = await client.get({
        path: `orders/${remoteOrderId}`,
        query: { fields: "id,tags,note_attributes" },
      });
      const order = orderResponse?.body?.order;
      if (!order) {
        return { updated: false, reason: "order_not_found" };
      }

      const existingTags = String(order.tags || "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
        .filter((t) => !/^oms_status:/i.test(t));
      existingTags.push(omsTag);
      const tags = existingTags.join(", ");

      const noteAttributes = (
        Array.isArray(order.note_attributes) ? order.note_attributes : []
      )
        .map((a) => ({
          name: String(a?.name ?? "").trim(),
          value: String(a?.value ?? ""),
        }))
        .filter((a) => a.name && !/^oms status$/i.test(a.name));
      noteAttributes.push({ name: "OMS Status", value: omsLabel });

      await client.put({
        path: `orders/${remoteOrderId}`,
        data: {
          order: {
            id: orderId,
            tags,
            note_attributes: noteAttributes,
          },
        },
        type: "application/json",
      });

      return {
        updated: true,
        tag: omsTag,
        tags,
        note_attribute: { name: "OMS Status", value: omsLabel },
        attempts: attempt,
      };
    } catch (err) {
      lastError = err;
      const code =
        err?.response?.code ?? err?.response?.statusCode ?? err?.statusCode;
      const msg = String(err?.message || "");
      const isRateLimited =
        Number(code) === 429 ||
        /rate limit|throttl|try again in a minute/i.test(msg);
      if (!isRateLimited || attempt >= maxAttempts) {
        throw err;
      }
      const waitMs = Math.min(60_000, 15_000 * attempt);
      console.warn(
        `[shopify push_order] oms status sync rate-limited; retry ${attempt}/${maxAttempts} in ${waitMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  throw lastError || new Error("Shopify OMS status sync failed");
}

/**
 * Extract a short Shopify API error (avoid dumping full order JSON into remarks).
 */
function summarizeShopifyApiError(error, fallback = "Shopify request failed") {
  const status =
    error?.response?.code ??
    error?.response?.statusCode ??
    error?.statusCode ??
    error?.status ??
    null;
  const body = error?.response?.body ?? error?.response?.data ?? null;
  const errors = body?.errors;
  let detail = "";
  if (typeof errors === "string" && errors.trim()) {
    detail = errors.trim();
  } else if (errors != null) {
    try {
      detail = JSON.stringify(errors);
    } catch {
      detail = String(errors);
    }
  } else if (typeof body === "string" && body.trim()) {
    detail = body.trim().slice(0, 400);
  } else if (body?.order && typeof body.order === "object") {
    const o = body.order;
    detail = [
      o.name ? `order ${o.name}` : null,
      o.financial_status ? `financial=${o.financial_status}` : null,
      o.fulfillment_status ? `fulfillment=${o.fulfillment_status}` : null,
      o.cancelled_at ? "already_cancelled" : null,
      o.closed_at ? "closed" : null,
    ]
      .filter(Boolean)
      .join(", ");
  } else if (error?.message) {
    detail = String(error.message);
  }
  const parts = [];
  if (status != null) parts.push(`status=${status}`);
  if (detail) parts.push(detail.slice(0, 500));
  return parts.join(" — ") || fallback;
}

async function reopenShopifyOrderIfClosed(client, remoteOrderId, order) {
  if (!order?.closed_at) {
    return { reopened: false };
  }
  await client.post({
    path: `orders/${remoteOrderId}/open`,
    data: {},
    type: "application/json",
  });
  return { reopened: true };
}

/**
 * Build refund transactions from calculate result, or fall back to sale/capture
 * rows (needed for manual / draft-order payments where calculate returns none).
 */
async function resolveShopifyRefundTransactions(
  client,
  remoteOrderId,
  order,
  calculated,
) {
  const currency = String(order?.currency || "").trim() || undefined;
  const fromCalculate = (Array.isArray(calculated?.transactions)
    ? calculated.transactions
    : []
  )
    .map((tx) => ({
      parent_id: tx.parent_id,
      amount: tx.amount,
      currency: tx.currency || currency,
      gateway: tx.gateway,
      kind: "refund",
    }))
    .filter((tx) => tx.parent_id != null && Number(tx.amount) > 0);

  if (fromCalculate.length) {
    return fromCalculate;
  }

  let transactions = [];
  try {
    const txResponse = await client.get({
      path: `orders/${remoteOrderId}/transactions`,
    });
    transactions = Array.isArray(txResponse?.body?.transactions)
      ? txResponse.body.transactions
      : [];
  } catch (txErr) {
    console.warn(
      "[shopify push_order] list transactions for refund failed:",
      summarizeShopifyApiError(txErr),
    );
    return [];
  }

  const refundable = transactions.filter((tx) => {
    const kind = String(tx?.kind || "").toLowerCase();
    const status = String(tx?.status || "").toLowerCase();
    return (
      status === "success" &&
      (kind === "sale" || kind === "capture") &&
      Number(tx.amount) > 0
    );
  });

  const amount =
    String(order?.current_total_price || order?.total_price || "").trim() ||
    null;

  return refundable.map((tx) => ({
    parent_id: tx.id,
    amount: amount || tx.amount,
    currency: tx.currency || currency,
    gateway: tx.gateway || "manual",
    kind: "refund",
  }));
}

/**
 * Full refund on Shopify for OMS return / return_received.
 * Uses refunds/calculate then refunds create (Payment status → Refunded).
 * Inventory restock stays on POS (`no_restock`) to avoid double stock.
 */
async function refundShopifyOrder(client, remoteOrderId, { note, posStatus } = {}) {
  const orderResponse = await client.get({
    path: `orders/${remoteOrderId}`,
  });
  const order = orderResponse?.body?.order;
  if (!order) {
    throw new Error(`Shopify order #${remoteOrderId} not found for refund.`);
  }

  const financialStatus = String(order.financial_status || "")
    .trim()
    .toLowerCase();
  if (financialStatus === "refunded") {
    return {
      skipped: true,
      reason: "already_refunded",
      financial_status: financialStatus,
    };
  }
  if (financialStatus === "voided") {
    return {
      skipped: true,
      reason: "already_voided",
      financial_status: financialStatus,
    };
  }

  await reopenShopifyOrderIfClosed(client, remoteOrderId, order);

  const refundedQtyByLine = new Map();
  for (const refund of Array.isArray(order.refunds) ? order.refunds : []) {
    for (const row of Array.isArray(refund?.refund_line_items)
      ? refund.refund_line_items
      : []) {
      const lineId = String(row.line_item_id ?? "");
      if (!lineId) continue;
      refundedQtyByLine.set(
        lineId,
        (refundedQtyByLine.get(lineId) || 0) + Number(row.quantity || 0),
      );
    }
  }

  const refundLineItems = [];
  for (const line of Array.isArray(order.line_items) ? order.line_items : []) {
    const lineId = line?.id;
    if (lineId == null) continue;
    const qty = Number(line.quantity || 0);
    const already = refundedQtyByLine.get(String(lineId)) || 0;
    const remaining = qty - already;
    if (remaining > 0) {
      refundLineItems.push({
        line_item_id: lineId,
        quantity: remaining,
        restock_type: "no_restock",
      });
    }
  }

  const currency = String(order.currency || "").trim() || undefined;
  const calculateBody = {
    refund: {
      ...(currency ? { currency } : {}),
      shipping: { full_refund: true },
      refund_line_items: refundLineItems,
    },
  };

  let calculated = null;
  try {
    const calculateResponse = await client.post({
      path: `orders/${remoteOrderId}/refunds/calculate`,
      data: calculateBody,
      type: "application/json",
    });
    calculated = calculateResponse?.body?.refund || null;
  } catch (calcErr) {
    console.warn(
      "[shopify push_order] refund calculate failed; using transaction fallback:",
      summarizeShopifyApiError(calcErr),
    );
  }

  const transactions = await resolveShopifyRefundTransactions(
    client,
    remoteOrderId,
    order,
    calculated,
  );

  const createLineItems = (
    Array.isArray(calculated?.refund_line_items) &&
    calculated.refund_line_items.length
      ? calculated.refund_line_items
      : refundLineItems
  ).map((row) => ({
    line_item_id: row.line_item_id,
    quantity: row.quantity,
    restock_type: row.restock_type || "no_restock",
    ...(row.location_id != null ? { location_id: row.location_id } : {}),
  }));

  if (!createLineItems.length && !transactions.length) {
    return {
      skipped: true,
      reason: "nothing_left_to_refund",
      financial_status: financialStatus,
    };
  }

  const createResponse = await client.post({
    path: `orders/${remoteOrderId}/refunds`,
    data: {
      refund: {
        ...(currency ? { currency } : {}),
        notify: false,
        note:
          String(note || "").trim() ||
          `OMS status: ${posStatus || "return"}`,
        shipping:
          calculated?.shipping && typeof calculated.shipping === "object"
            ? calculated.shipping
            : { full_refund: true },
        refund_line_items: createLineItems,
        transactions,
      },
    },
    type: "application/json",
  });

  const created = createResponse?.body?.refund;
  return {
    skipped: false,
    refund_id: created?.id ?? null,
    financial_status_before: financialStatus,
    transactions: transactions.length,
    line_items: createLineItems.length,
  };
}

/**
 * Cancel OMS → Shopify.
 * - Unpaid/pending: SOFT cancel (fulfillment hold only). Shopify hard-cancel is
 *   irreversible, so we must not cancel if OMS may later go back to processing.
 * - Paid: refund then hard-cancel (Payment → Refunded / order cancelled).
 */
async function cancelShopifyOrder(client, remoteOrderId, { note, posStatus } = {}) {
  const orderResponse = await client.get({
    path: `orders/${remoteOrderId}`,
  });
  const order = orderResponse?.body?.order;
  if (!order) {
    throw new Error(`Shopify order #${remoteOrderId} not found for cancel.`);
  }

  const financialBefore = String(order.financial_status || "")
    .trim()
    .toLowerCase();
  const alreadyCancelled = Boolean(order.cancelled_at);

  if (alreadyCancelled) {
    return {
      skipped: true,
      reason:
        financialBefore === "voided" ? "already_voided" : "already_cancelled",
      financial_status: financialBefore,
      cancelled: true,
      soft_cancel: false,
    };
  }

  const reopen = await reopenShopifyOrderIfClosed(client, remoteOrderId, order);
  const paidLike = ["paid", "partially_paid", "partially_refunded"].includes(
    financialBefore,
  );

  // Unpaid: soft-cancel so OMS can later push processing / mark paid
  if (!paidLike) {
    const voidedParents = [];
    if (financialBefore === "authorized" || financialBefore === "pending") {
      let transactions = [];
      try {
        const txResponse = await client.get({
          path: `orders/${remoteOrderId}/transactions`,
        });
        transactions = Array.isArray(txResponse?.body?.transactions)
          ? txResponse.body.transactions
          : [];
      } catch (txErr) {
        console.warn(
          "[shopify push_order] list transactions failed:",
          summarizeShopifyApiError(txErr),
        );
      }
      for (const tx of transactions) {
        const kind = String(tx?.kind || "").toLowerCase();
        const status = String(tx?.status || "").toLowerCase();
        if (kind !== "authorization" || status !== "success") continue;
        try {
          await client.post({
            path: `orders/${remoteOrderId}/transactions`,
            data: {
              transaction: {
                kind: "void",
                parent_id: tx.id,
                ...(tx.currency ? { currency: tx.currency } : {}),
              },
            },
            type: "application/json",
          });
          voidedParents.push(tx.id);
        } catch (voidErr) {
          console.warn(
            `[shopify push_order] void transaction ${tx.id} failed:`,
            summarizeShopifyApiError(voidErr),
          );
        }
      }
    }

    const fulfillmentOrders = await listShopifyFulfillmentOrders(
      client,
      remoteOrderId,
    );
    const held = await holdShopifyFulfillmentOrders(
      client,
      fulfillmentOrders,
      String(note || "").trim() ||
        `OMS soft-cancel (${posStatus || "cancelled"})`,
    );

    let financialAfter = financialBefore;
    try {
      const refreshed = await client.get({
        path: `orders/${remoteOrderId}`,
        query: { fields: "id,financial_status,cancelled_at" },
      });
      financialAfter = String(
        refreshed?.body?.order?.financial_status || financialBefore,
      )
        .trim()
        .toLowerCase();
    } catch {
      /* ignore */
    }

    return {
      skipped: false,
      soft_cancel: true,
      cancelled: false,
      reopened: Boolean(reopen?.reopened),
      held,
      voided_authorizations: voidedParents,
      financial_status_before: financialBefore,
      financial_status: financialAfter,
      note: "Unpaid Shopify orders are held (not hard-cancelled) so OMS can reactivate them.",
    };
  }

  // Paid: refund then hard-cancel (irreversible on Shopify)
  let refundResult = null;
  if (financialBefore !== "voided" && financialBefore !== "refunded") {
    refundResult = await refundShopifyOrder(client, remoteOrderId, {
      posStatus,
      note:
        String(note || "").trim() ||
        `OMS cancel push for status ${posStatus || "cancelled"}`,
    });
  }

  try {
    await client.post({
      path: `orders/${remoteOrderId}/cancel`,
      data: {
        reason: "other",
        email: false,
        restock: false,
      },
      type: "application/json",
    });
  } catch (cancelErr) {
    const msg = summarizeShopifyApiError(cancelErr);
    if (!/already been cancelled|cannot cancel/i.test(msg)) {
      throw new Error(`Shopify cancel failed: ${msg}`);
    }
  }

  let financialAfter = financialBefore;
  let cancelledAfter = true;
  try {
    const refreshed = await client.get({
      path: `orders/${remoteOrderId}`,
      query: { fields: "id,financial_status,cancelled_at,closed_at" },
    });
    const refreshedOrder = refreshed?.body?.order;
    financialAfter = String(
      refreshedOrder?.financial_status || financialBefore,
    )
      .trim()
      .toLowerCase();
    cancelledAfter = Boolean(refreshedOrder?.cancelled_at);
  } catch {
    /* ignore */
  }

  return {
    skipped: false,
    soft_cancel: false,
    cancelled: cancelledAfter,
    reopened: Boolean(reopen?.reopened),
    voided_authorizations: [],
    refund: refundResult,
    financial_status_before: financialBefore,
    financial_status: financialAfter,
  };
}

async function listShopifyOrderFulfillments(client, remoteOrderId) {
  const response = await client.get({
    path: `orders/${remoteOrderId}/fulfillments`,
  });
  return Array.isArray(response?.body?.fulfillments) ?
      response.body.fulfillments
    : [];
}

function buildShopifyFulfillmentTrackingInfo(tracking) {
  const number = String(tracking?.tracking_number || "").trim();
  if (!number) {
    return null;
  }
  const company = String(tracking?.courier_name || "").trim() || undefined;
  const url = String(tracking?.tracking_url || "").trim() || undefined;
  return { number, company, url };
}

async function updateShopifyFulfillmentTracking(
  client,
  fulfillmentId,
  trackingInfo,
) {
  await client.post({
    path: `fulfillments/${fulfillmentId}/update_tracking`,
    data: {
      fulfillment: {
        notify_customer: false,
        tracking_info: trackingInfo,
      },
    },
    type: "application/json",
  });
}

/** Tracking numbers Shopify holds on a fulfillment (REST shape). */
function shopifyFulfillmentTrackingNumbers(fulfillment) {
  const numbers = [
    fulfillment?.tracking_number,
    ...(Array.isArray(fulfillment?.tracking_numbers)
      ? fulfillment.tracking_numbers
      : []),
  ];
  return [
    ...new Set(
      numbers.map((value) => String(value || "").trim()).filter(Boolean),
    ),
  ];
}

/**
 * Cancel the Shopify fulfillments that carry a courier booking cancelled in OMS.
 * Only fulfillments whose tracking number matches a cancelled POS shipment are
 * touched, so a live booking (or one made in Shopify) is never cancelled.
 */
async function cancelShopifyFulfillmentsForCancelledShipments(
  client,
  remoteOrderId,
  posOrderId,
) {
  const result = { cancelled: [], failed: [], cancelled_tracking_numbers: [] };

  let CourierShipment;
  try {
    CourierShipment = require("../src/models/courier_shipment.model");
  } catch {
    return { ...result, skipped: true, reason: "courier_module_unavailable" };
  }
  const orderId = coalesceObjectId(posOrderId);
  if (!orderId) return { ...result, skipped: true, reason: "missing_order_id" };

  const shipments = await CourierShipment.find({
    order_id: orderId,
    deletedAt: null,
    tracking_number: { $nin: [null, ""] },
  })
    .select("tracking_number shipment_status")
    .lean();
  const liveCns = new Set();
  const cancelledCns = new Set();
  for (const shipment of shipments) {
    const cn = String(shipment.tracking_number || "").trim();
    if (!cn) continue;
    if (shipment.shipment_status === "Cancelled") cancelledCns.add(cn);
    else liveCns.add(cn);
  }
  // Booked again with the same CN → that fulfillment is live, leave it.
  for (const cn of liveCns) cancelledCns.delete(cn);
  result.cancelled_tracking_numbers = [...cancelledCns];
  if (!cancelledCns.size) {
    return { ...result, skipped: true, reason: "no_cancelled_shipment" };
  }

  const fulfillments = await listShopifyOrderFulfillments(client, remoteOrderId);
  for (const fulfillment of fulfillments) {
    const status = String(fulfillment?.status || "").trim().toLowerCase();
    if (status === "cancelled" || status === "error" || status === "failure") {
      continue;
    }
    const numbers = shopifyFulfillmentTrackingNumbers(fulfillment);
    if (!numbers.some((number) => cancelledCns.has(number))) continue;
    try {
      await client.post({
        path: `fulfillments/${fulfillment.id}/cancel`,
        data: {},
        type: "application/json",
      });
      result.cancelled.push({ id: fulfillment.id, tracking_numbers: numbers });
    } catch (error) {
      console.warn(
        `[shopify push_order] cancel fulfillment ${fulfillment.id} failed:`,
        describeShopifyError(error),
      );
      result.failed.push({
        id: fulfillment.id,
        tracking_numbers: numbers,
        error: describeShopifyError(error),
      });
    }
  }
  return result;
}

async function markShopifyFulfillmentsDelivered(client, remoteOrderId) {
  const fulfillments = await listShopifyOrderFulfillments(
    client,
    remoteOrderId,
  );
  const marked = [];
  for (const fulfillment of fulfillments) {
    const shipmentStatus = String(
      fulfillment?.shipment_status || "",
    ).toLowerCase();
    if (shipmentStatus === "delivered") {
      continue;
    }
    try {
      await client.post({
        path: `orders/${remoteOrderId}/fulfillments/${fulfillment.id}/events`,
        data: { event: { status: "delivered" } },
        type: "application/json",
      });
      marked.push(fulfillment.id);
    } catch (error) {
      console.warn(
        `[shopify push_order] mark delivered failed for fulfillment ${fulfillment.id}:`,
        describeShopifyError(error),
      );
    }
  }
  return marked;
}

async function postShopifyFulfillmentShipmentEvent(
  client,
  remoteOrderId,
  fulfillmentId,
  tracking,
  orderStatus,
) {
  const eventStatus = mapTrackingStatusToShopifyFulfillmentEvent(
    tracking?.tracking_status,
    orderStatus,
  );
  if (!eventStatus) {
    return null;
  }

  const message = String(tracking?.tracking_status || "").trim() || undefined;
  await client.post({
    path: `orders/${remoteOrderId}/fulfillments/${fulfillmentId}/events`,
    data: {
      event: {
        status: eventStatus,
        ...(message ? { message } : {}),
      },
    },
    type: "application/json",
  });

  return {
    fulfillment_id: fulfillmentId,
    event_status: eventStatus,
    message: message || null,
  };
}

async function syncShopifyFulfillmentShipmentEvents(
  client,
  remoteOrderId,
  tracking,
  orderStatus,
) {
  const fulfillments = await listShopifyOrderFulfillments(
    client,
    remoteOrderId,
  );
  const events = [];

  for (const fulfillment of fulfillments) {
    const status = String(fulfillment?.status || "").toLowerCase();
    if (status !== "success") {
      continue;
    }
    try {
      const event = await postShopifyFulfillmentShipmentEvent(
        client,
        remoteOrderId,
        fulfillment.id,
        tracking,
        orderStatus,
      );
      if (event) {
        events.push(event);
      }
    } catch (error) {
      console.warn(
        `[shopify push_order] shipment event failed for fulfillment ${fulfillment.id}:`,
        describeShopifyError(error),
      );
    }
  }

  return events;
}

/**
 * Create fulfillment with tracking (shows "In transit" in Shopify admin) or
 * update tracking on an existing open fulfillment.
 */
async function syncShopifyOrderShipmentTracking(
  client,
  remoteOrderId,
  fulfillmentOrders,
  tracking,
  orderStatus = "",
) {
  const trackingInfo = buildShopifyFulfillmentTrackingInfo(tracking);
  const result = {
    tracking: trackingInfo,
    fulfilled: [],
    tracking_updated: [],
  };

  await releaseShopifyFulfillmentHolds(client, fulfillmentOrders);
  const refreshedOrders = await listShopifyFulfillmentOrders(
    client,
    remoteOrderId,
  );

  const fulfillable = refreshedOrders.filter((fo) => {
    const status = String(fo?.status || "").toLowerCase();
    return (
      status !== "closed" &&
      shopifyFulfillmentOrderSupports(fo, "create_fulfillment")
    );
  });

  if (fulfillable.length > 0) {
    result.fulfilled = await fulfillShopifyFulfillmentOrders(
      client,
      fulfillable,
      tracking,
    );
    result.action = "fulfilled";
    result.shipment_events = await syncShopifyFulfillmentShipmentEvents(
      client,
      remoteOrderId,
      tracking,
      orderStatus,
    );
    if (result.shipment_events.length > 0) {
      result.shipment_event_status =
        result.shipment_events[0]?.event_status || null;
    }
    return result;
  }

  if (!trackingInfo) {
    result.action = "none";
    result.reason = "no_tracking_number";
    return result;
  }

  const existingFulfillments = await listShopifyOrderFulfillments(
    client,
    remoteOrderId,
  );
  const updatable = existingFulfillments.filter((row) => {
    const status = String(row?.status || "").toLowerCase();
    const shipmentStatus = String(row?.shipment_status || "").toLowerCase();
    return status === "success" && shipmentStatus !== "delivered";
  });

  for (const fulfillment of updatable) {
    await updateShopifyFulfillmentTracking(
      client,
      fulfillment.id,
      trackingInfo,
    );
    result.tracking_updated.push(fulfillment.id);
  }

  result.action =
    result.tracking_updated.length > 0 ? "tracking_updated" : "none";
  if (result.action === "none") {
    result.reason = "no_open_fulfillment_to_update";
  }

  result.shipment_events = await syncShopifyFulfillmentShipmentEvents(
    client,
    remoteOrderId,
    tracking,
    orderStatus,
  );
  if (result.shipment_events.length > 0) {
    result.shipment_event_status =
      result.shipment_events[0]?.event_status || null;
  }

  return result;
}

async function fulfillShopifyFulfillmentOrders(
  client,
  fulfillmentOrders,
  tracking = {},
) {
  const openOrders = fulfillmentOrders.filter((fo) => {
    const status = String(fo?.status || "").toLowerCase();
    return (
      status !== "closed" &&
      shopifyFulfillmentOrderSupports(fo, "create_fulfillment")
    );
  });

  if (openOrders.length === 0) {
    return [];
  }

  const fulfillmentPayload = {
    fulfillment: {
      notify_customer: false,
      line_items_by_fulfillment_order: openOrders.map((fo) => ({
        fulfillment_order_id: fo.id,
      })),
    },
  };

  const trackingNumber = String(tracking?.tracking_number || "").trim();
  const trackingInfo = buildShopifyFulfillmentTrackingInfo(tracking);
  if (trackingInfo) {
    fulfillmentPayload.fulfillment.tracking_info = trackingInfo;
  } else if (trackingNumber) {
    fulfillmentPayload.fulfillment.tracking_info = {
      number: trackingNumber,
      company: String(tracking?.courier_name || "").trim() || undefined,
    };
  }

  await client.post({
    path: "fulfillments",
    data: fulfillmentPayload,
    type: "application/json",
  });

  return openOrders.map((fo) => fo.id);
}

function shopifyE164Phone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  let local = digits;
  if (local.startsWith("92") && local.length >= 12) local = local.slice(2);
  if (local.startsWith("0") && local.length === 11) local = local.slice(1);
  if (local.length === 10 && local.startsWith("3")) {
    return `+92${local}`;
  }
  if (digits.startsWith("92") && digits.length === 12) return `+${digits}`;
  if (String(raw || "").trim().startsWith("+") && digits.length >= 10) {
    return `+${digits}`;
  }
  return "";
}

function shopifyVariantGidFromReference(reference) {
  const raw = String(reference || "").trim();
  const numeric = raw.includes(":") ? raw.split(":").pop() : raw;
  return /^\d+$/.test(numeric) ? `gid://shopify/ProductVariant/${numeric}` : "";
}

/** Create a new Shopify order for a POS order that has no store order yet. Does not touch any existing Shopify order. */
async function createShopifyOrderFromPos(graphql, integration, posOrder) {
  const orderId = posOrder?._id || posOrder?.id;
  const integrationId = integration?._id || integration?.id;
  if (!orderId || !integrationId) {
    throw new Error("Order and Shopify store are required to create a Shopify order.");
  }
  const items = await OrderItem.find({ order_id: orderId, deletedAt: null }).lean();
  const lineItems = [];
  const missing = [];
  for (const line of items) {
    const productId = line?.product_id?._id || line?.product_id;
    const mapped = productId
      ? await SyncProduct.findOne({
          integration_id: integrationId,
          product_id: productId,
          deletedAt: null,
        })
          .select("refference_id")
          .lean()
      : null;
    const variantId = shopifyVariantGidFromReference(mapped?.refference_id);
    if (!variantId) {
      missing.push(String(line?.order_item_description || productId || "product"));
      continue;
    }
    const qty = Math.max(1, Math.round(Number(line?.qty) || 1));
    lineItems.push({
      variantId,
      quantity: qty,
      priceSet: {
        shopMoney: {
          amount: (Number(line?.price) || 0).toFixed(2),
          currencyCode: "PKR",
        },
      },
    });
  }
  if (!lineItems.length) {
    throw new Error(
      missing.length
        ? `These products are not linked to Shopify: ${missing.join(", ")}`
        : "This order has no products to send to Shopify.",
    );
  }

  const fullName = String(posOrder.name || "Customer").trim() || "Customer";
  const [firstName, ...restName] = fullName.split(/\s+/);
  const phone = shopifyE164Phone(posOrder.phone);
  const email = String(posOrder.email || "").trim();
  const orderInput = {
    lineItems,
    financialStatus: "PENDING",
    shippingAddress: {
      firstName: firstName || "Customer",
      lastName: restName.join(" ") || "-",
      address1: String(posOrder.address || "").trim() || "Address",
      city: String(posOrder.city || "").trim() || "City",
      countryCode: "PK",
      ...(phone ? { phone } : {}),
    },
    note: `OMS ${posOrder.order_no || orderId}`.trim(),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
  };
  const shipping = Number(posOrder.shipping ?? posOrder.shipment) || 0;
  if (shipping > 0) {
    orderInput.shippingLines = [
      {
        title: "Shipping",
        priceSet: {
          shopMoney: { amount: shipping.toFixed(2), currencyCode: "PKR" },
        },
      },
    ];
  }

  const result = await graphql.request(
    `mutation orderCreate($order: OrderCreateOrderInput!) {
      orderCreate(order: $order) {
        order { id legacyResourceId name }
        userErrors { field message }
      }
    }`,
    { variables: { order: orderInput } },
  );
  const payload = result?.data?.orderCreate || result?.body?.data?.orderCreate;
  const userErrors = Array.isArray(payload?.userErrors) ? payload.userErrors : [];
  if (userErrors.length || !payload?.order?.legacyResourceId) {
    throw new Error(
      userErrors.map((error) => error.message).filter(Boolean).join("; ") ||
        "Shopify did not create the order.",
    );
  }

  const legacyId = String(payload.order.legacyResourceId);
  await Order.updateOne(
    { _id: orderId },
    {
      $set: {
        integration_order_id: legacyId,
        description: `shopify:order:${legacyId}`,
        order_website_status: "pending",
      },
    },
  );
  return { legacyId, name: payload.order.name || `#${legacyId}` };
}

async function push_order(req, res, process) {
  const integration = process?.integration_id;
  const posOrder = process?.order_id;
  const companyId = resolveCompanyId(process);

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!posOrder) {
    return res.status(400).json({
      success: false,
      message:
        "Order is required for push_order. Set order_id on the process (Admin → Process).",
    });
  }

  const remoteId = resolveRemoteOrderIdFromPosOrder(posOrder, "shopify");
  if (!remoteId) {
    try {
      return await runWithShopifyClient(integration, process, async (_client, activeIntegration, graphql) => {
        const created = await createShopifyOrderFromPos(graphql, activeIntegration, posOrder);
        return res.status(200).json({
          success: true,
          message: `Created Shopify order ${created.name}. The original Shopify order was not changed.`,
          data: { remote_id: created.legacyId, order_name: created.name, created: true },
        });
      });
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: error?.message || "Could not create a new Shopify order.",
      });
    }
  }

  const posStatus = String(posOrder.order_status || "placed").trim();
  const fulfillmentAction =
    mapPosOrderStatusToShopifyFulfillmentAction(posStatus);

  try {
    return await runWithShopifyClient(integration, process, async (client, _integration, graphql) => {
      const syncResult = {
        action: fulfillmentAction,
        remote_id: remoteId,
        fulfillment_orders: [],
      };

      // Shopify cancel is irreversible. Block every push except cancel itself.
      if (fulfillmentAction !== "cancel") {
        const liveRes = await client.get({
          path: `orders/${remoteId}`,
        });
        const liveOrder = liveRes?.body?.order;
        const isCancelled =
          Boolean(liveOrder?.cancelled_at) ||
          String(liveOrder?.cancel_reason || "").trim() !== "";
        if (isCancelled) {
          const msg =
            `Shopify ${liveOrder?.name || "#" + remoteId} is CANCELLED (permanent). ` +
            `OMS status "${posStatus}" cannot update it. ` +
            `Fetch/create a new Shopify order to test Processing/Confirmed/Return.`;
          console.warn("[shopify push_order]", msg);
          await markProcessOutcome(process._id, "failed", msg);
          return res.status(409).json({
            success: false,
            message: msg,
            data: {
              ...syncResult,
              shopify_cancelled: true,
              cancelled_at: liveOrder?.cancelled_at || null,
              financial_status: liveOrder?.financial_status || null,
            },
          });
        }
      }

      if (fulfillmentAction === "cancel") {
        syncResult.cancel = await cancelShopifyOrder(client, remoteId, {
          posStatus,
          note: `OMS cancel push for ${posOrder.order_no || posOrder._id}`,
        });
      } else if (fulfillmentAction === "refund") {
        syncResult.refund = await refundShopifyOrder(client, remoteId, {
          posStatus,
          note: `OMS return push for ${posOrder.order_no || posOrder._id}`,
        });
      } else if (fulfillmentAction === "cancel_fulfillment") {
        syncResult.fulfillment_cancel =
          await cancelShopifyFulfillmentsForCancelledShipments(
            client,
            remoteId,
            posOrder._id,
          );
        if ((syncResult.fulfillment_cancel.failed || []).length) {
          const first = syncResult.fulfillment_cancel.failed[0];
          const msg =
            `Could not cancel Shopify fulfillment for ${posOrder.order_no || posOrder._id} ` +
            `(tracking ${(first.tracking_numbers || []).join(", ") || "—"}): ${first.error}`;
          await markProcessOutcome(process._id, "failed", msg.slice(0, 500));
          return res.status(502).json({
            success: false,
            message: msg,
            data: syncResult,
          });
        }
      } else if (fulfillmentAction === "none") {
        syncResult.skipped = true;
        syncResult.reason = "no_shopify_fulfillment_mapping";
      } else {
        const fulfillmentOrders = await listShopifyFulfillmentOrders(
          client,
          remoteId,
        );
        syncResult.fulfillment_orders = fulfillmentOrders.map((fo) => ({
          id: fo.id,
          status: fo.status,
          supported_actions: fo.supported_actions || [],
        }));

        if (fulfillmentOrders.length === 0) {
          const msg =
            "No Shopify fulfillment orders found for this order. " +
            "Ensure the custom app has read_merchant_managed_fulfillment_orders scope.";
          await markProcessOutcome(process._id, "failed", msg);
          return res.status(400).json({
            success: false,
            message: msg,
            data: syncResult,
          });
        }

        if (fulfillmentAction === "hold") {
          syncResult.held = await holdShopifyFulfillmentOrders(
            client,
            fulfillmentOrders,
            `OMS status: ${posStatus}`,
          );
        } else if (fulfillmentAction === "release_hold") {
          // processing / confirmed / placed / active = payment received
          try {
            const closedCheck = await client.get({
              path: `orders/${remoteId}`,
            });
            if (closedCheck?.body?.order?.closed_at) {
              await reopenShopifyOrderIfClosed(
                client,
                remoteId,
                closedCheck.body.order,
              );
            }
          } catch (reopenErr) {
            console.warn(
              "[shopify push_order] reopen check failed:",
              summarizeShopifyApiError(reopenErr),
            );
          }
          try {
            syncResult.marked_paid = await markShopifyOrderAsPaidIfPending(
              client,
              graphql,
              remoteId,
            );
          } catch (paidErr) {
            console.warn(
              "[shopify push_order] mark as paid failed:",
              summarizeShopifyApiError(paidErr),
            );
            syncResult.marked_paid = {
              skipped: true,
              reason: "mark_paid_failed",
              error: summarizeShopifyApiError(paidErr),
            };
          }
          syncResult.released = await releaseShopifyFulfillmentHolds(
            client,
            fulfillmentOrders,
          );
          if (!(syncResult.released || []).length) {
            try {
              syncResult.shipment_events =
                await syncShopifyFulfillmentShipmentEvents(
                  client,
                  remoteId,
                  { tracking_status: "confirmed" },
                  posStatus,
                );
            } catch (eventErr) {
              console.warn(
                "[shopify push_order] confirmed event skipped:",
                summarizeShopifyApiError(eventErr),
              );
            }
          }
        } else if (fulfillmentAction === "ship_with_tracking") {
          const tracking = await resolvePosOrderTrackingForPush(posOrder);
          syncResult.shipment = await syncShopifyOrderShipmentTracking(
            client,
            remoteId,
            fulfillmentOrders,
            tracking,
            posStatus,
          );
        } else if (fulfillmentAction === "deliver") {
          const tracking = await resolvePosOrderTrackingForPush(posOrder);
          await releaseShopifyFulfillmentHolds(client, fulfillmentOrders);
          const refreshedOrders = await listShopifyFulfillmentOrders(
            client,
            remoteId,
          );
          syncResult.fulfilled = await fulfillShopifyFulfillmentOrders(
            client,
            refreshedOrders,
            tracking,
          );
          syncResult.delivered = await markShopifyFulfillmentsDelivered(
            client,
            remoteId,
          );
        }
      }

      try {
        syncResult.oms_status_tag = await syncShopifyOrderOmsStatusTag(
          client,
          remoteId,
          posStatus,
        );
      } catch (tagErr) {
        console.warn(
          "[shopify push_order] oms status tag failed:",
          describeShopifyError(tagErr),
        );
        syncResult.oms_status_tag = {
          updated: false,
          error: describeShopifyError(tagErr),
        };
      }

      const label = posOrder.order_no || posOrder._id;
      const actionSummary =
        fulfillmentAction === "cancel" ?
          syncResult.cancel?.skipped
            ? `cancel skipped (${syncResult.cancel?.reason || "already voided"})`
            : syncResult.cancel?.soft_cancel
              ? `soft-cancelled (held ${(syncResult.cancel?.held || []).length} FO; reversible)`
              : `hard-cancelled → ${syncResult.cancel?.financial_status || "voided"}` +
                (syncResult.cancel?.reopened ? ", reopened first" : "") +
                (syncResult.cancel?.refund && !syncResult.cancel.refund.skipped
                  ? `, refund #${syncResult.cancel.refund.refund_id || "—"}`
                  : syncResult.cancel?.refund?.skipped
                    ? `, refund skipped (${syncResult.cancel.refund.reason})`
                    : "")
        : fulfillmentAction === "refund" ?
          syncResult.refund?.skipped
            ? `refund skipped (${syncResult.refund?.reason || "already refunded"})`
            : `refunded (refund #${syncResult.refund?.refund_id || "—"})`
        : fulfillmentAction === "hold" ?
          `held ${(syncResult.held || []).length} fulfillment order(s)`
        : fulfillmentAction === "release_hold" ?
          [
            syncResult.marked_paid && !syncResult.marked_paid.skipped
              ? `marked paid (${syncResult.marked_paid.financial_status_before} → ${syncResult.marked_paid.financial_status})`
              : syncResult.marked_paid?.reason === "already_paid"
                ? "already paid"
                : syncResult.marked_paid?.reason === "cancelled"
                  ? "blocked: Shopify order cancelled"
                : syncResult.marked_paid?.reason === "mark_paid_failed"
                  ? `mark paid failed (${syncResult.marked_paid.error || "error"})`
                  : syncResult.marked_paid?.reason
                    ? `mark paid skipped (${syncResult.marked_paid.reason})`
                    : null,
            (syncResult.released || []).length
              ? `released ${(syncResult.released || []).length} hold(s)`
              : null,
            (syncResult.shipment_events || []).length
              ? `confirmed event (${(syncResult.shipment_events || []).length})`
              : null,
            syncResult.oms_status_tag?.updated
              ? `tagged ${syncResult.oms_status_tag.tag}`
              : null,
          ]
            .filter(Boolean)
            .join(", ") || `no holds; tagged oms_status:${posStatus}`
        : fulfillmentAction === "ship_with_tracking" ?
          syncResult.shipment?.action === "fulfilled" ?
            `fulfilled with tracking (${syncResult.shipment?.tracking?.number || "—"})` +
            (syncResult.shipment?.shipment_event_status ?
              `, Shopify: ${syncResult.shipment.shipment_event_status.replace(/_/g, " ")}`
            : "")
          : syncResult.shipment?.action === "tracking_updated" ?
            `updated tracking on ${(syncResult.shipment?.tracking_updated || []).length} fulfillment(s)` +
            (syncResult.shipment?.shipment_event_status ?
              `, Shopify: ${syncResult.shipment.shipment_event_status.replace(/_/g, " ")}`
            : "")
          : syncResult.shipment?.shipment_events?.length ?
            `shipment status → ${syncResult.shipment.shipment_event_status?.replace(/_/g, " ") || "updated"}`
          : "no shipment tracking update"
        : fulfillmentAction === "cancel_fulfillment" ?
          (syncResult.fulfillment_cancel?.cancelled || []).length
            ? `cancelled ${(syncResult.fulfillment_cancel.cancelled || []).length} fulfillment(s) for tracking ${(syncResult.fulfillment_cancel.cancelled_tracking_numbers || []).join(", ")}`
            : `no fulfillment to cancel (${syncResult.fulfillment_cancel?.reason || "none carries the cancelled tracking"})`
        : fulfillmentAction === "deliver" ?
          `delivered (${(syncResult.delivered || []).length} fulfillment event(s))`
        : syncResult.oms_status_tag?.updated
          ? `tagged ${syncResult.oms_status_tag.tag}`
          : "no fulfillment action";
      const remarks = `Order ${label} pushed to Shopify #${remoteId} (OMS status: ${posStatus}, ${actionSummary}).`;
      try {
        syncResult.pos_website_status = await syncPosWebsiteStatusAfterPush(
          posOrder,
          posStatus,
        );
      } catch (posWebsiteErr) {
        console.warn(
          "[shopify push_order] POS website status sync failed:",
          posWebsiteErr?.message || posWebsiteErr,
        );
      }
      await markProcessOutcome(process._id, "completed", remarks);

      return res.status(200).json({
        success: true,
        message: remarks,
        data: {
          order_id: posOrder._id,
          remote_id: remoteId,
          order_status: posStatus,
          shopify_fulfillment_action: fulfillmentAction,
          ...syncResult,
        },
      });
    });
  } catch (error) {
    console.error(
      "Shopify order push failed:",
      summarizeShopifyApiError(error, error?.message || "push failed"),
      error?.response?.body?.errors || "",
    );
    const errorMessage = formatShopifyFulfillmentScopeError(
      error,
      "Failed to push order to Shopify.",
    );
    const shortMessage = summarizeShopifyApiError(
      error,
      errorMessage || "Failed to push order to Shopify.",
    );
    await markProcessOutcome(
      process._id,
      "failed",
      `push_order: ${shortMessage}`.slice(0, 500),
    );
    return res.status(500).json({
      success: false,
      message: shortMessage,
      error: error?.response?.body?.errors || shortMessage,
    });
  }
}

/**
 * Push POS courier / tracking to Shopify fulfillment (In transit + tracking link).
 */
async function push_order_tracking(req, res, process) {
  const integration = process?.integration_id;
  const posOrder = process?.order_id;

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!posOrder) {
    return res.status(400).json({
      success: false,
      message:
        "Order is required for push_order_tracking. Set order_id on the process.",
    });
  }

  const remoteId = resolveRemoteOrderIdFromPosOrder(posOrder, "shopify");
  if (!remoteId) {
    return res.status(400).json({
      success: false,
      message:
        "POS order has no Shopify reference (description or integration_order_id).",
    });
  }

  const tracking = await resolvePosOrderTrackingForPush(posOrder);
  if (
    !tracking.courier_name &&
    !tracking.tracking_number &&
    !tracking.tracking_status
  ) {
    const msg =
      "Nothing to push — set courier, tracking number, or tracking status on the POS order.";
    await markProcessOutcome(process._id, "failed", msg);
    return res.status(400).json({ success: false, message: msg });
  }

  try {
    return await runWithShopifyClient(integration, process, async (client) => {
      const fulfillmentOrders = await listShopifyFulfillmentOrders(
        client,
        remoteId,
      );
      if (fulfillmentOrders.length === 0) {
        const msg =
          "No Shopify fulfillment orders found for this order. " +
          "Ensure the custom app has read_merchant_managed_fulfillment_orders scope.";
        await markProcessOutcome(process._id, "failed", msg);
        return res.status(400).json({ success: false, message: msg });
      }

      const shipment = await syncShopifyOrderShipmentTracking(
        client,
        remoteId,
        fulfillmentOrders,
        tracking,
        posOrder.order_status,
      );

      if (
        shipment.action === "none" &&
        !(
          Array.isArray(shipment.shipment_events) &&
          shipment.shipment_events.length > 0
        )
      ) {
        const msg =
          tracking.tracking_number ?
            `Could not update Shopify shipping — ${shipment.reason || "no fulfillment to fulfill or update"}. ` +
            "Check fulfillment scopes and that the order is not already fully fulfilled without tracking."
          : "Nothing to push — add a courier tracking number on the POS order.";
        await markProcessOutcome(process._id, "failed", msg);
        return res.status(400).json({
          success: false,
          message: msg,
          data: { shipment, tracking },
        });
      }

      const label = posOrder.order_no || posOrder._id;
      const trackingLabel = tracking.tracking_number || "—";
      const courierLabel = tracking.courier_name || "—";
      const shopifyStatus =
        shipment.shipment_event_status ?
          shipment.shipment_event_status.replace(/_/g, " ")
        : "";
      const omsStatus = tracking.tracking_status || "";
      const remarks =
        shipment.action === "fulfilled" ?
          `Order ${label} fulfilled on Shopify #${remoteId} with ${courierLabel} tracking ${trackingLabel}` +
          (shopifyStatus ? ` (${shopifyStatus})` : "") +
          (omsStatus ? `. OMS: ${omsStatus}` : ".")
        : shipment.action === "tracking_updated" ?
          `Order ${label} tracking updated on Shopify #${remoteId}: ${courierLabel} ${trackingLabel}` +
          (shopifyStatus ? ` (${shopifyStatus})` : "") +
          (omsStatus ? `. OMS: ${omsStatus}` : ".")
        : `Order ${label} shipment status updated on Shopify #${remoteId}` +
          (shopifyStatus ? `: ${shopifyStatus}` : "") +
          (omsStatus ? ` (OMS: ${omsStatus})` : ".");
      await markProcessOutcome(process._id, "completed", remarks);

      return res.status(200).json({
        success: true,
        message: remarks,
        data: {
          order_id: posOrder._id,
          remote_id: remoteId,
          tracking,
          shipment,
        },
      });
    });
  } catch (error) {
    console.error(
      "Shopify order tracking push failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );
    const errorMessage = formatShopifyFulfillmentScopeError(
      error,
      "Failed to push order tracking to Shopify.",
    );
    await markProcessOutcome(process._id, "failed", errorMessage);
    return res.status(500).json({
      success: false,
      message: errorMessage,
      error: error?.response?.body || error?.response?.data || error,
    });
  }
}

/**
 * Import orders from Shopify into POS (batch). Store → POS.
 */
async function fetch_order(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { limit, offset, page } = resolveBatchPagination(process);

  try {
    return await runWithShopifyClient(integration, process, async (client, _integration, graphql) => {
      const query = {
        limit,
        status: "any",
        order: "id asc",
      };
      if (offset > 0) {
        query.since_id = offset;
      }

      // tries: the client retries dropped connections and 429 / 503 answers.
      const listResponse = await client.get({ path: "orders", query, tries: 3 });
      const remoteOrders =
        Array.isArray(listResponse?.body?.orders) ?
          listResponse.body.orders
        : [];
      const stats = createFetchOrderStats();

      const importCtx = { companyId, process, stats, req, graphql, client };

      for (const remote of remoteOrders) {
        try {
          await importShopifyOrderToPos(remote, importCtx);
        } catch (err) {
          console.error(
            `Failed to import Shopify order ${remote?.id}:`,
            err?.message || err,
          );
          recordOrderSkip(
            stats,
            {
              store: "shopify",
              remote_id: remote?.id,
              order_number: remote?.order_number,
              reason: "import_error",
              detail: err?.message || String(err),
            },
            importCtx,
          );
        }
      }

      const {
        inserted,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
      } = stats;
      const fetched = remoteOrders.length;
      const isComplete = fetched < limit;
      const lastRemoteId = fetched > 0 ? remoteOrders[fetched - 1]?.id : offset;
      const remarks = formatFetchOrderBatchRemarks({
        fetched,
        inserted,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
        isComplete,
        page: page + 1,
      });

      return finishFetchOrderBatch(req, res, process, {
        fetched,
        inserted,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
        isComplete,
        nextOffset: lastRemoteId || 0,
        remarks,
      });
    });
  } catch (error) {
    console.error(
      "Shopify order fetch failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );
    const errorMessage = formatShopifyErrorPayload(
      error,
      "Failed to fetch orders from Shopify.",
    );
    await logFetchOrderBatchFailed(req, {
      process,
      companyId,
      store: "shopify",
      errorMessage,
    });
    return failFetchOrderBatch(process, res, errorMessage, errorMessage);
  }
}

/**
 * Poll newest Shopify orders (newest first) and import any not yet in POS.
 * One execute-process call; process stays active for recurring cron runs.
 * `limit` = how many recent store orders to check (default 20, max 100).
 */
async function fetch_latest_order(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const perPage = resolveLatestOrderBatchLimit(process);

  try {
    return await runWithShopifyClient(integration, process, async (client, _integration, graphql) => {
      const listResponse = await client.get({
        path: "orders",
        query: {
          limit: perPage,
          status: "any",
          order: "id desc",
        },
        // The client retries dropped connections and 429 / 503 answers.
        tries: 3,
      });
      const remoteOrders =
        Array.isArray(listResponse?.body?.orders) ?
          listResponse.body.orders
        : [];
      const stats = createFetchOrderStats();
      const importCtx = { companyId, process, stats, req, graphql, client };

      for (const remote of remoteOrders) {
        try {
          await importShopifyOrderToPos(remote, importCtx);
        } catch (err) {
          console.error(
            `Failed to import Shopify order ${remote?.id}:`,
            err?.message || err,
          );
          recordOrderSkip(
            stats,
            {
              store: "shopify",
              remote_id: remote?.id,
              order_number: remote?.order_number,
              reason: "import_error",
              detail: err?.message || String(err),
            },
            importCtx,
          );
        }
      }

      const {
        inserted,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
      } = stats;
      const fetched = remoteOrders.length;
      const remarks = formatFetchLatestOrderRemarks({
        fetched,
        inserted,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
        limit: perPage,
      });

      return finishFetchLatestOrderBatch(req, res, process, {
        fetched,
        inserted,
        skipped,
        lines_inserted,
        lines_skipped,
        skipped_orders,
        remarks,
      });
    });
  } catch (error) {
    console.error(
      "Shopify latest order fetch failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );
    const errorMessage = formatShopifyErrorPayload(
      error,
      "Failed to fetch latest orders from Shopify.",
    );
    await logFetchOrderBatchFailed(req, {
      process,
      companyId,
      store: "shopify",
      errorMessage,
    });
    return failFetchOrderBatch(process, res, errorMessage, errorMessage);
  }
}

/**
 * Import products from Shopify into POS (batch). Store → POS.
 */
async function fetch_product(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { limit, offset, page } = resolveBatchPagination(process);

  try {
    return await runWithShopifyClient(integration, process, async (client) => {
      const query = {
        limit,
        order: "id asc",
      };
      if (offset > 0) {
        query.since_id = offset;
      }

      // fetch_product imports catalog only — do not resolve warehouse or sync qty/stock.
      const listResponse = await client.get({ path: "products", query });
      const remoteProducts =
        Array.isArray(listResponse?.body?.products) ?
          listResponse.body.products
        : [];
      const stats = {
        inserted: 0,
        updated: 0,
        skipped: 0,
        categories_found: 0,
        categories_inserted: 0,
        products_category_linked: 0,
        sync_product_mapped: 0,
        variations_fetched: 0,
        variations_inserted: 0,
        variations_updated: 0,
      };
      const categoryCtx = { companyId, process, stats };

      for (const remote of remoteProducts) {
        const name = String(remote?.title || "").trim();
        if (!name) {
          stats.skipped += 1;
          continue;
        }

        try {
          const variant =
            Array.isArray(remote?.variants) ? remote.variants[0] : null;
          const productPrice = mapShopifyVariantPrice(variant);
          const categoryIds = await resolvePosCategoryIdsFromShopifyProduct(
            remote,
            client,
            categoryCtx,
          );
          await importShopifyProductToPos(remote, {
            companyId,
            process,
            stats,
            productPrice,
            categoryIds,
            warehouseId: null,
            client,
          });
        } catch (err) {
          console.error(
            `Failed to import Shopify product ${remote?.id} (${name}):`,
            err?.message || err,
          );
          stats.skipped += 1;
        }
      }

      const {
        inserted,
        updated = 0,
        skipped,
        categories_found = 0,
        categories_inserted = 0,
        products_category_linked = 0,
        variations_fetched = 0,
        variations_inserted = 0,
        variations_updated = 0,
      } = stats;
      const fetched = remoteProducts.length;
      const isComplete = fetched < limit;
      const lastRemoteId =
        fetched > 0 ? remoteProducts[fetched - 1]?.id : offset;
      const variationSummary =
        variations_fetched > 0 ?
          `, variations fetched ${variations_fetched}, inserted ${variations_inserted}, updated ${variations_updated}`
        : "";
      const remarks =
        isComplete ?
          `Product import completed: batch fetched ${fetched}, inserted ${inserted}, updated ${updated}, skipped ${skipped}, stock not fetched${variationSummary}, categories found ${categories_found}, categories inserted ${categories_inserted}, products linked ${products_category_linked}.`
        : `Batch complete: fetched ${fetched}, inserted ${inserted}, updated ${updated}, skipped ${skipped}, stock not fetched${variationSummary}, categories found ${categories_found}, categories inserted ${categories_inserted}, products linked ${products_category_linked}. Call execute-process again for page ${page + 1}.`;

      return finishFetchProductBatch(req, res, process, {
        fetched,
        inserted,
        updated,
        skipped,
        categories_found,
        categories_inserted,
        products_category_linked,
        variations_fetched,
        variations_inserted,
        variations_updated,
        isComplete,
        nextOffset: lastRemoteId || 0,
        remarks,
      });
    });
  } catch (error) {
    console.error(
      "Shopify product fetch failed:",
      error?.response?.body || error?.response?.data || error?.message || error,
    );
    const errorMessage = formatShopifyErrorPayload(
      error,
      "Failed to fetch products from Shopify.",
    );
    return failFetchProductBatch(process, res, errorMessage, errorMessage);
  }
}

/**
 * Save Shopify vendor mapping for a POS brand (vendors are product-level on Shopify).
 */
async function sync_brand(req, res, process) {
  const integration = process?.integration_id;
  const brand = process?.brand_id;

  if (!validateShopifyIntegration(integration, res)) {
    return;
  }

  if (!brand) {
    return res.status(400).json({
      success: false,
      message:
        "Brand is required for sync_brand. Set brand_id on the process or pass ?brand_id=<id> on execute-process.",
    });
  }

  const name = brand.name?.trim();
  if (!name) {
    return res.status(400).json({
      success: false,
      message: "Brand name is required.",
    });
  }

  const companyId = resolveCompanyId(process);
  const referenceId = `vendor:${categorySlugFromName(name)}`;

  await upsertSyncBrandMapping({
    brandId: brand._id,
    integrationId: resolveIntegrationId(process),
    companyId,
    referenceId,
    createdBy: process.created_by?._id || process.created_by,
  });

  await markProcessOutcome(
    process._id,
    "completed",
    `Brand vendor mapping saved for Shopify: ${name}.`,
  );

  return res.status(200).json({
    success: true,
    message: `Brand : ${name} mapped for Shopify vendor (use sync_product to push products with this vendor).`,
    data: { brand_id: brand._id, refference_id: referenceId },
  });
}

module.exports = {
  buildShopifyClient,
  fetch_category,
  fetch_brand,
  fetch_order,
  fetch_latest_order,
  pull_order,
  push_order,
  push_order_tracking,
  cancelShopifyFulfillmentsForCancelledShipments,
  fetch_product,
  sync_product,
  sync_category,
  sync_brand,
  importShopifyOrderToPos,
  fetchShopifyRemoteOrder,
  runWithShopifyClient,
};
