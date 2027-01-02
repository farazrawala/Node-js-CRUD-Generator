const express = require("express");
const router = express.Router();
const { getHealthPayload } = require("../utils/buildInfo");
const { getBasePath } = require("../utils/basePath");
const { coalesceObjectId } = require("../utils/modelHelper");
const {
  lookupShopifyVariant,
  storefrontBaseFromUrl,
} = require("../utils/shopifyVariantLookup");
const { resolvePosProductForRemoteLine } = require("../utils/processHelpers");
const Integration = require("../models/integration");

/** Public deploy / runtime check (same payload as GET /health). */
router.get("/health", (req, res) => {
  res.status(200).json(getHealthPayload(getBasePath() || null));
});

/** Public version stamp — compare gitCommitShort with local `git rev-parse --short HEAD`. */
router.get("/version", (req, res) => {
  const payload = getHealthPayload(getBasePath() || null);
  res.status(200).json({
    success: true,
    ...payload,
    data: payload.version,
  });
});

/** Shopify product and variant ids for the company on the Authorization token. */
async function shopifyVariantLookupHandler(req, res) {
  const name = String(req.query.name || req.body?.name || "").trim();
  const sku = String(req.query.sku || req.body?.sku || "").trim();
  if (!name) {
    return res.status(400).json({
      found: false,
      error: "Pass name, for example Women Chocolate Brown Long Fleece Winter Coat - xl",
    });
  }
  const companyId = coalesceObjectId(req.user?.company_id);
  if (!companyId) {
    return res.status(401).json({
      found: false,
      error: "This token is not linked to a company",
    });
  }
  try {
    const integration = await Integration.findOne({
      company_id: companyId,
      store_type: "shopify",
      status: "active",
      $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    })
      .sort({ updatedAt: -1 })
      .lean();
    if (!integration) {
      return res.status(404).json({
        found: false,
        error: "This company has no active Shopify store",
      });
    }
    const store = storefrontBaseFromUrl(integration.url);
    if (!store) {
      return res.status(400).json({
        found: false,
        error: "Shopify store URL is missing on the company integration",
      });
    }
    const result = await lookupShopifyVariant({ name, sku, store });
    let posProductId = "";
    if (result.found) {
      const posProduct = await resolvePosProductForRemoteLine({
        integrationId: integration._id,
        companyId,
        remoteProductId: result.product_id,
        remoteVariantId: result.variant_id,
        sku: result.sku,
        name: result.title || "",
        store: "shopify",
      });
      if (posProduct?._id) posProductId = String(posProduct._id);
    }
    return res.status(result.found ? 200 : 404).json({
      ...result,
      pos_product_id: posProductId,
      store,
    });
  } catch (error) {
    return res.status(500).json({ found: false, error: error?.message || "Lookup failed" });
  }
}
router.get("/shopify/lookup", shopifyVariantLookupHandler);
router.post("/shopify/lookup", shopifyVariantLookupHandler);

// Dynamic route generator
const { registerAllModelRoutes } = require("../utils/dynamicRouteGenerator");
const {
  paymentReceiptCreate,
  paymentReceiptUpdate,
} = require("../controllers/payment_receipt");
const {
  checkProductAlert,
  getLowStockAlerts,
} = require("../controllers/alerts");
const {
  // handleUserSignup,

  // handleUserUpdate,
  // getAllUser,
  // userById,

  // findUserByEmail,

  handleUserLogin,
  handleAdminLogin,
  handleUserSignupCompany,
  countTotalCustomers,
  countTotalUsers,
  makeDefaultVendor,
  getDefaultVendor,
} = require("../controllers/user");

const { assetsSave, assetsUpdate } = require("../controllers/assets");
const {
  productCreate,
  productImportFromFile,
  productImportFormSchema,
  shopifyProductImportFromFile,
  shopifyProductImportFormSchema,
  productBarcodeUpdateFromFile,
  productBarcodeUpdateFormSchema,
  productGenerateUniqueBarcode,
  findProductsWithDuplicateBarcodes,
  getRecentLineItemProductIds,
  productUpdate,
  productById,
  getAllProducts,
  getAllActiveProducts,
  getDeletedProducts,
  // updateWarehouseQuantity,
  // getProductWarehouseInventory,
  // checkWarehouseStock,
  getProductsByWarehouse,
  productCreateVariation,
  productUpdateVariation,
  productMoveVariant,
  getProductVariationById,
  getAllActiveProductsPOS,
  productDelete,
  productRestore,
  productCostUpdate,
  // cost_of_goods_available,
  updateWarehouseDefault,
} = require("../controllers/product");
const {
  cost_of_goods_available,
  inventoryMovementsCreate,
  findStockByProductId,
  stockTransfer,
  stockTransferWarehouse,
  updateWholeSalePrice,
} = require("../controllers/inventory_movements");

const {
  expenseCreate,
  expenseUpdate,
  expenseDelete,
  findExpenseSummary,
  findExpenseByAccount,
} = require("../controllers/expense");

const {
  order_save,
  order_update,
  order_update_status,
  order_update_tags,
  order_add_payment_proof,
  order_update_payment_method,
  order_update_preferred_courier,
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
  order_delete,
  order_restore,
  order_merge,
  getOrderByorderItem,
  getSuspectedDuplicateOrders,
  getOnlineOrders,
  getDeletedOrders,
  getOrderByOrderNo,
  getPublicStaleTrackingOrders,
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
  invoiceUpdate,
} = require("../controllers/order");
const {
  validateOrderAddressMiddleware,
} = require("../middlewares/validateOrderAddress");
const {
  getReceivablesSummary,
  getReceivablesAging,
} = require("../controllers/ledger");
const {
  costOfGoodsSoldByOrderItem,
  profitByOrderItem,
  getOrderItemsByOriginCompany,
  hideOrderItemByVendor,
  markOrderItemDeliveredByVendor,
  bulkMarkOrderItemsDeliveredByVendor,
} = require("../controllers/order_item");
const {
  checkIntegrationActive,
  syncStoreCategory,
  // syncStoreBrand,
  syncProductRelations,
  listStoreProductVariations,
  syncStoreProduct,
  queueStoreProductFetch,
  generateShopifyIntegrationToken,
  generateShopifyIntegrationTokensCron,
  generateDarazIntegrationToken,
  refreshDarazIntegrationToken,
  refreshDarazIntegrationTokensCron,
  getDarazAuthorizeUrl,
  getDarazCategories,
  getDarazCategoryAttributes,
  darazOAuthCallback,
} = require("../controllers/integration");
const {
  getDarazOrderDocument,
  getDarazSellerNote,
  setDarazInvoiceNumber,
} = require("../controllers/darazProcess");
const { unlinkSyncProduct } = require("../controllers/sync_product");

const {
  execute_process,
  processBulkCreate,
  processQueueCreate,
  processEnqueueAll,
  processFetchProductQueue,
  processQueueFormSchema,
  processRestart,
  processRestartAll,
  runQueueWorker,
  getQueueWorkerStatus,
} = require("../controllers/process");
const { logControllerError } = require("../utils/logControllerError");
const {
  stockRecountStart,
  stockRecountCount,
  stockRecountPost,
} = require("../controllers/stock_recount");

const {
  apiCreateStockTransfer,
  apiGetStockTransfers,
} = require("../controllers/stockTransfer");
const {
  createStockMovement,
  updateStockMovement,
  deleteStockMovement,
  getStockMovementById,
  getAllStockMovements,
  getAllStockMovementsActive,
} = require("../controllers/stock_movement");

const {
  purchaseOrderCreate,
  purchaseOrderImportFromFile,
  purchaseOrderImportFormSchema,
  purchase_order_update,
  purchase_order_delete,
  getPurchaseOrderByPurchaseItem,
  getPurchaseOrderByOrderNo,
  getPublicPurchaseOrder,
  findPurchaseOrderPurchases,
  findPurchaseOrderPurchasesSummary,
} = require("../controllers/purchase_order");
const {
  purchaseReturnCreate,
  purchase_return_update,
  purchase_return_delete,
  getPurchaseReturnByReturnItem,
  getPurchaseReturnByReturnNo,
  findPurchaseReturnPurchases,
} = require("../controllers/purchase_return");
const {
  salesReturnCreate,
  sales_return_update,
  sales_return_delete,
  getSalesReturnByReturnItem,
  getSalesReturnByReturnNo,
  findProfitBySalesReturnItem,
  findSalesReturnSales,
} = require("../controllers/sales_return");

/** POS sales-returns edit uses /sales_order_return/*; backend model is sales_return. */
function salesOrderReturnPath(req) {
  return String(req.originalUrl || req.url || req.path || "").split("?")[0];
}

function dispatchSalesOrderReturnAlias(req, res, next) {
  const pathOnly = salesOrderReturnPath(req);
  const method = String(req.method || "").toUpperCase();

  const updateMatch = pathOnly.match(
    /\/sales_order_return\/sales_order_return_update\/([^/]+)\/?$/,
  );
  if (updateMatch && (method === "PATCH" || method === "PUT" || method === "POST")) {
    req.params = { ...req.params, id: updateMatch[1] };
    return sales_return_update(req, res);
  }

  const deleteMatch = pathOnly.match(
    /\/sales_order_return\/sales_order_return_delete\/([^/]+)\/?$/,
  );
  if (deleteMatch && method === "DELETE") {
    req.params = { ...req.params, id: deleteMatch[1] };
    return sales_return_delete(req, res);
  }

  if (
    method === "POST" &&
    /\/sales_order_return\/sales_order_return_create\/?$/.test(pathOnly)
  ) {
    return salesReturnCreate(req, res);
  }

  return next();
}

