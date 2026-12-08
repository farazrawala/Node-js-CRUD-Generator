/**
 * Dynamic Route Generator
 * Automatically generates CRUD routes for all models
 */

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const {
  handleGenericCreate,
  handleGenericUpdate,
  handleGenericSoftDelete,
  handleGenericRestore,
  handleGenericGetById,
  handleGenericGetAll,
  parseSearchFieldsFromQuery,
  buildPopulateFromQuery,
  getModelFromController,
  shouldTreatQueryKeyAsPopulateOnly,
  coalesceObjectId,
  applyIncludeExcludeIdQueryFilter,
  INCLUDE_EXCLUDE_ID_QUERY_KEYS,
} = require("./modelHelper");
const {
  runCachedListHandler,
  invalidateModuleListCachesForReq,
} = require("./redisCache");
const { applyLogsTagQueryFilter } = require("./logsListFilter");

const RESERVED_QUERY_KEYS = new Set([
  "limit",
  "skip",
  "search",
  "searchFields",
  "populate",
  "sort",
  "sortBy",
  "sortOrder",
  "page",
  "deleted",
  "include_inactive",
  "include_deleted",
  "role",
  "duplicate_phone",
  "tag",
  "integration_id",
  "integrationId",
  "daraz_roots",
  ...INCLUDE_EXCLUDE_ID_QUERY_KEYS,
]);

