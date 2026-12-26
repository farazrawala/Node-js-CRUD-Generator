const mongoose = require("mongoose");
const User = require("../models/user");
const Company = require("../models/company");
const {
  handleGenericCreate,
  handleGenericUpdate,
  handleGenericGetById,
  handleGenericGetAll,
  applyIncludeExcludeIdQueryFilter,
  coalesceObjectId,
} = require("../utils/modelHelper");
const {
  invalidateAllListCacheForReq,
  invalidateModuleListCachesForReq,
  listAllListCacheForReq,
  resolveCompanyIdFromReq,
} = require("../utils/redisCache");
const {
  listCompanyQueues,
  peekJobs,
  getQueueLength,
  clearQueue,
  enqueueJob,
  normalizeModule,
  isQueueEnabled,
} = require("../utils/redisQueue");
const { logListAccess } = require("../utils/applicationLogs");
const {
  logRollbackFailure,
  serializeErrorForLog,
} = require("../utils/logControllerError");
const {
  isMongoTransactionUnsupportedError,
} = require("../utils/mongoTransactionSupport");

function tenantCompanyIdFromUser(user) {
  if (!user?.company_id) return null;
  return coalesceObjectId(user.company_id);
}

function throwWithGenericFailure(response, fallbackMessage) {
  const err = new Error(
    response?.error || response?.message || fallbackMessage || "Request failed",
  );
  err.statusCode = response?.status || 400;
  err.responseType = response?.type || "validation";
  err.details = response?.details ?? response?.missing ?? response;
  err.clientErrorPayload = response;
  throw err;
}

function companyCreateLogContext(req, extra = {}) {
  return {
    user_id: req.user?._id ?? null,
    company_name: req.body?.company_name,
    parent_company_id: req.body?.company_id,
    ...extra,
  };
}

async function runCompanyCreateWithOptionalTransaction(runFlow) {
  let session = null;
  let txnError = null;
  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await runFlow(session);
    });
  } catch (error) {
    if (isMongoTransactionUnsupportedError(error)) {
      if (session) {
        try {
          session.endSession();
        } catch (_) {
          /* ignore */
        }
        session = null;
      }
      try {
        await runFlow(null);
      } catch (retryError) {
        txnError = retryError;
      }
    } else {
      txnError = error;
    }
  } finally {
    if (session) {
      try {
        session.endSession();
      } catch (_) {
        /* ignore */
      }
    }
  }
  return txnError;
}

async function linkCreatorUserToCompany(userId, companyId, session = null) {
  const userOid = coalesceObjectId(userId);
  const companyOid = coalesceObjectId(companyId);
  if (!userOid || !companyOid) {
    const err = new Error("user_id and company_id are required to link tenant");
    err.statusCode = 400;
    throw err;
  }

  const updated = await User.findByIdAndUpdate(
    userOid,
    { company_id: companyOid },
    { new: true, ...(session ? { session } : {}) },
  );
  if (!updated) {
    const err = new Error("Failed to link user to company after create");
    err.statusCode = 500;
    throw err;
  }
  return updated;
}

async function rollbackCompanyCreate(tracker, req, session = null) {
  const opts = session ? { session } : {};
  const softDeleteSet = { deletedAt: new Date(), status: "inactive" };
  const uid = coalesceObjectId(req.user?._id);
  if (uid) softDeleteSet.updated_by = uid;

  if (tracker.companyId) {
    await Company.updateOne(
      { _id: tracker.companyId },
      { $set: softDeleteSet },
      opts,
    );
  }

  if (tracker.userLinked && tracker.userId) {
    const userSet = {
      company_id: tracker.userCompanyIdBefore ?? null,
    };
    await User.updateOne({ _id: tracker.userId }, { $set: userSet }, opts);
  }

  console.warn(
    `⚠️ company create compensating rollback: company=${tracker.companyId}, user=${tracker.userId}`,
  );
}

/**
 * POST /api/company/create — company row + link creator `user.company_id` atomically.
 */