router.use(dispatchSalesOrderReturnAlias);

const {
  companyCreate,
  checkCompanySlugAvailable,
  getMyBranches,
  getAllForListing,
  removeCache,
  listAllCache,
  listAllQueues,
  getQueueStatus,
  enqueueQueueJob,
  clearCompanyQueue,
  addCompanyDraftOrder,
  updateCompanyDraftOrder,
  removeCompanyDraftOrder,
  updateCriticalTagConditions,
  updateConfirmedByCallConditions,
  updateProcessingTagConditions,
  updateIncompleteTagConditions,
  updateMergeHoldTagConditions,
} = require("../controllers/company");
const {
  transactionBulkCreate,
  getTransactionsListWithDebitCreditSummary,
  getDeletedTransactions,
  getMyLedgerTransactions,
  getPublicUserLedger,
} = require("../controllers/transaction");
const {
  accountCreate,
  accountUpdate,
  fetchAccountsByType,
  getBalanceSheet,
  getBalanceSheetDifference,
  getProfitVsGlGapBreakdown,
  getCompanyDefaultDiscountSums,
  getShopifyPaymentAccountsStatus,
  ensureShopifyPaymentAccounts,
} = require("../controllers/account");
const {
  getIncomeStatement,
  getIncomeStatementDetail,
  getExpenseVsRevenue,
} = require("../controllers/reports");

const {
  amountTransferCreate,
  amountTransferUpdate,
} = require("../controllers/amount_transfer");
const {
  adjustmentCreate,
  adjustmentUpdate,
} = require("../controllers/adjustment");
const {
  whatsappMessageCreate,
  fetchRandomWhatsappMessage,
  markWhatsappMessageSent,
  markWhatsappMessageNotAvailable,
} = require("../controllers/whatsapp_message");
const {
  listOnHoldSmsMessages,
  fetchRandomSmsMessage,
  markSmsMessageSent,
  bulkCreateSmsMessages,
  bulkDeleteSmsMessages,
} = require("../controllers/sms_message");
const {
  shopifyOrdersWebhook,
  shopifyOrderUpdateTrigger,
  shopifyCheckoutsWebhook,
} = require("../controllers/shopifyWebhook");

// custom_app abandoned-checkout webhooks (HMAC verified in controller).
router.post("/shopify/webhook/checkouts", shopifyCheckoutsWebhook);
router.post("/shopify/webhook/checkouts/:integrationId", shopifyCheckoutsWebhook);

// Order-update trigger: fetch the live Shopify order, then update POS.
// Register before :integrationId so "update" is not treated as an id.
router.post("/shopify/webhook/orders/update", shopifyOrderUpdateTrigger);
router.post(
  "/shopify/webhook/orders/update/:integrationId",
  shopifyOrderUpdateTrigger,
);
router.post("/shopify/webhooks/orders/update", shopifyOrderUpdateTrigger);
router.post(
  "/shopify/webhooks/orders/update/:integrationId",
  shopifyOrderUpdateTrigger,
);

// Shopify order create and update. Emails GET query and POST body on every hit.
router.get("/shopify/webhook/orders", shopifyOrdersWebhook);
router.get("/shopify/webhook/orders/:integrationId", shopifyOrdersWebhook);
router.get("/shopify/webhooks/orders", shopifyOrdersWebhook);
router.get("/shopify/webhooks/orders/:integrationId", shopifyOrdersWebhook);
router.post("/shopify/webhook/orders", shopifyOrdersWebhook);
router.post("/shopify/webhook/orders/:integrationId", shopifyOrdersWebhook);
router.post("/shopify/webhooks/orders", shopifyOrdersWebhook);
router.post("/shopify/webhooks/orders/:integrationId", shopifyOrdersWebhook);
const {
  chatCreate,
  fetchLastChats,
  fetchChatConversations,
  fetchRandomChat,
  markChatSent,
  markChatNotAvailable,
  canSendUnknownWhatsapp,
  resetUnknownWhatsappUsage,
  resetUnknownWhatsappUsageOnly,
} = require("../controllers/chat");

const supportTicketCtrl = require("../controllers/support_ticket");
const taskCtrl = require("../controllers/task_management");
const waAutomationCtrl = require("../controllers/wa_automation");
const { whitelistMyIp, csfQuickAllow } = require("../controllers/security");

// Note: Blog routes are now handled dynamically by registerAllModelRoutes
// Uncomment these if you need custom routes
// const {
//   blogCreate,
//   blogUpdate,
//   blogById,
//   getAllblog,
//   getallblogactive,
//   blogdelete,
// } = require("../controllers/blog");

const {
  warehouseCreate,
  warehouseUpdate,
  warehouseById,
  getAllwarehouse,
  getallwarehouseactive,
  warehousedelete,
} = require("../controllers/warehouse");

const {
  restaurantFloorCreate,
  restaurantFloorUpdate,
  restaurantTableStatusUpdate,
} = require("../controllers/restaurant_floors");

const {
  sendConnectionRequest,
  listSentConnections,
  listReceivedConnections,
  listAllConnections,
  listConnectedCompanies,
  getConnectionById,
  approveConnection,
  rejectConnection,
  cancelConnection,
  disconnectConnection,
  updateConnectionSettings,
  listConnectionLogs,
  getPartnerCompany,
  getPartnerProducts,
  getBigCommerceProductsActivePos,
  getPartnerCategories,
  getPartnerBrands,
  duplicatePartnerProduct,
  getFetchedProductIds,
  getFetchedProducts,
  resetFetchedProductFromOrigin,
  softDeleteFetchedProduct,
  createVendorOrder,
  listVendorOrders,
  getVendorOrderById,
} = require("../controllers/big_commerce");

const {
  getShopStore,
  getShopCategories,
  getShopBrands,
  getShopProducts,
  validateShopCart,
  createShopOrder,
  getShopOrder,
} = require("../controllers/shop");

// Note: Company routes are now handled dynamically
// const {
//   companyCreate,
//   companyUpdate,
//   companyById,
//   getAllcompany,
//   getallcompanyactive,
//   companydelete,
// } = require("../controllers/company");

// Note: Complain routes are now handled dynamically
// const {
//   complainCreate,
//   complainUpdate,
//   complainById,
//   getAllcomplain,
// } = require("../controllers/complain");

// Note: Order and Order Item routes are now handled dynamically
// const {
//   orderCreate,
//   orderUpdate,
//   orderById,
//   getAllorder,
// } = require("../controllers/order");

// const {
//   order_itemCreate,
//   order_itemUpdate,
//   order_itemById,
//   getAllorder_item,
// } = require("../controllers/order_item");

// User routes - Custom auth and management
router.post("/user/user_company", handleUserSignupCompany);
// router.post("/user/create", handleUserSignup);
// router.patch("/user/update/:id", handleUserUpdate);
router.post("/user/login", handleUserLogin);
router.get("/user/total-customers", countTotalCustomers);
router.get("/user/total-users", countTotalUsers);
router.get("/user/default-vendor", getDefaultVendor);
router.patch("/user/:id/make-default-vendor", makeDefaultVendor);
router.patch("/users/:id/make-default-vendor", makeDefaultVendor);
// router.get("/user/get-all", getAllUser);
// router.get("/user/get/:id", userById);
// router.post("/user/get-one", findUserByEmail);

router.get("/alerts/check-product-alert/:product_id/:qty", checkProductAlert);
router.get("/alerts/low-stock", getLowStockAlerts);
router.get("/alerts/get-low-stock", getLowStockAlerts);

router.get("/purchase_order/import-form", purchaseOrderImportFormSchema);
router.post("/purchase_order/import", purchaseOrderImportFromFile);
router.post("/purchase_order/purchase_order_create", purchaseOrderCreate);
router.patch(
  "/purchase_order/purchase_order_update/:id",
  purchase_order_update,
);
router.delete(
  "/purchase_order/purchase_order_delete/:id",
  purchase_order_delete,
);
router.get(
  "/purchase_order/get-purchase-order-by-purchase-item",
  getPurchaseOrderByPurchaseItem,
);
router.get(
  "/purchase_order/get-purchase-order-by-purchase-item/:id",
  getPurchaseOrderByPurchaseItem,
);
router.get(
  "/purchase_order/get-purchase-order-by-order-no/:id",
  getPurchaseOrderByOrderNo,
);
router.get(
  "/purchase_order/public-get-purchase-order/:id",
  getPublicPurchaseOrder,
);

router.post("/purchase_return/purchase_return_create", purchaseReturnCreate);
router.patch(
  "/purchase_return/purchase_return_update/:id",
  purchase_return_update,
);
router.delete(
  "/purchase_return/purchase_return_delete/:id",
  purchase_return_delete,
);
router.get(
  "/purchase_return/get-purchase-return-by-return-item",
  getPurchaseReturnByReturnItem,
);
router.get(
  "/purchase_return/get-purchase-return-by-return-item/:id",
  getPurchaseReturnByReturnItem,
);
router.get(
  "/purchase_return/get-purchase-return-by-return-no/:id",
  getPurchaseReturnByReturnNo,
);

