const { getUserToken } = require("../service/auth");
const { coalesceObjectId } = require("../utils/modelHelper");
const {
  createApplicationLog,
  shouldDeferListAccessLogToHandler,
} = require("../utils/applicationLogs");
const {
  buildUserCompanyPopulate,
  normalizePopulatedCompanyForClient,
} = require("../utils/userCompanyPopulate");
const User = require("../models/user");
const { getBasePath, withBasePath } = require("../utils/basePath");
const { isPublicUploadRequest } = require("../utils/servePublicUploads");

function stripBasePath(path) {
  const base = getBasePath();
  if (!base || !path) return path;
  if (path === base) return "/";
  if (path.startsWith(`${base}/`)) return path.slice(base.length);
  return path;
}

/**
 * Helper function to log API requests
 * Works for both authenticated and public routes
 * @param {Object} req - Express request object
 * @param {Object} user - User object (optional, can be null for public routes)
 */
async function logApiRequest(req, user = null) {
  try {
    const action = req.path.split("/").pop().toUpperCase() || "UNKNOWN";
    const method = req.method || "GET";

    // Determine user information
    let userEmail = "Anonymous";
    let userId = null;
    let companyId = null;

    if (user) {
      userEmail = user.email || user.name || "Unknown";
      userId = user._id || null;
      companyId = user.company_id || null;
    } else {
      // Try to get user from token if available (for public routes with optional auth)
      const authorizationHeaderValue = req.headers["authorization"];
      if (authorizationHeaderValue) {
        try {
          const token =
            authorizationHeaderValue.startsWith("Bearer ") ?
              authorizationHeaderValue.split("Bearer ")[1]
            : authorizationHeaderValue;
          const tokenUser = getUserToken(token);
          if (tokenUser) {
            userEmail = tokenUser.email || tokenUser.name || "Unknown";
            userId = tokenUser._id || null;
            companyId = tokenUser.company_id || null;
          }
        } catch (error) {
          // Token invalid or expired, continue with anonymous
        }
      }
    }

    // Audit log only — never mutate req.body (would break POST /assets/create, etc.)
    void createApplicationLog(
      req,
      {
        action: `${method} ${action}`,
        url: req.path,
        tags: ["API", method.toLowerCase(), user ? "authenticated" : "public"],
        description: `User ${userEmail} accessed ${req.path}`,
        company_id: coalesceObjectId(companyId) ?? companyId,
        created_by: userId,
      },
      { silent: true },
    ).catch((error) => {
      console.error("❌ Failed to create log:", error);
    });
  } catch (error) {
    // Log error but don't block the request
    console.error("❌ Error creating log:", error);
  }
}

/**
 * Decode user from JWT and enrich from database (including populated company).
 * Falls back to token payload if DB lookup fails.
 */
async function hydrateUserFromToken(token) {
  const tokenUser = getUserToken(token);
  if (!tokenUser?._id) {
    return tokenUser || null;
  }

  try {
    const dbUser = await User.findById(tokenUser._id)
      .populate([buildUserCompanyPopulate()])
      .lean();
    if (!dbUser) {
      return tokenUser;
    }
    if (dbUser.company_id && typeof dbUser.company_id === "object") {
      normalizePopulatedCompanyForClient(dbUser.company_id);
    }
    return {
      ...tokenUser,
      ...dbUser,
    };
  } catch (error) {
    console.error("⚠️ Failed to hydrate req.user from DB:", error.message);
    return tokenUser;
  }
}

async function checkForAuthentication(req, res, next) {
  // const authorizationHeaderValue = req.headers["authorization"];
  const tokencookie = req.cookies?.token;
  req.user = null;

  if (!tokencookie) return next();

  const token = tokencookie;
  const user = await hydrateUserFromToken(token);
  req.user = user;

  return next();
}