async function runCompanyCreateBody(req, session, tracker) {
  const tenantCo = tenantCompanyIdFromUser(req.user);
  if (tenantCo) {
    req.body.company_id = tenantCo;
  }

  tracker.create_step = "company";
  const response = await handleGenericCreate(req, "company", {
    ...(session ? { session } : {}),
    afterCreate: async (record, req, sess) => {
      tracker.companyId = record._id;
      if (req.user?._id) {
        tracker.create_step = "link_user";
        await linkCreatorUserToCompany(
          req.user._id,
          record._id,
          sess || session,
        );
        tracker.userLinked = true;
      }
    },
  });

  if (!response?.success) {
    throwWithGenericFailure(response, "Company create failed");
  }

  tracker.create_step = "complete";
  return response;
}

async function companyCreate(req, res) {
  const tracker = {
    create_step: "init",
    companyId: null,
    userId: coalesceObjectId(req.user?._id),
    userCompanyIdBefore: null,
    userLinked: false,
  };

  if (tracker.userId) {
    const userRow = await User.findById(tracker.userId)
      .select("company_id")
      .lean();
    tracker.userCompanyIdBefore = userRow?.company_id ?? null;
  }

  let response = null;
  const txnError = await runCompanyCreateWithOptionalTransaction(
    async (session) => {
      try {
        response = await runCompanyCreateBody(req, session, tracker);
      } catch (stepError) {
        if (!session && (tracker.companyId || tracker.userLinked)) {
          await rollbackCompanyCreate(tracker, req, null);
        }
        throw stepError;
      }
    },
  );

  if (txnError) {
    console.error("❌ companyCreate failed:\n", serializeErrorForLog(txnError));
    await logRollbackFailure(req, txnError, {
      action: "COMPANY CREATE ROLLBACK",
      tags: ["company", "create", "error"],
      fallbackUrl: req.originalUrl || "/api/company/create",
      context: companyCreateLogContext(req, {
        create_step: tracker.create_step,
        company_id: tracker.companyId,
        user_id: tracker.userId,
        prior_user_company_id: tracker.userCompanyIdBefore,
        user_linked: tracker.userLinked,
        execution_mode:
          isMongoTransactionUnsupportedError(txnError) ?
            "no_mongodb_transaction_compensating_rollback"
          : "mongodb_transaction_aborted",
        api_client_error: txnError.clientErrorPayload ?? null,
      }),
      fallbackCompanyId: tracker.userCompanyIdBefore ?? req.user?.company_id,
    });

    if (txnError.clientErrorPayload) {
      return res
        .status(
          txnError.clientErrorPayload.status || txnError.statusCode || 400,
        )
        .json(txnError.clientErrorPayload);
    }
    return res.status(txnError.statusCode || 500).json({
      success: false,
      message: txnError.message || "Company create failed",
      details: txnError.details ?? undefined,
      type: txnError.responseType || "internal",
    });
  }

  await invalidateModuleListCachesForReq(req, "company");

  return res.status(response?.status || 201).json(response);
}

// async function companyCreate(req, res) {
//   const response = await handleGenericCreate(req, "company", {
//     afterCreate: async (record, req) => {
//       console.log("✅ Record created successfully:", record);
//     },
//   });
//   return res.status(response.status).json(response);
// }

// async function companyUpdate(req, res) {
//   const response = await handleGenericUpdate(req, "", {
//     afterUpdate: async (record, req, existingUser) => {
//       console.log("✅ Record updated successfully:", record);
//     },
//   });
//   return res.status(response.status).json(response);
// }

// async function companyUpdate(req, res) {
//   const response = await handleGenericUpdate(req, "company", {
//     excludeFields: ["password"], // Don't return password in response
//     // allowedFields: [] - Empty array means allow all fields except password (dynamic)
//     beforeUpdate: async (updateData, req, existingRecord) => {
//       console.log("🔧 Processing company update...", {
//         companyId: existingRecord._id,
//         currentName: existingRecord.company_name,
//         newName: updateData.company_name,
//         updateFields: Object.keys(updateData),
//       });
//     },
//     afterUpdate: async (record, req, existingRecord) => {
//       console.log("✅ Record updated successfully:", record);
//     },
//   });

//   return res.status(response.status).json(response);
// }