router.post("/sales_return/sales_return_create", salesReturnCreate);
router.get(
  "/sales_return/profit-by-sales-return-item",
  findProfitBySalesReturnItem,
);
router.patch("/sales_return/sales_return_update/:id", sales_return_update);
router.delete("/sales_return/sales_return_delete/:id", sales_return_delete);
router.get(
  "/sales_return/get-sales-return-by-return-item",
  getSalesReturnByReturnItem,
);
router.get(
  "/sales_return/get-sales-return-by-return-item/:id",
  getSalesReturnByReturnItem,
);
router.get(
  "/sales_return/get-sales-return-by-return-no/:id",
  getSalesReturnByReturnNo,
);

// POS frontend (sales-returns edit) calls sales_order_return/* instead of sales_return/*.
router.post("/sales_order_return/sales_order_return_create", salesReturnCreate);
router.patch(
  "/sales_order_return/sales_order_return_update/:id",
  sales_return_update,
);
router.put(
  "/sales_order_return/sales_order_return_update/:id",
  sales_return_update,
);
router.post(
  "/sales_order_return/sales_order_return_update/:id",
  sales_return_update,
);
router.patch("/sales_order_return/update/:id", sales_return_update);
router.put("/sales_order_return/update/:id", sales_return_update);
router.post("/sales_order_return/update/:id", sales_return_update);
router.delete(
  "/sales_order_return/sales_order_return_delete/:id",
  sales_return_delete,
);
router.get(
  "/sales_order_return/get-sales-return-by-return-item",
  getSalesReturnByReturnItem,
);
router.get(
  "/sales_order_return/get-sales-return-by-return-item/:id",
  getSalesReturnByReturnItem,
);
router.get(
  "/sales_order_return/get-sales-return-by-return-no/:id",
  getSalesReturnByReturnNo,
);

// Expense routes
router.post("/expense/save", expenseCreate);
router.patch("/expense/update/:id", expenseUpdate);
router.delete("/expense/delete/:id", expenseDelete);
router.delete("/expenses/delete/:id", expenseDelete);
router.get("/expense/summary", findExpenseSummary);
router.get("/expense/by-account", findExpenseByAccount);

// Amount transfer routes
// Inventory movements routes
router.get(
  "inventory_movements/update_wholesale_price/:type/:order_item_id/:product_id",
  updateWholeSalePrice,
);
router.post("/inventory_movements/save", inventoryMovementsCreate);
router.post("/inventory_movements/stock-transfer", stockTransfer);
router.post(
  "/inventory_movements/stock-transfer-warehouse",
  stockTransferWarehouse,
);

// Product routes - Custom CRUD + warehouse inventory management
router.get("/product/import-form", productImportFormSchema);
router.post("/product/import", productImportFromFile);
router.get("/product/shopify-import-form", shopifyProductImportFormSchema);
router.post("/product/shopify-product-import", shopifyProductImportFromFile);

router.get("/product/update-barcode-form", productBarcodeUpdateFormSchema);
router.post("/product/update-barcode", productBarcodeUpdateFromFile);
router.get("/product/duplicate-barcodes", findProductsWithDuplicateBarcodes);
router.get("/product/recent-product-ids", getRecentLineItemProductIds);
router.post("/product/generate-barcode/:id", productGenerateUniqueBarcode);
router.patch("/product/generate-barcode/:id", productGenerateUniqueBarcode);

router.post("/product/create", productCreate);
router.patch("/product/update/:id", productUpdate);
router.patch("/product/update-cost/:id", productCostUpdate);
router.get("/product/get/:id", productById);
router.get("/product/get-all", getAllProducts);
router.get("/product/get-all-active", getAllActiveProducts);
router.get("/product/get-deleted", getDeletedProducts);
router.get("/products/get-deleted", getDeletedProducts);
router.get(
  "/inventory_movements/cost-of-goods-available",
  cost_of_goods_available,
);
router.get(
  "/inventory_movements/stock-by-product/:product_id",
  findStockByProductId,
);
router.get("/inventory_movements/stock-by-product", findStockByProductId);
// router.get("/product/:id/cost-of-goods-available", cost_of_goods_available);

router.delete("/product/delete/:id", productDelete);
router.post("/product/restore/:id", productRestore);

// Integration routes
router.get("/integration/check-active/:id", checkIntegrationActive);
router.post("/integration/generate-token/:id", generateShopifyIntegrationToken);
router.get("/integration/generate-token/:id", generateShopifyIntegrationToken);
router.post("/integration/generate-token", generateShopifyIntegrationToken);
router.get("/integration/generate-token", generateShopifyIntegrationToken);
router.post(
  "/integration/generate-tokens-cron",
  generateShopifyIntegrationTokensCron,
);
router.get(
  "/integration/generate-tokens-cron",
  generateShopifyIntegrationTokensCron,
);
router.get("/integration/daraz/categories", getDarazCategories);
router.get("/integration/daraz/categories/:id", getDarazCategories);
router.get("/integration/daraz/category-attributes", getDarazCategoryAttributes);
router.get("/integration/daraz/authorize-url/:id", getDarazAuthorizeUrl);
router.get("/integration/daraz/authorize-url", getDarazAuthorizeUrl);
router.get("/integration/daraz/callback", darazOAuthCallback);
router.post("/integration/daraz/callback", darazOAuthCallback);
router.post(
  "/integration/daraz/generate-token/:id",
  generateDarazIntegrationToken,
);
router.get(
  "/integration/daraz/generate-token/:id",
  generateDarazIntegrationToken,
);
router.post("/integration/daraz/generate-token", generateDarazIntegrationToken);
router.get("/integration/daraz/generate-token", generateDarazIntegrationToken);
router.post(
  "/integration/daraz/refresh-token/:id",
  refreshDarazIntegrationToken,
);
router.get(
  "/integration/daraz/refresh-token/:id",
  refreshDarazIntegrationToken,
);
router.post("/integration/daraz/refresh-token", refreshDarazIntegrationToken);
router.get("/integration/daraz/refresh-token", refreshDarazIntegrationToken);
router.post(
  "/integration/daraz/refresh-tokens-cron",
  refreshDarazIntegrationTokensCron,
);
router.get(
  "/integration/daraz/refresh-tokens-cron",
  refreshDarazIntegrationTokensCron,
);
router.get("/integration/sync-store-category/:id", syncStoreCategory);
// router.get("/integration/sync-store-brand/:id", syncStoreBrand);
router.get("/integration/sync-store-product/:id", syncStoreProduct);
router.post("/integration/sync-store-product/:id", syncStoreProduct);
router.get("/integration/sync-store-product/:id/queue", queueStoreProductFetch);
router.post(
  "/integration/sync-store-product/:id/queue",
  queueStoreProductFetch,
);
router.get("/integration/find-product-relations/:id", syncProductRelations);
router.get(
  "/integration/store-product-variations/:id/:remoteProductId",
  listStoreProductVariations,
);
router.post("/sync_product/unlink", unlinkSyncProduct);
router.post("/sync_products/unlink", unlinkSyncProduct);
router.delete("/sync_product/unlink/:id", unlinkSyncProduct);
router.delete("/sync_products/unlink/:id", unlinkSyncProduct);
router.delete("/sync_product/unlink", unlinkSyncProduct);
router.delete("/sync_products/unlink", unlinkSyncProduct);
router.delete("/sync_product/delete/:id", unlinkSyncProduct);
router.delete("/sync_products/delete/:id", unlinkSyncProduct);

// WhatsApp message worker routes
router.get("/whatsapp_message/fetch-random", fetchRandomWhatsappMessage);
router.get("/whatsapp_messages/fetch-random", fetchRandomWhatsappMessage);
router.get("/whatsapp_message/mark-sent/:id", markWhatsappMessageSent);
router.get("/whatsapp_messages/mark-sent/:id", markWhatsappMessageSent);

// SMS message worker routes (on_hold → processing → sent)
router.get("/sms_message/on-hold", listOnHoldSmsMessages);
router.get("/sms_messages/on-hold", listOnHoldSmsMessages);
router.get("/sms_message/list-on-hold", listOnHoldSmsMessages);
router.get("/sms_messages/list-on-hold", listOnHoldSmsMessages);
router.get("/sms_message/fetch-random", fetchRandomSmsMessage);
router.get("/sms_messages/fetch-random", fetchRandomSmsMessage);
router.get("/sms_message/mark-sent/:id", markSmsMessageSent);
router.post("/sms_message/mark-sent/:id", markSmsMessageSent);
router.patch("/sms_message/mark-sent/:id", markSmsMessageSent);
router.get("/sms_messages/mark-sent/:id", markSmsMessageSent);
router.post("/sms_messages/mark-sent/:id", markSmsMessageSent);
router.patch("/sms_messages/mark-sent/:id", markSmsMessageSent);
router.post("/sms_message/bulk-create", bulkCreateSmsMessages);
router.post("/sms_messages/bulk-create", bulkCreateSmsMessages);
router.post("/sms_message/bulk-delete", bulkDeleteSmsMessages);
router.post("/sms_messages/bulk-delete", bulkDeleteSmsMessages);