async function checkHeaderAuthentication(req, res, next) {
  if (isPublicUploadRequest(req)) {
    return next();
  }

  console.log(`🔐 checkHeaderAuthentication called for:`, req.path);
  const authorizationHeaderValue = req.headers["authorization"];
  req.user = null;

  // Allow public routes that don't need authentication
  const publicRoutePatterns = [
    "/user/login", // Direct route access
    // '/user/create',                    // Direct route access
    "/api/user/login", // API route access
    // '/api/user/create',                // API route access - REMOVED: Now requires auth to auto-add company_id
    "/login/admin", // Admin login
    "/api/login/admin", // Admin login
    "/api/blog/get-all", // Public blog routes
    "/api/blog/get-all-active", // Public blog routes
    // '/api/product/get-all',            // Public product routes
    // '/api/user/get-all',               // Public user routes
    "/user/user_company",
    "/api/user/user_company",
    "/company/slug-available",
    "/api/company/slug-available",
    "/companies/slug-available",
    "/api/companies/slug-available",
    /^\/company\/slug-available\/.*/,
    /^\/api\/company\/slug-available\/.*/,
    /^\/companies\/slug-available\/.*/,
    /^\/api\/companies\/slug-available\/.*/,
    /^\/api\/blog\/get\/.*/, // /api/blog/get/:id
    // /^\/api\/product\/get\/.*/, // /api/product/get/:id
    /^\/api\/user\/get\/.*/, // /api/user/get/:id
    /^\/order\/public-get-order-by-order-no\/.*/, // public order lookup (no auth)
    /^\/api\/order\/public-get-order-by-order-no\/.*/, // public order lookup (no auth)
    /^\/stamp\/public\/.*/, // public stamp card scan
    /^\/api\/stamp\/public\/.*/,
    /^\/pos_admin\/api\/stamp\/public\/.*/,
    /^\/stamp\/public-issue\/.*/,
    /^\/api\/stamp\/public-issue\/.*/,
    /^\/pos_admin\/api\/stamp\/public-issue\/.*/,
    "/order/public-stale-tracking-orders", // public stale courier sync list (no auth)
    "/api/order/public-stale-tracking-orders",
    "/pos_admin/api/order/public-stale-tracking-orders",
    "/abandoned-checkouts/public-sync", // public abandoned-checkout cron (no auth)
    "/api/abandoned-checkouts/public-sync",
    "/pos_admin/api/abandoned-checkouts/public-sync",
    "/order/sync-critical-tag",
    "/api/order/sync-critical-tag",
    "/pos_admin/api/order/sync-critical-tag",
    /^\/order\/sync-critical-tag\/.*/,
    /^\/api\/order\/sync-critical-tag\/.*/,
    /^\/pos_admin\/api\/order\/sync-critical-tag\/.*/,
    /^\/courier\/tracking\/.+/, // public courier tracking by number (no auth)
    /^\/api\/courier\/tracking\/.+/, // public courier tracking by number (no auth)
    "/courier/advice/list",
    "/api/courier/advice/list",
    "/pos_admin/api/courier/advice/list",
    /^\/purchase_order\/public-get-purchase-order\/.*/, // public PO view (no auth)
    /^\/api\/purchase_order\/public-get-purchase-order\/.*/, // public PO view (no auth)
    /^\/transaction\/public-get-user-ledger\/.*/, // public user ledger view (no auth)
    /^\/api\/transaction\/public-get-user-ledger\/.*/, // public user ledger view (no auth)
    "/api/test", // Test route
    "/health",
    "/version",
    "/api/health",
    "/api/version",
    "/process/execute-process",
    "/api/process/execute-process",
    /^\/process\/execute-process\/.*/,
    /^\/api\/process\/execute-process\/.*/,
    // Bulk restart failed/not_started processes (public; company_id in path/query)
    "/process/restart-all",
    "/api/process/restart-all",
    /^\/process\/restart-all\/.*/,
    /^\/api\/process\/restart-all\/.*/,
    "/process/restart-process-all",
    "/api/process/restart-process-all",
    /^\/process\/restart-process-all\/.*/,
    /^\/api\/process\/restart-process-all\/.*/,
    // Single process restart (public)
    "/process/restart-process",
    "/api/process/restart-process",
    /^\/process\/restart-process\/.*/,
    /^\/api\/process\/restart-process\/.*/,

    "/integration/generate-token",
    "/api/integration/generate-token",
    /^\/integration\/generate-token\/.*/,
    /^\/api\/integration\/generate-token\/.*/,
    "/integration/generate-tokens-cron",
    "/api/integration/generate-tokens-cron",
    "/integration/daraz/generate-token",
    "/api/integration/daraz/generate-token",
    /^\/integration\/daraz\/generate-token\/.*/,
    /^\/api\/integration\/daraz\/generate-token\/.*/,
    "/integration/daraz/authorize-url",
    "/api/integration/daraz/authorize-url",
    /^\/integration\/daraz\/authorize-url\/.*/,
    /^\/api\/integration\/daraz\/authorize-url\/.*/,
    "/integration/daraz/callback",
    "/api/integration/daraz/callback",
    "/integration/daraz/refresh-token",
    "/api/integration/daraz/refresh-token",
    /^\/integration\/daraz\/refresh-token\/.*/,
    /^\/api\/integration\/daraz\/refresh-token\/.*/,
    "/integration/daraz/refresh-tokens-cron",
    "/api/integration/daraz/refresh-tokens-cron",
    "/whatsapp_message/fetch-random",
    "/api/whatsapp_message/fetch-random",
    "/whatsapp_messages/fetch-random",
    "/api/whatsapp_messages/fetch-random",
    /^\/whatsapp_message\/mark-sent\/.*/,
    /^\/api\/whatsapp_message\/mark-sent\/.*/,
    /^\/whatsapp_messages\/mark-sent\/.*/,
    /^\/api\/whatsapp_messages\/mark-sent\/.*/,
    /^\/whatsapp_message\/mark-not-available\/.*/,
    /^\/api\/whatsapp_message\/mark-not-available\/.*/,
    /^\/whatsapp_messages\/mark-not-available\/.*/,
    /^\/api\/whatsapp_messages\/mark-not-available\/.*/,
    // Shopify order webhooks (HMAC verified in controller)
    "/shopify/webhook/orders",
    "/api/shopify/webhook/orders",
    "/shopify/webhooks/orders",
    "/api/shopify/webhooks/orders",
    /^\/shopify\/webhook\/orders\/.*/,
    /^\/api\/shopify\/webhook\/orders\/.*/,
    /^\/shopify\/webhooks\/orders\/.*/,
    /^\/api\/shopify\/webhooks\/orders\/.*/,
    "/shopify/webhook/checkouts",
    "/api/shopify/webhook/checkouts",
    /^\/shopify\/webhook\/checkouts\/.*/,
    /^\/api\/shopify\/webhook\/checkouts\/.*/,
    // Shopify app OAuth callback and app webhooks (HMAC / state verified in handler)
    "/shopify/oauth/callback",
    "/api/shopify/oauth/callback",
    "/shopify/webhooks",
    "/api/shopify/webhooks",
    "/shopify/health",
    "/api/shopify/health",
    // Meta social inbox: webhook (X-Hub-Signature-256 verified) and OAuth callback (signed state)
    "/social-inbox/webhook",
    "/api/social-inbox/webhook",
    "/social-inbox/callback",
    "/api/social-inbox/callback",
    "/social-inbox/public-catchup",
    "/api/social-inbox/public-catchup",
    // SMS worker routes (public, company_id query — same pattern as whatsapp_message)
    "/sms_message/on-hold",
    "/api/sms_message/on-hold",
    "/sms_messages/on-hold",
    "/api/sms_messages/on-hold",
    "/sms_message/list-on-hold",
    "/api/sms_message/list-on-hold",
    "/sms_messages/list-on-hold",
    "/api/sms_messages/list-on-hold",
    "/sms_message/fetch-random",
    "/api/sms_message/fetch-random",
    "/sms_messages/fetch-random",
    "/api/sms_messages/fetch-random",
    /^\/sms_message\/mark-sent\/.*/,
    /^\/api\/sms_message\/mark-sent\/.*/,
    /^\/sms_messages\/mark-sent\/.*/,
    /^\/api\/sms_messages\/mark-sent\/.*/,
    // Chat insert authenticates via :pos_auth_token in the URL
    /^\/chat\/create\/[^/]+$/,
    /^\/api\/chat\/create\/[^/]+$/,
    /^\/chats\/create\/[^/]+$/,
    /^\/api\/chats\/create\/[^/]+$/,
    /^\/chat\/create\/[^/]+\/swap$/,
    /^\/api\/chat\/create\/[^/]+\/swap$/,
    /^\/chats\/create\/[^/]+\/swap$/,
    /^\/api\/chats\/create\/[^/]+\/swap$/,
    // Chat worker routes (public, company_id query)
    "/chat/last",
    "/api/chat/last",
    "/chats/last",
    "/api/chats/last",
    /^\/chat\/last\/[^/]+$/,
    /^\/api\/chat\/last\/[^/]+$/,
    /^\/chats\/last\/[^/]+$/,
    /^\/api\/chats\/last\/[^/]+$/,
    "/chat/fetch-random",
    "/api/chat/fetch-random",
    "/chats/fetch-random",
    "/api/chats/fetch-random",
    "/chat/can-send-unknown",
    "/api/chat/can-send-unknown",
    "/chats/can-send-unknown",
    "/api/chats/can-send-unknown",
    "/chat/reset-unknown-usage",
    "/api/chat/reset-unknown-usage",
    "/chats/reset-unknown-usage",
    "/api/chats/reset-unknown-usage",
    "/chat/reset-unknown-usage-only",
    "/api/chat/reset-unknown-usage-only",
    "/chats/reset-unknown-usage-only",
    "/api/chats/reset-unknown-usage-only",
    /^\/chat\/mark-sent\/.*/,
    /^\/api\/chat\/mark-sent\/.*/,
    /^\/chats\/mark-sent\/.*/,
    /^\/api\/chats\/mark-sent\/.*/,
    /^\/chat\/mark-not-available\/.*/,
    /^\/api\/chat\/mark-not-available\/.*/,
    /^\/chats\/mark-not-available\/.*/,
    /^\/api\/chats\/mark-not-available\/.*/,
    /^\/uploads\/.*/,
    /^\/api\/uploads\/.*/,
    /^\/public\/.*/,
    /^\/api\/public\/.*/,
    // Recent line-item product_ids (public; all companies)
    "/product/recent-product-ids",
    "/api/product/recent-product-ids",
    // Public guest storefront (`controllers/shop.js`)
    "/shop",
    "/api/shop",
    /^\/shop\/.*/,
    /^\/api\/shop\/.*/,
  ];

  const pathCandidates = [
    req.path,
    `${req.baseUrl || ""}${req.path || ""}`,
    (req.originalUrl || "").split("?")[0],
  ].filter(Boolean);
  const normalizedCandidates = [
    ...new Set(pathCandidates.map((p) => stripBasePath(p))),
  ];
  const allPathCandidates = [...pathCandidates, ...normalizedCandidates];

  const isDarazTokenPublicPath = allPathCandidates.some((p) =>
    /\/integration\/daraz\/(authorize-url|generate-token|refresh-token|refresh-tokens-cron|callback)/.test(
      String(p || ""),
    ),
  );

  // Check if current route should be public
  const isPublicRoute =
    isDarazTokenPublicPath ||
    publicRoutePatterns.some((pattern) => {
    const candidates = allPathCandidates;
    if (typeof pattern === "string") {
      return candidates.some((p) => p === pattern || p === withBasePath(pattern));
    }
    if (pattern instanceof RegExp) {
      return candidates.some((p) => pattern.test(p));
    }
    return false;
  });

  if (pathCandidates.some((p) => p.includes("/user/user_company"))) {
    console.log("🔍 Route check:", pathCandidates, "isPublicRoute:", isPublicRoute);
  }

  if (isPublicRoute) {
    console.log("✅ Public route - skipping auth check:", req.path);
    // Log public route access
    logApiRequest(req, null);
    return next();
  }

  if (!authorizationHeaderValue) {
    return res.status(401).json({
      success: false,
      error: "Authorization header is required",
      message: "Please provide authorization token in the header",
    });
  }

  // Extract token from "Bearer TOKEN" format or just use the token directly
  const token =
    authorizationHeaderValue.startsWith("Bearer ") ?
      authorizationHeaderValue.split("Bearer ")[1]
    : authorizationHeaderValue;

  const user = await hydrateUserFromToken(token);

  if (!user) {
    return res.status(401).json({
      success: false,
      error: "Invalid or expired token",
      message: "Please provide a valid authorization token",
    });
  }

  req.user = user;

  // List/cache routes log API vs Cache in runCachedListHandler or company cache handlers.
  if (!shouldDeferListAccessLogToHandler(req)) {
    logApiRequest(req, user);
  }

  return next();
}

function restrictTo(roles) {
  return function (req, res, next) {
    if (!req.user) return res.redirect(withBasePath("/login/admin"));

    console.log("Current user : " + req.user.email, req.user.role);

    // Check if user has any of the required roles (user.role is an array)
    const userHasRole = req.user.role.some((userRole) =>
      roles.includes(userRole),
    );
    if (!userHasRole) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Insufficient privileges.",
        required: roles,
        current: req.user.role,
      });
    }

    return next();
  };
}

async function restrictToLoginUserOnly(req, res, next) {
  //
  // To access a specific cookie, e.g., uid:
  //   console.log("uid", req.cookies.uid);

  // const userUid = req.cookies.uid;
  const userUid = req.headers["authorization"];
  console.log("Authorization", req.headers);
  if (!userUid) return res.redirect("/login");
  const token = userUid.split("Bearer ")[1];
  const user = await hydrateUserFromToken(token);
  if (!user) return res.redirect("/login");
  req.user = user;
  next();
}

module.exports = {
  // restrictToLoginUserOnly,
  checkHeaderAuthentication,
  checkForAuthentication,
  restrictTo,
  hydrateUserFromToken,
};
