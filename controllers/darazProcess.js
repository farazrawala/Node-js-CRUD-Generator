/**
 * Daraz Pakistan process handlers (same actions as woocommerceProcess / shopifyProcess).
 * REST host is always https://api.daraz.pk/rest — signed with HMAC-SHA256.
 * Price/stock updates use /product/price_quantity/update (not /product/price/sell/update).
 */
const {
  extractDarazImageUrls,
  syncFetchProductImages,
} = require("../utils/fetchProductImages");
const { resolveFetchProductBarcode } = require("../utils/fetchProductBarcode");
const { isThumbnailPath } = require("../utils/productImageThumbnail");
const Category = require("../models/category");
const Brand = require("../models/brands");
const Product = require("../models/product");
const OrderItem = require("../models/order_item");
const Order = require("../models/order");
const Integration = require("../models/integration");
const { recordOrderStatusUpdate } = require("../utils/orderStatusHistory");
const SyncProduct = require("../models/sync_product");
const SyncCategory = require("../models/sync_category");
const SyncBrand = require("../models/sync_brand");
const { generateTransactionNumber } = require("../utils/transactionNumber");
const {
  categorySlugFromName,
  resolveCompanyId,
  resolveIntegrationId,
  upsertSyncCategoryMapping,
  upsertSyncBrandMapping,
  upsertSyncProductMapping,
  findPosProductBySyncReference,
  resolveBatchPagination,
  resolveLatestOrderBatchLimit,
  findExistingCategory,
  findExistingBrand,
  findExistingProduct,
  findExistingProductBySku,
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
  findExistingImportedOrder,
  createImportedPosOrderOrGetExisting,
  resolveIntegrationOrderId,
  buildPosOrderLineItemsFromRemote,
  backfillPosOrderLinesIfEmpty,
  resolvePosProductForRemoteLine,
  resolveFetchOrderImportStatus,
  mapDarazOrderStatus,
  resolveOrderWebsiteStatus,
  createFetchOrderStats,
  createPullOrderStats,
  recordOrderSkip,
  formatFetchOrderBatchRemarks,
  formatFetchLatestOrderRemarks,
  formatPullOrderBatchRemarks,
  logFetchOrderBatchFailed,
  findOrCreatePosCustomerFromBilling,
  mapRemoteOrderAddressFields,
  isIncompleteOrderAddress,
  applyIncompleteAddressTagIfNeeded,
  remoteOrderCustomerNote,
  resolveSyncStockTotals,
  syncStockQuantity,
  formatSyncStockFieldRemark,
  updatePosOrderFromRemote,
  resolveCompanyDefaultCashAccountId,
  resolveRemoteOrderIdFromPosOrder,
  finishPullOrderBatch,
  failPullOrderBatch,
  resolvePosOrderTrackingForPush,
} = require("../utils/processHelpers");
const {
  resolvePosProductSku,
  resolveSyncProductPrice,
  formatProductSyncFieldRemarks,
  isIntegrationSyncEnabled,
  resolvePublicAssetUrl,
  resolveUploadFileOnDisk,
  uploadRelativePath,
} = require("../utils/integrationProductSync");
const {
  trimCredential,
  callDarazRest,
  callDarazImageUpload,
  darazResultData,
} = require("../utils/darazTokenRefresh");
const path = require("path");
const { invalidateModuleListCaches } = require("../utils/redisCache");
const { pairPosLinesToRemoteLines } = require("../utils/shopifyOrderLineRematch");

function toPlainIntegration(integration) {
  if (!integration) return null;
  if (typeof integration.toObject === "function") {
    return integration.toObject();
  }
  return { ...integration };
}

function validateDarazIntegration(integration, res) {
  const storeType = String(integration?.store_type || "").toLowerCase();
  if (storeType !== "daraz") {
    res.status(400).json({
      success: false,
      message: `Daraz process handlers require store_type=daraz (got ${integration?.store_type || "n/a"}).`,
    });
    return false;
  }
  return true;
}

function buildDarazClient(integration) {
  const row = toPlainIntegration(integration) || {};
  const appKey = trimCredential(row.key);
  const appSecret = trimCredential(row.secret);
  const accessToken = trimCredential(row.token);

  if (!appKey || !appSecret) {
    return {
      error:
        "Incomplete Daraz credentials. Set integration.key (app_key) and integration.secret (app_secret).",
    };
  }
  if (!accessToken) {
    return {
      error:
        "Daraz access token is missing. Click Generate Token, authorize the seller, then retry.",
    };
  }

  async function call(apiPath, apiParams = {}) {
    const result = await callDarazRest({
      apiPath,
      appKey,
      appSecret,
      apiParams: { access_token: accessToken, ...apiParams },
    });
    return darazResultData(result);
  }

  return { client: { call, appKey, appSecret, accessToken } };
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value == null) return [];
  return [value];
}

function darazCategoryChildNodes(node) {
  return asArray(
    node?.children ||
      node?.child ||
      node?.children_list ||
      node?.sub_categories ||
      node?.subCategories,
  );
}

function flattenDarazCategoryTree(nodes, parentId = null, path = [], acc = []) {
  for (const node of asArray(nodes)) {
    const categoryId = node?.category_id ?? node?.categoryId ?? node?.id;
    if (categoryId == null) continue;
    const name = String(node?.name || node?.var || "").trim();
    const nextPath = name ? [...path, name] : path;
    acc.push({
      category_id: String(categoryId),
      name,
      leaf: Boolean(node?.leaf),
      parent_id: parentId,
      path: nextPath.join(" > "),
    });
    const children = darazCategoryChildNodes(node);
    if (children.length) {
      flattenDarazCategoryTree(children, String(categoryId), nextPath, acc);
    }
  }
  return acc;
}

function isDarazCategoryId(value) {
  return /^\d+$/.test(String(value || "").trim());
}

function normalizeDarazCategoryName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function firstDarazLeafUnder(nodes, parentId) {
  const children = (nodes || []).filter(
    (node) => String(node.parent_id || "") === String(parentId || ""),
  );
  for (const child of children) {
    if (child.leaf) return child;
    const nested = firstDarazLeafUnder(nodes, child.category_id);
    if (nested) return nested;
  }
  return null;
}

function darazCategoryTokens(name) {
  return normalizeDarazCategoryName(name)
    .replace(/\bpajamas?\b/g, "pyjama")
    .replace(/\bpyjamas?\b/g, "pyjama")
    .replace(/\bsets\b/g, "set")
    .split(" ")
    .map((token) =>
      token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token,
    )
    .filter((token) => token.length >= 3);
}

/** Score a Daraz leaf against a POS category. A short name such as "Kids" must not beat "Pyjama sets". */
function scoreDarazCategoryName(candidateName, targetName) {
  const targetTokens = darazCategoryTokens(targetName);
  const candTokens = darazCategoryTokens(candidateName);
  if (!targetTokens.length || !candTokens.length) return 0;
  const overlap = candTokens.filter((token) => targetTokens.includes(token));
  if (!overlap.length) return 0;
  if (overlap.length === 1 && overlap[0].length < 6) return 0;
  return overlap.reduce((sum, token) => sum + token.length, 0);
}

function findDarazLeafCandidates(nodes, name) {
  const target = normalizeDarazCategoryName(name);
  if (!target || !nodes?.length) return [];

  const exactLeaves = nodes.filter(
    (node) =>
      node.leaf && normalizeDarazCategoryName(node.name) === target,
  );
  if (exactLeaves.length) return exactLeaves;

  const exact = nodes.find(
    (node) => normalizeDarazCategoryName(node.name) === target,
  );
  if (exact) {
    if (exact.leaf) return [exact];
    const under = firstDarazLeafUnder(nodes, exact.category_id);
    return under ? [under] : [];
  }

  return (nodes || [])
    .filter((node) => node.leaf)
    .map((node) => ({ node, score: scoreDarazCategoryName(node.name, name) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((row) => row.node);
}

function findDarazLeafForName(nodes, name) {
  return findDarazLeafCandidates(nodes, name)[0] || null;
}

async function loadDarazCategoryTree(client) {
  if (client?._darazCategoryTree) return client._darazCategoryTree;
  const data = await client.call("/category/tree/get", {});
  const tree = data?.category_list || data?.data || data;
  const all = flattenDarazCategoryTree(tree);
  if (client) client._darazCategoryTree = all;
  return all;
}

function darazProductName(remote) {
  return String(
    remote?.attributes?.name ||
      remote?.name ||
      remote?.product_name ||
      "",
  ).trim();
}

function darazSellerSku(sku) {
  return String(
    sku?.SellerSku || sku?.seller_sku || sku?.shop_sku || sku?.SkuId || "",
  ).trim();
}

function darazSkuPrice(sku) {
  const sale = Number(sku?.salePrice ?? sku?.SalePrice);
  if (Number.isFinite(sale) && sale > 0) return sale;
  const price = Number(sku?.price ?? sku?.Price);
  return Number.isFinite(price) && price > 0 ? price : 0;
}

function darazSkuQty(sku) {
  const qty = Number(sku?.quantity ?? sku?.Quantity ?? sku?.sellableStock);
  return Number.isFinite(qty) ? qty : 0;
}

function darazItemId(remote) {
  const id = remote?.item_id ?? remote?.itemId ?? remote?.product_id;
  return id != null && String(id).trim() ? String(id).trim() : "";
}

function darazSkus(remote) {
  const raw = remote?.skus || remote?.Skus || remote?.sku || [];
  return asArray(raw);
}

async function recordProductSyncMapping(
  process,
  companyId,
  posProductId,
  websiteProductId,
  stats,
) {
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
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlCdata(value) {
  return String(value ?? "").replace(/]]>/g, "]]&gt;");
}

function parseDarazSyncRef(referenceId) {
  const raw = String(referenceId || "").trim();
  if (!raw) return { itemId: "", skuId: "" };
  if (raw.includes(":")) {
    const [itemId, skuId] = raw.split(":");
    return {
      itemId: String(itemId || "").trim(),
      skuId: String(skuId || "").trim(),
    };
  }
  return { itemId: raw, skuId: "" };
}

function darazStockSyncEnabled(integration) {
  if (
    integration?.sync_product_quantity != null &&
    String(integration.sync_product_quantity).trim() !== ""
  ) {
    return isIntegrationSyncEnabled(integration, "sync_product_quantity");
  }
  return isIntegrationSyncEnabled(integration, "sync_product_stock");
}

function posProductDescription(product) {
  return String(product?.product_description || product?.product_name || "").trim();
}

function darazImageAssetPath(value) {
  if (value == null || value === "") return "";
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim();
  }
  if (typeof value !== "object" || Array.isArray(value)) return "";
  return String(
    value.url ||
      value.path ||
      value.src ||
      value.image_url ||
      value.imageUrl ||
      value.product_image ||
      value.image ||
      "",
  ).trim();
}

function collectDarazImageUrls(product) {
  const paths = [];
  const seen = new Set();
  const add = (value) => {
    const trimmed = darazImageAssetPath(value);
    if (
      !trimmed ||
      trimmed === "[object Object]" ||
      isThumbnailPath(trimmed) ||
      seen.has(trimmed)
    ) {
      return;
    }
    seen.add(trimmed);
    paths.push(trimmed);
  };
  add(product?.product_image);
  add(product?.image);
  if (Array.isArray(product?.multi_images)) {
    product.multi_images.forEach(add);
  }
  if (Array.isArray(product?.images)) {
    product.images.forEach(add);
  }
  const out = [];
  for (const asset of paths) {
    addToList(out, asset);
    if (!/^https?:\/\//i.test(asset)) {
      addToList(out, resolvePublicAssetUrl(asset));
    }
  }
  return out;
}

function addToList(list, value) {
  const trimmed = String(value || "").trim();
  if (!trimmed || list.includes(trimmed)) return;
  list.push(trimmed);
}

function isDarazHostedImage(url) {
  return /slatic\.net|lazcdn\.com|daraz\.(pk|com)/i.test(String(url || ""));
}

function darazMigratedImageUrl(data) {
  const image = data?.image && typeof data.image === "object" ? data.image : data;
  return String(
    image?.url ||
      image?.Url ||
      image?.url_online ||
      image?.image_url ||
      (typeof data?.image === "string" ? data.image : "") ||
      data?.url ||
      data?.image_url ||
      "",
  ).trim();
}

function darazImageMigratePayload(url) {
  return `<?xml version="1.0" encoding="UTF-8"?><Request><Image><Url>${xmlEscape(url)}</Url></Image></Request>`;
}

function isUnreachableDarazSourceUrl(url) {
  return /localhost|127\.0\.0\.1|0\.0\.0\.0|via\.placeholder/i.test(
    String(url || ""),
  );
}

async function prepareDarazImageUpload(source) {
  const sharp = require("sharp");
  const maxBytes = 900 * 1024;
  let buffer = await sharp(source)
    .rotate()
    .resize(800, 800, { fit: "inside", withoutEnlargement: false })
    .jpeg({ quality: 85 })
    .toBuffer();
  if (buffer.length > maxBytes) {
    buffer = await sharp(buffer).jpeg({ quality: 70 }).toBuffer();
  }
  const filename =
    typeof source === "string"
      ? `${path.basename(source, path.extname(source)) || "product"}.jpg`
      : "product.jpg";
  return { buffer, filename };
}

function looksLikeImageBytes(bytes) {
  if (!bytes || bytes.length < 4) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return true;
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true;
  return (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  );
}

function localDarazImageUrls(asset) {
  const relative = uploadRelativePath(asset);
  if (!relative) return [];
  const port = String(process.env.PORT || "8000").trim() || "8000";
  return [
    `http://127.0.0.1:${port}/${relative}`,
    `http://127.0.0.1/${relative}`,
  ];
}

async function downloadDarazImageCandidate(url) {
  const source = String(url || "").trim();
  if (!/^https?:\/\//i.test(source)) return null;
  const response = await fetch(source, {
    headers: { Accept: "image/*,*/*", "User-Agent": "Mozilla/5.0" },
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
  });
  const type = String(response.headers.get("content-type") || "");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok || !bytes.length) {
    console.warn(
      `Daraz image download failed for ${source}: HTTP ${response.status} ${type || "no content-type"}`,
    );
    return null;
  }
  if (!looksLikeImageBytes(bytes) && type && !/^image\//i.test(type)) {
    console.warn(
      `Daraz image download failed for ${source}: HTTP ${response.status} ${type}`,
    );
    return null;
  }
  return prepareDarazImageUpload(bytes);
}

async function downloadPublicDarazImage(url) {
  const source = String(url || "").trim();
  if (!/^https?:\/\//i.test(source) || isUnreachableDarazSourceUrl(source)) {
    return null;
  }
  const candidates = [source, ...localDarazImageUrls(source)];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const prepared = await downloadDarazImageCandidate(candidate);
      if (prepared) return prepared;
    } catch (err) {
      console.warn(
        `Daraz image download failed for ${candidate}:`,
        err?.message || err,
      );
    }
  }
  return null;
}

async function buildDarazPlaceholderImageBuffer() {
  const sharp = require("sharp");
  return sharp({
    create: {
      width: 800,
      height: 800,
      channels: 3,
      background: { r: 245, g: 245, b: 245 },
    },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
}

async function uploadDarazPlaceholderImage(client) {
  if (!client?.appKey || !client?.appSecret || !client?.accessToken) return "";
  const buffer = await buildDarazPlaceholderImageBuffer();
  const data = await callDarazImageUpload({
    appKey: client.appKey,
    appSecret: client.appSecret,
    accessToken: client.accessToken,
    fileBuffer: buffer,
    filename: "placeholder.jpg",
  });
  return darazMigratedImageUrl(data);
}

async function uploadLocalDarazImage(client, asset) {
  if (!client?.appKey || !client?.appSecret || !client?.accessToken) return "";
  const abs = resolveUploadFileOnDisk(asset);
  const prepared = abs
    ? await prepareDarazImageUpload(abs)
    : await downloadPublicDarazImage(asset);
  if (!prepared) {
    console.warn(
      `Daraz image bytes unavailable for ${asset}${abs ? "" : " (file not found on disk)"}`,
    );
    return "";
  }
  const data = await callDarazImageUpload({
    appKey: client.appKey,
    appSecret: client.appSecret,
    accessToken: client.accessToken,
    fileBuffer: prepared.buffer,
    filename: prepared.filename,
  });
  return darazMigratedImageUrl(data);
}

function darazChartCandidates(chartSource) {
  const source = String(chartSource || "").trim();
  if (!source) return [];
  const candidates = [source];
  if (!/^https?:\/\//i.test(source)) {
    const publicUrl = resolvePublicAssetUrl(source);
    if (publicUrl && publicUrl !== source) candidates.push(publicUrl);
  }
  return candidates;
}

async function migrateDarazImages(client, urls) {
  const migrated = [];
  for (const url of urls) {
    if (migrated.length >= 8) break;
    if (isDarazHostedImage(url)) {
      migrated.push(url);
      continue;
    }

    try {
      const uploaded = await uploadLocalDarazImage(client, url);
      if (uploaded) {
        migrated.push(uploaded);
        continue;
      }
      console.warn(`Daraz image/upload returned no URL for ${url}`);
    } catch (err) {
      console.warn(`Daraz image/upload failed for ${url}:`, err?.message || err);
    }

    if (!/^https?:\/\//i.test(url) || isUnreachableDarazSourceUrl(url)) {
      console.warn(`Skip Daraz image/migrate for unreachable URL ${url}`);
      continue;
    }

    try {
      let data = await client.call("/image/migrate", {
        payload: darazImageMigratePayload(url),
      });
      if (!data?.image && url) {
        data = await client.call("/image/migrate", { url });
      }
      const hosted = darazMigratedImageUrl(data);
      if (hosted) migrated.push(hosted);
      else {
        console.warn(`Daraz image/migrate returned no URL for ${url}`);
      }
    } catch (err) {
      console.warn(
        `Daraz image/migrate failed for ${url}:`,
        err?.message || err,
      );
    }
  }
  return migrated.filter(Boolean);
}

async function resolveDarazCreateImages(client, product, companyId, options = {}) {
  const imageSyncEnabled = options.imageSyncEnabled !== false;
  const urls = [
    ...collectDarazImageUrls(product),
    ...(options.extraProducts || []).flatMap((row) => collectDarazImageUrls(row)),
  ];
  if (imageSyncEnabled) {
    const images = await migrateDarazImages(client, urls);
    if (images.length) return images;
    if (urls.length) {
      const err = new Error(
        "Daraz did not accept the product images. The image files could not be uploaded to Daraz.",
      );
      err.statusCode = 400;
      throw err;
    }
  }
  const placeholder = await uploadDarazPlaceholderImage(client);
  return placeholder ? [placeholder] : [];
}

async function darazHostedImagesForProduct(client, product) {
  const hosted = [];
  for (const url of collectDarazImageUrls(product)) {
    const [image] = await migrateDarazImages(client, [url]);
    if (image && !hosted.includes(image)) hosted.push(image);
  }
  return hosted;
}

function isDarazAttrOn(value) {
  return (
    value === 1 ||
    value === true ||
    value === "1" ||
    String(value || "").toLowerCase() === "true"
  );
}

function darazAttrName(attr) {
  return String(attr?.name || attr?.attribute || "").trim();
}

function darazAttrInputType(attr) {
  return String(attr?.input_type || attr?.inputType || "").toLowerCase();
}

function darazAttrOptions(attr) {
  return asArray(attr?.options || attr?.options_list);
}

function darazFirstOptionName(attr) {
  const opt = darazAttrOptions(attr)[0];
  return String(opt?.name || opt?.en_name || opt?.label || "").trim();
}

function darazOptionNames(attr) {
  return darazAttrOptions(attr)
    .map((opt) => String(opt?.name || opt?.en_name || opt?.label || "").trim())
    .filter(Boolean);
}

function pickDarazEnumValue(attr, preferred) {
  const options = darazOptionNames(attr);
  if (!options.length) return preferred || "";
  const prefs = asArray(preferred)
    .map((value) => String(value || "").trim().toLowerCase())
    .filter(Boolean);
  const hit = options.find((name) => prefs.includes(name.toLowerCase()));
  return hit || options[0];
}

function preferredSaleValueFromName(attr, ctx) {
  const haystack = String(ctx?.name || "").toLowerCase();
  if (!haystack) return "";
  const hits = darazOptionNames(attr).filter((opt) => {
    const needle = opt.toLowerCase();
    return needle.length >= 3 && haystack.includes(needle);
  });
  hits.sort((a, b) => b.length - a.length);
  return hits[0] || "";
}

function isDarazSaleProp(attr) {
  return isDarazAttrOn(attr?.is_sale_prop) || isDarazAttrOn(attr?.isSaleProp);
}

/** Frame Color and Lens Color are one variation theme. Daraz C008 rejects two of them on a single SKU. */
function darazSalePropGroup(attr) {
  const label = String(attr?.label || attr?.feed_name || attr?.feedName || "").toLowerCase();
  const name = `${darazAttrName(attr)} ${label}`.toLowerCase();
  if (/color|colour|frame|lens|shade/.test(name)) return "color";
  if (/size/.test(name)) return "size";
  return `attr:${darazAttrName(attr).toLowerCase()}`;
}

function darazSalePropScore(attr, ctx) {
  const name = darazAttrName(attr).toLowerCase();
  let score = 0;
  if (name === "color_family") score += 100;
  if (preferredSaleValueFromName(attr, ctx)) score += 50;
  if (isDarazAttrOn(attr?.is_mandatory) || isDarazAttrOn(attr?.isMandatory)) score += 10;
  return score;
}

function chosenDarazSalePropNames(attrs, ctx) {
  const best = new Map();
  for (const attr of attrs || []) {
    const name = darazAttrName(attr);
    if (!name || !isValidDarazAttrKey(name) || !isDarazSaleProp(attr)) continue;
    const group = darazSalePropGroup(attr);
    const score = darazSalePropScore(attr, ctx);
    const current = best.get(group);
    if (!current || score > current.score) best.set(group, { name, score });
  }
  return new Set([...best.values()].map((row) => row.name));
}

function darazLooseKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/years?/g, "yr")
    .replace(/yrs?/g, "yr")
    .replace(/months?/g, "mo")
    .replace(/[^a-z0-9]+/g, "");
}