// Chat insert via POS auth token in URL (no Authorization header required)
router.post("/chat/create/:pos_auth_token", chatCreate);
router.post("/chats/create/:pos_auth_token", chatCreate);
router.post("/chat/create/:pos_auth_token/swap", chatCreate);
router.post("/chats/create/:pos_auth_token/swap", chatCreate);

// Chat worker routes (public, scoped by company_id — same pattern as whatsapp_message)
router.get("/chat/last", fetchLastChats);
router.get("/chats/last", fetchLastChats);
router.get("/chat/last/:limit", fetchLastChats);
router.get("/chats/last/:limit", fetchLastChats);
// Bearer auth: company_id comes from the token
router.get("/chat/list", fetchLastChats);
router.get("/chats/list", fetchLastChats);
// WhatsApp Chat page: one row per customer number, latest first
router.get("/chat/conversations", fetchChatConversations);
router.get("/chats/conversations", fetchChatConversations);
router.get("/chat/fetch-random", fetchRandomChat);
router.get("/chats/fetch-random", fetchRandomChat);
router.get("/chat/can-send-unknown", canSendUnknownWhatsapp);
router.post("/chat/can-send-unknown", canSendUnknownWhatsapp);
router.get("/chats/can-send-unknown", canSendUnknownWhatsapp);
router.post("/chats/can-send-unknown", canSendUnknownWhatsapp);
router.get("/chat/reset-unknown-usage", resetUnknownWhatsappUsage);
router.post("/chat/reset-unknown-usage", resetUnknownWhatsappUsage);
router.get("/chats/reset-unknown-usage", resetUnknownWhatsappUsage);
router.post("/chats/reset-unknown-usage", resetUnknownWhatsappUsage);
router.get("/chat/reset-unknown-usage-only", resetUnknownWhatsappUsageOnly);
router.post("/chat/reset-unknown-usage-only", resetUnknownWhatsappUsageOnly);
router.get("/chats/reset-unknown-usage-only", resetUnknownWhatsappUsageOnly);
router.post("/chats/reset-unknown-usage-only", resetUnknownWhatsappUsageOnly);
router.get("/chat/mark-sent/:id", markChatSent);
router.post("/chat/mark-sent/:id", markChatSent);
router.get("/chats/mark-sent/:id", markChatSent);
router.post("/chats/mark-sent/:id", markChatSent);
router.get("/chat/mark-not-available/:id", markChatNotAvailable);
router.post("/chat/mark-not-available/:id", markChatNotAvailable);
router.get("/chats/mark-not-available/:id", markChatNotAvailable);
router.post("/chats/mark-not-available/:id", markChatNotAvailable);

// WhatsApp Rules (extension Rules tab) — company from the Bearer token.
// Under /chat so the extension's /api/chat allowlist covers it.
const whatsappRulesCtrl = require("../controllers/whatsapp_rules");
router.get("/chat/rules/sources", whatsappRulesCtrl.sources);
router.get("/chat/rules/tags", whatsappRulesCtrl.tags);
router.post("/chat/rules/preview", whatsappRulesCtrl.preview);
router.post("/chat/rules/recipients", whatsappRulesCtrl.recipients);
router.get("/chat/rules/saved", whatsappRulesCtrl.listSaved);
router.post("/chat/rules/saved", whatsappRulesCtrl.createSaved);
router.patch("/chat/rules/saved/:id", whatsappRulesCtrl.updateSaved);
router.delete("/chat/rules/saved/:id", whatsappRulesCtrl.deleteSaved);
router.post("/chat/rules/saved/:id/run", whatsappRulesCtrl.runSaved);
router.post("/chat/rules/:id/call-result", whatsappRulesCtrl.callResult);

// Email Marketing (SMTP connections, templates, campaigns) — company from the Bearer token.
const emailMarketingCtrl = require("../controllers/email_marketing");
const emailCampaignsCtrl = require("../controllers/email_marketing_campaigns");
router.get("/email-marketing/smtp", emailMarketingCtrl.listSmtp);
router.post("/email-marketing/smtp", emailMarketingCtrl.createSmtp);
router.get("/email-marketing/smtp/:id", emailMarketingCtrl.getSmtp);
router.patch("/email-marketing/smtp/:id", emailMarketingCtrl.updateSmtp);
router.delete("/email-marketing/smtp/:id", emailMarketingCtrl.deleteSmtp);
router.post("/email-marketing/smtp/:id/test", emailMarketingCtrl.testSmtp);
router.get("/email-marketing/templates", emailMarketingCtrl.listTemplates);
router.post("/email-marketing/templates", emailMarketingCtrl.createTemplate);
router.get("/email-marketing/templates/:id", emailMarketingCtrl.getTemplate);
router.patch("/email-marketing/templates/:id", emailMarketingCtrl.updateTemplate);
router.delete("/email-marketing/templates/:id", emailMarketingCtrl.deleteTemplate);
router.post("/email-marketing/templates/:id/preview", emailMarketingCtrl.previewTemplate);
router.post("/email-marketing/templates/:id/test", emailMarketingCtrl.testTemplate);
router.get("/email-marketing/sent-copy/:logId", emailMarketingCtrl.sentCopy);
router.get("/email-marketing/sources", emailMarketingCtrl.sources);
router.get("/email-marketing/tags", emailMarketingCtrl.tags);
router.post("/email-marketing/preview", emailMarketingCtrl.preview);
router.post("/email-marketing/recipients", emailMarketingCtrl.recipients);
router.get("/email-marketing/campaigns", emailCampaignsCtrl.list);
router.post("/email-marketing/campaigns", emailCampaignsCtrl.create);
router.get("/email-marketing/campaigns/:id", emailCampaignsCtrl.get);
router.patch("/email-marketing/campaigns/:id", emailCampaignsCtrl.update);
router.delete("/email-marketing/campaigns/:id", emailCampaignsCtrl.remove);
router.post("/email-marketing/campaigns/:id/preview", emailCampaignsCtrl.preview);
router.post("/email-marketing/campaigns/:id/send", emailCampaignsCtrl.send);
router.post("/email-marketing/campaigns/:id/pause", emailCampaignsCtrl.pause);
router.post("/email-marketing/campaigns/:id/cancel", emailCampaignsCtrl.cancel);
router.get("/email-marketing/campaigns/:id/logs", emailCampaignsCtrl.logs);
const emailTriggersCtrl = require("../controllers/email_marketing_triggers");
router.get("/email-marketing/triggers/events", emailTriggersCtrl.events);
router.get("/email-marketing/triggers", emailTriggersCtrl.list);
router.post("/email-marketing/triggers", emailTriggersCtrl.create);
router.get("/email-marketing/triggers/:id", emailTriggersCtrl.get);
router.patch("/email-marketing/triggers/:id", emailTriggersCtrl.update);
router.delete("/email-marketing/triggers/:id", emailTriggersCtrl.remove);
router.post("/email-marketing/triggers/:id/enable", emailTriggersCtrl.enable);
router.post("/email-marketing/triggers/:id/disable", emailTriggersCtrl.disable);
router.post("/email-marketing/triggers/:id/test", emailTriggersCtrl.test);
router.get("/email-marketing/triggers/:id/logs", emailTriggersCtrl.logs);

// Abandoned checkouts (Shopify). Separate from `order`; company from the token.
const abandonedCheckoutCtrl = require("../controllers/abandoned_checkout");
router.get("/abandoned-checkouts", abandonedCheckoutCtrl.list);
router.get("/abandoned-checkouts/sources", abandonedCheckoutCtrl.sources);
router.post("/abandoned-checkouts/sync", abandonedCheckoutCtrl.syncStores);
router.get("/abandoned-checkouts/public-sync", abandonedCheckoutCtrl.publicSync);
router.get("/abandoned-checkouts/:id", abandonedCheckoutCtrl.detail);
router.post("/abandoned-checkouts/:id/refresh", abandonedCheckoutCtrl.refresh);

const stampCtrl = require("../controllers/stamp");
router.get("/stamp/settings", stampCtrl.getSettings);
router.put("/stamp/settings", stampCtrl.saveSettings);
router.post("/stamp/orders/:orderId/issue", stampCtrl.issueForOrder);
router.get("/stamp/orders/:orderId", stampCtrl.orderStatus);
router.get("/stamp/cards", stampCtrl.listCards);
router.get("/stamp/cards/:id", stampCtrl.getCard);
router.post("/stamp/cards/:id/adjust", stampCtrl.adjustCard);
router.post("/stamp/cards/:id/claim", stampCtrl.claimReward);
router.get("/stamp/rewards", stampCtrl.listRewards);
router.get("/stamp/fraud", stampCtrl.listFraud);
router.post("/stamp/fraud/:id/resolve", stampCtrl.resolveFraud);
router.get("/stamp/reports", stampCtrl.reports);
router.get("/stamp/public/:token", stampCtrl.publicGet);
router.post("/stamp/public/:token/scan", stampCtrl.publicScan);
router.get("/stamp/public-issue/:orderRef", stampCtrl.publicIssue);
router.post("/stamp/public-issue/:orderRef", stampCtrl.publicIssue);
require("../utils/abandonedCheckoutSync").startExpiryScheduler();
// Starts due scheduled campaigns and resumes senders stopped by a restart.
require("../utils/emailMarketingSender").startScheduler();
require("../utils/emailTriggerEngine").startScheduler();