function parseQueryValue(raw) {
  if (raw === undefined || raw === null) return raw;
  if (Array.isArray(raw)) return raw.map(parseQueryValue);
  const str = String(raw).trim();
  if (str.includes(",")) {
    return str
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (str === "true") return true;
  if (str === "false") return false;
  if (str !== "" && !Number.isNaN(Number(str))) return Number(str);
  return str;
}

/** Tenant id for filters / body when `req.user.company_id` is populated `{ _id, ... }` or raw ObjectId. */
function tenantCompanyIdFromUser(user) {
  if (!user?.company_id) return null;
  return coalesceObjectId(user.company_id);
}

/**
 * Tenant scope for CRUD filters.
 * `company` rows: root tenant has unset `company_id`; branches point at parent via `company_id`.
 */
function applyTenantFilterForModel(filter, modelName, tenantCo) {
  if (!tenantCo) return filter;
  if (modelName === "company") {
    filter.$or = [{ _id: tenantCo }, { company_id: tenantCo }];
  } else {
    filter.company_id = tenantCo;
  }
  return filter;
}

function userRolesList(user) {
  if (!user?.role) return [];
  return Array.isArray(user.role) ? user.role : [user.role];
}

function permissionFlagTruthy(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

/** ADMIN role or `users.edit` permission may PATCH another user's id from the URL. */
function userCanManageOtherUsers(user) {
  if (!user) return false;
  const roles = userRolesList(user);
  if (roles.some((r) => String(r).toUpperCase() === "ADMIN")) return true;

  const perms = user.permissions;
  if (!perms) return false;

  const usersPerm =
    perms instanceof Map ? perms.get("users") : perms.users;
  if (!usersPerm) return false;
  if (usersPerm instanceof Map) {
    return permissionFlagTruthy(usersPerm.get("edit"));
  }
  return permissionFlagTruthy(usersPerm.edit);
}

/**
 * Self-service profile edits always target the logged-in user.
 * Admins / users with `users.edit` keep the URL `:id` (POS user management).
 */
function resolveUserUpdateTargetId(req) {
  const loginUserId = req.user?._id
    ? String(coalesceObjectId(req.user._id))
    : "";
  const urlId = req.params.id ? String(req.params.id) : "";

  if (!loginUserId) return urlId;
  if (!urlId || urlId === loginUserId) return loginUserId;
  if (userCanManageOtherUsers(req.user)) return urlId;
  return loginUserId;
}

/** `amount_gt=0` → `{ amount: { $gt: 0 } }` (see getAll / get-all-active query strings). */
const QUERY_RANGE_FIELD_RE = /^([a-zA-Z][a-zA-Z0-9_]*)_(gt|gte|lt|lte)$/;

function applyQueryFilters(baseFilter, query = {}, modelName = null) {
  const filter = { ...baseFilter };
  let Model = null;
  if (modelName) {
    try {
      Model = getModelFromController(modelName);
    } catch (_) {
      Model = null;
    }
  }
  Object.keys(query).forEach((key) => {
    if (RESERVED_QUERY_KEYS.has(key)) return;
    if (shouldTreatQueryKeyAsPopulateOnly(Model, modelName, key, query[key])) {
      return;
    }

    const rangeMatch = key.match(QUERY_RANGE_FIELD_RE);
    if (rangeMatch) {
      const field = rangeMatch[1];
      const op = `$${rangeMatch[2]}`;
      const parsed = parseQueryValue(query[key]);
      const num = Number(parsed);
      if (!Number.isFinite(num)) return;
      const existing = filter[field];
      const isOperatorBucket =
        existing &&
        typeof existing === "object" &&
        !Array.isArray(existing) &&
        !(existing instanceof Date) &&
        !mongoose.Types.ObjectId.isValid(String(existing));
      if (isOperatorBucket) {
        filter[field] = { ...existing, [op]: num };
      } else if (existing === undefined || existing === null) {
        filter[field] = { [op]: num };
      }
      return;
    }

    const parsed = parseQueryValue(query[key]);
    if (parsed === "" || parsed === undefined) return;
    if (Array.isArray(parsed)) {
      filter[key] = { $in: parsed };
      return;
    }
    filter[key] = parsed;
  });
  return filter;
}

/**
 * chat list: ?number=923… matches from_user_id OR to_user_id (PK phone variants).
 * Removes literal `number`/`phone` keys that are not schema fields on chat.
 */
/**
 * Category list: `?integration_id=<id>` keeps categories with an active
 * sync_category row for that store. `integration_id=none` keeps categories
 * that are not actively linked to any store.
 */
async function applyCategoryIntegrationFilter(filter, query = {}, companyId) {
  const raw = String(query.integration_id ?? query.integrationId ?? "").trim();
  if (!raw || raw.toLowerCase() === "all") return { filter, error: null };

  const SyncCategory = require("../models/sync_category");
  const notDeleted = {
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  };
  const baseMatch = {
    status: "active",
    ...notDeleted,
    ...(companyId ? { company_id: companyId } : {}),
  };

  if (raw.toLowerCase() === "none" || raw.toLowerCase() === "unlinked") {
    const linked = await SyncCategory.distinct("category_id", baseMatch);
    filter._id = { $nin: linked.filter(Boolean) };
    return { filter, error: null };
  }

  const integrationOid = coalesceObjectId(raw);
  if (
    !integrationOid ||
    !mongoose.Types.ObjectId.isValid(String(integrationOid))
  ) {
    return {
      filter,
      error: {
        success: false,
        status: 400,
        error: "Invalid integration_id",
        message: "integration_id must be a valid 24-character ObjectId",
      },
    };
  }

  const linked = await SyncCategory.distinct("category_id", {
    ...baseMatch,
    integration_id: integrationOid,
  });
  filter._id = { $in: linked.filter(Boolean) };
  return { filter, error: null };
}

function applyChatNumberQueryFilter(filter, query = {}) {
  const raw = query?.number ?? query?.phone;
  if (raw == null || String(raw).trim() === "") {
    return filter;
  }

  delete filter.number;
  delete filter.phone;

  let digits = String(raw).trim().replace(/\D/g, "");
  if (!digits) return filter;
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `92${digits.slice(1)}`;
  if (
    !digits.startsWith("92") &&
    digits.length === 10 &&
    digits.startsWith("3")
  ) {
    digits = `92${digits}`;
  }

  const variants = new Set([digits, String(raw).trim()]);
  if (digits.startsWith("92") && digits.length >= 12) {
    variants.add(`0${digits.slice(2)}`);
    variants.add(digits.slice(2));
  }
  const list = [...variants].filter(Boolean);
  if (list.length === 0) return filter;

  const numberClause = {
    $or: [
      { from_user_id: { $in: list } },
      { to_user_id: { $in: list } },
    ],
  };

  if (filter.$and && Array.isArray(filter.$and)) {
    filter.$and.push(numberClause);
  } else if (filter.$or) {
    filter.$and = [{ $or: filter.$or }, numberClause];
    delete filter.$or;
  } else {
    filter.$or = numberClause.$or;
  }
  return filter;
}

/**
 * `?role=CUSTOMER` or `?role=customer` on user list routes.
 * `role` is stored as a string array; equality matches docs that include the role.
 */
function applyUserRoleQueryFilter(filter, query, modelName) {
  if (modelName !== "user") {
    return { filter, error: null };
  }
  const raw = query?.role;
  if (raw == null || String(raw).trim() === "") {
    return { filter, error: null };
  }

  let allowed = ["USER", "ADMIN", "VENDOR", "CUSTOMER"];
  try {
    const User = getModelFromController("user");
    if (Array.isArray(User.USER_ROLE_VALUES) && User.USER_ROLE_VALUES.length) {
      allowed = User.USER_ROLE_VALUES;
    }
  } catch (_) {
    /* keep default */
  }

  const roles = (
    Array.isArray(raw) ? raw : String(raw).split(",")
  )
    .map((s) => String(s).trim().toUpperCase())
    .filter(Boolean);
  const valid = roles.filter((r) => allowed.includes(r));
  if (valid.length === 0) {
    return {
      filter,
      error: {
        success: false,
        status: 400,
        error: "Invalid role",
        message: `role must be one of: ${allowed.join(", ")}`,
        allowed,
      },
    };
  }

  return {
    filter: {
      ...filter,
      role: valid.length === 1 ? valid[0] : { $in: valid },
    },
    error: null,
  };
}

function buildSortFromQuery(query = {}, fallback = { createdAt: -1 }) {
  const sortBy = typeof query.sortBy === "string" ? query.sortBy.trim() : "";
  const sortOrderRaw =
    typeof query.sortOrder === "string" ?
      query.sortOrder.trim().toLowerCase()
    : "";
  if (!sortBy) {
    return fallback;
  }
  const direction = sortOrderRaw === "asc" || sortOrderRaw === "1" ? 1 : -1;
  return { [sortBy]: direction };
}

/** Standalone MongoDB has no replica-set transactions — session-based ops fail until we retry without `session`. */
function mongoTransactionsProbablyUnsupported(err, handlerFailureDetails = "") {
  const combined = [
    err?.message,
    err?.details,
    handlerFailureDetails,
    String(err?.code ?? ""),
  ]
    .filter(Boolean)
    .join(" ");
  return /replica set|Transaction numbers|Sessions are not supported|transaction.*not supported|multidocument transaction|cannot use session|Snapshot session|IllegalOperation/i.test(
    combined,
  );
}

/**
 * Error that aborts the transaction but keeps the handler's own response (status,
 * readable `message`, field `details`) instead of a 500 with `String(details)`
 * — an array of field errors stringified to "[object Object]".
 */
function handlerFailureError(out, fallbackMessage) {
  const message =
    (typeof out?.message === "string" && out.message) ||
    (typeof out?.details === "string" && out.details) ||
    (typeof out?.error === "string" && out.error) ||
    fallbackMessage;
  const e = new Error(message);
  e.handlerResponse = { ...out, message };
  return e;
}

/**
 * Run `fn(session)` inside a Mongo transaction; if the deployment does not support
 * transactions, retry `fn(null)` once without a session.
 * Pass `req` so the retry sees the original body: the generic handlers consume keys
 * (e.g. multiselect `role[0]`), and a retry on the mutated body silently saved
 * new customers with the default `["USER"]` role.
 */
async function withTxnFallback(fn, req = null) {
  const bodySnapshot =
    req?.body && typeof req.body === "object" ? { ...req.body } : null;
  try {
    return await mongoose.connection.transaction((session) => fn(session));
  } catch (err) {
    if (err.retryWithoutSession || mongoTransactionsProbablyUnsupported(err)) {
      console.warn(
        "[dynamicRoute] Mongo transactions unavailable; retrying without session:",
        err.message,
      );
      if (bodySnapshot) req.body = { ...bodySnapshot };
      return fn(null);
    }
    throw err;
  }
}

/**
 * Get all model names from the models directory
 */
function getAllModels() {
  const modelsDir = path.join(__dirname, "..", "models");
  const modelFiles = fs
    .readdirSync(modelsDir)
    .filter((file) => file.endsWith(".js"));
  return modelFiles.map((file) => file.replace(".js", ""));
}

/**
 * Generate controller functions dynamically for a model
 */
function generateControllerFunctions(modelName) {
  return {
    // Create
    create: async (req, res) => {
      console.log(
        `🚀 ${modelName} create called with req.user:`,
        req.user ?
          {
            _id: req.user._id,
            email: req.user.email,
            company_id: req.user.company_id,
          }
        : "NO USER",
      );

      if (!req.body || typeof req.body !== "object") {
        return res.status(400).json({
          success: false,
          status: 400,
          error: "Request body is required",
        });
      }

      // Always add company_id to req.body if user has one
      const tenantCo = tenantCompanyIdFromUser(req.user);
      if (tenantCo) {
        req.body.company_id = tenantCo;
        console.log(`🔍 Adding company_id to ${modelName} create:`, tenantCo);
      } else {
        console.log(
          `⚠️  No company_id found in req.user for ${modelName} create`,
        );
      }

      // `assets` requires user_id — default to authenticated user
      if (modelName === "assets" && req.user?._id && !req.body.user_id) {
        req.body.user_id = req.user._id;
      }

      const userControllerPath = path.join(
        __dirname,
        "..",
        "controllers",
        "user",
      );

      const afterCreate = async (record, req, session) => {
        // When creating a company, link the creator user to the new tenant root (`user.company_id`).
        // `Company.company_id` on the schema is an optional **parent** ref (branch rows); generic create may set it from `req.user.company_id` above for subsidiary flows.
        if (modelName === "company" && req.user && req.user._id) {
          try {
            const UserModel = require(
              path.join(__dirname, "..", "models", "user"),
            );
            await UserModel.findByIdAndUpdate(
              req.user._id,
              { company_id: record._id },
              { new: true, ...(session ? { session } : {}) },
            );
            console.log(
              `🔗 Linked user ${req.user._id} to company ${record._id}`,
            );
          } catch (linkErr) {
            console.error(
              `⚠️ Failed to link user to company after create:`,
              linkErr.message,
            );
          }
        }

        if (modelName === "user") {
          try {
            const { postTransactionsForUserInitialBalance } = require(
              userControllerPath,
            );
            await postTransactionsForUserInitialBalance(record, req, session);
          } catch (glErr) {
            console.error(
              `⚠️ postTransactionsForUserInitialBalance:`,
              glErr.message,
            );
            throw glErr;
          }
          try {
            const { syncDefaultVendorFlag } = require("./userDefaultVendor");
            await syncDefaultVendorFlag(record, session);
          } catch (syncErr) {
            console.error(
              "⚠️ syncDefaultVendorFlag after user create:",
              syncErr.message,
            );
            throw syncErr;
          }
        }

        console.log(`✅ ${modelName} created successfully:`, record._id);
      };

      const beforeCreate =
        modelName === "user"
          ? async (modelData) => {
              const {
                validateDefaultVendorFlag,
                assertUniqueUserPhone,
              } = require("./userDefaultVendor");
              const flagError = validateDefaultVendorFlag(modelData, modelData);
              if (flagError) return flagError;
              return assertUniqueUserPhone(modelData, null);
            }
          : modelName === "sync_product"
            ? async (modelData, req) => {
                const {
                  findIntegrationIfActive,
                  logIntegrationInactiveSkip,
                } = require("./integrationActiveGuard");
                const active = await findIntegrationIfActive(
                  modelData.integration_id,
                  modelData.company_id || req?.user?.company_id,
                );
                if (!active) {
                  await logIntegrationInactiveSkip(req, {
                    action: "sync_product/create",
                    integrationId: modelData.integration_id,
                    companyId: modelData.company_id || req?.user?.company_id,
                    productId: modelData.product_id,
                    createdBy: req?.user?._id,
                    message:
                      "Skipped POST /api/sync_product/create: integration is inactive",
                    extra: { source: "sync_product/create" },
                  });
                  return {
                    success: false,
                    status: 400,
                    error: "Integration inactive",
                    message:
                      "Cannot create sync_product mapping: integration is inactive.",
                    code: "INTEGRATION_INACTIVE",
                  };
                }
                return undefined;
              }
          : null;

      try {
        if (modelName === "user") {
          const response = await withTxnFallback(async (session) => {
            const out = await handleGenericCreate(req, modelName, {
              ...(session ? { session } : {}),
              beforeCreate,
              afterCreate,
            });
            if (!out.success) {
              const det = String(out.details || "");
              if (
                session &&
                mongoTransactionsProbablyUnsupported({ message: det }, det)
              ) {
                const e = new Error(det);
                e.retryWithoutSession = true;
                throw e;
              }
              throw handlerFailureError(out, "User create failed");
            }
            return out;
          }, req);
          return res.status(response.status).json(response);
        }

        const response = await handleGenericCreate(req, modelName, {
          beforeCreate: beforeCreate || undefined,
          afterCreate,
        });
        return res.status(response.status).json(response);
      } catch (err) {
        if (err.handlerResponse) {
          return res
            .status(err.handlerResponse.status || 400)
            .json(err.handlerResponse);
        }
        console.error(`❌ ${modelName} create error:`, err.message);
        return res.status(500).json({
          success: false,
          message: err.message || "Create transaction aborted",
        });
      }
    },

    // Update
    update: async (req, res) => {
      const filter = {};

      if (modelName === "user" && req.user?._id) {
        const resolvedId = resolveUserUpdateTargetId(req);
        if (String(req.params.id) !== resolvedId) {
          console.log(
            `🔁 user update: target _id ${resolvedId} (URL had ${req.params.id})`,
          );
        }
        req.params.id = resolvedId;
      }

      const tenantCo = tenantCompanyIdFromUser(req.user);
      if (tenantCo) {
        applyTenantFilterForModel(filter, modelName, tenantCo);
        console.log(`🔍 Filtering ${modelName} update by tenant:`, tenantCo);
      }

      const userControllerPath = path.join(
        __dirname,
        "..",
        "controllers",
        "user",
      );

      const updateOptions = {
        excludeFields: ["password"], // Don't return password in response
        filter: filter,
      };

      const priorBeforeUpdate = updateOptions.beforeUpdate;
      updateOptions.beforeUpdate = async (updateData, req, existingRecord) => {
        if (modelName === "user") {
          const rawPassword = req.body?.password;
          if (rawPassword != null && String(rawPassword).trim()) {
            const salt = await bcrypt.genSalt(10);
            updateData.password = await bcrypt.hash(
              String(rawPassword).trim(),
              salt,
            );
          }
          const {
            validateDefaultVendorFlag,
            assertUniqueUserPhone,
          } = require("./userDefaultVendor");
          const flagError = validateDefaultVendorFlag(
            updateData,
            existingRecord,
          );
          if (flagError) {
            throw new Error(flagError.message);
          }
          const phoneError = await assertUniqueUserPhone(
            updateData,
            existingRecord,
          );
          if (phoneError) {
            throw new Error(phoneError.message);
          }
        } else if (
          // handleGenericUpdate strips `password` by default; re-apply for
          // credential models (courier, integration, etc.) when provided.
          req.body?.password != null &&
          String(req.body.password).trim() !== ""
        ) {
          updateData.password = String(req.body.password).trim();
        }
        if (priorBeforeUpdate) {
          await priorBeforeUpdate(updateData, req, existingRecord);
        }
      };

      const priorAfterUpdate = updateOptions.afterUpdate;
      updateOptions.afterUpdate = async (
        updatedRecord,
        req,
        existingRecord,
        session,
      ) => {
        if (modelName === "user") {
          try {
            const { reconcileUserInitialBalanceOnUpdate } = require(
              userControllerPath,
            );
            await reconcileUserInitialBalanceOnUpdate(
              updatedRecord,
              req,
              existingRecord,
              session,
            );
          } catch (e) {
            console.error("⚠️ reconcileUserInitialBalanceOnUpdate:", e.message);
            throw e;
          }
          try {
            const { syncDefaultVendorFlag } = require("./userDefaultVendor");
            await syncDefaultVendorFlag(updatedRecord, session);
          } catch (syncErr) {
            console.error(
              "⚠️ syncDefaultVendorFlag after user update:",
              syncErr.message,
            );
            throw syncErr;
          }
        }
        if (priorAfterUpdate) {
          await priorAfterUpdate(updatedRecord, req, existingRecord, session);
        }
      };

      try {
        if (modelName === "user") {
          const response = await withTxnFallback(async (session) => {
            const out = await handleGenericUpdate(req, modelName, {
              ...updateOptions,
              ...(session ? { session } : {}),
            });
            if (!out.success) {
              const det = String(out.details || "");
              if (
                session &&
                mongoTransactionsProbablyUnsupported({ message: det }, det)
              ) {
                const e = new Error(det);
                e.retryWithoutSession = true;
                throw e;
              }
              throw handlerFailureError(out, "User update failed");
            }
            return out;
          }, req);
          return res.status(response.status).json(response);
        }

        const response = await handleGenericUpdate(
          req,
          modelName,
          updateOptions,
        );
        return res.status(response.status).json(response);
      } catch (err) {
        if (err.handlerResponse) {
          return res
            .status(err.handlerResponse.status || 400)
            .json(err.handlerResponse);
        }
        console.error(`❌ ${modelName} update error:`, err.message);
        return res.status(500).json({
          success: false,
          message: err.message || "Update transaction aborted",
        });
      }
    },

    // Get by ID
    getById: async (req, res) => {
      const filter = {};

      const tenantCo = tenantCompanyIdFromUser(req.user);
      if (tenantCo) {
        applyTenantFilterForModel(filter, modelName, tenantCo);
        console.log(`🔍 Filtering ${modelName} getById by tenant:`, tenantCo);
      }

      const response = await handleGenericGetById(req, modelName, {
        excludeFields: ["password"], // Don't exclude any fields except password
        filter: filter,
      });
      return res.status(response.status).json(response);
    },

    // Get all
    getAll: async (req, res) => {
      return runCachedListHandler(req, res, {
        module: modelName,
        action: "get-all",
        fetch: async () => {
          let filter = { deletedAt: null };

          const tenantCo = tenantCompanyIdFromUser(req.user);
          if (tenantCo) {
            applyTenantFilterForModel(filter, modelName, tenantCo);
            console.log(`🔍 Filtering ${modelName} getAll by tenant:`, tenantCo);
          }
          filter = applyQueryFilters(filter, req.query, modelName);
          if (modelName === "chat") {
            filter = applyChatNumberQueryFilter(filter, req.query);
          }
          if (modelName === "category") {
            const rootsOnly =
              req.query.daraz_roots === "1" || req.query.daraz_roots === "true";
            if (rootsOnly) {
              filter.$and = [
                ...(Array.isArray(filter.$and) ? filter.$and : []),
                { description: { $regex: "^[^>]+$" } },
              ];
            }
            const integrationFilter = await applyCategoryIntegrationFilter(
              filter,
              req.query,
              tenantCo,
            );
            if (integrationFilter.error) return integrationFilter.error;
            filter = integrationFilter.filter;
          }
          const roleFilter = applyUserRoleQueryFilter(
            filter,
            req.query,
            modelName,
          );
          if (roleFilter.error) {
            return roleFilter.error;
          }
          filter = roleFilter.filter;
          filter = applyIncludeExcludeIdQueryFilter(filter, req.query);
          if (modelName === "logs") {
            filter = applyLogsTagQueryFilter(filter, req.query);
          }
          const sort = buildSortFromQuery(req.query, { createdAt: -1 });

          return handleGenericGetAll(req, modelName, {
            excludeFields: ["password"], // Don't exclude any fields except password
            sort,
            limit: req.query.limit ? parseInt(req.query.limit) : null,
            skip: req.query.skip ? parseInt(req.query.skip) : 0,
            filter: filter,
            search: req.query.search,
            searchFields: parseSearchFieldsFromQuery(req.query.searchFields),
            populate: buildPopulateFromQuery(req.query, modelName),
          });
        },
      });
    },

    // Get all active (if status field exists)
    getAllActive: async (req, res) => {
      return runCachedListHandler(req, res, {
        module: modelName,
        action: "get-all-active",
        fetch: async () => {
          // `user`: "active" = not soft-deleted and not explicitly `inactive` (legacy docs may omit `status`).
          // Pass `?include_inactive=true` to list every non-deleted user for the tenant (admin-style directory).
          // Integrations list passes `?include_deleted=1` so soft-deleted stores stay on the page.
          const includeDeleted =
            modelName === "integration" &&
            (req.query.include_deleted === "true" || req.query.include_deleted === "1");
          const includeInactive =
            req.query.include_inactive === "true" || req.query.include_inactive === "1";
          let filter = includeDeleted
            ? {
                $or: [
                  includeInactive
                    ? { deletedAt: null }
                    : { deletedAt: null, status: "active" },
                  { deletedAt: { $ne: null } },
                ],
              }
            : { deletedAt: null };
          if (!includeDeleted && modelName === "user") {
            if (!includeInactive) {
              filter.status = { $ne: "inactive" };
            }
          } else if (!includeDeleted && modelName === "courier") {
            // Treat missing status as active (rows saved before status was restored).
            filter.$and = [
              ...(Array.isArray(filter.$and) ? filter.$and : []),
              {
                $or: [
                  { status: "active" },
                  { status: { $exists: false } },
                  { status: null },
                ],
              },
            ];
          } else if (
            !includeDeleted &&
            modelName === "integration" &&
            includeInactive
          ) {
            // Integrations page shows inactive rows so the status switch can turn them back on.
          } else if (
            !includeDeleted &&
            modelName !== "user" &&
            modelName !== "sms_message" &&
            modelName !== "whatsapp_message"
          ) {
            filter.status = "active";
          }

          const tenantCo = tenantCompanyIdFromUser(req.user);
          if (tenantCo) {
            applyTenantFilterForModel(filter, modelName, tenantCo);
            console.log(
              `🔍 Filtering ${modelName} getAllActive by tenant:`,
              tenantCo,
            );
          }
          filter = applyQueryFilters(filter, req.query, modelName);
          if (modelName === "chat") {
            filter = applyChatNumberQueryFilter(filter, req.query);
          }
          if (modelName === "category") {
            const rootsOnly =
              req.query.daraz_roots === "1" || req.query.daraz_roots === "true";
            if (rootsOnly) {
              filter.$and = [
                ...(Array.isArray(filter.$and) ? filter.$and : []),
                { description: { $regex: "^[^>]+$" } },
              ];
            }
            const integrationFilter = await applyCategoryIntegrationFilter(
              filter,
              req.query,
              tenantCo,
            );
            if (integrationFilter.error) return integrationFilter.error;
            filter = integrationFilter.filter;
          }
          const roleFilter = applyUserRoleQueryFilter(
            filter,
            req.query,
            modelName,
          );
          if (roleFilter.error) {
            return roleFilter.error;
          }
          filter = roleFilter.filter;
          filter = applyIncludeExcludeIdQueryFilter(filter, req.query);
          if (modelName === "logs") {
            filter = applyLogsTagQueryFilter(filter, req.query);
          }
          if (
            modelName === "user" &&
            (req.query.duplicate_phone === "1" || req.query.duplicate_phone === "true")
          ) {
            const User = require("../models/user");
            const groups = await User.aggregate([
              {
                $match: {
                  ...filter,
                  phone: { $exists: true, $nin: [null, "", "92"] },
                },
              },
              { $group: { _id: "$phone", count: { $sum: 1 } } },
              { $match: { count: { $gte: 2 } } },
            ]);
            const phones = groups.map((row) => row._id).filter(Boolean);
            filter.phone = { $in: phones.length ? phones : ["__none__"] };
          }
          const sort = buildSortFromQuery(req.query, { createdAt: -1 });

          return handleGenericGetAll(req, modelName, {
            filter: filter,
            excludeFields: ["password"],
            sort,
            limit: req.query.limit ? parseInt(req.query.limit) : null,
            skip: req.query.skip ? parseInt(req.query.skip) : 0,
            search: req.query.search,
            searchFields: parseSearchFieldsFromQuery(req.query.searchFields),
            populate: buildPopulateFromQuery(req.query, modelName),
          });
        },
      });
    },

    // Get soft-deleted rows (`deletedAt` set). Must be registered before `/get/:id`.
    getDeleted: async (req, res) => {
      return runCachedListHandler(req, res, {
        module: modelName,
        action: "get-deleted",
        fetch: async () => {
          let filter = { deletedAt: { $exists: true, $ne: null } };

          const tenantCo = tenantCompanyIdFromUser(req.user);
          if (tenantCo) {
            applyTenantFilterForModel(filter, modelName, tenantCo);
          }
          filter = applyQueryFilters(filter, req.query, modelName);
          if (modelName === "chat") {
            filter = applyChatNumberQueryFilter(filter, req.query);
          }
          if (modelName === "category") {
            const rootsOnly =
              req.query.daraz_roots === "1" || req.query.daraz_roots === "true";
            if (rootsOnly) {
              filter.$and = [
                ...(Array.isArray(filter.$and) ? filter.$and : []),
                { description: { $regex: "^[^>]+$" } },
              ];
            }
            const integrationFilter = await applyCategoryIntegrationFilter(
              filter,
              req.query,
              tenantCo,
            );
            if (integrationFilter.error) return integrationFilter.error;
            filter = integrationFilter.filter;
          }
          const roleFilter = applyUserRoleQueryFilter(
            filter,
            req.query,
            modelName,
          );
          if (roleFilter.error) {
            return roleFilter.error;
          }
          filter = roleFilter.filter;
          filter = applyIncludeExcludeIdQueryFilter(filter, req.query);
          if (modelName === "logs") {
            filter = applyLogsTagQueryFilter(filter, req.query);
          }
          const sort = buildSortFromQuery(req.query, {
            deletedAt: -1,
            createdAt: -1,
          });

          return handleGenericGetAll(req, modelName, {
            excludeFields: ["password"],
            sort,
            limit: req.query.limit ? parseInt(req.query.limit) : null,
            skip: req.query.skip ? parseInt(req.query.skip) : 0,
            filter,
            search: req.query.search,
            searchFields: parseSearchFieldsFromQuery(req.query.searchFields),
            populate: buildPopulateFromQuery(req.query, modelName),
          });
        },
      });
    },

    restore: async (req, res) => {
      const filter = {};
      const tenantCo = tenantCompanyIdFromUser(req.user);
      if (tenantCo) {
        applyTenantFilterForModel(filter, modelName, tenantCo);
      }

      const response = await handleGenericRestore(req, modelName, {
        filter,
        excludeFields: ["password"],
        afterRestore: async () => {
          await invalidateModuleListCachesForReq(req, modelName);
        },
      });
      return res.status(response.status).json(response);
    },

    // Delete (soft delete)
    delete: async (req, res) => {
      console.log(`🔐 ${modelName} delete attempt:`, {
        id: req.params.id,
        time: new Date().toISOString(),
      });

      const filter = {};

      const tenantCo = tenantCompanyIdFromUser(req.user);
      if (tenantCo) {
        applyTenantFilterForModel(filter, modelName, tenantCo);
        console.log(`🔍 Filtering ${modelName} delete by tenant:`, tenantCo);
      }

      const response = await handleGenericSoftDelete(req, modelName, {
        filter,
        afterSoftDelete: async () => {
          console.log(`✅ ${modelName} soft deleted successfully.`);
          await invalidateModuleListCachesForReq(req, modelName);
        },
      });
      return res.status(response.status).json(response);
    },
  };
}

/**
 * Build route names for a model (model name + plural alias + optional extras).
 * Example: "order" -> ["order", "orders"]
 * Example: "brands" + routeAliases ["brand"] -> ["brands", "brand"]
 */
function getModelRouteNames(modelName, routeAliases = []) {
  const names = [modelName];
  const pluralName = modelName.endsWith("s") ? modelName : `${modelName}s`;
  if (!names.includes(pluralName)) {
    names.push(pluralName);
  }
  for (const alias of routeAliases) {
    const trimmed = String(alias || "").trim();
    if (trimmed && !names.includes(trimmed)) {
      names.push(trimmed);
    }
  }
  return names;
}

/**
 * Register CRUD routes for a model
 */
function registerModelRoutes(router, modelName, options = {}) {
  const {
    enabled = true, // Whether to enable this route
    excludedRoutes = [], // Routes to exclude (e.g., ['delete'])
    customRoutes = [], // Custom additional routes
    routeAliases = [], // Extra URL prefixes, e.g. brands model → /brand/*
  } = options;

  if (!enabled) {
    console.log(`⚠️  Routes for ${modelName} are disabled`);
    return;
  }

  const controller = generateControllerFunctions(modelName);
  const routeNames = getModelRouteNames(modelName, routeAliases);

  routeNames.forEach((routeName) => {
    // Register standard CRUD routes for singular/plural aliases.
    if (!excludedRoutes.includes("create")) {
      router.post(`/${routeName}/create`, controller.create);
    }

    if (!excludedRoutes.includes("update")) {
      router.patch(`/${routeName}/update/:id`, controller.update);
    }

    if (!excludedRoutes.includes("getDeleted")) {
      router.get(`/${routeName}/get-deleted`, controller.getDeleted);
    }

    if (!excludedRoutes.includes("restore")) {
      router.post(`/${routeName}/restore/:id`, controller.restore);
    }

    if (!excludedRoutes.includes("getById")) {
      router.get(`/${routeName}/get/:id`, controller.getById);
    }

    if (!excludedRoutes.includes("getAll")) {
      router.get(`/${routeName}/get-all`, controller.getAll);
    }

    if (!excludedRoutes.includes("getAllActive")) {
      router.get(`/${routeName}/get-all-active`, controller.getAllActive);
    }

    if (!excludedRoutes.includes("delete")) {
      router.delete(`/${routeName}/delete/:id`, controller.delete);
    }
  });

  // Register custom routes
  customRoutes.forEach((route) => {
    if (route.method && route.path && route.handler) {
      router[route.method.toLowerCase()](route.path, route.handler);
      console.log(`✅ Registered custom route: ${route.method} ${route.path}`);
    }
  });

  const routeSummary = routeNames.map((name) => `/${name}`).join(", ");
  console.log(
    `✅ Registered ${modelName} routes for ${routeSummary}: POST /create, PATCH /update/:id, GET /get/:id, GET /get-all, GET /get-all-active, DELETE /delete/:id`,
  );
}

/**
 * Register routes for all models in the models directory
 * @param {Object} router - Express router instance
 * @param {Object} options - Configuration options
 */
function registerAllModelRoutes(router, options = {}) {
  const {
    excludedModels = [], // Models to exclude from automatic registration
    modelConfigs = {}, // Per-model configurations
    enabled = true, // Global enable/disable
  } = options;

  if (!enabled) {
    console.log("⚠️  Dynamic route registration is disabled");
    return;
  }

  const allModels = getAllModels();
  console.log(
    `\n🚀 Starting dynamic route registration for ${allModels.length} models...\n`,
  );

  allModels.forEach((modelName) => {
    // Skip excluded models
    if (excludedModels.includes(modelName)) {
      console.log(`⏭️  Skipping ${modelName} (in excluded list)`);
      return;
    }

    // Get model-specific configuration
    const modelConfig = modelConfigs[modelName] || {};

    // Register routes for this model
    registerModelRoutes(router, modelName, modelConfig);
  });

  console.log(`\n✅ Dynamic route registration completed!\n`);
}

module.exports = {
  getAllModels,
  getModelRouteNames,
  generateControllerFunctions,
  registerModelRoutes,
  registerAllModelRoutes,
};