// async function companyById(req, res) {
//   const response = await handleGenericGetById(req, "company", {
//     excludeFields: [], // Don't exclude any fields
//   });
//   return res.status(response.status).json(response);
// }

// async function getAllcompany(req, res) {
//   const response = await handleGenericGetAll(req, "company", {
//     excludeFields: [], // Don't exclude any fields
//     populate: [], // Company model doesn't have user_id field
//     sort: { createdAt: -1 }, // Sort by newest first
//     limit: req.query.limit ? parseInt(req.query.limit) : null, // Support limit from query params
//     skip: req.query.skip ? parseInt(req.query.skip) : 0, // Support skip from query params
//   });
//   return res.status(response.status).json(response);
// }

// async function getallcompanyactive(req, res) {
//   const response = await handleGenericGetAll(req, "company", {
//     filter: { status: "active", deletedAt: null },
//     excludeFields: [], // Don't exclude any fields
//     populate: [], // Company model doesn't have user_id field
//     sort: { createdAt: -1 }, // Sort by newest first
//     limit: req.query.limit ? parseInt(req.query.limit) : null, // Support limit from query params
//     skip: req.query.skip ? parseInt(req.query.skip) : 0, // Support skip from query params
//   });
//   return res.status(response.status).json(response);
// }

// async function companydelete(req, res) {
//   console.log("🔐 company delete attempt:", {
//     id: req.params.id,
//     time: new Date().toISOString(),
//   });

//   // Manually set the request body with deletedAt data
//   req.body = { deletedAt: new Date().toISOString() };
//   const response = await handleGenericUpdate(req, "company", {
//     afterUpdate: async (record, req, existingRecord) => {
//       // console.log("✅ company soft deleted successfully. DeletedAt:", record.deletedAt);
//     },
//   });
//   return res.status(response.status).json(response);
// }

async function getMyBranches(req, res) {
  const filter = { status: "active", deletedAt: null };

  // Tenant root (`_id`) plus subsidiary `Company` rows whose `company_id` parent points at that tenant.
  if (req.user?.company_id || req.user?._id) {
    filter.$or = [];
    if (req.user?.company_id) {
      filter.$or.push({ _id: req.user.company_id });
      filter.$or.push({ company_id: req.user.company_id });
    }
    if (req.user?._id) {
      filter.$or.push({ created_by: req.user._id });
    }
  }

  const response = await handleGenericGetAll(req, "company", {
    filter,
    excludeFields: [], // Don't exclude any fields
    populate: [], // Company model doesn't have user_id field
    sort: { createdAt: -1 }, // Sort by newest first
    limit: req.query.limit ? parseInt(req.query.limit) : null, // Support limit from query params
    skip: req.query.skip ? parseInt(req.query.skip) : 0, // Support skip from query params
  });
  return res.status(response.status).json(response);
}

/**
 * GET `/api/company/get-all-for-listing`
 * Other active companies (not the authenticated tenant) with
 * `display_store_on_bigcommerce === true`.
 */
async function getAllForListing(req, res) {
  const currentCompanyId = tenantCompanyIdFromUser(req.user);
  if (!currentCompanyId) {
    return res.status(403).json({
      success: false,
      status: 403,
      message: "Company context is required",
    });
  }

  let filter = {
    status: "active",
    deletedAt: null,
    _id: { $ne: currentCompanyId },
    company_id: { $ne: currentCompanyId },
    display_store_on_bigcommerce: true,
  };
  // `include_id` lets storefronts resolve one listed company without scanning pages.
  filter = applyIncludeExcludeIdQueryFilter(filter, req.query);

  const response = await handleGenericGetAll(req, "company", {
    filter,
    excludeFields: [],
    populate: [],
    sort: { company_name: 1 },
    limit: req.query.limit ? parseInt(req.query.limit, 10) : null,
    skip: req.query.skip ? parseInt(req.query.skip, 10) : 0,
  });
  return res.status(response.status).json(response);
}

/**
 * DELETE/POST — clear all list-cache entries for the authenticated user's company.
 * Pattern: `{companyId}:*` (warehouse, product, inventory_movements, etc.).
 */