// WhatsApp Automation (flow builder, logs, settings) — company from the Bearer token
router.get("/wa-automation/flows", waAutomationCtrl.listFlows);
router.post("/wa-automation/flows", waAutomationCtrl.createFlow);
router.post("/wa-automation/generate-flow", waAutomationCtrl.generateFlow);
router.get("/wa-automation/flows/:id", waAutomationCtrl.getFlow);
router.patch("/wa-automation/flows/:id", waAutomationCtrl.updateFlowDetails);
router.delete("/wa-automation/flows/:id", waAutomationCtrl.deleteFlow);
router.put("/wa-automation/flows/:id/nodes", waAutomationCtrl.saveFlowNodes);
router.post("/wa-automation/flows/:id/status", waAutomationCtrl.setFlowStatus);
router.post("/wa-automation/flows/:id/duplicate", waAutomationCtrl.duplicateFlow);
router.get("/wa-automation/templates", waAutomationCtrl.listTemplates);
router.post("/wa-automation/templates", waAutomationCtrl.createTemplate);
router.patch("/wa-automation/templates/:id", waAutomationCtrl.updateTemplate);
router.delete("/wa-automation/templates/:id", waAutomationCtrl.deleteTemplate);
router.get("/wa-automation/settings", waAutomationCtrl.getSettings);
router.put("/wa-automation/settings", waAutomationCtrl.saveSettings);
router.get("/wa-automation/sessions", waAutomationCtrl.listSessions);
router.get("/wa-automation/sessions/:id", waAutomationCtrl.getSession);
router.post("/wa-automation/sessions/:id/end", waAutomationCtrl.endSession);
router.get("/wa-automation/dashboard", waAutomationCtrl.dashboard);
router.post("/wa-automation/test-chat", waAutomationCtrl.testChat);
router.post("/wa-automation/test-api", waAutomationCtrl.testApi);

router.get(
  "/whatsapp_message/mark-not-available/:id",
  markWhatsappMessageNotAvailable,
);
router.get(
  "/whatsapp_messages/mark-not-available/:id",
  markWhatsappMessageNotAvailable,
);

// Process routes (GET or POST — some clients/proxies use POST)
router.get("/process/queue-form", processQueueFormSchema);
router.post("/process/queue-create", processQueueCreate);
router.post("/process/queue-enqueue-all", processEnqueueAll);
router.get("/process/queue-enqueue-all", processEnqueueAll);
router.post("/process/fetch-product-queue", processFetchProductQueue);
router.get("/process/fetch-product-queue", processFetchProductQueue);
router.post("/process/bulk-create", processBulkCreate);
router.post("/processs/bulk-create", processBulkCreate);
router.get("/process/execute-process", execute_process);
router.post("/process/execute-process", execute_process);
router.get("/process/execute-process/:id", execute_process);
router.post("/process/execute-process/:id", execute_process);
router.post("/process/restart-process", processRestart);
router.get("/process/restart-process", processRestart);
router.post("/process/restart-process/:id", processRestart);
router.get("/process/restart-process/:id", processRestart);
router.post("/process/restart-all", processRestartAll);
router.get("/process/restart-all", processRestartAll);
router.post("/process/restart-all/:companyId", processRestartAll);
router.get("/process/restart-all/:companyId", processRestartAll);
router.post("/process/restart-process-all", processRestartAll);
router.get("/process/restart-process-all", processRestartAll);
router.post("/process/restart-process-all/:companyId", processRestartAll);
router.get("/process/restart-process-all/:companyId", processRestartAll);
router.post("/process/run-queue-worker", runQueueWorker);
router.get("/process/run-queue-worker", runQueueWorker);
router.post("/process/run-queue-worker/:id", runQueueWorker);
router.get("/process/run-queue-worker/:id", runQueueWorker);
router.get("/process/queue-worker-status", getQueueWorkerStatus);

// Company routes
router.get("/company/slug-available", checkCompanySlugAvailable);
router.get("/company/slug-available/:slug", checkCompanySlugAvailable);
router.get("/companies/slug-available", checkCompanySlugAvailable);
router.get("/companies/slug-available/:slug", checkCompanySlugAvailable);

router.get("/company/get-my-branches", getMyBranches);
router.get("/company/get-all-for-listing", getAllForListing);

router.get("/company/list-cache", listAllCache);

const {
  listCompanyTables,
  downloadCompanyTable,
} = require("../controllers/companyTableBackup");
router.get("/company/table-backup", listCompanyTables);
router.get("/company/table-backup/:table/download", downloadCompanyTable);

router.get("/company/queue", listAllQueues);
router.get("/company/queue/:module", getQueueStatus);
router.post("/company/queue/:module/enqueue", enqueueQueueJob);
router.delete("/company/queue/:module", clearCompanyQueue);

router.get("/company/remove-cache", removeCache);
router.delete("/company/remove-cache", removeCache);
router.post("/company/remove-cache", removeCache);

// POS draft orders on company.draft_orders
router.patch(
  "/company/:companyId/critical-tag-conditions",
  updateCriticalTagConditions,
);
router.patch(
  "/company/:companyId/confirmed-by-call-conditions",
  updateConfirmedByCallConditions,
);
router.patch(
  "/company/:companyId/notconfirm-tag-conditions",
  updateConfirmedByCallConditions,
);
router.patch(
  "/company/:companyId/processing-tag-conditions",
  updateProcessingTagConditions,
);
router.patch(
  "/company/:companyId/incomplete-tag-conditions",
  updateIncompleteTagConditions,
);
router.patch(
  "/company/:companyId/merge-hold-tag-conditions",
  updateMergeHoldTagConditions,
);

router.post("/company/draft-orders/:companyId", addCompanyDraftOrder);
router.patch(
  "/company/draft-orders/:companyId/:draftId",
  updateCompanyDraftOrder,
);
router.delete(
  "/company/draft-orders/:companyId/:draftId",
  removeCompanyDraftOrder,
);

// Big Commerce — B2B company connection
router.post("/big-commerce/connection/request", sendConnectionRequest);
router.post("/big-commerce/requests", sendConnectionRequest);
router.get("/big-commerce/requests/sent", listSentConnections);
router.get("/big-commerce/requests/received", listReceivedConnections);
router.get("/big-commerce/connection/sent", listSentConnections);
router.get("/big-commerce/connection/received", listReceivedConnections);
router.get("/big-commerce/connection/get-all", listAllConnections);
router.get("/big-commerce/connection/connected", listConnectedCompanies);
router.get("/big-commerce/connection/get/:id", getConnectionById);
router.post("/big-commerce/connection/approve/:id", approveConnection);
router.post("/big-commerce/request/:id/approve", approveConnection);
router.post("/big-commerce/connection/reject/:id", rejectConnection);
router.post("/big-commerce/request/:id/reject", rejectConnection);
router.post("/big-commerce/connection/cancel/:id", cancelConnection);
router.post("/big-commerce/request/:id/cancel", cancelConnection);
router.delete("/big-commerce/request/:id", disconnectConnection);
router.patch("/big-commerce/connection/:id/settings", updateConnectionSettings);
router.patch("/big-commerce/request/:id/settings", updateConnectionSettings);
router.get("/big-commerce/connection/:id/logs", listConnectionLogs);
router.get("/big-commerce/company/:companyId", getPartnerCompany);
router.get(
  "/big-commerce/get-all-active-ecommerce-products/:companyId",
  getBigCommerceProductsActivePos,
);
router.get(
  "/big-commerce/fetched-product-ids/:companyId",
  getFetchedProductIds,
);
router.get("/big-commerce/fetched-products", getFetchedProducts);
router.get("/big-commerce/fetched-products/:companyId", getFetchedProducts);
router.post(
  "/big-commerce/fetched-products/:productId/reset",
  resetFetchedProductFromOrigin,
);
router.delete(
  "/big-commerce/fetched-products/:productId/delete",
  softDeleteFetchedProduct,
);
router.get("/big-commerce/products/:companyId", getPartnerProducts);
router.post(
  "/big-commerce/products/:productId/duplicate",
  duplicatePartnerProduct,
);
router.post("/big-commerce/products/fetch/:productId", duplicatePartnerProduct);
router.get("/big-commerce/categories/:companyId", getPartnerCategories);
router.get("/big-commerce/brands/:companyId", getPartnerBrands);
// Vendor / origin company A lists me-too sales from destination B
router.post("/big-commerce/vendor-orders", createVendorOrder);
router.get("/big-commerce/vendor-orders", listVendorOrders);
router.get("/big-commerce/vendor-orders/:id", getVendorOrderById);

// Public guest storefront (no auth — allowlisted in middlewares/auth.js)
router.get("/shop/:companySlug", getShopStore);
router.get("/shop/:companySlug/categories", getShopCategories);
router.get("/shop/:companySlug/brands", getShopBrands);
router.get("/shop/:companySlug/products", getShopProducts);
router.post("/shop/:companySlug/cart/validate", validateShopCart);
router.post("/shop/:companySlug/orders", createShopOrder);
router.get("/shop/:companySlug/orders/:orderId", getShopOrder);

// Product warehouse inventory management routes
// router.patch("/product/:id/warehouse-quantity", updateWarehouseQuantity);
// router.get("/product/:id/warehouse-inventory", getProductWarehouseInventory);
// router.get("/product/:id/check-stock", checkWarehouseStock);
router.get("/warehouse/:warehouseId/products", getProductsByWarehouse);