/** POS variation names end in "[Size: M - Color: Red]" (ai-pos productVariationUtils). */
function parsePosVariationParts(name) {
  const match = String(name || "").match(/\[([^\]]*)\]\s*$/);
  const inner = String(match?.[1] || "").trim();
  if (!inner) return [];
  // "1 - 2 Years" is one size, not two variation parts.
  if (!/:\s/.test(inner) && /^\d+\s*-\s*\d+/.test(inner)) {
    return [{ name: "", value: inner }];
  }
  const pieces = /:\s/.test(inner)
    ? inner.split(/\s-\s(?=(?:(?!\s-\s)[^:])+:\s)/)
    : inner.split(" - ");
  return pieces
    .map((piece) => {
      const at = piece.indexOf(":");
      if (at === -1) return { name: "", value: piece.trim() };
      return { name: piece.slice(0, at).trim(), value: piece.slice(at + 1).trim() };
    })
    .filter((part) => part.value);
}

function darazOptionForValue(attr, value) {
  const raw = String(value || "").trim().replace(/-\d+$/, "");
  const want = darazLooseKey(raw);
  if (!want) return "";
  return darazOptionNames(attr).find((opt) => darazLooseKey(opt) === want) || "";
}

function posVariationPartForSaleProp(attr, parts) {
  const group = darazSalePropGroup(attr);
  const keys = [darazAttrName(attr), attr?.label, attr?.feed_name, attr?.feedName]
    .map(darazLooseKey)
    .filter(Boolean);
  return parts.find((part) => {
    const key = darazLooseKey(part.name);
    if (!key) return false;
    if (keys.includes(key)) return true;
    if (group === "color") return /colou?r|shade/.test(key);
    if (group === "size") return key.includes("size");
    return false;
  });
}

/** This SKU's own value for a sale prop, read from its POS variation name; "" when the name does not say. */
function saleValueFromPosVariation(attr, parts) {
  if (!parts?.length) return "";
  const part = posVariationPartForSaleProp(attr, parts);
  if (part) return darazOptionForValue(attr, part.value) || part.value;
  for (const row of parts) {
    if (row.name) continue;
    const hit = darazOptionForValue(attr, row.value);
    if (hit) return hit;
  }
  return "";
}

/** Daraz rejects the whole create (4112) when two SKUs carry the same sale-prop values. */
function duplicateDarazSalePropMessage(skus, attrs, saleProps) {
  if (!Array.isArray(skus) || skus.length < 2) return "";
  const props = (attrs || []).filter((attr) => saleProps?.has(darazAttrName(attr)));
  if (!props.length) {
    return `This Daraz category has no sale properties (such as colour or size), so it cannot hold ${skus.length} variations. Map the POS category to a Daraz category that has them, then sync again.`;
  }
  const labels = props.map((attr) => String(attr?.label || darazAttrName(attr)).trim());
  const seen = new Map();
  for (const sku of skus) {
    const values = props.map((attr) =>
      String(sku.attributes?.[darazAttrName(attr)] ?? "").trim(),
    );
    const key = values.map((value) => value.toLowerCase()).join("\u0000");
    const first = seen.get(key);
    if (first) {
      const shown = labels
        .map((label, i) => `${label}: ${values[i] || "(empty)"}`)
        .join(", ");
      return `Daraz needs every variation to differ in ${labels.join(" / ")}, but SKUs ${first.sellerSku} and ${sku.sellerSku} would both be sent as ${shown}. Give each variation its own ${labels.join(" or ")} value, or map the POS category to a Daraz category whose sale properties match these variations (for example Size), then sync again.`;
    }
    seen.set(key, sku);
  }
  return "";
}

function assertDistinctDarazSaleProps(skus, attrs, saleProps) {
  const message = duplicateDarazSalePropMessage(skus, attrs, saleProps);
  if (!message) return;
  const err = new Error(message);
  err.statusCode = 400;
  throw err;
}

function assignDarazSkuSaleProps(attributes, skus, ctx) {
  const saleProps = chosenDarazSalePropNames(attributes, ctx);
  const usedSizes = new Map();
  const skusWithAttributes = skus.map((sku) => {
    const skuAttributes = buildDarazAttributeObject(
      attributes,
      {
        ...ctx,
        name: sku.variationName || ctx.name,
        saleProps,
        variationParts: parsePosVariationParts(sku.variationName),
      },
      true,
    );
    for (const attr of attributes || []) {
      const name = darazAttrName(attr);
      if (!saleProps.has(name) || darazSalePropGroup(attr) !== "size") continue;
      const picked = String(sku.darazSize || "").trim();
      if (picked) {
        skuAttributes[name] = darazOptionForValue(attr, picked) || picked;
      }
      const used = usedSizes.get(name) || new Set();
      let value = String(skuAttributes[name] || "").trim();
      if (!value || used.has(value.toLowerCase())) {
        const next = darazOptionNames(attr).find(
          (opt) => !used.has(opt.toLowerCase()),
        );
        if (next) {
          skuAttributes[name] = next;
          value = next;
        }
      }
      if (value) used.add(value.toLowerCase());
      usedSizes.set(name, used);
    }
    return { ...sku, attributes: skuAttributes };
  });
  return {
    saleProps,
    skusWithAttributes,
    duplicate: duplicateDarazSalePropMessage(skusWithAttributes, attributes, saleProps),
  };
}

async function posCategoryLabels(product) {
  let cats = Array.isArray(product?.category_id)
    ? product.category_id
    : product?.category_id
      ? [product.category_id]
      : [];
  const productId = String(product?._id || "");
  if (!cats.length && /^[a-f0-9]{24}$/i.test(productId)) {
    const row = await Product.findById(productId).select("category_id").lean();
    cats = Array.isArray(row?.category_id) ? row.category_id : [];
  }
  const names = [];
  const ids = [];
  for (const cat of cats) {
    if (cat && typeof cat === "object" && cat.name) names.push(String(cat.name));
    const id = coalesceObjectId(cat?._id || cat);
    if (id) ids.push(id);
  }
  if (!names.length && ids.length) {
    const rows = await Category.find({ _id: { $in: ids }, deletedAt: null })
      .select("name")
      .lean();
    names.push(...rows.map((row) => row.name).filter(Boolean));
  }
  return { names, categoryId: ids[0] || null };
}

function isDarazSkuAttribute(attr) {
  const type = String(attr?.attribute_type || attr?.attributeType || "").toLowerCase();
  return (
    type === "sku" ||
    isDarazAttrOn(attr?.is_sale_prop) ||
    isDarazAttrOn(attr?.isSaleProp)
  );
}

function isDarazMandatoryAttribute(attr) {
  return (
    isDarazAttrOn(attr?.is_mandatory) ||
    isDarazAttrOn(attr?.isMandatory) ||
    isDarazAttrOn(attr?.is_sale_prop) ||
    isDarazAttrOn(attr?.isSaleProp)
  );
}

const DARAZ_SKU_STRUCTURAL_ATTRS = new Set([
  "sellersku",
  "quantity",
  "price",
  "special_price",
  "special_from_date",
  "special_to_date",
  "package_length",
  "package_height",
  "package_width",
  "package_weight",
  "package_content",
  "images",
  "barcode_ean",
  "tax_class",
]);

const DARAZ_PRODUCT_STRUCTURAL_ATTRS = new Set([
  "name",
  "name_en",
  "title",
  "description",
  "description_en",
  "short_description",
  "short_description_en",
  "brand",
  "brand_id",
]);

function darazPlainText(value) {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** Daraz "Product details" renders short_description_en as a bullet list. */
function darazHighlightsHtml(value, name) {
  const plain = darazPlainText(value);
  const namePlain = darazPlainText(name);
  let parts = plain
    .split(/\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    parts = plain
      .split(/(?<=[.!?])\s+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 15);
  }
  parts = parts.filter(
    (part) => part.toLowerCase() !== namePlain.toLowerCase(),
  );
  if (!parts.length) parts = [plain || namePlain || "N/A"];
  const items = parts.slice(0, 8).map((part) => part.slice(0, 240));
  return `<ul>${items.map((part) => `<li>${xmlEscape(part)}</li>`).join("")}</ul>`;
}

/** Long description. Daraz only keeps a small HTML subset. */
function darazDescriptionHtml(value, name) {
  const text = String(value || "").trim();
  if (!text) return darazHighlightsHtml(name, name);
  if (!/<[a-z][\s\S]*>/i.test(text)) {
    return darazPlainText(text)
      .split(/\n+/)
      .filter(Boolean)
      .map((part) => `<p>${xmlEscape(part)}</p>`)
      .join("");
  }
  return text
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/\s(?:style|class|id|dir|lang)="[^"]*"/gi, "")
    .replace(/<\/?(?:span|div|font|section|article)[^>]*>/gi, "")
    .replace(/<h[1-6][^>]*>/gi, "<p><strong>")
    .replace(/<\/h[1-6]>/gi, "</strong></p>");
}

function darazRichText(value) {
  return darazDescriptionHtml(value);
}

function savedDarazAttributes(product) {
  const raw = product?.daraz_attributes;
  if (!raw) return {};
  let source = raw;
  if (typeof raw === "string") {
    try {
      source = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    const name = String(key || "").trim();
    const text = Array.isArray(value) ? value.filter(Boolean).join(",") : String(value ?? "").trim();
    if (!name || !text) continue;
    out[name] = text;
  }
  return out;
}

async function fetchDarazCategoryAttributes(client, categoryId) {
  const data = await client.call("/category/attributes/get", {
    primary_category_id: String(categoryId),
  });
  return asArray(
    Array.isArray(data) ? data : data?.attributes || data?.attribute || data,
  );
}

function isValidDarazAttrKey(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || ""));
}

function darazIntegerPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "1";
  return String(Math.round(n));
}