async function removeCache(req, res) {
  try {
    const companyId = resolveCompanyIdFromReq(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message:
          "company_id is required (authenticate with a user linked to a company)",
      });
    }

    const before = await listAllListCacheForReq(req);
    const keysDeleted = await invalidateAllListCacheForReq(req);
    const after = await listAllListCacheForReq(req);

    void logListAccess(req, {
      source: "cache",
      module: "company",
      action: "remove-cache",
      description: {
        keys_before: before.count,
        keys_deleted: keysDeleted,
        keys_remaining: after.count,
      },
    });

    return res.status(200).json({
      success: true,
      status: 200,
      message:
        after.count === 0 ?
          keysDeleted > 0 || before.count > 0 ?
            "Company cache cleared successfully"
          : "No cached list entries found for this company"
        : "Some cache entries could not be cleared",
      company_id: companyId,
      pattern: `${companyId}:*`,
      keys_before: before.count,
      keys_deleted: keysDeleted,
      keys_remaining: after.count,
      remaining_keys: after.entries.map((e) => e.key),
    });
  } catch (error) {
    console.error("❌ removeCache:", error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error.message || "Failed to clear cache",
    });
  }
}

/**
 * GET `/api/company/list-cache` — list tenant list-cache keys (memory + Redis).
 * Not a substitute for module lists; use e.g. `GET /api/category/get-all-active` for data.
 * Query: `?include_values=true` for a small summary per cached payload.
 */
async function listAllCache(req, res) {
  try {
    const companyId = resolveCompanyIdFromReq(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message:
          "company_id is required (authenticate with a user linked to a company)",
      });
    }

    const data = await listAllListCacheForReq(req);

    void logListAccess(req, {
      source: "cache",
      module: "company",
      action: "list-cache",
      description: { entry_count: data.count },
    });

    let message;
    if (data.count > 0) {
      message = `Found ${data.count} cached list entry(ies) for this company`;
    } else if (data.list_cache_storage_enabled === false) {
      message =
        "List cache storage is disabled on the API (REDIS_ENABLED=false and REDIS_MEMORY_FALLBACK=false). Visit categories after enabling cache in .env.";
    } else {
      message =
        "No cached list entries found for this company. Load a list page (e.g. categories) while logged in, then refresh.";
    }

    return res.status(200).json({
      success: true,
      status: 200,
      message,
      ...data,
    });
  } catch (error) {
    console.error(
      "❌ listAllCache:",
      error?.message || error,
      error?.stack || "",
    );
    return res.status(500).json({
      success: false,
      status: 500,
      error: error?.message || "Failed to list cache",
    });
  }
}

/**
 * GET `/api/company/queue` — list Redis queues for the authenticated company.
 * Each queue is keyed `{companyId}:{module}` (Redis ZSET: `{companyId}:{module}:queue`).
 */
async function listAllQueues(req, res) {
  try {
    const companyId = resolveCompanyIdFromReq(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message:
          "company_id is required (authenticate with a user linked to a company)",
      });
    }

    const data = await listCompanyQueues(companyId);

    return res.status(200).json({
      success: true,
      status: 200,
      message:
        data.count > 0 ?
          `Found ${data.count} queue(s) for this company`
        : "No queued jobs for this company.",
      ...data,
    });
  } catch (error) {
    console.error(
      "❌ listAllQueues:",
      error?.message || error,
      error?.stack || "",
    );
    return res.status(500).json({
      success: false,
      status: 500,
      error: error?.message || "Failed to list queues",
    });
  }
}

/**
 * GET `/api/company/queue/:module` — peek a tenant module queue.
 */
async function getQueueStatus(req, res) {
  try {
    const companyId = resolveCompanyIdFromReq(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message: "company_id is required",
      });
    }

    const module = normalizeModule(req.params.module);
    const length = await getQueueLength(companyId, module);
    const pending = await peekJobs(companyId, module, 20);

    return res.status(200).json({
      success: true,
      status: 200,
      company_id: companyId,
      module,
      queue_key: `${companyId}:${module}`,
      length,
      pending,
      queue_enabled: isQueueEnabled(),
    });
  } catch (error) {
    console.error("❌ getQueueStatus:", error?.message || error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error?.message || "Failed to read queue",
    });
  }
}