// Stock transfer routes
router.get("/stock-transfer", apiGetStockTransfers);
router.post("/stock-transfer", apiCreateStockTransfer);

// Stock movement routes (auto sync warehouse_inventory)
router.post("/stock-movement", createStockMovement);
router.patch("/stock-movement/:id", updateStockMovement);
router.delete("/stock-movement/:id", deleteStockMovement);
router.get("/stock-movement/:id", getStockMovementById);
router.get("/stock-movement", getAllStockMovements);
router.get("/stock-movement/get-all-active", getAllStockMovementsActive);
// Backward-compatible aliases for dynamic-route style endpoints
router.post("/stock_movement/create", createStockMovement);
router.patch("/stock_movement/update/:id", updateStockMovement);
router.delete("/stock_movement/delete/:id", deleteStockMovement);
router.get("/stock_movement/get/:id", getStockMovementById);
router.get("/stock_movement/get-all", getAllStockMovements);
router.get("/stock_movement/get-all-active", getAllStockMovementsActive);

// Category routes - Custom CRUD
router.post("/product/create-product-variation", productCreateVariation);
router.patch("/product/update-product-variation/:id", productUpdateVariation);
router.post("/product/move-variant", productMoveVariant);
router.get("/product/get-product-variation/:id", getProductVariationById);
router.get("/product/get-all-active-pos", getAllActiveProductsPOS);
router.patch("/product/:id/update-default-warehouse", updateWarehouseDefault);
// Blog, Integration, Warehouse, Company, Complain, Order, and Order_item routes
// are now automatically generated by registerAllModelRoutes() at the bottom of this file

// Account routes
router.post("/account/custom-create", accountCreate);
router.patch("/account/custom-update/:id", accountUpdate);
router.get("/account/fetch-account-by-type", fetchAccountsByType);
router.get("/account/balance-sheet", getBalanceSheet);
router.get("/account/balance-sheet-difference", getBalanceSheetDifference);
router.get("/account/profit-vs-gl-gap-breakdown", getProfitVsGlGapBreakdown);
router.get("/account/default-discount-sums", getCompanyDefaultDiscountSums);
router.get(
  "/account/shopify-payment-accounts-status",
  getShopifyPaymentAccountsStatus,
);
router.post(
  "/account/ensure-shopify-payment-accounts",
  ensureShopifyPaymentAccounts,
);

// Reports
router.get("/reports/income-statement", getIncomeStatement);
router.get("/reports/income-statement-detail", getIncomeStatementDetail);
router.get("/reports/expense-vs-revenue", getExpenseVsRevenue);

// Adjustment routes
router.post("/adjustment/save", adjustmentCreate);
router.patch("/adjustment/update_record/:id", adjustmentUpdate);

// Amount transfer routes
router.post("/amount_transfer/save", amountTransferCreate);
router.patch("/amount_transfer/update_record/:id", amountTransferUpdate);

// Order routes
router.post(
  "/order/order_save",
  validateOrderAddressMiddleware({ soft: true }),
  order_save,
);
router.patch("/order/order_update/:id", order_update);
router.patch("/order/update-status/:id", order_update_status);
router.post("/order/update-status/:id", order_update_status);
router.post("/order/sync-critical-tag", order_sync_critical_tag);
router.post("/order/sync-critical-tag/:id", order_sync_critical_tag);
router.post("/order/run-critical-tag-rules", order_run_critical_tag_rules);
router.post("/order/run-critical-tag-rules/:id", order_run_critical_tag_rules);
router.post("/order/run-confirmed-by-call-rules", order_run_confirmed_by_call_rules);
router.post("/order/run-confirmed-by-call-rules/:id", order_run_confirmed_by_call_rules);
router.patch("/order/update-tags/:id", order_update_tags);
router.post("/order/update-tags/:id", order_update_tags);
router.post("/order/payment-proof/:id", order_add_payment_proof);
router.patch("/order/update-payment-method/:id", order_update_payment_method);
router.post("/order/update-payment-method/:id", order_update_payment_method);
router.patch("/order/update-preferred-courier/:id", order_update_preferred_courier);
router.post("/order/mark-packed-by-scan", order_mark_packed_by_scan);
router.post("/order/mark-return-received", order_mark_return_received);
router.post(
  "/order/import-courier-shipment-fields",
  order_import_courier_shipment_fields,
);
router.post(
  "/order/shipment-payment-by-tracking",
  order_shipment_payment_by_tracking,
);
router.patch("/order/confirm-by-sms/:id", order_confirm_by_sms);
router.post("/order/confirm-by-sms/:id", order_confirm_by_sms);
router.patch("/order/confirm-by-email/:id", order_confirm_by_email);
router.post("/order/confirm-by-email/:id", order_confirm_by_email);
router.patch("/order/confirm-by-whatsapp/:id", order_confirm_by_whatsapp);
router.post("/order/confirm-by-whatsapp/:id", order_confirm_by_whatsapp);
router.post("/order/whatsapp-call-note/:id", order_whatsapp_call_note);
router.post("/order/record-label-print/:id", order_record_label_print);
router.post("/order/reset-no-label-print", order_reset_no_label_print);
router.patch("/order/update-address/:id", order_update_address);
router.post("/order/update-address/:id", order_update_address);
router.post("/order/validate-address", order_validate_address);
router.post("/order/order_merge", order_merge);
router.delete("/order/order_delete/:id", order_delete);
router.post("/order/order_restore/:id", order_restore);
router.patch("/order/order_restore/:id", order_restore);
router.get("/order/get-order-by-order-item", getOrderByorderItem);
router.get("/order/suspected-duplicates", getSuspectedDuplicateOrders);
router.get("/order/get-online-order-by-order-item", getOnlineOrders);
router.get("/order/get-deleted-order-by-order-item", getDeletedOrders);
router.get("/orders/get-deleted-order-by-order-item", getDeletedOrders);
router.get("/order/get-deleted", getDeletedOrders);
router.get("/orders/get-deleted", getDeletedOrders);
router.get("/order/profit-by-order-item", findProfitByOrderItem);
router.get("/order_item/profit-by-order-item", profitByOrderItem);
router.get(
  "/order_item/cost-of-goods-sold-by-order-item",
  costOfGoodsSoldByOrderItem,
);
router.get("/order_item/by-origin-company", getOrderItemsByOriginCompany);
router.get("/order_items/by-origin-company", getOrderItemsByOriginCompany);
router.patch("/order_item/hide/:id", hideOrderItemByVendor);
router.put("/order_item/hide/:id", hideOrderItemByVendor);
router.post("/order_item/hide/:id", hideOrderItemByVendor);
router.patch("/order_items/hide/:id", hideOrderItemByVendor);
router.put("/order_items/hide/:id", hideOrderItemByVendor);
router.post("/order_items/hide/:id", hideOrderItemByVendor);
router.patch(
  "/order_item/bulk-mark-as-delivered",
  bulkMarkOrderItemsDeliveredByVendor,
);
router.put(
  "/order_item/bulk-mark-as-delivered",
  bulkMarkOrderItemsDeliveredByVendor,
);
router.post(
  "/order_item/bulk-mark-as-delivered",
  bulkMarkOrderItemsDeliveredByVendor,
);
router.patch(
  "/order_items/bulk-mark-as-delivered",
  bulkMarkOrderItemsDeliveredByVendor,
);
router.put(
  "/order_items/bulk-mark-as-delivered",
  bulkMarkOrderItemsDeliveredByVendor,
);
router.post(
  "/order_items/bulk-mark-as-delivered",
  bulkMarkOrderItemsDeliveredByVendor,
);
router.patch("/order_item/mark-as-delivered/:id", markOrderItemDeliveredByVendor);
router.put("/order_item/mark-as-delivered/:id", markOrderItemDeliveredByVendor);
router.post("/order_item/mark-as-delivered/:id", markOrderItemDeliveredByVendor);
router.patch("/order_items/mark-as-delivered/:id", markOrderItemDeliveredByVendor);
router.put("/order_items/mark-as-delivered/:id", markOrderItemDeliveredByVendor);
router.post("/order_items/mark-as-delivered/:id", markOrderItemDeliveredByVendor);
router.get("/order/sales", findSales);
router.get("/order/sales-day-wise", findSalesDayWise);
router.get("/order/sales-month-wise", findSalesMonthWise);
router.get("/orders/sales-month-wise", findSalesMonthWise);
router.get("/order/sales-last-30-days", findSalesLast30Days);
router.get("/orders/sales-last-30-days", findSalesLast30Days);
router.get("/order/top-selling-products", findTopSellingProducts);
router.get("/orders/top-selling-products", findTopSellingProducts);
router.get("/product/top-selling", findTopSellingProducts);
router.get("/order/peak-sales-hours", findPeakSalesHours);
router.get("/orders/peak-sales-hours", findPeakSalesHours);
router.get("/order/sales-by-category", findSalesByCategory);
router.get("/orders/sales-by-category", findSalesByCategory);
router.get("/order/average-order-value", findAverageOrderValue);
router.get("/orders/average-order-value", findAverageOrderValue);
router.get("/order/daily-orders", findDailyOrders);
router.get("/orders/daily-orders", findDailyOrders);
router.get("/order/accounts-receivable-summary", findAccountsReceivableSummary);
router.get(
  "/orders/accounts-receivable-summary",
  findAccountsReceivableSummary,
);
router.get("/ledger/receivables-summary", getReceivablesSummary);
router.get("/ledger/receivables-aging", getReceivablesAging);
router.get("/sales_return/sales", findSalesReturnSales);
router.get("/purchase_order/purchases", findPurchaseOrderPurchases);
router.get(
  "/purchase_order/purchases-summary",
  findPurchaseOrderPurchasesSummary,
);
router.get("/purchase_return/purchases", findPurchaseReturnPurchases);
router.get("/order/total-sales-current-month", findTotalSalesByOrder);
router.get("/order/get-order-by-order-no/:id", getOrderByOrderNo);
router.get("/order/daraz-document/:id", getDarazOrderDocument);
router.get("/order/daraz-seller-note/:id", getDarazSellerNote);
router.post("/order/daraz-invoice-number/:id", setDarazInvoiceNumber);
router.get("/order/public-get-order-by-order-no/:id", getOrderByOrderNo);
router.get(
  "/order/public-stale-tracking-orders",
  getPublicStaleTrackingOrders,
);
router.patch("/order/invoice-update/:id", invoiceUpdate);
router.post("/payment_receipt/save", paymentReceiptCreate);
router.patch("/payment_receipt/update_receipt/:id", paymentReceiptUpdate);
router.post("/transaction/bulk-create", transactionBulkCreate);
router.post("/transactions/bulk-create", transactionBulkCreate);
router.get(
  "/transaction/list-with-summary",
  getTransactionsListWithDebitCreditSummary,
);
router.get("/transaction/get-my-ledger-transaction", getMyLedgerTransactions);
router.get("/transaction/public-get-user-ledger/:userId", getPublicUserLedger);
router.get(
  "/transactions/list-with-summary",
  getTransactionsListWithDebitCreditSummary,
);
router.get("/transaction/get-deleted", getDeletedTransactions);
router.get("/transactions/get-deleted", getDeletedTransactions);