function sanitizeDarazSellerSku(sku) {
  const cleaned = String(sku || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned.slice(0, 64);
}

function valueForDarazAttribute(attr, ctx) {
  const name = darazAttrName(attr);
  const input = darazAttrInputType(attr);
  if (!name || input === "img" || input === "date") return "";
  const known = ctx.known?.[name] ?? ctx.known?.[name.toLowerCase()];
  if (
    input.includes("select") ||
    input.includes("enum") ||
    input === "multiselect"
  ) {
    return pickDarazEnumValue(attr, known);
  }
  if (known != null && String(known).trim() !== "") return String(known);
  if (input === "numeric") return "1";
  if (input === "richtext") return ctx.richText;
  if (name === "model") return ctx.model || ctx.sku || "";
  if (/^(name|title|name_en)$/i.test(name)) return ctx.name || ctx.sku || "";
  return "";
}

function buildDarazAttributeObject(attrs, ctx, skuLevel) {
  const out = {};
  const saleProps = skuLevel
    ? ctx?.saleProps || chosenDarazSalePropNames(attrs, ctx)
    : null;
  for (const attr of attrs || []) {
    const name = darazAttrName(attr);
    if (!name || !isValidDarazAttrKey(name)) continue;
    const key = name.toLowerCase();
    if (skuLevel) {
      if (DARAZ_SKU_STRUCTURAL_ATTRS.has(key)) continue;
      if (!(isDarazSkuAttribute(attr) && isDarazMandatoryAttribute(attr))) continue;
      if (isDarazSaleProp(attr) && !saleProps.has(name)) continue;
    } else {
      if (isDarazSkuAttribute(attr)) continue;
      if (DARAZ_PRODUCT_STRUCTURAL_ATTRS.has(key)) continue;
      const known = ctx.known?.[name] ?? ctx.known?.[key];
      const hasKnown = known != null && String(known).trim() !== "";
      if (!isDarazMandatoryAttribute(attr) && !hasKnown) continue;
    }
    let value = valueForDarazAttribute(attr, ctx);
    if (skuLevel && isDarazSaleProp(attr)) {
      const known = ctx?.known?.[name] ?? ctx?.known?.[key];
      const hasKnown = known != null && String(known).trim() !== "";
      if (!hasKnown) {
        value =
          saleValueFromPosVariation(attr, ctx?.variationParts) ||
          preferredSaleValueFromName(attr, ctx) ||
          value;
      }
    }
    if (value) out[name] = value;
  }
  return out;
}

function darazAttributeObjectXml(obj) {
  return Object.entries(obj || {})
    .map(([name, value]) => `        <${name}>${xmlEscape(value)}</${name}>`)
    .join("\n");
}

function buildDarazAttributeXml(attrs, ctx, skuLevel) {
  return darazAttributeObjectXml(buildDarazAttributeObject(attrs, ctx, skuLevel));
}

function buildDarazProductCreatePayload({
  primaryCategory,
  name,
  description,
  brand,
  extraAttributes,
  extraSkuAttributes,
  images,
  skus,
}) {
  const imageList = (images || []).filter(Boolean);
  const skuList = (skus || []).map((sku) => {
    const sellerSku =
      sanitizeDarazSellerSku(sku.sellerSku) || sanitizeDarazSellerSku(name) || "SKU";
    const price = Number(sku.price);
    const quantity = Number(sku.quantity);
    return {
      SellerSku: sellerSku,
      quantity: String(Number.isFinite(quantity) && quantity >= 0 ? quantity : 0),
      price: darazIntegerPrice(sku.price),
      package_length: "10",
      package_height: "10",
      package_width: "10",
      package_weight: "1",
      package_content: String(sku.packageContent || sellerSku),
      ...(extraSkuAttributes || {}),
      ...(sku.attributes || {}),
      Images: { Image: imageList },
    };
  });
  const body = darazDescriptionHtml(description || name, name);
  const highlights = darazHighlightsHtml(description || name, name);
  return {
    Request: {
      Product: {
        PrimaryCategory: String(primaryCategory),
        Images: { Image: imageList },
        Attributes: {
          name: String(name || sellerNameFallback(skus)),
          name_en: String(name || sellerNameFallback(skus)),
          title: String(name || sellerNameFallback(skus)),
          description: body,
          description_en: body,
          short_description: highlights,
          short_description_en: highlights,
          brand: String(brand || "No Brand"),
          ...(extraAttributes || {}),
        },
        Skus: { Sku: skuList },
      },
    },
  };
}

function sellerNameFallback(skus) {
  return sanitizeDarazSellerSku(skus?.[0]?.sellerSku) || "Product";
}

function darazSkuImageList(skuImages, parentImages = []) {
  const own = (skuImages || []).filter(Boolean);
  const parent = (parentImages || []).filter(Boolean);
  const front = parent[0] || own[0] || "";
  const merged = [];
  const add = (url) => {
    if (url && !merged.includes(url)) merged.push(url);
  };
  add(front);
  (own.length ? own : parent).forEach(add);
  return merged;
}

function buildDarazSkuXml(sku, extraSkuXml = "", images = []) {
  const price = Number(sku.price);
  const quantity = Number(sku.quantity);
  const skuImages = darazSkuImageList(sku.images, images);
  const imageXml = (skuImages || [])
    .map((url) => `            <Image>${xmlEscape(url)}</Image>`)
    .join("\n");
  const attributeXml = [extraSkuXml, darazAttributeObjectXml(sku.attributes)]
    .filter(Boolean)
    .join("\n");
  return `        <Sku>
          <SellerSku>${xmlEscape(sku.sellerSku)}</SellerSku>
          <quantity>${xmlEscape(Number.isFinite(quantity) && quantity >= 0 ? quantity : 0)}</quantity>
          <price>${xmlEscape(darazIntegerPrice(sku.price))}</price>
          <package_length>10</package_length>
          <package_height>10</package_height>
          <package_width>10</package_width>
          <package_weight>1</package_weight>
          <package_content>${xmlEscape(sku.packageContent || sku.sellerSku)}</package_content>
${attributeXml}
          <Images>
${imageXml}
          </Images>
        </Sku>`;
}

function buildDarazProductCreateXml({
  primaryCategory,
  name,
  description,
  brand,
  extraAttributeXml,
  extraSkuXml,
  images,
  skus,
}) {
  const imageXml = (images || [])
    .map((url) => `        <Image>${xmlEscape(url)}</Image>`)
    .join("\n");
  const skuXml = (skus || [])
    .map((sku) => buildDarazSkuXml(sku, extraSkuXml, images))
    .join("\n");
  const body = darazDescriptionHtml(description || name, name);
  const highlights = darazHighlightsHtml(description || name, name);
  return `<?xml version="1.0" encoding="UTF-8" ?>
<Request>
  <Product>
    <PrimaryCategory>${xmlEscape(primaryCategory)}</PrimaryCategory>
    <Images>
${imageXml}
    </Images>
    <Attributes>
      <name>${xmlEscape(name)}</name>
      <name_en>${xmlEscape(name)}</name_en>
      <title>${xmlEscape(name)}</title>
      <description><![CDATA[${xmlCdata(body)}]]></description>
      <short_description><![CDATA[${xmlCdata(highlights)}]]></short_description>
      <short_description_en><![CDATA[${xmlCdata(highlights)}]]></short_description_en>
      <description_en><![CDATA[${xmlCdata(body)}]]></description_en>
      <brand>${xmlEscape(brand || "No Brand")}</brand>
${extraAttributeXml || ""}
    </Attributes>
    <Skus>
${skuXml}
    </Skus>
  </Product>
</Request>`;
}

function normalizeDarazUpdateSkus(skus = [], fallbackImages = []) {
  return (skus || [])
    .map((sku) => {
      const sellerSku =
        sanitizeDarazSellerSku(sku.sellerSku || sku.SellerSku) ||
        String(sku.sellerSku || sku.SellerSku || "").trim();
      const skuId = String(sku.skuId || sku.SkuId || sku.sku_id || "").trim();
      if (!sellerSku && !skuId) return null;
      const quantity = Number(sku.quantity);
      return {
        sellerSku,
        skuId,
        price: darazIntegerPrice(sku.price),
        quantity: String(
          Number.isFinite(quantity) && quantity >= 0 ? quantity : 1,
        ),
        images: darazSkuImageList(sku.images, fallbackImages),
      };
    })
    .filter(Boolean);
}

function buildDarazProductUpdateXml({
  itemId,
  name,
  description,
  images,
  skus = [],
}) {
  const attrs = [];
  if (name) {
    attrs.push(`        <name>${xmlEscape(name)}</name>`);
    attrs.push(`        <name_en>${xmlEscape(name)}</name_en>`);
  }
  if (description) {
    const body = darazDescriptionHtml(description, name);
    const highlights = darazHighlightsHtml(description, name);
    attrs.push(
      `        <short_description><![CDATA[${xmlCdata(highlights)}]]></short_description>`,
    );
    attrs.push(
      `        <short_description_en><![CDATA[${xmlCdata(highlights)}]]></short_description_en>`,
    );
    attrs.push(
      `        <description><![CDATA[${xmlCdata(body)}]]></description>`,
    );
    attrs.push(
      `        <description_en><![CDATA[${xmlCdata(body)}]]></description_en>`,
    );
  }
  const imageXml =
    (images || []).length ?
      `    <Images>
${images.map((url) => `      <Image>${xmlEscape(url)}</Image>`).join("\n")}
    </Images>`
    : "";
  const skuRows = normalizeDarazUpdateSkus(skus, images);
  const skuXml = skuRows
    .map((sku) => {
      const skuImageXml = sku.images.length
        ? `          <Images>
${sku.images.map((url) => `            <Image>${xmlEscape(url)}</Image>`).join("\n")}
          </Images>`
        : "";
      return `        <Sku>
          ${sku.skuId ? `<SkuId>${xmlEscape(sku.skuId)}</SkuId>` : ""}
          <SellerSku>${xmlEscape(sku.sellerSku)}</SellerSku>
          <quantity>${xmlEscape(sku.quantity)}</quantity>
          <price>${xmlEscape(sku.price)}</price>
          <package_length>10</package_length>
          <package_height>10</package_height>
          <package_width>10</package_width>
          <package_weight>1</package_weight>
${skuImageXml}
        </Sku>`;
    })
    .join("\n");
  if (!skuXml) {
    throw new Error("Daraz /product/update requires at least one Sku (SellerSku or SkuId).");
  }
  return `<?xml version="1.0" encoding="UTF-8" ?>
<Request>
  <Product>
    <ItemId>${xmlEscape(itemId)}</ItemId>
${imageXml}
    <Attributes>
${attrs.join("\n")}
    </Attributes>
    <Skus>
${skuXml}
    </Skus>
  </Product>
</Request>`;
}

function buildDarazProductUpdatePayload({
  itemId,
  name,
  description,
  images,
  skus = [],
}) {
  const skuRows = normalizeDarazUpdateSkus(skus, images);
  if (!skuRows.length) {
    throw new Error("Daraz /product/update requires at least one Sku (SellerSku or SkuId).");
  }
  const attributes = {};
  if (name) {
    attributes.name = name;
    attributes.name_en = name;
  }
  if (description) {
    const body = darazDescriptionHtml(description, name);
    const highlights = darazHighlightsHtml(description, name);
    attributes.short_description = highlights;
    attributes.short_description_en = highlights;
    attributes.description = body;
    attributes.description_en = body;
  }
  return {
    Request: {
      Product: {
        ItemId: String(itemId),
        ...(images?.length ? { Images: { Image: images } } : {}),
        Attributes: attributes,
        Skus: {
          Sku: skuRows.map((sku) => ({
            ...(sku.skuId ? { SkuId: sku.skuId } : {}),
            SellerSku: sku.sellerSku,
            quantity: sku.quantity,
            price: sku.price,
            package_length: "10",
            package_height: "10",
            package_width: "10",
            package_weight: "1",
            ...(sku.images.length ? { Images: { Image: sku.images } } : {}),
          })),
        },
      },
    },
  };
}

async function rememberDarazCategoryMapping(
  process,
  companyId,
  posCategoryId,
  remoteId,
) {
  if (!process || !posCategoryId || !isDarazCategoryId(remoteId)) return;
  try {
    await recordCategorySyncMapping(
      process,
      companyId,
      posCategoryId,
      remoteId,
    );
  } catch (err) {
    console.warn(
      `Daraz category mapping ${posCategoryId} → ${remoteId} failed:`,
      err?.message || err,
    );
  }
}

async function resolveDarazPrimaryCategoryId(
  product,
  integrationId,
  companyId,
  { client, process } = {},
) {
  const assignedOnProduct = String(product?.daraz_category_id || "")
    .replace(/^daraz-/i, "")
    .trim();
  if (isDarazCategoryId(assignedOnProduct)) return assignedOnProduct;

  const cats = Array.isArray(product?.category_id)
    ? product.category_id
    : product?.category_id
      ? [product.category_id]
      : [];
  const ids = cats.map(coalesceObjectId).filter(Boolean);
  const posCategories = ids.length
    ? await Category.find({
        _id: { $in: ids },
        deletedAt: null,
      })
        .select("name slug")
        .lean()
    : [];

  if (ids.length) {
    const mapped = await SyncCategory.find({
      category_id: { $in: ids },
      integration_id: integrationId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    }).lean();
    for (const row of mapped) {
      const ref = String(row?.refference_id || "")
        .replace(/^daraz-/i, "")
        .trim();
      if (isDarazCategoryId(ref)) return ref;
    }
  }

  for (const cat of posCategories) {
    const fromSlug = String(cat.slug || "")
      .replace(/^daraz-/i, "")
      .trim();
    if (isDarazCategoryId(fromSlug)) {
      await rememberDarazCategoryMapping(
        process,
        companyId,
        cat._id,
        fromSlug,
      );
      return fromSlug;
    }
  }

  if (posCategories.length) {
    const allMaps = await SyncCategory.find({
      integration_id: integrationId,
      company_id: companyId,
      status: "active",
      deletedAt: null,
    }).lean();
    if (allMaps.length) {
      const mappedCats = await Category.find({
        _id: { $in: allMaps.map((row) => row.category_id).filter(Boolean) },
        deletedAt: null,
      })
        .select("name")
        .lean();
      const byName = new Map(
        mappedCats.map((row) => [
          normalizeDarazCategoryName(row.name),
          String(row._id),
        ]),
      );
      for (const cat of posCategories) {
        const mappedId = byName.get(normalizeDarazCategoryName(cat.name));
        if (!mappedId) continue;
        const row = allMaps.find(
          (item) => String(item.category_id) === mappedId,
        );
        const ref = String(row?.refference_id || "")
          .replace(/^daraz-/i, "")
          .trim();
        if (!isDarazCategoryId(ref)) continue;
        await rememberDarazCategoryMapping(process, companyId, cat._id, ref);
        return ref;
      }
    }
  }

  if (client && posCategories.length) {
    try {
      const tree = await loadDarazCategoryTree(client);
      for (const cat of posCategories) {
        const node = findDarazLeafForName(tree, cat.name);
        const remoteId = String(node?.category_id || "").trim();
        if (!isDarazCategoryId(remoteId)) continue;
        await rememberDarazCategoryMapping(
          process,
          companyId,
          cat._id,
          remoteId,
        );
        return remoteId;
      }
    } catch (err) {
      console.warn(
        "Daraz category tree lookup failed:",
        err?.message || err,
      );
    }
  }

  // No guessing past this point: another category's mapping or a product-name match
  // put products in unrelated Daraz categories. createDarazListing reports the gap.
  return "";
}

async function resolveDarazBrandForCreate(product, integrationId, companyId) {
  const brandId = coalesceObjectId(product?.brand_id);
  let name = "No Brand";
  if (!brandId) return { brand: name };
  const brand = await Brand.findById(brandId).select("name").lean();
  if (brand?.name) name = String(brand.name).trim() || name;
  const mapped = await SyncBrand.findOne({
    brand_id: brandId,
    integration_id: integrationId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  }).lean();
  const ref = String(mapped?.refference_id || "").trim();
  if (ref && /^\d+$/.test(ref)) {
    return { brand: name, brand_id: ref };
  }
  return { brand: name };
}

async function findDarazProductBySellerSku(client, sku, productName = "") {
  const candidates = [
    ...new Set(
      [String(sku || "").trim(), sanitizeDarazSellerSku(sku)].filter(Boolean),
    ),
  ];
  const searches = [];
  for (const candidate of candidates) {
    searches.push({
      filter: "all",
      sku_seller_list: JSON.stringify([candidate]),
    });
    searches.push({ filter: "all", search: candidate });
    searches.push({ filter: "pending", search: candidate });
  }
  const name = String(productName || "").trim();
  if (name) searches.push({ filter: "all", search: name });

  const matchesCandidate = (skuRow, candidate) => {
    const remote = darazSellerSku(skuRow);
    return (
      remote === candidate ||
      sanitizeDarazSellerSku(remote) === sanitizeDarazSellerSku(candidate)
    );
  };

  for (const params of searches) {
    try {
      const found = await client.call("/products/get", {
        ...params,
        limit: "20",
        offset: "0",
      });
      const products = asArray(found?.products || found?.product);
      const skuMatch = products.find((row) =>
        darazSkus(row).some((skuRow) =>
          candidates.some((candidate) => matchesCandidate(skuRow, candidate)),
        ),
      );
      const nameMatch =
        name &&
        products.find(
          (row) =>
            normalizeDarazCategoryName(darazProductName(row)) ===
            normalizeDarazCategoryName(name),
        );
      const match =
        skuMatch ||
        (params.sku_seller_list ? products[0] : null) ||
        nameMatch;
      if (!match) continue;
      const itemId = darazItemId(match);
      if (!itemId) continue;
      const skuRow =
        darazSkus(match).find((row) =>
          candidates.some((candidate) => matchesCandidate(row, candidate)),
        ) || darazSkus(match)[0];
      return {
        item: match,
        itemId,
        skuId: String(skuRow?.SkuId || skuRow?.sku_id || "").trim(),
      };
    } catch (err) {
      console.warn(
        "Daraz product lookup failed:",
        params,
        err?.message || err,
      );
    }
  }
  return null;
}

async function resolveDarazSyncRootProduct(product, companyId) {
  const productId = coalesceObjectId(product?._id);
  if (!productId) return { rootProduct: product };

  const stored = await Product.findById(productId)
    .select(
      "product_type product_name daraz_category_id daraz_chart_image parent_product_id category_id product_image multi_images images image",
    )
    .lean();
  let rootProduct = stored ? { ...product, ...stored } : product;

  if (
    typeof rootProduct?.product_type === "string" &&
    rootProduct.product_type.toLowerCase() === "variable"
  ) {
    return { rootProduct };
  }

  const parentId = coalesceObjectId(rootProduct?.parent_product_id);
  if (!parentId || String(parentId) === String(productId)) {
    return { rootProduct };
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

  return { rootProduct };
}

async function loadPosVariationChildren(parentProductId, companyId) {
  const parentId = coalesceObjectId(parentProductId);
  if (!parentId) return [];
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

function parseDarazCreateSkuList(created) {
  return asArray(created?.sku_list || created?.skuList || created?.skus);
}

function darazCreatedItemId(created) {
  return String(
    created?.item_id || created?.itemId || created?.product_id || "",
  ).trim();
}

function skuIdFromCreateList(skuList, sellerSku) {
  const want = sanitizeDarazSellerSku(sellerSku) || String(sellerSku || "").trim();
  const row = skuList.find((sku) => {
    const remote = darazSellerSku(sku);
    return (
      remote === sellerSku ||
      sanitizeDarazSellerSku(remote) === want
    );
  });
  return String(row?.sku_id || row?.SkuId || "").trim();
}

function darazSizeFieldsForSku(attributes, skuAttributes) {
  const fields = {};
  for (const attr of attributes || []) {
    if (darazSalePropGroup(attr) !== "size") continue;
    const name = darazAttrName(attr);
    const value = String(skuAttributes?.[name] || "").trim();
    if (name && value) fields[name] = value;
  }
  return fields;
}

/** Push each variation's chosen Daraz size onto an existing listing. */
async function applyDarazVariationSizeUpdate({ client, itemId, product, skus }) {
  const rows = (skus || []).filter(
    (sku) => String(sku?.darazSize || "").trim() && (sku.sellerSku || sku.skuId),
  );
  if (!itemId || !rows.length) return false;

  const categoryId = String(product?.daraz_category_id || "").trim();
  if (!categoryId) {
    throw new Error(
      "Choose a Daraz category on the product before syncing variation sizes.",
    );
  }

  const attributes = await fetchDarazCategoryAttributes(client, categoryId);
  const { skusWithAttributes } = assignDarazSkuSaleProps(
    attributes,
    rows.map((sku) => ({
      sellerSku: sku.sellerSku,
      variationName: sku.variationName || "",
      darazSize: sku.darazSize,
    })),
    { name: product?.product_name || "" },
  );

  const skuXml = skusWithAttributes
    .map((sku, index) => {
      const source = rows[index];
      const fields = darazSizeFieldsForSku(attributes, sku.attributes);
      const fieldXml = Object.entries(fields)
        .map(([name, value]) => `          <${name}>${xmlEscape(value)}</${name}>`)
        .join("\n");
      if (!fieldXml) return "";
      return `        <Sku>
          ${source.skuId ? `<SkuId>${xmlEscape(source.skuId)}</SkuId>` : ""}
          <SellerSku>${xmlEscape(source.sellerSku)}</SellerSku>
${fieldXml}
        </Sku>`;
    })
    .filter(Boolean)
    .join("\n");
  if (!skuXml) return false;

  const xml = `<?xml version="1.0" encoding="UTF-8" ?>
<Request>
  <Product>
    <ItemId>${xmlEscape(itemId)}</ItemId>
    <Skus>
${skuXml}
    </Skus>
  </Product>
</Request>`;
  await client.call("/product/update", { payload: xml });
  return true;
}

async function applyDarazPriceStockUpdates({
  client,
  integration,
  itemId,
  skuId,
  sellerSku,
  product,
  syncRow,
  stockMap,
  productId,
}) {
  const did = { price: false, stock: false };
  const priceOn = isIntegrationSyncEnabled(integration, "sync_product_price");
  const stockOn = darazStockSyncEnabled(integration);
  if (!itemId || (!skuId && !sellerSku) || (!priceOn && !stockOn)) return did;

  const price = Number(resolveSyncProductPrice(product, syncRow));
  const quantity = syncStockQuantity(stockMap, productId);
  const wantPrice = priceOn && Number.isFinite(price) && price > 0;
  const wantStock = stockOn && Number.isFinite(quantity) && quantity >= 0;
  if (!wantPrice && !wantStock) return did;

  const safeSku = sanitizeDarazSellerSku(sellerSku) || String(sellerSku || "").trim();
  const skuInner = [
    itemId ? `          <ItemId>${xmlEscape(itemId)}</ItemId>` : "",
    skuId ? `          <SkuId>${xmlEscape(skuId)}</SkuId>` : "",
    safeSku ? `          <SellerSku>${xmlEscape(safeSku)}</SellerSku>` : "",
    wantPrice ? `          <Price>${xmlEscape(darazIntegerPrice(price))}</Price>` : "",
    wantStock ? `          <Quantity>${xmlEscape(quantity)}</Quantity>` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const priceQtyXml = `<?xml version="1.0" encoding="UTF-8" ?>
<Request>
  <Product>
    <Skus>
      <Sku>
${skuInner}
      </Sku>
    </Skus>
  </Product>
</Request>`;
  const updateXml = buildDarazProductUpdateXml({
    itemId,
    skus: [
      {
        sellerSku: safeSku,
        skuId,
        price: wantPrice ? price : undefined,
        quantity: wantStock ? quantity : undefined,
      },
    ],
  });

  const attempts = [
    ["/product/price_quantity/update", { payload: priceQtyXml }],
    ["/product/update", { payload: updateXml }],
  ];
  for (const [apiPath, params] of attempts) {
    try {
      await client.call(apiPath, params);
      did.price = wantPrice;
      did.stock = wantStock;
      return did;
    } catch (err) {
      console.warn(
        `Daraz ${apiPath} failed:`,
        err?.message || err,
      );
    }
  }
  return did;
}

async function applyDarazProductAttributeUpdate({
  client,
  integration,
  itemId,
  product,
  sellerSku,
  skuId,
  skus,
}) {
  const nameOn = isIntegrationSyncEnabled(integration, "sync_product_name");
  const descOn = isIntegrationSyncEnabled(
    integration,
    "sync_product_description",
  );
  const imageOn = isIntegrationSyncEnabled(integration, "sync_product_image");
  if (!nameOn && !descOn && !imageOn) return false;

  let images = [];
  if (imageOn) {
    const skuRows = Array.isArray(skus) ? skus : [];
    images = await migrateDarazImages(client, [
      ...collectDarazImageUrls(product),
      ...skuRows.flatMap((sku) => collectDarazImageUrls(sku.imageProduct)),
    ]);
    for (const sku of skuRows) {
      if (!sku.imageProduct) continue;
      sku.images = await darazHostedImagesForProduct(client, sku.imageProduct);
    }
    if (!images.length) {
      images = [...new Set(skuRows.flatMap((sku) => sku.images || []))];
    }
    const hadSource = [product, ...(Array.isArray(skus) ? skus.map((sku) => sku.imageProduct) : [])]
      .filter(Boolean)
      .some((row) => collectDarazImageUrls(row).length);
    if (hadSource && !images.length) {
      const err = new Error(
        "Daraz did not accept the product images. The image files could not be uploaded to Daraz.",
      );
      err.statusCode = 400;
      throw err;
    }
  }
  if (!nameOn && !descOn && !images.length) return false;

  const skuList =
    Array.isArray(skus) && skus.length
      ? skus
      : sellerSku || skuId
        ? [{ sellerSku, skuId }]
        : [];
  if (!skuList.length) {
    const found = await findDarazProductBySellerSku(
      client,
      sellerSku || resolvePosProductSku(product),
      product?.product_name,
    ).catch(() => null);
    if (found?.itemId) {
      skuList.push({
        sellerSku: sellerSku || resolvePosProductSku(product),
        skuId: found.skuId,
      });
      if (!itemId) itemId = found.itemId;
    }
  }
  if (!skuList.length) {
    const err = new Error(
      "Daraz /product/update requires a SellerSku. Re-run sync after the listing exists.",
    );
    err.statusCode = 400;
    throw err;
  }

  const pricedSkus = skuList.map((row) => ({
    ...row,
    price: row.price ?? resolveSyncProductPrice(product),
    quantity: row.quantity,
  }));
  const xml = buildDarazProductUpdateXml({
    itemId,
    name: nameOn ? product.product_name : "",
    description: descOn ? posProductDescription(product) : "",
    images,
    skus: pricedSkus,
  });
  try {
    await client.call("/product/update", { payload: xml });
    return true;
  } catch (xmlErr) {
    const json = buildDarazProductUpdatePayload({
      itemId,
      name: nameOn ? product.product_name : "",
      description: descOn ? posProductDescription(product) : "",
      images,
      skus: pricedSkus,
    });
    try {
      await client.call("/product/update", {
        payload: JSON.stringify(json),
      });
      return true;
    } catch (jsonErr) {
      console.warn(
        "[daraz] /product/update failed; continuing without attribute update:",
        xmlErr?.message || xmlErr,
      );
      if (imageOn && images.length) {
        const err = new Error(
          "Daraz did not accept the product images. Check that each product image is a public file, then sync again.",
        );
        err.statusCode = 400;
        throw err;
      }
      return false;
    }
  }
}

async function createDarazListing({
  client,
  integration,
  product,
  companyId,
  integrationId,
  skus,
  process,
  primaryCategoryId,
}) {
  let primaryCategory =
    (isDarazCategoryId(primaryCategoryId) && String(primaryCategoryId).trim()) ||
    (await resolveDarazPrimaryCategoryId(
      product,
      integrationId,
      companyId,
      { client, process },
    ));
  if (!primaryCategory) {
    const hasCategory =
      product?.category_id &&
      (Array.isArray(product.category_id)
        ? product.category_id.length
        : true);
    const err = new Error(
      hasCategory
        ? "Cannot create a Daraz listing: this product's POS category did not match a Daraz leaf category. Assign a Daraz marketplace category (or a POS category with the same name), then sync again."
        : "Cannot create a Daraz listing without a category. Assign a POS category that matches a Daraz leaf, then sync again.",
    );
    err.statusCode = 400;
    throw err;
  }

  const brand = await resolveDarazBrandForCreate(
    product,
    integrationId,
    companyId,
  );
  let brandName = brand.brand || "No Brand";
  try {
    const brandData = await client.call("/brands/get", {
      offset: "0",
      limit: "200",
    });
    const remoteBrands = asArray(
      brandData?.brands || brandData?.brand || (Array.isArray(brandData) ? brandData : []),
    );
    const want = normalizeDarazCategoryName(brandName);
    const hit =
      remoteBrands.find(
        (row) => normalizeDarazCategoryName(row?.name || row?.brand_name) === want,
      ) ||
      remoteBrands.find((row) =>
        /no brand/i.test(String(row?.name || row?.brand_name || "")),
      );
    if (hit?.name || hit?.brand_name) {
      brandName = String(hit.name || hit.brand_name).trim();
    }
  } catch (err) {
    console.warn("Daraz brands/get failed:", err?.message || err);
  }

  let images = [];
  try {
    images = await resolveDarazCreateImages(client, product, companyId, {
      imageSyncEnabled: isIntegrationSyncEnabled(
        integration,
        "sync_product_image",
      ),
      extraProducts: (skus || []).map((sku) => sku.imageProduct).filter(Boolean),
    });
    for (const sku of skus || []) {
      if (!sku.imageProduct) continue;
      sku.images = await darazHostedImagesForProduct(client, sku.imageProduct);
    }
    if (!images.length) {
      images = [...new Set((skus || []).flatMap((sku) => sku.images || []))];
    }
  } catch (err) {
    if (err?.statusCode === 400) throw err;
    console.warn("Daraz image migrate failed:", err?.message || err);
  }
  if (!images.length) {
    const hadSource = [product, ...(skus || []).map((sku) => sku.imageProduct)]
      .filter(Boolean)
      .some((row) => collectDarazImageUrls(row).length);
    if (
      hadSource &&
      isIntegrationSyncEnabled(integration, "sync_product_image")
    ) {
      const err = new Error(
        "Daraz did not accept the product images. The image files could not be uploaded to Daraz.",
      );
      err.statusCode = 400;
      throw err;
    }
    console.warn(
      `Daraz create: no product image for "${product?.product_name || skus[0]?.sellerSku}"; continuing without one.`,
    );
  }

  let attributes = [];
  try {
    attributes = await fetchDarazCategoryAttributes(client, primaryCategory);
  } catch (err) {
    console.warn(
      `Daraz category/attributes/get failed for ${primaryCategory}:`,
      err?.message || err,
    );
  }

  let sizeChartUrl = "";
  const chartSource = String(product?.daraz_chart_image || "").trim();
  if (chartSource) {
    try {
      const hosted = await migrateDarazImages(
        client,
        darazChartCandidates(chartSource),
      );
      sizeChartUrl = hosted[0] || "";
    } catch (err) {
      console.warn("Daraz size chart migrate failed:", err?.message || err);
    }
  }
  const sizeChartRequired = (attributes || []).some((attr) =>
    /size[\s_]*chart/i.test(String(attr?.name || attr?.label || "")),
  );
  if (sizeChartRequired && !sizeChartUrl) {
    const err = new Error(
      chartSource
        ? "Daraz could not upload the product size chart. Check the Daraz chart image on the product, then sync again."
        : "Daraz requires a product size chart for this category. Upload a Daraz chart image on the product, then sync again.",
    );
    err.statusCode = 400;
    throw err;
  }

  const ctx = {
    name: product.product_name || skus[0]?.sellerSku,
    sku: skus[0]?.sellerSku,
    model: resolvePosProductSku(product),
    richText: darazRichText(
      posProductDescription(product) || product.product_name,
    ),
    known: {
      name: product.product_name || skus[0]?.sellerSku,
      name_en: product.product_name || skus[0]?.sellerSku,
      title: product.product_name || skus[0]?.sellerSku,
      brand: brandName,
      warranty_type: "No Warranty",
      model: resolvePosProductSku(product),
      ...savedDarazAttributes(product),
      ...(sizeChartUrl ? { size_chart: sizeChartUrl } : {}),
    },
  };
  let built = assignDarazSkuSaleProps(attributes, skus, ctx);
  if (built.duplicate && skus.length > 1 && client) {
    const labels = await posCategoryLabels(product);
    const hints = [...labels.names];
    const blob = `${labels.names.join(" ")} ${ctx.name || ""}`.toLowerCase();
    if (
      /pajama|pyjama|polo|matching set/.test(blob) ||
      String(primaryCategory) === "10001252"
    ) {
      hints.push("Pyjama sets", "Polos");
    }
    if (hints.length) try {
      const tree = await loadDarazCategoryTree(client);
      const candidates = hints.flatMap((label) =>
        findDarazLeafCandidates(tree, label),
      );
      const seenIds = new Set();
      for (const node of candidates) {
        const nextId = String(node?.category_id || "").trim();
        if (!isDarazCategoryId(nextId) || nextId === String(primaryCategory) || seenIds.has(nextId)) {
          continue;
        }
        seenIds.add(nextId);
        const nextAttributes = await fetchDarazCategoryAttributes(client, nextId);
        const nextBuilt = assignDarazSkuSaleProps(nextAttributes, skus, ctx);
        if (nextBuilt.duplicate) continue;
        primaryCategory = nextId;
        attributes = nextAttributes;
        built = nextBuilt;
        await rememberDarazCategoryMapping(
          process,
          companyId,
          labels.categoryId,
          nextId,
        );
        break;
      }
    } catch (err) {
      console.warn(
        "Daraz category retry failed:",
        err?.message || err,
      );
    }
  }
  if (built.duplicate) {
    const err = new Error(
      `${built.duplicate} Daraz category ${primaryCategory} was used.`,
    );
    err.statusCode = 400;
    throw err;
  }
  const skusWithAttributes = built.skusWithAttributes;
  const extraAttributes = buildDarazAttributeObject(attributes, ctx, false);
  if (sizeChartUrl && !extraAttributes.size_chart) {
    extraAttributes.size_chart = sizeChartUrl;
  }

  const payloadXml = buildDarazProductCreateXml({
    primaryCategory,
    name: product.product_name || skus[0]?.sellerSku,
    description: posProductDescription(product) || product.product_name,
    brand: brandName,
    extraAttributeXml: darazAttributeObjectXml(extraAttributes),
    images,
    skus: skusWithAttributes,
  });
  const payloadObj = buildDarazProductCreatePayload({
    primaryCategory,
    name: product.product_name || skus[0]?.sellerSku,
    description: posProductDescription(product) || product.product_name,
    brand: brandName,
    extraAttributes,
    images,
    skus: skusWithAttributes,
  });

  try {
    return await client.call("/product/create", {
      payload: payloadXml,
    });
  } catch (xmlErr) {
    const existing = await findDarazProductBySellerSku(
      client,
      skus[0]?.sellerSku,
      product.product_name,
    ).catch(() => null);
    if (existing?.itemId) {
      console.warn(
        `[daraz] /product/create failed; using existing item ${existing.itemId}`,
        xmlErr?.message || xmlErr,
      );
      return {
        item_id: existing.itemId,
        sku_id: existing.skuId,
        existing: true,
      };
    }
    console.warn(
      "[daraz] /product/create XML failed, retrying JSON:",
      xmlErr?.message || xmlErr,
    );
    try {
      return await client.call("/product/create", {
        payload: JSON.stringify(payloadObj),
      });
    } catch (err) {
      console.error(
        "[daraz] /product/create failed",
        err?.message || err,
        payloadXml.slice(0, 4000),
      );
      throw err;
    }
  }
}

async function recordCategorySyncMapping(
  process,
  companyId,
  posCategoryId,
  websiteCategoryId,
  stats,
) {
  const row = await upsertSyncCategoryMapping({
    categoryId: posCategoryId,
    integrationId: resolveIntegrationId(process),
    companyId,
    referenceId: websiteCategoryId,
    createdBy: process.created_by?._id || process.created_by,
  });
  if (row && stats) {
    stats.sync_category_mapped = (stats.sync_category_mapped || 0) + 1;
  }
  return row;
}

async function recordBrandSyncMapping(
  process,
  companyId,
  posBrandId,
  websiteBrandId,
  stats,
) {
  const row = await upsertSyncBrandMapping({
    brandId: posBrandId,
    integrationId: resolveIntegrationId(process),
    companyId,
    referenceId: websiteBrandId,
    createdBy: process.created_by?._id || process.created_by,
  });
  if (row && stats) {
    stats.sync_brand_mapped = (stats.sync_brand_mapped || 0) + 1;
  }
  return row;
}

async function importDarazCategoryToPos(remote, { companyId, process, stats, remoteToPos }) {
  const name = String(remote?.name || "").trim().slice(0, 100);
  const remoteId = String(remote?.category_id || "").trim();
  if (name.length < 2 || !remoteId) {
    stats.skipped += 1;
    return null;
  }

  const slug = `daraz-${remoteId}`;
  const parentPosId = remote?.parent_id
    ? remoteToPos?.get(String(remote.parent_id)) || null
    : null;
  const description = String(remote?.path || name).slice(0, 500);
  const existing = await Category.findOne({
    company_id: companyId,
    deletedAt: null,
    slug,
  }).lean();
  let posId;
  if (existing) {
    posId = coalesceObjectId(existing._id);
    await Category.updateOne(
      { _id: posId },
      {
        $set: {
          is_daraz: true,
          name,
          description,
          ...(parentPosId ? { parent_id: parentPosId } : {}),
        },
      },
    );
    stats.skipped += 1;
  } else {
    const created = await Category.create({
      name,
      slug,
      description,
      is_daraz: true,
      parent_id: parentPosId,
      company_id: companyId,
      status: "active",
      created_by: coalesceObjectId(process.created_by?._id || process.created_by),
    });
    posId = coalesceObjectId(created._id);
    stats.inserted += 1;
  }

  if (remoteToPos && posId) remoteToPos.set(remoteId, posId);
  await recordCategorySyncMapping(process, companyId, posId, remoteId, stats);
  return posId;
}

async function importDarazBrandToPos(remote, { companyId, process, stats }) {
  const name = String(remote?.name || remote?.brand_name || "").trim();
  const remoteId = String(remote?.brand_id ?? remote?.brandId ?? "").trim();
  if (!name) {
    stats.skipped += 1;
    return null;
  }

  const slug = categorySlugFromName(name);
  const existing = await findExistingBrand(name, slug, companyId);
  let posId;
  if (existing) {
    posId = coalesceObjectId(existing._id);
    stats.skipped += 1;
  } else {
    const created = await Brand.create({
      name,
      slug,
      company_id: companyId,
      status: "active",
      created_by: coalesceObjectId(process.created_by?._id || process.created_by),
    });
    posId = coalesceObjectId(created._id);
    stats.inserted += 1;
  }

  if (remoteId) {
    await recordBrandSyncMapping(process, companyId, posId, remoteId, stats);
  }
  return posId;
}

async function upsertDarazProductRow({
  remote,
  skuRow,
  name,
  sku,
  productPrice,
  categoryIds,
  parentProductId,
  companyId,
  process,
  stats,
  referenceId,
  isVariation = false,
}) {
  const trimmedName = String(name || "").trim();
  if (!trimmedName) return null;

  const categoryField = (categoryIds || [])
    .map((id) => coalesceObjectId(id))
    .filter(Boolean);

  let existing = null;
  if (referenceId) {
    existing = await findPosProductBySyncReference(
      resolveIntegrationId(process),
      companyId,
      referenceId,
    );
  }
  if (!existing && sku) {
    existing = await findExistingProductBySku(sku, companyId);
  }
  if (!existing) {
  existing = await findExistingProduct(sku, trimmedName, companyId);
  }

  const payload = {
    product_name: trimmedName,
    product_price: productPrice,
    product_description: String(
      remote?.attributes?.short_description ||
        remote?.attributes?.description ||
        "",
    ).trim(),
    product_type: isVariation || parentProductId ? "Simple" : "Simple",
    sku,
    product_code: sku,
    category_id: categoryField,
    origin_qty: darazSkuQty(skuRow),
  };
  if (parentProductId) {
    payload.parent_product_id = coalesceObjectId(parentProductId);
    payload.product_type = "Simple";
  }

  if (isIntegrationSyncEnabled(process?.integration_id, "sync_product_barcode")) {
    const barcode = await resolveFetchProductBarcode({
      remoteBarcode: String(skuRow?.package_content || skuRow?.SellerSku || "").trim(),
      existingProduct: existing,
      companyId,
      stats,
    });
    if (barcode && !String(existing?.barcode || "").trim()) {
      payload.barcode = barcode;
    }
  }

  let posId;
  if (existing) {
    posId = coalesceObjectId(existing._id);
    await Product.updateOne({ _id: posId }, { $set: payload });
    if (isVariation) stats.variations_updated = (stats.variations_updated || 0) + 1;
    else stats.updated = (stats.updated || 0) + 1;
  } else {
    const created = await Product.create({
      ...payload,
      unit: "Piece",
      company_id: companyId,
      status: "active",
      created_by: coalesceObjectId(process.created_by?._id || process.created_by),
    });
    posId = coalesceObjectId(created._id);
    if (isVariation) stats.variations_inserted = (stats.variations_inserted || 0) + 1;
    else stats.inserted += 1;
  }

  if (referenceId) {
    await recordProductSyncMapping(process, companyId, posId, referenceId, stats);
  }

  const imageUrls = extractDarazImageUrls(remote);
  if (imageUrls.length) {
    await syncFetchProductImages(posId, imageUrls, existing);
  }

  if (categoryField.length) {
    stats.products_category_linked = (stats.products_category_linked || 0) + 1;
  }

  return posId;
}

async function importDarazProductToPos(remote, ctx) {
  const { companyId, process, stats, categoryIds = [] } = ctx;
  const itemId = darazItemId(remote);
  const name = darazProductName(remote);
  if (!name) {
    stats.skipped += 1;
    return null;
  }

  const skus = darazSkus(remote);
  if (skus.length > 1) {
    stats.variations_fetched = (stats.variations_fetched || 0) + skus.length;
    const parentSku = darazSellerSku(skus[0]) || (itemId ? `daraz-${itemId}` : "");
    const prices = skus.map(darazSkuPrice).filter((n) => n > 0);
    const parentPrice = prices.length ? Math.min(...prices) : 0;
    const parentPosId = await upsertDarazProductRow({
      remote,
      skuRow: skus[0],
      name,
      sku: parentSku,
      productPrice: parentPrice,
      categoryIds,
      parentProductId: null,
      companyId,
      process,
      stats,
      referenceId: itemId,
      isVariation: false,
    });
    await Product.updateOne(
      { _id: parentPosId },
      { $set: { product_type: "Variable" } },
    );

    for (const skuRow of skus) {
      const sku = darazSellerSku(skuRow);
      const skuId = String(skuRow?.SkuId || skuRow?.sku_id || "").trim();
      const variationName = [name, skuRow?.color || skuRow?.size]
        .filter(Boolean)
        .join(" / ");
      await upsertDarazProductRow({
        remote,
        skuRow,
        name: variationName || name,
        sku: sku || (skuId ? `daraz-${itemId}-${skuId}` : parentSku),
        productPrice: darazSkuPrice(skuRow),
        categoryIds,
        parentProductId: parentPosId,
        companyId,
        process,
        stats,
        referenceId: skuId ? `${itemId}:${skuId}` : itemId,
        isVariation: true,
      });
    }
    return parentPosId;
  }

  const skuRow = skus[0] || {};
  const sku = darazSellerSku(skuRow) || (itemId ? `daraz-${itemId}` : "");
  return upsertDarazProductRow({
    remote,
    skuRow,
    name,
    sku,
    productPrice: darazSkuPrice(skuRow),
    categoryIds,
    parentProductId: null,
    companyId,
    process,
    stats,
    referenceId: itemId,
    isVariation: false,
  });
}

function mapDarazAddressToBilling(addr = {}, order = {}) {
  return {
    first_name: String(addr.first_name || addr.firstName || "").trim(),
    last_name: String(addr.last_name || addr.lastName || "").trim(),
    address_1: String(addr.address1 || addr.address_1 || "").trim(),
    address_2: String(addr.address2 || addr.address_2 || "").trim(),
    city: String(addr.city || "").trim(),
    state: String(addr.address5 || addr.state || "").trim(),
    postcode: String(addr.post_code || addr.postcode || "").trim(),
    country: String(addr.country || "PK").trim(),
    email: String(order.customer_email || addr.email || "").trim(),
    phone: String(addr.phone || order.customer_phone || "").trim(),
  };
}

function normalizeDarazOrderItem(item) {
  const qty = Number(item?.quantity ?? item?.order_flag) || 1;
  const price = Number(item?.item_price ?? item?.paid_price ?? item?.price) || 0;
  return {
    product_id: item?.product_id || item?.item_id,
    sku_id: item?.sku_id || item?.SkuId,
    sku: item?.sku || item?.shop_sku || item?.SellerSku,
    name: item?.name || item?.product_name || item?.shop_sku,
    quantity: qty,
    price,
    order_item_id: item?.order_item_id,
    status: item?.status || "",
  };
}

/** Products the order import creates wait in POS until someone activates them. */
const ORDER_IMPORT_PRODUCT_STATUS = "inactive";

/** Daraz ids on an order line: `itemId:skuId`, or whichever id is present. */
function darazOrderLineReferenceId(line) {
  const itemId = String(line?.product_id ?? "").trim();
  const skuId = String(line?.sku_id ?? "").trim();
  if (itemId && skuId) return `${itemId}:${skuId}`;
  if (skuId) return skuId;
  if (itemId) return itemId;
  return "";
}

function isPosVariableProduct(product) {
  return String(product?.product_type || "").trim().toLowerCase() === "variable";
}

async function findDarazOrderLineProductByReference(line, ctx) {
  const integrationId = resolveIntegrationId(ctx?.process);
  const companyId = ctx?.companyId;
  const itemId = String(line?.product_id ?? "").trim();
  const skuId = String(line?.sku_id ?? "").trim();
  if (itemId && skuId) {
    const byComposite = await findPosProductBySyncReference(
      integrationId,
      companyId,
      `${itemId}:${skuId}`,
    );
    if (byComposite) return byComposite;
  }
  if (skuId) {
    const bySkuId = await findPosProductBySyncReference(
      integrationId,
      companyId,
      skuId,
    );
    if (bySkuId) return bySkuId;
  }
  if (itemId) {
    const byItem = await findPosProductBySyncReference(
      integrationId,
      companyId,
      itemId,
    );
    if (byItem) return byItem;
  }
  return null;
}

async function ensureDarazOrderLineMapping(product, line, ctx) {
  if (!product?._id || !ctx?.process) return;
  const referenceId = darazOrderLineReferenceId(line);
  if (!referenceId) return;
  const mapped = await SyncProduct.findOne({
    product_id: product._id,
    integration_id: resolveIntegrationId(ctx.process),
    company_id: ctx.companyId,
    deletedAt: null,
  }).lean();
  if (mapped) return;
  await recordProductSyncMapping(
    ctx.process,
    ctx.companyId,
    product._id,
    referenceId,
    ctx.stats,
  );
}

async function createDarazOrderImportProduct({
  name,
  sku,
  price,
  parentProductId,
  productType,
  referenceId,
  ctx,
}) {
  const trimmedName = String(name || "").trim();
  if (!trimmedName || !ctx?.process) return null;

  const existing = referenceId
    ? await findPosProductBySyncReference(
        resolveIntegrationId(ctx.process),
        ctx.companyId,
        referenceId,
      )
    : null;
  if (existing?._id) return existing;

  const created = await Product.create({
    product_name: trimmedName,
    product_price: Number(price) || 0,
    product_type: productType || "Single",
    sku: String(sku || "").trim(),
    product_code: String(sku || "").trim(),
    parent_product_id: parentProductId || null,
    unit: "Piece",
    company_id: ctx.companyId,
    status: ORDER_IMPORT_PRODUCT_STATUS,
    created_by: coalesceObjectId(
      ctx.process.created_by?._id || ctx.process.created_by,
    ),
  });
  if (referenceId) {
    await recordProductSyncMapping(
      ctx.process,
      ctx.companyId,
      created._id,
      referenceId,
      ctx.stats,
    );
  }
  if (ctx.stats) {
    ctx.stats.products_created = (ctx.stats.products_created || 0) + 1;
  }
  await invalidateModuleListCaches(ctx.companyId, "product");
  return created.toObject ? created.toObject() : created;
}

function pickDarazSkuRow(detail, line) {
  const skus = darazSkus(detail);
  const skuId = String(line?.sku_id ?? "").trim();
  const sellerSku = String(line?.sku ?? "").trim();
  if (skuId) {
    const byId = skus.find(
      (row) => String(row?.SkuId || row?.sku_id || "").trim() === skuId,
    );
    if (byId) return byId;
  }
  if (sellerSku) {
    const bySeller = skus.find(
      (row) => darazSellerSku(row) === sellerSku,
    );
    if (bySeller) return bySeller;
  }
  return skus.length === 1 ? skus[0] : null;
}

async function importDarazOrderLineProduct(line, ctx) {
  if (!ctx?.process) return null;
  const itemId = String(line?.product_id ?? "").trim();
  const skuId = String(line?.sku_id ?? "").trim();
  const lineName = String(line?.name || "").trim();
  const lineSku = String(line?.sku || "").trim();
  const linePrice = Number(line?.price) || 0;
  const lineReferenceId = darazOrderLineReferenceId(line);

  const already = await findDarazOrderLineProductByReference(line, ctx);
  if (already?._id && !isPosVariableProduct(already)) {
    return already;
  }

  let detail = null;
  if (itemId && ctx.client) {
    detail = await fetchDarazProductDetail(ctx.client, itemId, null);
  }

  const detailName = darazProductName(detail) || lineName;
  const skuRow = detail ? pickDarazSkuRow(detail, line) : null;
  const skus = detail ? darazSkus(detail) : [];

  if (detail && skus.length > 1 && skuRow) {
    let parent = itemId
      ? await findPosProductBySyncReference(
          resolveIntegrationId(ctx.process),
          ctx.companyId,
          itemId,
        )
      : already;
    if (!parent?._id) {
      parent = await createDarazOrderImportProduct({
        name: detailName,
        sku: darazSellerSku(skus[0]) || (itemId ? `daraz-${itemId}` : lineSku),
        price: darazSkuPrice(skuRow) || linePrice,
        productType: "Variable",
        referenceId: itemId,
        ctx,
      });
    } else if (!isPosVariableProduct(parent)) {
      await Product.updateOne(
        { _id: parent._id },
        { $set: { product_type: "Variable" } },
      );
    }

    const variationSkuId = String(skuRow?.SkuId || skuRow?.sku_id || skuId).trim();
    const variationName = [detailName, skuRow?.color || skuRow?.size || lineName]
      .filter(Boolean)
      .join(" / ");
    return createDarazOrderImportProduct({
      name: variationName || lineName || detailName,
      sku:
        darazSellerSku(skuRow) ||
        lineSku ||
        (variationSkuId ? `daraz-${itemId}-${variationSkuId}` : ""),
      price: darazSkuPrice(skuRow) || linePrice,
      parentProductId: parent?._id || null,
      productType: "Single",
      referenceId: variationSkuId && itemId ? `${itemId}:${variationSkuId}` : lineReferenceId,
      ctx,
    });
  }

  const createdName = detailName || lineName || lineSku || (itemId ? `Daraz item ${itemId}` : "");
  if (!createdName) return null;
  console.warn(
    `[fetch_order] Daraz product is not linked for line "${createdName}" (item_id ${itemId || "none"}, sku_id ${skuId || "none"}); adding it to POS${lineReferenceId ? ` linked as ${lineReferenceId}` : " without a store link"}`,
  );
  return createDarazOrderImportProduct({
    name: createdName,
    sku: (skuRow && darazSellerSku(skuRow)) || lineSku,
    price: (skuRow && darazSkuPrice(skuRow)) || linePrice,
    productType: "Single",
    referenceId: lineReferenceId || itemId,
    ctx,
  });
}

/**
 * Order line hook: add what POS is missing. Match by Daraz item/sku id only.
 * A failure here only skips the line, as before.
 */
async function resolveMissingDarazOrderLineProduct(line, resolvedProduct, ctx) {
  if (resolvedProduct && !isPosVariableProduct(resolvedProduct)) {
    await ensureDarazOrderLineMapping(resolvedProduct, line, ctx);
    return null;
  }
  try {
    const created = await importDarazOrderLineProduct(line, ctx);
    if (created?._id && !isPosVariableProduct(created)) {
      await ensureDarazOrderLineMapping(created, line, ctx);
    }
    return created;
  } catch (error) {
    console.warn(
      `[fetch_order] Could not add POS product for Daraz line ${line?.order_item_id || ""} (${line?.name}):`,
      error?.message || error,
    );
    return null;
  }
}

async function resolveDarazOrderLinePosProduct(line, ctx) {
  let product = await resolvePosProductForRemoteLine({
    integrationId: resolveIntegrationId(ctx?.process),
    companyId: ctx?.companyId,
    remoteProductId: line?.product_id,
    remoteVariantId: line?.sku_id,
    sku: line?.sku,
    name: line?.name,
    store: "daraz",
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

async function rematchExistingDarazOrderLines(existing, remoteOrder, ctx) {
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
    const product = await resolveDarazOrderLinePosProduct(line, ctx);
    resolvedRemote.push({
      line,
      product,
      name: String(line?.name || "").trim(),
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

function normalizeDarazOrder(order, items = [], logistics = null) {
  const shipping = order?.address_shipping || {};
  const billing = order?.address_billing || shipping;
  const status = asArray(order?.statuses)[0] || order?.status || "";
  const lineItems = asArray(items).map(normalizeDarazOrderItem);
  const shippingAmt = Number(order?.shipping_fee ?? order?.shipping_amount) || 0;
  const voucher = Number(order?.voucher ?? order?.voucher_platform) || 0;
  return {
    ...order,
    id: order?.order_id,
    number: order?.order_number || order?.order_id,
    status,
    statuses: asArray(order?.statuses),
    total: Number(order?.price) || 0,
    shipping_total: shippingAmt,
    discount_total: voucher,
    line_items: lineItems,
    billing: mapDarazAddressToBilling(billing, order),
    shipping: mapDarazAddressToBilling(shipping, order),
    address_shipping: shipping,
    address_billing: billing,
    logistics: logistics || buildDarazLogistics(items, null, order),
    invoice_number: darazInvoiceNumber(items),
    remarks: String(order?.remarks || "").trim(),
    buyer_note: String(order?.buyer_note || "").trim(),
  };
}

function darazInvoiceNumber(items) {
  return (
    asArray(items)
      .map((item) => String(item?.invoice_number || "").trim())
      .find(Boolean) || ""
  );
}

function darazSellerNote(order) {
  return String(order?.remarks || order?.buyer_note || order?.note || "").trim();
}

async function applyDarazOrderExtras(existing, remoteOrder) {
  if (!existing?._id || !remoteOrder) return false;
  const patch = {};
  const invoiceNumber = String(remoteOrder.invoice_number || "").trim();
  if (invoiceNumber && invoiceNumber !== String(existing.invoice_number || "").trim()) {
    patch.invoice_number = invoiceNumber;
  }
  const sellerNote = darazSellerNote(remoteOrder);
  if (sellerNote && !String(existing.note || "").trim()) {
    patch.note = sellerNote;
  }
  if (!Object.keys(patch).length) return false;
  await Order.updateOne({ _id: existing._id }, { $set: patch });
  return true;
}

function pickDarazCourierName(provider) {
  const text = String(provider || "").trim();
  if (!text) return "";
  const delivery = text.match(/Delivery:\s*([^,]+)/i);
  if (delivery?.[1]) return delivery[1].trim();
  return text.replace(/^Drop-off:\s*/i, "").split(",")[0].trim();
}

function darazStatusKey(status) {
  return String(status || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function isDarazCancelStatus(status) {
  const key = darazStatusKey(status);
  return key === "canceled" || key === "cancelled";
}

function isDarazDeliveredStatus(status) {
  return darazStatusKey(status) === "delivered";
}

function darazItemStatusList(remoteOrder) {
  const fromLines = asArray(remoteOrder?.line_items)
    .map((item) => item?.status)
    .filter((status) => String(status || "").trim());
  if (fromLines.length) return fromLines;
  return asArray(remoteOrder?.items || remoteOrder?.order_items)
    .map((item) => item?.status)
    .filter((status) => String(status || "").trim());
}

/**
 * POS status from Daraz, limited to cancelled and delivered.
 * Packed, shipped, pending, and other Daraz statuses leave POS unchanged.
 */
function resolveDarazTerminalPosStatus(remoteOrder) {
  if (!remoteOrder) return null;

  const orderStatuses = [
    ...asArray(remoteOrder.statuses),
    remoteOrder.status,
  ].filter((status) => String(status || "").trim());

  if (orderStatuses.some(isDarazCancelStatus)) return "cancelled";
  if (orderStatuses.some(isDarazDeliveredStatus)) return "delivered";

  const itemStatuses = darazItemStatusList(remoteOrder);
  if (itemStatuses.length && itemStatuses.every(isDarazCancelStatus)) {
    return "cancelled";
  }
  if (itemStatuses.length && itemStatuses.every(isDarazDeliveredStatus)) {
    return "delivered";
  }

  const logisticsStatuses = [
    remoteOrder?.logistics?.item_status,
    remoteOrder?.logistics?.exact_courier_status,
    remoteOrder?.logistics?.tracking_status,
    remoteOrder?.exact_courier_status,
    remoteOrder?.tracking_status,
  ];
  if (logisticsStatuses.some(isDarazCancelStatus)) return "cancelled";
  if (logisticsStatuses.some(isDarazDeliveredStatus)) return "delivered";
  return null;
}

function darazSystemReq(companyId, url) {
  return {
    user: { company_id: companyId },
    params: {},
    body: {},
    query: {},
    headers: {},
    method: "POST",
    originalUrl: url,
    path: url,
  };
}

async function applyDarazTerminalPosStatus(existing, remoteOrder, ctx = {}) {
  const next = resolveDarazTerminalPosStatus(remoteOrder);
  if (!next || !existing?._id) return false;

  const current = await Order.findById(existing._id)
    .select(
      "order_status order_website_status company_id order_no delivered_timestamp",
    )
    .lean();
  if (!current) return false;

  const previous = String(current.order_status || "").trim();
  const previousWebsite = String(current.order_website_status || "").trim();
  const patch = {};

  if (previous !== next) {
    try {
      const { applyOrderStatusStockTransition } = require("./order");
      await applyOrderStatusStockTransition({
        order: { ...current, _id: existing._id },
        toStatus: next,
        req: darazSystemReq(
          current.company_id || ctx.companyId,
          "/api/process/daraz",
        ),
        logUrl: "/api/process/daraz",
      });
    } catch (err) {
      console.warn(
        `Daraz ${next} stock transition failed for ${current.order_no || existing._id}:`,
        err?.message || err,
      );
    }
    patch.order_status = next;
  }

  if (previousWebsite !== next) {
    patch.order_website_status = next;
  }
  if (next === "delivered" && !current.delivered_timestamp) {
    patch.delivered_timestamp = new Date();
  }
  if (!Object.keys(patch).length) return false;

  await Order.updateOne({ _id: existing._id }, { $set: patch });
  if (patch.order_status) {
    await recordOrderStatusUpdate({
      orderId: existing._id,
      orderStatus: next,
      companyId: current.company_id || ctx.companyId,
      userId: ctx.process?.created_by?._id || ctx.process?.created_by,
      source: "daraz",
    });
  }
  return true;
}

function isDarazReturnFamilyStatus(status) {
  return [
    "returned",
    "shipped_back",
    "shipped_back_success",
    "failed",
    "failed_delivery",
    "lost_by_3pl",
    "damaged_by_3pl",
  ].includes(darazStatusKey(status));
}

function readableDarazItemStatus(status) {
  const key = darazStatusKey(status);
  const map = {
    unpaid: "Unpaid",
    pending: "Pending",
    packed: "Packed",
    ready_to_ship: "Ready to Ship",
    shipped: "In Transit",
    delivered: "Delivered",
    canceled: "Canceled",
    cancelled: "Canceled",
    returned: "Returned",
    failed: "Failed Delivery",
    failed_delivery: "Failed Delivery",
    shipped_back: "In Transit: Returning to seller",
    shipped_back_success: "Package Returned",
    lost_by_3pl: "Lost by courier",
    damaged_by_3pl: "Damaged by courier",
  };
  return map[key] || String(status || "").trim();
}

function resolveDarazExactStatus({
  itemStatus = "",
  orderStatus = "",
  traceTitle = "",
} = {}) {
  const raw = String(itemStatus || orderStatus || "").trim();
  const title = String(traceTitle || "").trim();
  if (isDarazReturnFamilyStatus(raw)) {
    if (title && !/^delivered$/i.test(title)) return title;
    return readableDarazItemStatus(raw);
  }
  return title || readableDarazItemStatus(raw);
}

function extractDarazItemLogistics(items) {
  const list = asArray(items);
  const withTracking =
    list.find((item) => String(item?.tracking_code || "").trim()) || list[0] || {};
  return {
    tracking_number: String(withTracking?.tracking_code || "").trim(),
    courier_name: pickDarazCourierName(withTracking?.shipment_provider),
    item_status: String(withTracking?.status || "").trim(),
    package_id: String(withTracking?.package_id || "").trim(),
  };
}

function parseDarazLogisticTrace(trace) {
  const result = trace?.result || trace || {};
  const packages = asArray(result.data || result.module).flatMap((row) =>
    asArray(row?.package_detail_info_list),
  );
  const pkg = packages[0] || {};
  const events = asArray(pkg.logistic_detail_info_list)
    .map((event) => {
      const eventTime = Number(event?.event_time) || 0;
      return {
        status: String(event?.title || event?.detail_type || "").trim(),
        description: String(event?.description || "").trim(),
        station: String(event?.package_location_name || "").trim(),
        timestamp: eventTime || undefined,
        date: eventTime ? new Date(eventTime).toISOString() : "",
        status_code: String(event?.status_code || "").trim(),
        detail_type: String(event?.detail_type || "").trim(),
      };
    })
    .filter((event) => event.status || event.description)
    .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
  return {
    tracking_number: String(pkg.tracking_number || "").trim(),
    events,
    latest: events[events.length - 1] || null,
  };
}

function buildDarazLogistics(items, trace, order = null) {
  const fromItems = extractDarazItemLogistics(items);
  const fromTrace = parseDarazLogisticTrace(trace);
  const latest = fromTrace.latest;
  const orderStatus = asArray(order?.statuses)[0] || order?.status || "";
  const trackingStatus = resolveDarazExactStatus({
    itemStatus: fromItems.item_status,
    orderStatus,
    traceTitle: latest?.status || "",
  });
  const trackingNumber = fromTrace.tracking_number || fromItems.tracking_number;
  const history = fromTrace.events;
  const details = {
    source: "daraz",
    courier: fromItems.courier_name,
    tracking_number: trackingNumber,
    package_id: fromItems.package_id,
    item_status: fromItems.item_status,
    status: trackingStatus,
    description: latest?.description || "",
    tracking: history,
  };
  return {
    tracking_number: trackingNumber,
    courier_name: fromItems.courier_name,
    tracking_status: trackingStatus,
    exact_courier_status: trackingStatus,
    tracking_details: JSON.stringify(details),
    tracking_history: history,
  };
}

function darazLogisticsPatch(logistics) {
  if (!logistics) return {};
  const patch = {
    last_tracking_sync: new Date(),
  };
  if (logistics.tracking_number) {
    patch.courier_tracking_number = logistics.tracking_number;
  }
  if (logistics.tracking_status) {
    patch.tracking_status = logistics.tracking_status;
    patch.exact_courier_status = logistics.exact_courier_status || logistics.tracking_status;
    patch.last_tracking_activity_sync = new Date();
  }
  if (logistics.tracking_details) patch.tracking_details = logistics.tracking_details;
  if (Array.isArray(logistics.tracking_history) && logistics.tracking_history.length) {
    patch.tracking_history = logistics.tracking_history;
  }
  return patch;
}

async function applyDarazLogisticsToPosOrder(orderId, logistics) {
  if (!orderId || !logistics) return false;
  const patch = darazLogisticsPatch(logistics);
  if (!patch.tracking_status && !patch.courier_tracking_number) return false;
  await Order.updateOne({ _id: orderId }, { $set: patch });
  return true;
}

function isDarazPosOrder(order, integration) {
  if (/^daraz:order:/i.test(String(order?.description || ""))) return true;
  return String(integration?.store_type || "").trim().toLowerCase() === "daraz";
}

/**
 * Daraz orders are shipped by Daraz, so they have no POS courier_shipment row.
 * Refresh tracking from Daraz logistics instead of the courier booking APIs.
 */
async function refreshDarazPosOrderTracking(order) {
  if (!order?._id) return null;

  let integration = order.integration_id;
  if (!integration || typeof integration !== "object" || !integration.store_type) {
    const integrationId = integration?._id || integration;
    integration = integrationId
      ? await Integration.findById(integrationId).lean()
      : null;
  }
  if (!isDarazPosOrder(order, integration)) return null;
  if (!integration || String(integration.store_type || "").toLowerCase() !== "daraz") {
    integration = order.company_id
      ? await Integration.findOne({
          company_id: order.company_id,
          store_type: "daraz",
          status: "active",
          deletedAt: null,
        }).lean()
      : null;
  }
  if (!integration) return null;

  const remoteId = resolveRemoteOrderIdFromPosOrder(order, "daraz");
  if (!remoteId) return null;

  const { client, error } = buildDarazClient(integration);
  if (error || !client) {
    throw new Error(error || "Daraz credentials are missing for this order.");
  }

  const items = await fetchDarazOrderItems(client, remoteId);
  const trace = await fetchDarazLogisticTrace(client, remoteId);
  let remoteOrder = {
    statuses: [order.order_website_status || order.exact_courier_status || ""],
    status: order.order_website_status || "",
    line_items: items,
  };
  try {
    const data = await client.call("/order/get", { order_id: String(remoteId) });
    remoteOrder = data?.orders?.[0] || data?.order || data || remoteOrder;
  } catch (err) {
    console.warn(
      `Daraz order/get ${remoteId} failed:`,
      err?.message || err,
    );
  }
  const logistics = buildDarazLogistics(items, trace, remoteOrder);
  await applyDarazLogisticsToPosOrder(order._id, logistics);
  await applyDarazTerminalPosStatus(
    order,
    { ...remoteOrder, line_items: items, items, logistics },
    { companyId: order.company_id },
  );

  const fresh = await Order.findById(order._id)
    .select(
      "order_status tracking_status exact_courier_status courier_tracking_number tracking_details tracking_history last_tracking_sync last_tracking_activity_sync",
    )
    .lean();

  return {
    success: true,
    order_id: String(order._id),
    tracking_number:
      logistics.tracking_number ||
      fresh?.courier_tracking_number ||
      order.courier_tracking_number ||
      "",
    courier: logistics.courier_name || "Daraz",
    tracking_status: logistics.tracking_status || fresh?.tracking_status || "",
    exact_courier_status:
      logistics.exact_courier_status || fresh?.exact_courier_status || "",
    tracking_details: logistics.tracking_details || fresh?.tracking_details || "",
    tracking: logistics.tracking_history || fresh?.tracking_history || [],
    history: logistics.tracking_history || fresh?.tracking_history || [],
    last_tracking_sync: fresh?.last_tracking_sync || new Date(),
    last_tracking_activity_sync: fresh?.last_tracking_activity_sync || null,
    order_status: fresh?.order_status || order.order_status || null,
  };
}

async function fetchDarazLogisticTrace(client, orderId) {
  if (!orderId) return null;
  try {
    return await client.call("/logistic/order/trace", {
      order_id: String(orderId),
    });
  } catch (err) {
    console.warn(
      `Daraz logistic/order/trace ${orderId} failed:`,
      err?.message || err,
    );
    return null;
  }
}

async function fetchDarazOrderItems(client, orderId) {
  const data = await client.call("/order/items/get", {
    order_id: String(orderId),
  });
  // Live PK returns the item list as `data: [...]`, not `{ order_items: [...] }`.
  if (Array.isArray(data)) return data;
  return asArray(data?.order_items || data?.orderItems || data);
}

async function fetchDarazProductDetail(client, itemId, fallback) {
  if (!itemId) return fallback;
  try {
    const data = await client.call("/product/item/get", { item_id: String(itemId) });
    return data || fallback;
  } catch (err) {
    console.warn(
      `Daraz product/item/get ${itemId} failed:`,
      err?.message || err,
    );
    return fallback;
  }
}

async function importDarazOrderToPos(remoteOrder, ctx) {
  const allowRemoteProductCreate = ctx?.allowRemoteProductCreate !== false;
  ctx = {
    ...ctx,
    resolveMissingLineProduct:
      allowRemoteProductCreate ?
        (line, product) =>
          resolveMissingDarazOrderLineProduct(line, product, ctx)
      : async () => null,
  };
  const { companyId, process, stats, req } = ctx;
  const logCtx = { req, process, companyId };
  const integrationId = resolveIntegrationId(process);
  const remoteId = remoteOrder?.id || remoteOrder?.order_id;
  const externalRef = orderExternalRef("daraz", remoteId);
  const integrationOrderId = resolveIntegrationOrderId(
    "daraz",
    remoteOrder,
    remoteId,
  );

  if (!externalRef) {
    recordOrderSkip(
      stats,
      {
        store: "daraz",
        remote_id: remoteId,
        order_number: remoteOrder?.number,
        reason: "missing_remote_id",
        detail: "Daraz order has no order_id",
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
    const logisticsUpdated = await applyDarazLogisticsToPosOrder(
      existing._id,
      remoteOrder?.logistics,
    );
    const extrasUpdated = await applyDarazOrderExtras(existing, remoteOrder);
    const backfill = await backfillPosOrderLinesIfEmpty(
      existing,
      remoteOrder,
      "daraz",
      ctx,
    );
    const rematch = await rematchExistingDarazOrderLines(
      existing,
      remoteOrder,
      ctx,
    );
    const statusUpdated = await applyDarazTerminalPosStatus(
      existing,
      remoteOrder,
      ctx,
    );
    if (
      backfill?.backfilled ||
      logisticsUpdated ||
      extrasUpdated ||
      rematch?.rematched ||
      statusUpdated
    ) {
      stats.updated = (stats.updated || 0) + 1;
      return;
    }
    recordOrderSkip(
      stats,
      {
        store: "daraz",
        remote_id: remoteId,
        order_number: remoteOrder?.number,
        reason: "already_imported",
        detail: existing.order_no ?
            `POS ${existing.order_no}`
          : `POS order ${existing._id}`,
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
  } = await buildPosOrderLineItemsFromRemote(remoteOrder, "daraz", ctx);

  const billing = remoteOrder?.billing || {};
  const customerName = [billing.first_name, billing.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  const customerId = await findOrCreatePosCustomerFromBilling({
    name: customerName,
    email: billing.email || "",
    phone: billing.phone || "",
    companyId,
    createdBy: process.created_by?._id || process.created_by,
  });

  const addressFields = mapRemoteOrderAddressFields(remoteOrder, "daraz");
  const orderPayload = {
    name: customerName || `Daraz #${remoteOrder?.number || remoteId}`,
    email: billing.email || "",
    phone: billing.phone || "",
    address: addressFields.address,
    city: addressFields.city,
    state: addressFields.state,
    zip: addressFields.zip,
    country: addressFields.country || "PK",
    description: externalRef,
    note: remoteOrderCustomerNote(remoteOrder, "daraz") || darazSellerNote(remoteOrder),
    invoice_number: String(remoteOrder?.invoice_number || "").trim(),
    integration_order_id: integrationOrderId,
    discount: Number(remoteOrder?.discount_total) || 0,
    shipment: Number(remoteOrder?.shipping_total) || 0,
    lines_subtotal: linesSubtotal,
    amount_received: Number(remoteOrder?.total) || 0,
    order_status:
      resolveDarazTerminalPosStatus(remoteOrder) ||
      resolveFetchOrderImportStatus({
        linesSkipped,
        linesInserted: orderItemsPayload.length,
        remoteBillableLines,
        remoteOrder,
        store: "daraz",
      }),
    order_type: "website",
    order_website_status:
      resolveDarazTerminalPosStatus(remoteOrder) ||
      resolveOrderWebsiteStatus(remoteOrder, "daraz"),
    ...darazLogisticsPatch(remoteOrder?.logistics),
    transaction_number: generateTransactionNumber(),
    integration_id: integrationId,
    company_id: companyId,
    created_by: coalesceObjectId(process.created_by?._id || process.created_by),
    status: "active",
  };
  if (isIncompleteOrderAddress(addressFields)) {
    orderPayload.tags = ["incomplete_address"];
  }
  const cashAccountId = await resolveCompanyDefaultCashAccountId(companyId);
  if (cashAccountId) orderPayload.payment_method_accounts_id = cashAccountId;
  if (customerId) orderPayload.customer_id = customerId;

  const createdResult = await createImportedPosOrderOrGetExisting(orderPayload);
  if (!createdResult.created) {
    recordOrderSkip(
      stats,
      {
        store: "daraz",
        remote_id: remoteId,
        order_number: remoteOrder?.number,
        reason: "already_imported",
        detail: createdResult.order?.order_no
          ? `POS ${createdResult.order.order_no}`
          : `POS order ${createdResult.order?._id}`,
      },
      logCtx,
    );
    return;
  }

  const order = createdResult.order;
  if (orderPayload.tags?.includes("incomplete_address")) {
    await applyIncompleteAddressTagIfNeeded(order._id, addressFields);
  }
  await recordOrderStatusUpdate({
    orderId: order._id,
    orderStatus: order.order_status || "placed",
    companyId,
    userId: orderPayload.created_by,
    source: "import",
  });

  for (const item of orderItemsPayload) {
    await OrderItem.create({ ...item, order_id: order._id });
    stats.lines_inserted = (stats.lines_inserted || 0) + 1;
  }
  stats.inserted += 1;
}

/** Pull one Daraz order — same as import so empty orders get line backfill. */
async function pullDarazOrderToPos(remoteOrder, ctx) {
  return importDarazOrderToPos(remoteOrder, ctx);
}

/** Daraz PK `/orders/get` requires CreatedAfter or UpdatedAfter. */
const DARAZ_ORDERS_CREATED_AFTER_ALL = "2018-01-01T00:00:00+0000";
/**
 * Live PK currently ignores limit/offset below 100 and always returns up to
 * 100 orders. Page in hundreds, then slice locally when a smaller batch is needed.
 */
const DARAZ_ORDERS_API_PAGE_SIZE = 100;

function extractDarazOrders(data) {
  const raw = data?.orders;
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.order)) return raw.order;
  if (raw && raw.order != null) return asArray(raw.order);
  if (Array.isArray(data?.order)) return data.order;
  return asArray(raw || data?.order);
}

function darazOrdersPageOffset(page) {
  const safePage = Math.max(1, Number(page) || 1);
  return (safePage - 1) * DARAZ_ORDERS_API_PAGE_SIZE;
}

async function listDarazOrders(client, { offset, limit, createdAfter, sortDir }) {
  const requestedLimit = Math.max(1, Number(limit) || DARAZ_ORDERS_API_PAGE_SIZE);
  const params = {
    offset: String(offset || 0),
    // Ask for the page size the live API actually honors.
    limit: String(DARAZ_ORDERS_API_PAGE_SIZE),
    sort_by: "created_at",
    sort_direction: sortDir || "ASC",
    created_after: createdAfter || DARAZ_ORDERS_CREATED_AFTER_ALL,
  };
  const data = await client.call("/orders/get", params);
  const orders = extractDarazOrders(data).slice(0, requestedLimit);
  return {
    orders,
    count: Number(data?.countTotal || data?.count || data?.ordersTotal) || orders.length,
    pageSize: DARAZ_ORDERS_API_PAGE_SIZE,
  };
}

async function hydrateDarazOrders(client, orders) {
  const hydrated = [];
  for (const order of orders) {
    const orderId = order?.order_id || order?.orderId;
    let items = [];
    try {
      items = await fetchDarazOrderItems(client, orderId);
    } catch (err) {
      console.warn(
        `Daraz order/items/get ${orderId} failed:`,
        err?.message || err,
      );
    }
    const trace = await fetchDarazLogisticTrace(client, orderId);
    hydrated.push(
      normalizeDarazOrder(order, items, buildDarazLogistics(items, trace, order)),
    );
  }
  return hydrated;
}

async function fetch_category(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);
  if (!validateDarazIntegration(integration, res)) return;
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const { limit, page } = resolveBatchPagination(process);

  try {
    const data = await client.call("/category/tree/get", {});
    const tree = data?.category_list || data?.data || data;
    const all = flattenDarazCategoryTree(tree);
    // Daraz returns the whole seller tree in one call. A process limit of 5
    // would leave every level after the first few rows unimported.
    const remoteCategories = all;
    const stats = {
      inserted: 0,
      skipped: 0,
      parent_found: 0,
      parent_inserted: 0,
      parent_linked: 0,
      parent_unresolved: 0,
      parent_linked_categories: [],
      sync_category_mapped: 0,
    };

    const remoteToPos = new Map();
    for (const remote of remoteCategories) {
      try {
        await importDarazCategoryToPos(remote, {
          companyId,
          process,
          stats,
          remoteToPos,
        });
      } catch (err) {
        console.error(
          `Failed to import Daraz category ${remote?.category_id}:`,
          err?.message || err,
        );
        stats.skipped += 1;
      }
    }

    const fetched = remoteCategories.length;
    const isComplete = start + fetched >= all.length;
    const remarks = isComplete
      ? `Daraz category import completed: batch fetched ${fetched}, inserted ${stats.inserted}, skipped ${stats.skipped}.`
      : `Batch complete: fetched ${fetched}, inserted ${stats.inserted}, skipped ${stats.skipped}. Call execute-process again for page ${page + 1}.`;

    return finishFetchCategoryBatch(req, res, process, {
      fetched,
      inserted: stats.inserted,
      skipped: stats.skipped,
      parent_found: stats.parent_found,
      parent_inserted: stats.parent_inserted,
      parent_linked: stats.parent_linked,
      parent_unresolved: stats.parent_unresolved,
      parent_linked_categories: stats.parent_linked_categories,
      sync_category_mapped: stats.sync_category_mapped,
      isComplete,
      remarks,
    });
  } catch (error) {
    console.error("Daraz category fetch failed:", error?.message || error);
    return failFetchCategoryBatch(
      process,
      res,
      error?.message || "Failed to fetch categories from Daraz Pakistan.",
      error,
    );
  }
}

async function fetch_brand(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);
  if (!validateDarazIntegration(integration, res)) return;
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const { limit, page } = resolveBatchPagination(process);

  try {
    const data = await client.call("/brands/get", {
      offset: String((page - 1) * limit),
      limit: String(limit),
    });
    const remoteBrands = asArray(
      data?.brands || data?.brand || (Array.isArray(data) ? data : []),
    );
    const stats = {
      inserted: 0,
      skipped: 0,
      parent_found: 0,
      parent_inserted: 0,
      parent_linked: 0,
      parent_unresolved: 0,
      parent_linked_brands: [],
      sync_brand_mapped: 0,
    };

    for (const remote of remoteBrands) {
      try {
        await importDarazBrandToPos(remote, { companyId, process, stats });
      } catch (err) {
        console.error(
          `Failed to import Daraz brand ${remote?.brand_id}:`,
          err?.message || err,
        );
        stats.skipped += 1;
      }
    }

    const fetched = remoteBrands.length;
    const isComplete = fetched < limit;
    return finishFetchBrandBatch(req, res, process, {
      fetched,
      inserted: stats.inserted,
      skipped: stats.skipped,
      parent_found: stats.parent_found,
      parent_inserted: stats.parent_inserted,
      parent_linked: stats.parent_linked,
      parent_unresolved: stats.parent_unresolved,
      parent_linked_brands: stats.parent_linked_brands,
      sync_brand_mapped: stats.sync_brand_mapped,
      isComplete,
      remarks: isComplete
        ? `Daraz brand import completed: fetched ${fetched}, inserted ${stats.inserted}, skipped ${stats.skipped}.`
        : `Batch complete: fetched ${fetched}, inserted ${stats.inserted}. Call execute-process again for page ${page + 1}.`,
    });
  } catch (error) {
    console.error("Daraz brand fetch failed:", error?.message || error);
    return failFetchBrandBatch(
      process,
      res,
      error?.message || "Failed to fetch brands from Daraz Pakistan.",
      error,
    );
  }
}

async function fetch_product(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);
  if (!validateDarazIntegration(integration, res)) return;
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const { limit, page } = resolveBatchPagination(process);
  const offset = (page - 1) * limit;

  try {
    const data = await client.call("/products/get", {
      filter: "all",
      offset: String(offset),
      limit: String(Math.min(limit, 50)),
    });
    const remoteProducts = asArray(data?.products || data?.product);
    const stats = {
      inserted: 0,
      updated: 0,
      skipped: 0,
      categories_found: 0,
      categories_inserted: 0,
      products_category_linked: 0,
      sync_category_mapped: 0,
      sync_product_mapped: 0,
      variations_fetched: 0,
      variations_inserted: 0,
      variations_updated: 0,
    };

    for (const remote of remoteProducts) {
      const itemId = darazItemId(remote);
      const detail = await fetchDarazProductDetail(client, itemId, remote);
      const name = darazProductName(detail);
      if (!name) {
        stats.skipped += 1;
        continue;
      }
      try {
        const categoryIds = [];
        const categoryId = detail?.primary_category || detail?.primary_category_id;
        if (categoryId) {
          const mapped = await findExistingCategory(
            String(categoryId),
            categorySlugFromName(String(categoryId)),
            companyId,
          );
          if (mapped?._id) categoryIds.push(mapped._id);
        }
        await importDarazProductToPos(detail, {
          companyId,
          process,
          stats,
          categoryIds,
        });
      } catch (err) {
        console.error(
          `Failed to import Daraz product ${itemId}:`,
          err?.message || err,
        );
        stats.skipped += 1;
      }
    }

    const fetched = remoteProducts.length;
    const isComplete = fetched < Math.min(limit, 50);
    return finishFetchProductBatch(req, res, process, {
      fetched,
      inserted: stats.inserted,
      updated: stats.updated,
      skipped: stats.skipped,
      categories_found: stats.categories_found,
      categories_inserted: stats.categories_inserted,
      products_category_linked: stats.products_category_linked,
      variations_fetched: stats.variations_fetched,
      variations_inserted: stats.variations_inserted,
      variations_updated: stats.variations_updated,
      isComplete,
      remarks: isComplete
        ? `Daraz product import completed: fetched ${fetched}, inserted ${stats.inserted}, updated ${stats.updated}, skipped ${stats.skipped}.`
        : `Batch complete: fetched ${fetched}, inserted ${stats.inserted}, updated ${stats.updated}. Call execute-process again for page ${page + 1}.`,
    });
  } catch (error) {
    console.error("Daraz product fetch failed:", error?.message || error);
    return failFetchProductBatch(
      process,
      res,
      error?.message || "Failed to fetch products from Daraz Pakistan.",
      error,
    );
  }
}

async function syncDarazSimpleProductToStore({
  req,
  res,
  process,
  client,
  integration,
  product,
  companyId,
  integrationId,
}) {
  const sku = resolvePosProductSku(product);
  if (!sku) {
    return res.status(400).json({
      success: false,
      message: "Product SKU or identifier is required to sync with Daraz.",
    });
  }

  const productId = coalesceObjectId(product._id);
  const syncRow = await SyncProduct.findOne({
    product_id: productId,
    integration_id: integrationId,
    company_id: companyId,
    status: "active",
    deletedAt: null,
  }).lean();

  let { itemId, skuId } = parseDarazSyncRef(
    syncRow?.refference_id || syncRow?.reference_id,
  );

  if (itemId) {
    const detail = await fetchDarazProductDetail(client, itemId, null);
    if (!darazItemId(detail) && !darazSkus(detail).length) {
      itemId = "";
      skuId = "";
    } else {
      const skuRow =
        darazSkus(detail).find((row) => {
          const id = String(row?.SkuId || row?.sku_id || "").trim();
          return (skuId && id === skuId) || darazSellerSku(row) === sku;
        }) || darazSkus(detail)[0];
      skuId = String(skuRow?.SkuId || skuRow?.sku_id || skuId).trim();
    }
  }

  if (!itemId) {
    const found = await findDarazProductBySellerSku(
      client,
      sku,
      product.product_name,
    );
    if (found?.itemId) {
      itemId = found.itemId;
      skuId = found.skuId;
    }
  }

  const stockMap = await resolveSyncStockTotals(
    [productId],
    companyId,
    integration?._id,
  );
  const stockSyncEnabled = darazStockSyncEnabled(integration);
  const priceSyncEnabled = isIntegrationSyncEnabled(
    integration,
    "sync_product_price",
  );
  const nameOn = isIntegrationSyncEnabled(integration, "sync_product_name");
  const descOn = isIntegrationSyncEnabled(
    integration,
    "sync_product_description",
  );
  const imageOn = isIntegrationSyncEnabled(integration, "sync_product_image");

  if (itemId) {
    if (!priceSyncEnabled && !stockSyncEnabled && !nameOn && !descOn && !imageOn) {
      await recordProductSyncMapping(
        process,
        companyId,
        productId,
        skuId ? `${itemId}:${skuId}` : itemId,
      );
      await markProcessOutcome(
        process._id,
        "completed",
        `Product Name : ${product.product_name} — no Daraz fields enabled for update.`,
      );
      return res.status(200).json({
        success: true,
        data: { item_id: itemId, sku_id: skuId, sku },
        message: `Product Name : ${product.product_name} — sync mapping kept; no fields enabled.`,
      });
    }

    await applyDarazProductAttributeUpdate({
      client,
      integration,
      itemId,
      product,
      sellerSku: sanitizeDarazSellerSku(sku) || sku,
      skuId,
    });
    await applyDarazPriceStockUpdates({
      client,
      integration,
      itemId,
      skuId,
      sellerSku: sanitizeDarazSellerSku(sku) || sku,
      product,
      syncRow,
      stockMap,
      productId,
    });
    await recordProductSyncMapping(
      process,
      companyId,
      productId,
      skuId ? `${itemId}:${skuId}` : itemId,
    );

    const updateRemarks =
      `Product Name : ${product.product_name} updated on Daraz` +
      (stockMap.size ?
        ` (${formatSyncStockFieldRemark(stockMap, productId)}). `
      : ". ") +
      formatProductSyncFieldRemarks(integration);
    await markProcessOutcome(process._id, "completed", updateRemarks);
    return res.status(200).json({
      success: true,
      data: { item_id: itemId, sku_id: skuId, sku },
      message: updateRemarks,
    });
  }

  const price = Number(resolveSyncProductPrice(product, syncRow));
  const quantity = syncStockQuantity(stockMap, productId);
  const created = await createDarazListing({
    client,
    integration,
    product,
    companyId,
    integrationId,
    process,
    skus: [
      {
        sellerSku: sanitizeDarazSellerSku(sku) || sku,
        price: Number.isFinite(price) && price > 0 ? price : 1,
        quantity: Number.isFinite(quantity) && quantity >= 0 ? quantity : 0,
        packageContent: product.product_name || sku,
      },
    ],
  });
  const createdItemId = darazCreatedItemId(created);
  const createdSkuId = skuIdFromCreateList(parseDarazCreateSkuList(created), sku);
  if (!createdItemId) {
    throw new Error("Daraz /product/create did not return an item_id.");
  }

  await recordProductSyncMapping(
    process,
    companyId,
    productId,
    createdSkuId ? `${createdItemId}:${createdSkuId}` : createdItemId,
  );

  const createRemarks =
    `Product Name : ${product.product_name} created on Daraz. ` +
    formatProductSyncFieldRemarks(integration);
  await markProcessOutcome(process._id, "completed", createRemarks);
  return res.status(201).json({
    success: true,
    data: {
      item_id: createdItemId,
      sku_id: createdSkuId,
      sku,
      created,
    },
    message: createRemarks,
  });
}

async function syncDarazVariableProductToStore({
  req,
  res,
  process,
  client,
  integration,
  parentProduct,
  companyId,
  integrationId,
}) {
  const parentId = coalesceObjectId(parentProduct._id);
  const children = await loadPosVariationChildren(parentId, companyId);
  if (!children.length) {
    return syncDarazSimpleProductToStore({
      req,
      res,
      process,
      client,
      integration,
      product: parentProduct,
      companyId,
      integrationId,
    });
  }

  const childIds = children
    .map((row) => coalesceObjectId(row._id))
    .filter(Boolean);
  const stockMap = await resolveSyncStockTotals(
    [parentId, ...childIds],
    companyId,
    integration?._id,
  );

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

  let itemId = parseDarazSyncRef(
    parentSyncRow?.refference_id || parentSyncRow?.reference_id,
  ).itemId;
  if (!itemId) {
    for (const row of syncRows) {
      const parsed = parseDarazSyncRef(row?.refference_id || row?.reference_id);
      if (parsed.itemId) {
        itemId = parsed.itemId;
        break;
      }
    }
  }

  if (!itemId) {
    for (const child of children) {
      const childSku = resolvePosProductSku(child);
      const found = await findDarazProductBySellerSku(client, childSku);
      if (found?.itemId) {
        itemId = found.itemId;
        break;
      }
    }
  }

  const skuPlan = children
    .map((child) => {
      const sellerSku = sanitizeDarazSellerSku(resolvePosProductSku(child)) || resolvePosProductSku(child);
      if (!sellerSku) return null;
      const childId = coalesceObjectId(child._id);
      const syncRow = childSyncByProductId.get(String(childId));
      const price = Number(resolveSyncProductPrice(child, syncRow));
      const quantity = syncStockQuantity(stockMap, childId);
      return {
        child,
        childId,
        sellerSku,
        syncRow,
        price: Number.isFinite(price) && price > 0 ? price : 1,
        quantity: Number.isFinite(quantity) && quantity >= 0 ? quantity : 0,
      };
    })
    .filter(Boolean);

  if (!skuPlan.length) {
    return res.status(400).json({
      success: false,
      message:
        "Variable product variations need a SKU or product code to sync with Daraz.",
    });
  }

  if (itemId) {
    const detail = await fetchDarazProductDetail(client, itemId, null);
    const remoteSkus = darazSkus(detail);
    const updateSkus = skuPlan.map((plan) => {
      const remote =
        remoteSkus.find((row) => darazSellerSku(row) === plan.sellerSku) ||
        null;
      return {
        sellerSku: plan.sellerSku,
        imageProduct: plan.child,
        variationName: plan.child.product_name,
        darazSize: plan.child.daraz_size || "",
        skuId: String(
          remote?.SkuId ||
            remote?.sku_id ||
            parseDarazSyncRef(plan.syncRow?.refference_id).skuId ||
            "",
        ).trim(),
      };
    });
    await applyDarazProductAttributeUpdate({
      client,
      integration,
      itemId,
      product: parentProduct,
      skus: updateSkus,
    });
    await applyDarazVariationSizeUpdate({
      client,
      itemId,
      product: parentProduct,
      skus: updateSkus,
    });

    let updated = 0;
    for (const plan of skuPlan) {
      const remote =
        remoteSkus.find((row) => darazSellerSku(row) === plan.sellerSku) ||
        null;
      const skuId = String(
        remote?.SkuId ||
          remote?.sku_id ||
          parseDarazSyncRef(plan.syncRow?.refference_id).skuId ||
          "",
      ).trim();
      await applyDarazPriceStockUpdates({
        client,
        integration,
        itemId,
        skuId,
        sellerSku: plan.sellerSku,
        product: plan.child,
        syncRow: plan.syncRow,
        stockMap,
        productId: plan.childId,
      });
      await recordProductSyncMapping(
        process,
        companyId,
        plan.childId,
        skuId ? `${itemId}:${skuId}` : itemId,
      );
      updated += 1;
    }

    await recordProductSyncMapping(process, companyId, parentId, itemId);

    const updateRemarks =
      `Product Name : ${parentProduct.product_name} updated on Daraz (${updated} variation(s)). ` +
      formatProductSyncFieldRemarks(integration);
    await markProcessOutcome(process._id, "completed", updateRemarks);
    return res.status(200).json({
      success: true,
      data: { item_id: itemId, variations_updated: updated },
      message: updateRemarks,
    });
  }

  const created = await createDarazListing({
    client,
    integration,
    product: parentProduct,
    companyId,
    integrationId,
    process,
    skus: skuPlan.map((plan) => ({
      sellerSku: plan.sellerSku,
      price: plan.price,
      quantity: plan.quantity,
      packageContent: plan.child.product_name || plan.sellerSku,
      variationName: plan.child.product_name,
      darazSize: plan.child.daraz_size || "",
      imageProduct: plan.child,
    })),
  });
  const createdItemId = darazCreatedItemId(created);
  if (!createdItemId) {
    throw new Error("Daraz /product/create did not return an item_id.");
  }
  const skuList = parseDarazCreateSkuList(created);
  await recordProductSyncMapping(process, companyId, parentId, createdItemId);
  for (const plan of skuPlan) {
    const createdSkuId = skuIdFromCreateList(skuList, plan.sellerSku);
    await recordProductSyncMapping(
      process,
      companyId,
      plan.childId,
      createdSkuId ? `${createdItemId}:${createdSkuId}` : createdItemId,
    );
  }

  const createRemarks =
    `Product Name : ${parentProduct.product_name} created on Daraz (${skuPlan.length} variation(s)). ` +
    formatProductSyncFieldRemarks(integration);
  await markProcessOutcome(process._id, "completed", createRemarks);
  return res.status(201).json({
    success: true,
    data: { item_id: createdItemId, created },
    message: createRemarks,
  });
}

async function sync_product(req, res, process) {
  const integration = process?.integration_id;
  const product = process?.product_id;
  if (!validateDarazIntegration(integration, res)) return;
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
      message: "Product SKU or identifier is required to sync with Daraz.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const companyId = resolveCompanyId(process);
  const integrationId = resolveIntegrationId(process);

  try {
    const { rootProduct } = await resolveDarazSyncRootProduct(
      product,
      companyId,
    );

    if (
      typeof rootProduct?.product_type === "string" &&
      rootProduct.product_type.toLowerCase() === "variable"
    ) {
      return await syncDarazVariableProductToStore({
        req,
        res,
        process,
        client,
        integration,
        parentProduct: rootProduct,
        companyId,
        integrationId,
      });
    }

    return await syncDarazSimpleProductToStore({
      req,
      res,
      process,
      client,
      integration,
      product: rootProduct,
      companyId,
      integrationId,
    });
  } catch (error) {
    const detail = error?.message || String(error);
    console.error(
      `Daraz product sync failed for "${product.product_name}" (sku=${sku}):`,
      detail,
    );
    await markProcessOutcome(
      process._id,
      "failed",
      `Failed to sync Product Name : ${product.product_name} to Daraz — ${detail}`,
    );
    const status = Number(error?.statusCode) || 500;
    return res.status(status).json({
      success: false,
      message: detail,
    });
  }
}

async function sync_category(req, res, process) {
  const integration = process?.integration_id;
  const category = process?.category_id;
  if (!validateDarazIntegration(integration, res)) return;
  if (!category) {
    return res.status(400).json({
      success: false,
      message:
        "Category is required for sync_category. Set category_id on the process.",
    });
  }

  const title = String(category.name || "").trim();
  if (!title) {
    return res.status(400).json({
      success: false,
      message: "Category name is required to sync with Daraz.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const companyId = resolveCompanyId(process);
  const integrationId = resolveIntegrationId(process);

  try {
    const tree = await loadDarazCategoryTree(client);
    let remoteId = String(category.slug || "")
      .replace(/^daraz-/i, "")
      .trim();
    let matched =
      isDarazCategoryId(remoteId) ?
        tree.find((node) => String(node.category_id) === remoteId) || null
      : null;

    if (matched && !matched.leaf) {
      matched = firstDarazLeafUnder(tree, matched.category_id) || matched;
    }
    if (!matched) {
      matched = findDarazLeafForName(tree, title);
    }
    remoteId = String(matched?.category_id || "").trim();

    if (!isDarazCategoryId(remoteId)) {
      const msg = `Category : ${title} was not found in the Daraz Pakistan tree. POS cannot create Daraz categories — use a POS name that matches a Daraz leaf, then sync again.`;
      await markProcessOutcome(process._id, "failed", msg);
      return res.status(400).json({ success: false, message: msg });
    }

    await upsertSyncCategoryMapping({
      categoryId: category._id,
      integrationId,
      companyId,
      referenceId: remoteId,
      createdBy: process.created_by?._id || process.created_by,
    });

    const remoteName = matched?.name || remoteId;
    const remarks = `Category : ${title} mapped to Daraz leaf ${remoteName} (${remoteId}).`;
    await markProcessOutcome(process._id, "completed", remarks);
    return res.status(200).json({
      success: true,
      data: {
        category_id: remoteId,
        name: remoteName,
        leaf: Boolean(matched?.leaf),
      },
      message: remarks,
    });
  } catch (err) {
    const detail = err?.message || String(err);
    console.error(
      `Daraz category sync failed for "${title}":`,
      detail,
    );
    await markProcessOutcome(
      process._id,
      "failed",
      `Failed to sync Category : ${title} to Daraz — ${detail}`,
    );
    return res.status(500).json({ success: false, message: detail });
  }
}

async function sync_brand(req, res, process) {
  const integration = process?.integration_id;
  const brand = process?.brand_id;
  if (!validateDarazIntegration(integration, res)) return;
  if (!brand) {
    return res.status(400).json({
      success: false,
      message: "Brand is required for sync_brand. Set brand_id on the process.",
    });
  }

  const companyId = resolveCompanyId(process);
  await upsertSyncBrandMapping({
    brandId: brand._id,
    integrationId: resolveIntegrationId(process),
    companyId,
    referenceId: String(brand.slug || brand._id),
    createdBy: process.created_by?._id || process.created_by,
  });

  const msg =
    "Daraz brands are platform-defined. Mapping saved; use fetch_brand to import seller brands. POS cannot create new Daraz brands.";
  await markProcessOutcome(process._id, "completed", msg);
  return res.status(200).json({ success: true, message: msg });
}

async function fetch_order(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);
  if (!validateDarazIntegration(integration, res)) return;
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const { page } = resolveBatchPagination(process);
  const limit = DARAZ_ORDERS_API_PAGE_SIZE;
  const offset = darazOrdersPageOffset(page);

  try {
    const { orders } = await listDarazOrders(client, {
      offset,
      limit,
      createdAfter: DARAZ_ORDERS_CREATED_AFTER_ALL,
      sortDir: "ASC",
    });
    const remoteOrders = await hydrateDarazOrders(client, orders);
    const stats = createFetchOrderStats();
    const importCtx = { companyId, process, stats, req, client };

    for (const remote of remoteOrders) {
      try {
        await importDarazOrderToPos(remote, importCtx);
      } catch (err) {
        recordOrderSkip(
          stats,
          {
            store: "daraz",
            remote_id: remote?.id,
            order_number: remote?.number,
            reason: "import_error",
            detail: err?.message || String(err),
          },
          importCtx,
        );
      }
    }

    const fetched = remoteOrders.length;
    const isComplete = fetched < limit;
    return finishFetchOrderBatch(req, res, process, {
      fetched,
      inserted: stats.inserted,
      skipped: stats.skipped,
      lines_inserted: stats.lines_inserted,
      lines_skipped: stats.lines_skipped,
      skipped_orders: stats.skipped_orders,
      isComplete,
      remarks: formatFetchOrderBatchRemarks({
        fetched,
        inserted: stats.inserted,
        skipped: stats.skipped,
        lines_inserted: stats.lines_inserted,
        lines_skipped: stats.lines_skipped,
        skipped_orders: stats.skipped_orders,
        isComplete,
        page: page + 1,
        inventory_applied: stats.inventory_applied || 0,
        inventory_stock_awaiting: stats.inventory_stock_awaiting || 0,
      }),
    });
  } catch (error) {
    console.error("Daraz order fetch failed:", error?.message || error);
    await logFetchOrderBatchFailed(req, {
      process,
      companyId,
      store: "daraz",
      errorMessage: error?.message || "Failed to fetch Daraz orders.",
    });
    return failFetchOrderBatch(
      process,
      res,
      error?.message || "Failed to fetch orders from Daraz Pakistan.",
      error,
    );
  }
}

async function fetch_latest_order(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);
  if (!validateDarazIntegration(integration, res)) return;
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const limit = resolveLatestOrderBatchLimit(process);

  try {
    // Same as Woo/Shopify: the 20 newest store orders, not a 7-day window.
    // Daraz still requires created_after, so use a wide start date and sort DESC.
    const { orders } = await listDarazOrders(client, {
      offset: 0,
      limit,
      createdAfter: DARAZ_ORDERS_CREATED_AFTER_ALL,
      sortDir: "DESC",
    });
    const remoteOrders = await hydrateDarazOrders(client, orders);
    const stats = createFetchOrderStats();
    const importCtx = { companyId, process, stats, req, client };

    for (const remote of remoteOrders) {
      try {
        await importDarazOrderToPos(remote, importCtx);
      } catch (err) {
        recordOrderSkip(
          stats,
          {
            store: "daraz",
            remote_id: remote?.id,
            order_number: remote?.number,
            reason: "import_error",
            detail: err?.message || String(err),
          },
          importCtx,
        );
      }
    }

    return finishFetchLatestOrderBatch(req, res, process, {
      fetched: remoteOrders.length,
      inserted: stats.inserted,
      skipped: stats.skipped,
      lines_inserted: stats.lines_inserted,
      lines_skipped: stats.lines_skipped,
      skipped_orders: stats.skipped_orders,
      isComplete: true,
      remarks: formatFetchLatestOrderRemarks({
        fetched: remoteOrders.length,
        inserted: stats.inserted,
        skipped: stats.skipped,
        lines_inserted: stats.lines_inserted,
        lines_skipped: stats.lines_skipped,
        skipped_orders: stats.skipped_orders,
        limit,
      }),
    });
  } catch (error) {
    console.error("Daraz latest order fetch failed:", error?.message || error);
    return failFetchOrderBatch(
      process,
      res,
      error?.message || "Failed to fetch latest Daraz orders.",
      error,
    );
  }
}

async function pull_order(req, res, process) {
  const integration = process?.integration_id;
  const companyId = resolveCompanyId(process);
  const posOrder = process?.order_id;
  if (!validateDarazIntegration(integration, res)) return;
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  try {
    const stats = createPullOrderStats();
    const importCtx = { companyId, process, stats, req, client };

    if (posOrder) {
      const remoteId = resolveRemoteOrderIdFromPosOrder(posOrder, "daraz");
      if (!remoteId) {
        return res.status(400).json({
          success: false,
          message:
            "POS order has no Daraz reference (description daraz:order:<id> or integration_order_id).",
        });
      }
      const data = await client.call("/order/get", { order_id: String(remoteId) });
      const order = data?.orders?.[0] || data?.order || data;
      const items = await fetchDarazOrderItems(client, remoteId);
      const trace = await fetchDarazLogisticTrace(client, remoteId);
      const remote = normalizeDarazOrder(
        order,
        items,
        buildDarazLogistics(items, trace, order),
      );
      await pullDarazOrderToPos(remote, importCtx);
      return finishPullOrderBatch(req, res, process, {
        fetched: 1,
        inserted: stats.inserted,
        updated: stats.updated,
        skipped: stats.skipped,
        lines_inserted: stats.lines_inserted,
        lines_skipped: stats.lines_skipped,
        skipped_orders: stats.skipped_orders,
        isComplete: true,
        remarks: formatPullOrderBatchRemarks({
          fetched: 1,
          inserted: stats.inserted,
          updated: stats.updated,
          skipped: stats.skipped,
          lines_inserted: stats.lines_inserted,
          lines_skipped: stats.lines_skipped,
          skipped_orders: stats.skipped_orders,
          isComplete: true,
          page: 1,
        }),
      });
    }

    const { page } = resolveBatchPagination(process);
    const limit = DARAZ_ORDERS_API_PAGE_SIZE;
    const { orders } = await listDarazOrders(client, {
      offset: darazOrdersPageOffset(page),
      limit,
      createdAfter: DARAZ_ORDERS_CREATED_AFTER_ALL,
      sortDir: "ASC",
    });
    const remoteOrders = await hydrateDarazOrders(client, orders);
    for (const remote of remoteOrders) {
      try {
        await pullDarazOrderToPos(remote, importCtx);
      } catch (err) {
        recordOrderSkip(
          stats,
          {
            store: "daraz",
            remote_id: remote?.id,
            order_number: remote?.number,
            reason: "import_error",
            detail: err?.message || String(err),
          },
          importCtx,
        );
      }
    }
    const fetched = remoteOrders.length;
    return finishPullOrderBatch(req, res, process, {
      fetched,
      inserted: stats.inserted,
      updated: stats.updated,
      skipped: stats.skipped,
      lines_inserted: stats.lines_inserted,
      lines_skipped: stats.lines_skipped,
      skipped_orders: stats.skipped_orders,
      isComplete: fetched < limit,
      remarks: formatPullOrderBatchRemarks({
        fetched,
        inserted: stats.inserted,
        updated: stats.updated,
        skipped: stats.skipped,
        lines_inserted: stats.lines_inserted,
        lines_skipped: stats.lines_skipped,
        skipped_orders: stats.skipped_orders,
        isComplete: fetched < limit,
        page: page + 1,
      }),
    });
  } catch (error) {
    console.error("Daraz order pull failed:", error?.message || error);
    return failPullOrderBatch(
      process,
      res,
      error?.message || "Failed to pull orders from Daraz Pakistan.",
      error,
    );
  }
}

function mapPosStatusToDarazAction(posStatus) {
  const key = String(posStatus || "")
    .trim()
    .toLowerCase();
  if (key === "cancelled" || key === "canceled" || key === "cancel_by_customer") return "cancel";
  if (key === "shipped" || key === "delivered") return "rts";
  if (key === "processing" || key === "packed") return "pack";
  return null;
}

async function push_order(req, res, process) {
  const integration = process?.integration_id;
  const posOrder = process?.order_id;
  const companyId = resolveCompanyId(process);
  if (!validateDarazIntegration(integration, res)) return;
  if (!posOrder) {
    return res.status(400).json({
      success: false,
      message: "Order is required for push_order. Set order_id on the process.",
    });
  }
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const remoteId = resolveRemoteOrderIdFromPosOrder(posOrder, "daraz");
  if (!remoteId) {
    const msg =
      "Daraz does not support creating marketplace orders from POS. Import the Daraz order first (fetch_order), then push status (pack / ready_to_ship / cancel).";
    await markProcessOutcome(process._id, "failed", msg);
    return res.status(400).json({ success: false, message: msg });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  const action = mapPosStatusToDarazAction(posOrder.order_status);
  if (!action) {
    const msg = `No Daraz status action for POS order_status=${posOrder.order_status}. Use processing (pack), shipped (ready_to_ship), or cancelled.`;
    await markProcessOutcome(process._id, "failed", msg);
    return res.status(400).json({ success: false, message: msg });
  }

  try {
    const items = await fetchDarazOrderItems(client, remoteId);
    const itemIds = items
      .map((item) => item?.order_item_id)
      .filter(Boolean)
      .join(",");
    if (!itemIds) {
      const msg = `Daraz order ${remoteId} has no order_item_id values to ${action}.`;
      await markProcessOutcome(process._id, "failed", msg);
      return res.status(400).json({ success: false, message: msg });
    }

    if (action === "pack") {
      await client.call("/order/pack", {
        pack_order_list: JSON.stringify([
          { order_item_list: itemIds.split(","), delivery_type: "dropship" },
        ]),
      });
    } else if (action === "rts") {
      await client.call("/order/rts", {
        ready_to_ship_order_list: JSON.stringify([
          { order_item_list: itemIds.split(",") },
        ]),
      });
    } else if (action === "cancel") {
      await client.call("/order/cancel", {
        order_item_id: itemIds.split(",")[0],
        reason_id: "15",
      });
    }

    const mapped = mapDarazOrderStatus(posOrder.order_status);
    const msg = `Pushed Daraz order ${remoteId} action=${action} from POS status ${posOrder.order_status} (${mapped}).`;
    await markProcessOutcome(process._id, "completed", msg);
    return res.status(200).json({
      success: true,
      message: msg,
      data: { order_id: remoteId, action, order_item_ids: itemIds },
    });
  } catch (error) {
    console.error("Daraz push_order failed:", error?.message || error);
    await markProcessOutcome(
      process._id,
      "failed",
      `Failed to push Daraz order ${remoteId}: ${error?.message || error}`,
    );
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to push order to Daraz Pakistan.",
    });
  }
}

async function push_order_tracking(req, res, process) {
  const integration = process?.integration_id;
  const posOrder = process?.order_id;
  const companyId = resolveCompanyId(process);
  if (!validateDarazIntegration(integration, res)) return;
  if (!posOrder) {
    return res.status(400).json({
      success: false,
      message:
        "Order is required for push_order_tracking. Set order_id on the process.",
    });
  }
  if (!companyId) {
    return res.status(400).json({
      success: false,
      message: "company_id is required on the process record.",
    });
  }

  const remoteId = resolveRemoteOrderIdFromPosOrder(posOrder, "daraz");
  if (!remoteId) {
    return res.status(400).json({
      success: false,
      message:
        "POS order has no Daraz reference (description daraz:order:<id> or integration_order_id).",
    });
  }

  const tracking = await resolvePosOrderTrackingForPush(posOrder);
  if (!tracking.tracking_number && !tracking.courier_name) {
    const msg =
      "Nothing to push — set courier or tracking number on the POS order.";
    await markProcessOutcome(process._id, "failed", msg);
    return res.status(400).json({ success: false, message: msg });
  }

  const { client, error } = buildDarazClient(integration);
  if (error) return res.status(400).json({ success: false, message: error });

  try {
    const trace = await client.call("/logistic/order/trace", {
      order_id: String(remoteId),
    });
    const msg = `Daraz tracking for order ${remoteId}: POS CN ${tracking.tracking_number || "-"} / ${tracking.courier_name || "-"}. Marketplace logistics remain on Daraz (trace returned).`;
    await markProcessOutcome(process._id, "completed", msg);
    return res.status(200).json({
      success: true,
      message: msg,
      data: {
        order_id: remoteId,
        tracking,
        daraz_trace: trace,
      },
    });
  } catch (error) {
    console.error("Daraz push_order_tracking failed:", error?.message || error);
    await markProcessOutcome(
      process._id,
      "failed",
      `Failed to read Daraz tracking for ${remoteId}: ${error?.message || error}`,
    );
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to push Daraz tracking.",
    });
  }
}

function escapeDarazHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isDarazAuthError(err) {
  return /IllegalAccessToken|InvalidAccessToken|access token/i.test(
    String(err?.message || err || ""),
  );
}

function decodeDarazDocument(data, fallbackType) {
  const doc = data?.document || data || {};
  const file = String(doc.file || "");
  if (!file) {
    throw new Error("Daraz did not return a printable document.");
  }
  const bytes = Buffer.from(file, "base64");
  const mime = String(doc.mime_type || "text/html").trim() || "text/html";
  if (/pdf/i.test(mime) || bytes.slice(0, 4).toString() === "%PDF") {
    return {
      document_type: String(doc.document_type || fallbackType || "").trim(),
      mime_type: "application/pdf",
      file,
    };
  }
  return {
    document_type: String(doc.document_type || fallbackType || "").trim(),
    mime_type: mime,
    html: bytes.toString("utf8"),
  };
}

/** PrintAWB (`/order/package/document/get`) returns a PDF URL and/or base64 file. */
function decodeDarazAwb(data) {
  const result = data?.result && typeof data.result === "object" ? data.result : data || {};
  if (result.success === false || result.success === "false") {
    throw new Error(
      String(result.error_msg || result.errorMsg || "Daraz could not print the AWB.").trim(),
    );
  }
  const body = result.data && typeof result.data === "object" ? result.data : result;
  const file = String(body.file || "");
  const pdfUrl = String(body.pdf_url || body.pdfUrl || "").trim();
  if (!file && !pdfUrl) {
    throw new Error("Daraz did not return an AWB.");
  }
  const bytes = file ? Buffer.from(file, "base64") : null;
  const text = bytes ? bytes.toString("utf8") : "";
  const isPdf = bytes && bytes.slice(0, 4).toString() === "%PDF";
  const embeddedUrl = text.match(/\bsrc=["']([^"']+)["']/i)?.[1] || "";
  const url = pdfUrl || (/^https?:\/\//i.test(embeddedUrl) ? embeddedUrl : "");
  if (isPdf || /pdf/i.test(String(body.doc_type || "")) || url) {
    return {
      document_type: "shippingLabel",
      mime_type: "application/pdf",
      file: isPdf ? file : "",
      pdf_url: url,
    };
  }
  return {
    document_type: "shippingLabel",
    mime_type: "text/html",
    html: text,
  };
}

function darazPackageIds(items) {
  return [
    ...new Set(
      asArray(items)
        .map((item) => String(item?.package_id || item?.packageId || "").trim())
        .filter(Boolean),
    ),
  ].slice(0, 20);
}

function buildDarazPickListHtml(order, items) {
  const rows = asArray(items)
    .map((item) => {
      const name = escapeDarazHtml(item?.name || item?.product_name || "Item");
      const sku = escapeDarazHtml(item?.sku || item?.shop_sku || item?.SellerSku || "");
      const qty = Number(item?.quantity ?? item?.qty) || 1;
      return `<tr><td>${name}</td><td>${sku}</td><td style="text-align:right">${qty}</td></tr>`;
    })
    .join("");
  const orderNo = escapeDarazHtml(order?.order_no || order?.integration_order_id || "");
  const customer = escapeDarazHtml(order?.name || "");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Pick list ${orderNo}</title>
<style>
  body { font-family: Arial, sans-serif; padding: 16px; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { margin: 0 0 12px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #ccc; padding: 6px 8px; text-align: left; }
</style></head><body>
<h1>Pick list</h1>
<p>Order ${orderNo}${customer ? ` · ${customer}` : ""}</p>
<table><thead><tr><th>Item</th><th>SKU</th><th>Qty</th></tr></thead><tbody>${rows || `<tr><td colspan="3">No items</td></tr>`}</tbody></table>
</body></html>`;
}

async function loadDarazOrderContext(req) {
  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId) {
    const err = new Error("Sign in to use Daraz order actions.");
    err.status = 401;
    throw err;
  }
  const orderId = coalesceObjectId(req.params?.id);
  if (!orderId) {
    const err = new Error("Order id is required.");
    err.status = 400;
    throw err;
  }
  const order = await Order.findOne({
    _id: orderId,
    company_id: companyId,
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  }).lean();
  if (!order) {
    const err = new Error("Order not found.");
    err.status = 404;
    throw err;
  }
  const integrationId = coalesceObjectId(order.integration_id?._id || order.integration_id);
  const integration = integrationId
    ? await Integration.findById(integrationId).lean()
    : null;
  if (!integration || String(integration.store_type || "").toLowerCase() !== "daraz") {
    const err = new Error("This order is not a Daraz order.");
    err.status = 400;
    throw err;
  }
  const remoteId = resolveRemoteOrderIdFromPosOrder(order, "daraz");
  if (!remoteId) {
    const err = new Error("Daraz order id is missing on this POS order.");
    err.status = 400;
    throw err;
  }
  return { order, integration, remoteId };
}

async function withDarazClient(integration, work) {
  let row = integration;
  let built = buildDarazClient(row);
  if (built.error) {
    const err = new Error(built.error);
    err.status = 400;
    throw err;
  }
  try {
    return await work(built.client);
  } catch (err) {
    if (!isDarazAuthError(err) || !row?.refresh_token) throw err;
    const { refreshDarazAccessToken } = require("../utils/darazTokenRefresh");
    await refreshDarazAccessToken({
      appKey: row.key,
      appSecret: row.secret,
      refreshToken: row.refresh_token,
      integrationId: row._id,
    });
    row = await Integration.findById(row._id).lean();
    built = buildDarazClient(row);
    if (built.error) {
      const next = new Error(built.error);
      next.status = 400;
      throw next;
    }
    return work(built.client);
  }
}

async function fetchDarazPrintableDocument(client, docType, orderItemIds) {
  const data = await client.call("/order/document/get", {
    doc_type: docType,
    order_item_ids: JSON.stringify(orderItemIds),
  });
  return decodeDarazDocument(data, docType);
}

/** Official Seller Center AWB (PDF). Falls back to the older shipping-label HTML. */
async function fetchDarazAwbDocument(client, items, orderItemIds) {
  const packageIds = darazPackageIds(items);
  if (packageIds.length) {
    try {
      const data = await client.call("/order/package/document/get", {
        getDocumentReq: JSON.stringify({
          doc_type: "PDF",
          print_item_list: false,
          packages: packageIds.map((package_id) => ({ package_id })),
        }),
      });
      return decodeDarazAwb(data);
    } catch (err) {
      console.warn("Daraz AWB PDF unavailable:", err?.message || err);
    }
  }
  return fetchDarazPrintableDocument(client, "shippingLabel", orderItemIds);
}

async function getDarazOrderDocument(req, res) {
  try {
    const { order, integration, remoteId } = await loadDarazOrderContext(req);
    const requested = String(req.query?.doc_type || req.body?.doc_type || "invoice")
      .trim()
      .toLowerCase();
    const docKey =
      requested === "printinvoice" || requested === "invoice"
        ? "invoice"
        : requested === "printpicklist" || requested === "picklist"
          ? "picklist"
          : requested === "printmanifest" || requested === "manifest" || requested === "carriermanifest"
            ? "carrierManifest"
            : requested === "printall" || requested === "all"
              ? "all"
              : requested === "shippinglabel"
                ? "shippingLabel"
                : "";
    if (!docKey) {
      return res.status(400).json({
        success: false,
        message: "doc_type must be invoice, picklist, manifest, shippingLabel, or all.",
      });
    }

    const documents = await withDarazClient(integration, async (client) => {
      const items = await fetchDarazOrderItems(client, remoteId);
      const orderItemIds = items
        .map((item) => item?.order_item_id)
        .filter((id) => id != null && String(id).trim() !== "");
      if (!orderItemIds.length && docKey !== "picklist") {
        throw new Error("Daraz order items are missing, so the document cannot be printed.");
      }

      const pickList = async () => {
        try {
          if (orderItemIds.length) {
            return await fetchDarazPrintableDocument(client, "picklist", orderItemIds);
          }
        } catch (err) {
          console.warn("Daraz picklist document unavailable:", err?.message || err);
        }
        const posItems = await OrderItem.find({ order_id: order._id }).lean();
        return {
          document_type: "picklist",
          mime_type: "text/html",
          html: buildDarazPickListHtml(order, posItems.length ? posItems : items),
        };
      };

      if (docKey === "picklist") return [await pickList()];
      if (docKey === "shippingLabel") {
        return [await fetchDarazAwbDocument(client, items, orderItemIds)];
      }
      if (docKey === "invoice" || docKey === "carrierManifest") {
        return [await fetchDarazPrintableDocument(client, docKey, orderItemIds)];
      }

      const printed = [];
      printed.push(await fetchDarazPrintableDocument(client, "invoice", orderItemIds));
      printed.push(await fetchDarazAwbDocument(client, items, orderItemIds));
      printed.push(await fetchDarazPrintableDocument(client, "carrierManifest", orderItemIds));
      printed.push(await pickList());
      return printed;
    });

    return res.status(200).json({
      success: true,
      data: {
        order_id: remoteId,
        documents,
      },
    });
  } catch (error) {
    console.error("Daraz document failed:", error?.message || error);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.message || "Failed to load the Daraz document.",
    });
  }
}

async function getDarazSellerNote(req, res) {
  try {
    const { order, integration, remoteId } = await loadDarazOrderContext(req);
    const remote = await withDarazClient(integration, (client) =>
      client.call("/order/get", { order_id: String(remoteId) }),
    );
    const sellerNote = darazSellerNote(remote || {});
    if (sellerNote && !String(order.note || "").trim()) {
      await Order.updateOne({ _id: order._id }, { $set: { note: sellerNote } });
    }
    return res.status(200).json({
      success: true,
      data: {
        note: sellerNote || String(order.note || "").trim(),
        remarks: String(remote?.remarks || "").trim(),
        buyer_note: String(remote?.buyer_note || "").trim(),
      },
    });
  } catch (error) {
    console.error("Daraz seller note failed:", error?.message || error);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.message || "Failed to load the Daraz seller note.",
    });
  }
}

async function setDarazInvoiceNumber(req, res) {
  try {
    const { order, integration, remoteId } = await loadDarazOrderContext(req);
    const invoiceNumber = String(
      req.body?.invoice_number || req.query?.invoice_number || "",
    ).trim();
    if (!invoiceNumber) {
      return res.status(400).json({
        success: false,
        message: "invoice_number is required.",
      });
    }

    await withDarazClient(integration, async (client) => {
      const items = await fetchDarazOrderItems(client, remoteId);
      const orderItemIds = items
        .map((item) => item?.order_item_id)
        .filter((id) => id != null && String(id).trim() !== "");
      if (!orderItemIds.length) {
        throw new Error("Daraz order items are missing, so the invoice number cannot be set.");
      }
      for (const orderItemId of orderItemIds) {
        await client.call("/order/invoice_number/set", {
          order_item_id: String(orderItemId),
          invoice_number: invoiceNumber,
        });
      }
    });

    await Order.updateOne(
      { _id: order._id },
      { $set: { invoice_number: invoiceNumber } },
    );
    return res.status(200).json({
      success: true,
      data: { invoice_number: invoiceNumber },
    });
  } catch (error) {
    console.error("Daraz invoice number failed:", error?.message || error);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.message || "Failed to set the Daraz invoice number.",
    });
  }
}

module.exports = {
  buildDarazClient,
  fetch_category,
  fetch_brand,
  fetch_product,
  fetch_order,
  fetch_latest_order,
  pull_order,
  push_order,
  push_order_tracking,
  sync_product,
  sync_category,
  sync_brand,
  importDarazProductToPos,
  flattenDarazCategoryTree,
  fetchDarazCategoryAttributes,
  findDarazLeafForName,
  isDarazCategoryId,
  isDarazHostedImage,
  pickDarazEnumValue,
  sanitizeDarazSellerSku,
  buildDarazProductCreatePayload,
  buildDarazProductCreateXml,
  buildDarazAttributeXml,
  parsePosVariationParts,
  migrateDarazImages,
  collectDarazImageUrls,
  downloadPublicDarazImage,
  darazChartCandidates,
  createDarazListing,
  buildDarazProductUpdateXml,
  buildDarazPlaceholderImageBuffer,
  extractDarazOrders,
  listDarazOrders,
  darazOrdersPageOffset,
  DARAZ_ORDERS_API_PAGE_SIZE,
  DARAZ_ORDERS_CREATED_AFTER_ALL,
  extractDarazItemLogistics,
  parseDarazLogisticTrace,
  buildDarazLogistics,
  readableDarazItemStatus,
  resolveDarazExactStatus,
  resolveDarazTerminalPosStatus,
  applyDarazTerminalPosStatus,
  darazInvoiceNumber,
  darazSellerNote,
  darazOrderLineReferenceId,
  resolveMissingDarazOrderLineProduct,
  refreshDarazPosOrderTracking,
  isDarazPosOrder,
  decodeDarazDocument,
  decodeDarazAwb,
  darazPackageIds,
  buildDarazPickListHtml,
  getDarazOrderDocument,
  getDarazSellerNote,
  setDarazInvoiceNumber,
};