/**
 * POST `/api/company/queue/:module/enqueue` — enqueue a generic job id.
 * Body: `{ "job_id": "...", "priority": 100 }`
 */
async function enqueueQueueJob(req, res) {
  try {
    const companyId = resolveCompanyIdFromReq(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message: "company_id is required",
      });
    }

    const module = normalizeModule(req.params.module);
    const jobId = req.body?.job_id || req.body?.jobId || req.body?.id;
    if (!jobId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message: "job_id is required in request body",
      });
    }

    const result = await enqueueJob(companyId, module, jobId, {
      priority: req.body?.priority,
      enqueuedAt: req.body?.enqueued_at || Date.now(),
    });

    return res.status(result.queued ? 201 : 503).json({
      success: result.queued,
      status: result.queued ? 201 : 503,
      message: result.queued ? "Job queued" : "Queue storage unavailable",
      company_id: companyId,
      module,
      queue_key: `${companyId}:${module}`,
      job_id: String(jobId),
      ...result,
    });
  } catch (error) {
    console.error("❌ enqueueQueueJob:", error?.message || error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error?.message || "Failed to enqueue job",
    });
  }
}

/**
 * DELETE `/api/company/queue/:module` — clear all jobs in a tenant module queue.
 */
async function clearCompanyQueue(req, res) {
  try {
    const companyId = resolveCompanyIdFromReq(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message: "company_id is required",
      });
    }

    const module = normalizeModule(req.params.module);
    const removed = await clearQueue(companyId, module);

    return res.status(200).json({
      success: true,
      status: 200,
      message: `Cleared ${removed} job(s) from ${companyId}:${module}`,
      company_id: companyId,
      module,
      queue_key: `${companyId}:${module}`,
      removed,
    });
  } catch (error) {
    console.error("❌ clearCompanyQueue:", error?.message || error);
    return res.status(500).json({
      success: false,
      status: 500,
      error: error?.message || "Failed to clear queue",
    });
  }
}

/**
 * Resolve company id for draft routes: prefer path param, fall back to auth tenant.
 * Ensures the authenticated user may only mutate their own company.
 */
function resolveDraftCompanyId(req) {
  const paramId = coalesceObjectId(
    req.params?.companyId || req.params?.id || req.body?.company_id,
  );
  const tenantId = coalesceObjectId(req.user?.company_id);
  if (paramId && tenantId && String(paramId) !== String(tenantId)) {
    const err = new Error("You can only manage drafts for your own company");
    err.statusCode = 403;
    throw err;
  }
  return paramId || tenantId;
}

function parseDraftPayload(body) {
  let payload = body?.payload;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      const err = new Error("payload must be valid JSON");
      err.statusCode = 400;
      throw err;
    }
  }
  if (
    payload == null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    const err = new Error("payload is required and must be an object");
    err.statusCode = 400;
    throw err;
  }
  return payload;
}

function parseDraftLabel(body, fallback = "") {
  const raw = body?.label;
  if (raw == null) return fallback;
  return String(raw).trim() || fallback;
}

/**
 * POST `/api/company/draft-orders/:companyId`
 * Body: `{ payload, label? }` — push onto `company.draft_orders`.
 */
async function addCompanyDraftOrder(req, res) {
  try {
    const companyId = resolveDraftCompanyId(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message: "company_id is required",
      });
    }

    const payload = parseDraftPayload(req.body || {});
    const label = parseDraftLabel(req.body, "Draft");

    const company = await Company.findOne({
      _id: companyId,
      deletedAt: null,
    });
    if (!company) {
      return res.status(404).json({
        success: false,
        status: 404,
        message: "Company not found",
      });
    }

    company.draft_orders = company.draft_orders || [];
    company.draft_orders.push({
      payload,
      label,
      updated_at: new Date(),
    });
    if (req.user?._id) company.updated_by = req.user._id;
    await company.save();

    const draft = company.draft_orders.at(-1);
    return res.status(201).json({
      success: true,
      status: 201,
      message: "Draft order saved",
      data: company,
      draft,
    });
  } catch (error) {
    const status = error?.statusCode || 500;
    console.error("❌ addCompanyDraftOrder:", error?.message || error);
    return res.status(status).json({
      success: false,
      status,
      message: error?.message || "Failed to save draft order",
      error: error?.message || "Failed to save draft order",
    });
  }
}