// Assets routes
router.post("/assets/save", assetsSave);
router.patch("/assets/update/:id", assetsUpdate);

router.post("/test", (req, res) => {
  console.log("Test route hit");
  res.status(200).json({ message: "Test successful" });
});

// Admin routes
router.post("/login/admin", handleAdminLogin);

// Imunify360: admin whitelists the IP they are on (bot-protection blocks API calls)
router.post("/security/whitelist-my-ip", whitelistMyIp);

// CSF Quick Allow: admin adds an IP to csf.allow (same as WHM → CSF → Quick Allow)
router.post("/security/quick-allow", csfQuickAllow);

// ─── Support Ticket routes ───────────────────────────────────────────
router.get("/support-ticket/get-all", supportTicketCtrl.getAll);
router.get("/support-tickets/get-all", supportTicketCtrl.getAll);
router.get("/support-ticket/get/:id", supportTicketCtrl.getById);
router.get("/support-tickets/get/:id", supportTicketCtrl.getById);
router.post("/support-ticket/create", supportTicketCtrl.create);
router.post("/support-tickets/create", supportTicketCtrl.create);
router.post("/support-ticket/reply/:id", supportTicketCtrl.reply);
router.post("/support-tickets/reply/:id", supportTicketCtrl.reply);
router.put("/support-ticket/change-status/:id", supportTicketCtrl.changeStatus);
router.put(
  "/support-tickets/change-status/:id",
  supportTicketCtrl.changeStatus,
);
router.put(
  "/support-ticket/change-priority/:id",
  supportTicketCtrl.changePriority,
);
router.put(
  "/support-tickets/change-priority/:id",
  supportTicketCtrl.changePriority,
);
router.put("/support-ticket/assign/:id", supportTicketCtrl.assign);
router.put("/support-tickets/assign/:id", supportTicketCtrl.assign);
router.post(
  "/support-ticket/upload-attachment",
  supportTicketCtrl.uploadAttachment,
);
router.post(
  "/support-tickets/upload-attachment",
  supportTicketCtrl.uploadAttachment,
);
router.delete(
  "/support-ticket/delete-attachment/:id",
  supportTicketCtrl.deleteAttachment,
);
router.delete(
  "/support-tickets/delete-attachment/:id",
  supportTicketCtrl.deleteAttachment,
);

// ─── Task Management routes ───────────────────────────────────────────
router.get("/task-board/get-all", taskCtrl.listBoards);
router.get("/task-boards/get-all", taskCtrl.listBoards);
router.get("/task-board/get/:id", taskCtrl.getBoard);
router.get("/task-boards/get/:id", taskCtrl.getBoard);
router.get("/task-board/kanban/:id", taskCtrl.getBoardKanban);
router.get("/task-boards/kanban/:id", taskCtrl.getBoardKanban);
router.post("/task-board/create", taskCtrl.createBoard);
router.post("/task-boards/create", taskCtrl.createBoard);
router.put("/task-board/update/:id", taskCtrl.updateBoard);
router.put("/task-boards/update/:id", taskCtrl.updateBoard);
router.put("/task-board/archive/:id", taskCtrl.archiveBoard);
router.put("/task-boards/archive/:id", taskCtrl.archiveBoard);
router.delete("/task-board/delete/:id", taskCtrl.deleteBoard);
router.delete("/task-boards/delete/:id", taskCtrl.deleteBoard);
router.post("/task-board/duplicate/:id", taskCtrl.duplicateBoard);
router.post("/task-boards/duplicate/:id", taskCtrl.duplicateBoard);
router.post("/task-board/members/:id", taskCtrl.addBoardMember);
router.post("/task-boards/members/:id", taskCtrl.addBoardMember);
router.delete("/task-board/members/:id/:userId", taskCtrl.removeBoardMember);
router.delete("/task-boards/members/:id/:userId", taskCtrl.removeBoardMember);

router.get("/task-column/get-all", taskCtrl.listColumns);
router.get("/task-columns/get-all", taskCtrl.listColumns);
router.post("/task-column/create", taskCtrl.createColumn);
router.post("/task-columns/create", taskCtrl.createColumn);
router.put("/task-column/update/:id", taskCtrl.updateColumn);
router.put("/task-columns/update/:id", taskCtrl.updateColumn);
router.put("/task-column/archive/:id", taskCtrl.archiveColumn);
router.put("/task-columns/archive/:id", taskCtrl.archiveColumn);
router.put("/task-column/reorder", taskCtrl.reorderColumns);
router.put("/task-columns/reorder", taskCtrl.reorderColumns);

router.get("/task/get-all", taskCtrl.listTasks);
router.get("/tasks/get-all", taskCtrl.listTasks);
router.get("/task/get/:id", taskCtrl.getTask);
router.get("/tasks/get/:id", taskCtrl.getTask);
router.post("/task/create", taskCtrl.createTask);
router.post("/tasks/create", taskCtrl.createTask);
router.put("/task/update/:id", taskCtrl.updateTask);
router.put("/tasks/update/:id", taskCtrl.updateTask);
router.put("/task/move/:id", taskCtrl.moveTask);
router.put("/tasks/move/:id", taskCtrl.moveTask);
router.put("/task/reorder", taskCtrl.reorderTasks);
router.put("/tasks/reorder", taskCtrl.reorderTasks);
router.put("/task/bulk", taskCtrl.bulkTasks);
router.put("/tasks/bulk", taskCtrl.bulkTasks);
router.put("/task/archive/:id", taskCtrl.archiveTask);
router.put("/tasks/archive/:id", taskCtrl.archiveTask);
router.delete("/task/delete/:id", taskCtrl.deleteTask);
router.delete("/tasks/delete/:id", taskCtrl.deleteTask);

router.post("/task/comments/:id", taskCtrl.addComment);
router.post("/tasks/comments/:id", taskCtrl.addComment);
router.put("/task/comments/:id/:commentId", taskCtrl.updateComment);
router.put("/tasks/comments/:id/:commentId", taskCtrl.updateComment);
router.delete("/task/comments/:id/:commentId", taskCtrl.deleteComment);
router.delete("/tasks/comments/:id/:commentId", taskCtrl.deleteComment);

router.post("/task/checklists/:id", taskCtrl.addChecklist);
router.post("/tasks/checklists/:id", taskCtrl.addChecklist);
router.put("/task/checklists/:id/:checklistId", taskCtrl.updateChecklist);
router.put("/tasks/checklists/:id/:checklistId", taskCtrl.updateChecklist);
router.delete("/task/checklists/:id/:checklistId", taskCtrl.deleteChecklist);
router.delete("/tasks/checklists/:id/:checklistId", taskCtrl.deleteChecklist);

router.post("/task/upload-attachment", taskCtrl.uploadAttachment);
router.post("/tasks/upload-attachment", taskCtrl.uploadAttachment);
router.delete(
  "/task/delete-attachment/:id/:attachmentId",
  taskCtrl.deleteAttachment,
);
router.delete(
  "/tasks/delete-attachment/:id/:attachmentId",
  taskCtrl.deleteAttachment,
);

router.get("/task/activity/:id", taskCtrl.getActivity);
router.get("/tasks/activity/:id", taskCtrl.getActivity);
router.post("/task/seed-demo", taskCtrl.seedDemo);
router.post("/tasks/seed-demo", taskCtrl.seedDemo);