/**
 * PATCH `/api/company/draft-orders/:companyId/:draftId`
 * Body: `{ payload, label? }` — `$set` matching subdoc.
 */
async function updateCompanyDraftOrder(req, res) {
  try {
    const companyId = resolveDraftCompanyId(req);
    const draftId = coalesceObjectId(req.params?.draftId);
    if (!companyId || !draftId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message: "company_id and draft_id are required",
      });
    }

    const payload = parseDraftPayload(req.body || {});
    const setFields = {
      "draft_orders.$.payload": payload,
      "draft_orders.$.updated_at": new Date(),
    };
    if (req.body?.label !== undefined) {
      setFields["draft_orders.$.label"] = parseDraftLabel(req.body, "Draft");
    }
    if (req.user?._id) {
      setFields.updated_by = req.user._id;
    }

    const result = await Company.updateOne(
      { _id: companyId, "draft_orders._id": draftId, deletedAt: null },
      { $set: setFields },
    );

    if (!result.matchedCount && !result.n) {
      return res.status(404).json({
        success: false,
        status: 404,
        message: "Draft order not found",
      });
    }

    const company = await Company.findById(companyId);
    const draft = company?.draft_orders?.id?.(draftId) || null;
    return res.status(200).json({
      success: true,
      status: 200,
      message: "Draft order updated",
      data: company,
      draft,
    });
  } catch (error) {
    const status = error?.statusCode || 500;
    console.error("❌ updateCompanyDraftOrder:", error?.message || error);
    return res.status(status).json({
      success: false,
      status,
      message: error?.message || "Failed to update draft order",
      error: error?.message || "Failed to update draft order",
    });
  }
}

/**
 * DELETE `/api/company/draft-orders/:companyId/:draftId`
 * `$pull` draft subdoc by `_id`.
 */
async function removeCompanyDraftOrder(req, res) {
  try {
    const companyId = resolveDraftCompanyId(req);
    const draftId = coalesceObjectId(req.params?.draftId);
    if (!companyId || !draftId) {
      return res.status(400).json({
        success: false,
        status: 400,
        message: "company_id and draft_id are required",
      });
    }

    const result = await Company.updateOne(
      { _id: companyId, "draft_orders._id": draftId, deletedAt: null },
      {
        $pull: { draft_orders: { _id: draftId } },
        ...(req.user?._id ? { $set: { updated_by: req.user._id } } : {}),
      },
    );

    if (!result.matchedCount && !result.n) {
      return res.status(404).json({
        success: false,
        status: 404,
        message: "Draft order not found",
      });
    }

    const company = await Company.findById(companyId);
    return res.status(200).json({
      success: true,
      status: 200,
      message: "Draft order deleted",
      data: company,
    });
  } catch (error) {
    const status = error?.statusCode || 500;
    console.error("❌ removeCompanyDraftOrder:", error?.message || error);
    return res.status(status).json({
      success: false,
      status,
      message: error?.message || "Failed to delete draft order",
      error: error?.message || "Failed to delete draft order",
    });
  }
}

function normalizeCompanySlug(value) {
  if (value == null) return "";
  return String(value).trim();
}

/**
 * Check whether `company_slug` is free (matches unique sparse index).
 * Query: `company_slug` / `slug`, or path `:slug`. Optional `exclude_id` when editing.
 */
async function checkCompanySlugAvailable(req, res) {
  try {
    const slug = normalizeCompanySlug(
      req.params?.slug ??
        req.query?.company_slug ??
        req.query?.slug ??
        req.body?.company_slug ??
        req.body?.slug,
    );

    if (!slug) {
      return res.status(400).json({
        success: false,
        status: 400,
        available: false,
        message: "company_slug is required",
      });
    }

    const filter = { company_slug: slug };
    const excludeId = coalesceObjectId(
      req.query?.exclude_id ?? req.body?.exclude_id,
    );
    if (excludeId) {
      filter._id = { $ne: excludeId };
    }

    const existing = await Company.exists(filter);
    const available = !existing;

    return res.status(200).json({
      success: true,
      status: 200,
      available,
      company_slug: slug,
      message: available ? "Company slug is available" : "Company slug is already taken",
    });
  } catch (error) {
    console.error("❌ checkCompanySlugAvailable:", error?.message || error);
    return res.status(500).json({
      success: false,
      status: 500,
      available: false,
      message: error?.message || "Failed to check company slug",
    });
  }
}

/**
 * PATCH /company/:companyId/critical-tag-conditions
 * Stores the Critical automatic-tagging rules on the company.
 */
function cleanTagConditions(conditions) {
  return conditions
    .map((rule) => ({
      action: rule?.action === "remove" ? "remove" : "add",
      field: String(rule?.field || "").trim(),
      value: String(rule?.value ?? ""),
      join: rule?.join === "and" || rule?.join === "or" ? rule.join : "",
      groupStart: Boolean(rule?.groupStart),
      groupEnd: Boolean(rule?.groupEnd),
    }))
    .filter((rule) => rule.field);
}

async function updateCompanyTagConditions(req, res, field, bodyKeys, alsoSet = {}) {
  try {
    const companyId = coalesceObjectId(req.params.companyId);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: "Company id is required",
      });
    }

    let conditions = bodyKeys
      .map((key) => req.body?.[key])
      .find((value) => value != null) ?? req.body?.conditions;
    if (typeof conditions === "string") {
      try {
        conditions = JSON.parse(conditions);
      } catch {
        conditions = null;
      }
    }
    if (!Array.isArray(conditions)) {
      return res.status(400).json({
        success: false,
        message: `${field} must be a list`,
      });
    }

    const cleaned = cleanTagConditions(conditions);
    const company = await Company.findByIdAndUpdate(
      companyId,
      { $set: { ...alsoSet, [field]: cleaned } },
      { new: true, runValidators: true },
    ).select(field);

    if (!company) {
      return res.status(404).json({
        success: false,
        message: "Company not found",
      });
    }

    return res.status(200).json({
      success: true,
      [field]: company[field] || [],
    });
  } catch (error) {
    console.error(`❌ update ${field}:`, error?.message || error);
    return res.status(500).json({
      success: false,
      message: error?.message || `Failed to save ${field}`,
    });
  }
}

async function updateCriticalTagConditions(req, res) {
  return updateCompanyTagConditions(req, res, "critical_tag_conditions", [
    "critical_tag_conditions",
  ]);
}

/**
 * PATCH /company/:companyId/notconfirm-tag-conditions
 * Stores the Not confirm automatic-tagging rules on the company.
 */
async function updateConfirmedByCallConditions(req, res) {
  return updateCompanyTagConditions(req, res, "notconfirm_tag_conditions", [
    "notconfirm_tag_conditions",
    "confirmed_by_call_conditions",
  ]);
}

/**
 * PATCH /company/:companyId/processing-tag-conditions
 * Stores processing rules. Kept separate from notconfirm_tag_conditions.
 */
async function updateProcessingTagConditions(req, res) {
  return updateCompanyTagConditions(
    req,
    res,
    "processing_tag_conditions",
    ["processing_tag_conditions"],
  );
}

/**
 * PATCH /company/:companyId/incomplete-tag-conditions
 * Stores the manual rules for the Incomplete Address tile.
 */
async function updateIncompleteTagConditions(req, res) {
  return updateCompanyTagConditions(
    req,
    res,
    "incomplete_tag_conditions",
    ["incomplete_tag_conditions"],
  );
}

/**
 * PATCH /company/:companyId/merge-hold-tag-conditions
 * Stores the manual rules for the Merge Hold tile.
 */
async function updateMergeHoldTagConditions(req, res) {
  return updateCompanyTagConditions(
    req,
    res,
    "merge_hold_tag_conditions",
    ["merge_hold_tag_conditions"],
  );
}

module.exports = {
  updateMergeHoldTagConditions,
  updateProcessingTagConditions,
  updateIncompleteTagConditions,
  companyCreate,
  updateCriticalTagConditions,
  updateConfirmedByCallConditions,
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
};