// OMS list: newest note per order (order_notes CRUD itself is dynamic)
router.get("/order_notes/latest", require("../controllers/order_notes").getLatestOrderNotes);

// Register dynamic CRUD routes for all models
// This automatically creates routes like: /{model}/create, /{model}/update/:id, /{model}/get/:id, etc.
registerAllModelRoutes(router, {
  excludedModels: [
    // User has custom auth routes
    "product", // Product has custom warehouse inventory routes
    "order_item", // Keep custom routes if needed
    "url", // URL has custom routes
    // Big Commerce uses custom connection + product-share APIs
    "company_connection",
    "company_connection_log",
    "vendor_order",
    // 'purchase_order' removed - we want BOTH dynamic routes AND custom routes
    // Support ticket module uses custom controller routes
    "support_ticket",
    "support_message",
    "support_attachment",
    "support_ticket_read",
    "support_ticket_counter",
    // Task management uses custom controller routes
    "task_board",
    "task_column",
    "task",
    "task_comment",
    "task_activity",
    "task_counter",
    // WhatsApp Automation uses custom company-scoped routes (/wa-automation/*)
    "wa_automation_flow",
    "wa_automation_session",
    "wa_automation_template",
    "wa_automation_settings",
  ],
  modelConfigs: {
    // You can configure specific models here if needed
    user: {
      enabled: true,
      excludedRoutes: [],
      customRoutes: [],
    },
    blog: {
      enabled: true,
      excludedRoutes: [],
      customRoutes: [],
    },
    integration: {
      enabled: true,
      excludedRoutes: [],
    },
    warehouse: {
      enabled: true,
      excludedRoutes: ["getAllActive"],
      customRoutes: [
        {
          method: "GET",
          path: "/warehouse/get-all-active",
          handler: getallwarehouseactive,
        },
        {
          method: "GET",
          path: "/warehouses/get-all-active",
          handler: getallwarehouseactive,
        },
      ],
    },
    company: {
      enabled: true,
      excludedRoutes: ["create"],
      customRoutes: [
        { method: "POST", path: "/company/create", handler: companyCreate },
        { method: "POST", path: "/companies/create", handler: companyCreate },
      ],
    },
    complain: {
      enabled: true,
      excludedRoutes: ["delete"], // Complain doesn't have delete route
    },
    expense: {
      enabled: true,
      excludedRoutes: ["delete"],
    },
    purchase_order: {
      enabled: true,
      excludedRoutes: [],
    },
    category: {
      enabled: true,
      excludedRoutes: [],
    },
    purchase_order_item: {
      enabled: true,
      excludedRoutes: [],
    },
    purchase_return: {
      enabled: true,
      excludedRoutes: [],
    },
    purchase_return_item: {
      enabled: true,
      excludedRoutes: [],
    },
    sales_return: {
      enabled: true,
      excludedRoutes: [],
      routeAliases: ["sales_order_return"],
      customRoutes: [
        {
          method: "POST",
          path: "/sales_order_return/sales_order_return_create",
          handler: salesReturnCreate,
        },
        {
          method: "PATCH",
          path: "/sales_order_return/sales_order_return_update/:id",
          handler: sales_return_update,
        },
        {
          method: "PUT",
          path: "/sales_order_return/sales_order_return_update/:id",
          handler: sales_return_update,
        },
        {
          method: "POST",
          path: "/sales_order_return/sales_order_return_update/:id",
          handler: sales_return_update,
        },
        {
          method: "DELETE",
          path: "/sales_order_return/sales_order_return_delete/:id",
          handler: sales_return_delete,
        },
      ],
    },
    sales_return_item: {
      enabled: true,
      excludedRoutes: [],
    },
    attribute: {
      enabled: true,
      excludedRoutes: [],
    },
    // Restaurant floor plans: create/update reject duplicate floor names; the POS sets
    // one table's status (Reserve, Mark clean) through table-status.
    restaurant_floors: {
      enabled: true,
      excludedRoutes: ["create", "update"],
      customRoutes: [
        { method: "POST", path: "/restaurant_floors/create", handler: restaurantFloorCreate },
        { method: "PATCH", path: "/restaurant_floors/update/:id", handler: restaurantFloorUpdate },
        { method: "POST", path: "/restaurant_floors/update/:id", handler: restaurantFloorUpdate },
        {
          method: "PATCH",
          path: "/restaurant_floors/table-status/:tableId",
          handler: restaurantTableStatusUpdate,
        },
      ],
    },
    process: {
      enabled: true,
      excludedRoutes: [],
    },
    // Use accountCreate (transaction_number + post-create transactions), not bare handleGenericCreate
    account: {
      enabled: true,
      excludedRoutes: ["create"],
      customRoutes: [
        { method: "POST", path: "/account/create", handler: accountCreate },
        { method: "POST", path: "/accounts/create", handler: accountCreate },
      ],
    },
    brands: {
      enabled: true,
      excludedRoutes: [],
      routeAliases: ["brand"],
    },
    product_relations: {
      enabled: true,
      excludedRoutes: [],
    },
    assets: {
      enabled: true,
      excludedRoutes: ["create", "update"],
    },
    whatsapp_message: {
      enabled: true,
      excludedRoutes: ["create"],
      customRoutes: [
        {
          method: "POST",
          path: "/whatsapp_message/create",
          handler: whatsappMessageCreate,
        },
        {
          method: "POST",
          path: "/whatsapp_messages/create",
          handler: whatsappMessageCreate,
        },
      ],
    },
    stock_recount: {
      enabled: true,
      customRoutes: [
        {
          method: "POST",
          path: "/stock_recount/start",
          handler: stockRecountStart,
        },
        {
          method: "POST",
          path: "/stock_recounts/start",
          handler: stockRecountStart,
        },
        {
          method: "PATCH",
          path: "/stock_recount/count/:id",
          handler: stockRecountCount,
        },
        {
          method: "PATCH",
          path: "/stock_recounts/count/:id",
          handler: stockRecountCount,
        },
        {
          method: "POST",
          path: "/stock_recount/post",
          handler: stockRecountPost,
        },
        {
          method: "POST",
          path: "/stock_recounts/post",
          handler: stockRecountPost,
        },
      ],
    },
  },
});

// Add route aliases for category (plural form for backward compatibility)
// These routes forward requests from /category/* to /category/*
const categoryController =
  require("../utils/dynamicRouteGenerator").generateControllerFunctions(
    "category",
  );
// router.patch("/category/update/:id", categoryController.update);
// router.post("/category/create", categoryController.create);
// router.get("/category/get/:id", categoryController.getById);
// router.get("/category/get-all", categoryController.getAll);
// router.get("/category/get-all-active", categoryController.getAllActive);
// router.delete("/category/delete/:id", categoryController.delete);

/** Courier Integration Module (provider pattern — TCS, Leopard, …). */
const courierRoutes = require("../src/routes/courier.routes");
router.use("/courier", courierRoutes);

/** Shopify app: OAuth, sync, webhooks, analytics. */
const shopifyAppRoutes = require("../src/shopify/routes");
router.use("/shopify", shopifyAppRoutes);

/** Social inbox: Facebook Page Messenger + Instagram Direct (Meta Graph API). */
const socialInboxRoutes = require("../src/socialInbox/routes");
router.use("/social-inbox", socialInboxRoutes);

// Frontend aliases (sales-returns edit page uses sales_order_return/*).
// Register after dynamic routes; accept PATCH/PUT/POST (some proxies rewrite PATCH).
router.post("/sales_order_return/sales_order_return_create", salesReturnCreate);
router.patch(
  "/sales_order_return/sales_order_return_update/:id",
  sales_return_update,
);
router.put(
  "/sales_order_return/sales_order_return_update/:id",
  sales_return_update,
);
router.post(
  "/sales_order_return/sales_order_return_update/:id",
  sales_return_update,
);
router.delete(
  "/sales_order_return/sales_order_return_delete/:id",
  sales_return_delete,
);
router.get(
  "/sales_order_return/get-sales-return-by-return-item",
  getSalesReturnByReturnItem,
);
router.get(
  "/sales_order_return/get-sales-return-by-return-item/:id",
  getSalesReturnByReturnItem,
);
router.get(
  "/sales_order_return/get-sales-return-by-return-no/:id",
  getSalesReturnByReturnNo,
);

/** Unmatched /api/* — JSON 404 + best-effort row in `logs` (never reaches controllers). */
router.use(async (req, res) => {
  const fullPath = req.originalUrl || `${req.baseUrl || ""}${req.path || ""}`;
  const description = [
    "API route not found",
    `method: ${req.method}`,
    `path: ${fullPath}`,
    `query: ${JSON.stringify(req.query || {})}`,
    "hint: use base URL http://localhost:8000/api/... (Node), not Apache/XAMPP HTML 404",
  ].join("\n");

  console.error(`[api] 404 ${req.method} ${fullPath}`);

  await logControllerError(req, description, {
    action: "API ROUTE NOT FOUND",
    tags: ["api", "404", "not_found"],
    fallbackUrl: fullPath,
    fallbackCompanyId: req.user?.company_id,
  });

  return res.status(404).json({
    success: false,
    status: 404,
    error: "Route not found",
    details: `No handler for ${req.method} ${fullPath}`,
    type: "not_found",
  });
});

module.exports = router;
