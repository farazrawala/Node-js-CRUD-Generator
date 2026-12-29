/**
 * Social inbox HTTP API. Mounted at /api/social-inbox.
 * /webhook and /callback are public (allowlisted in middlewares/auth.js);
 * the webhook checks X-Hub-Signature-256 and the callback checks signed state.
 * @module src/socialInbox/routes
 */

const express = require("express");
const mongoose = require("mongoose");
const { coalesceObjectId } = require("../../utils/modelHelper");
const { env, frontendUrl } = require("./config");
const { verifyWebhookSignature, verifyWebhookHandshake } = require("./signatures");
const service = require("./service");
const comments = require("./comments");
const bot = require("./bot");
const { anyAppSecret, appCredentials, getAppSettings, saveAppSettings } = require("./appCredentials");

const router = express.Router();

function companyIdFromRequest(req) {
  const raw = coalesceObjectId(req?.user?.company_id);
  if (!raw || !mongoose.isValidObjectId(String(raw))) {
    throw service.httpError(401, "Authenticated company_id is required");
  }
  return new mongoose.Types.ObjectId(String(raw));
}

function userIdFromRequest(req) {
  const raw = coalesceObjectId(req?.user?._id);
  return raw && mongoose.isValidObjectId(String(raw))
    ? new mongoose.Types.ObjectId(String(raw))
    : undefined;
}

function sendError(res, error, extra = {}) {
  const status = error.status || 500;
  if (status >= 500) console.error("[social-inbox]", error?.message || error);
  res.status(status).json({
    success: false,
    message: status >= 500 && !error.status ? "Social inbox request failed." : error.message,
    code: error.code || undefined,
    data: extra.data ?? null,
  });
}

function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      const data = error.failedMessage
        ? { messages: [error.failedMessage] }
        : error.failedComment
          ? { comment: error.failedComment }
          : null;
      sendError(res, error, { data });
    }
  };
}

function redirectToSettings(res, params, returnTo = "") {
  const target = new URL(service.cleanReturnTo(returnTo) || `${frontendUrl()}/social-inbox/settings`);
  Object.entries(params).forEach(([key, value]) => {
    if (value) target.searchParams.set(key, String(value).slice(0, 300));
  });
  return res.redirect(target.toString());
}

// ---- public: Meta ----------------------------------------------------------

router.get("/webhook", (req, res) => {
  const verifyToken = env("META_VERIFY_TOKEN");
  if (!verifyToken) {
    return res.status(503).json({ success: false, message: "META_VERIFY_TOKEN is not set." });
  }
  const challenge = verifyWebhookHandshake(req.query, verifyToken);
  if (challenge == null) {
    return res.status(403).json({ success: false, message: "Webhook verification failed." });
  }
  return res.status(200).type("text/plain").send(challenge);
});

router.post("/webhook", async (req, res) => {
  const signature = req.get("x-hub-signature-256");
  const signedBy = (secret) => verifyWebhookSignature(req.rawBody, signature, secret);
  // Each company may use its own Meta app, so the secret depends on who the event is for.
  const isTrusted = async (companyId) => signedBy((await appCredentials(companyId)).appSecret);
  try {
    if (!(await anyAppSecret(signedBy))) {
      return res.status(401).json({ success: false, message: "Invalid webhook signature." });
    }
  } catch (error) {
    console.error("[social-inbox] webhook secrets:", error?.message || error);
    return res.status(500).json({ success: false, message: "Webhook not processed." });
  }
  try {
    const result = await service.ingestWebhook(req.body, isTrusted);
    return res.status(200).json({ success: true, message: "ok", data: result });
  } catch (error) {
    console.error("[social-inbox] webhook:", error?.message || error);
    // 200 stops Meta from retrying a payload that will keep failing.
    return res.status(200).json({ success: false, message: "Webhook not processed." });
  }
});

router.get("/public-catchup", async (req, res) => {
  const token = env("META_VERIFY_TOKEN");
  if (!token || String(req.query.token || "") !== token) {
    return res.status(403).json({ success: false, message: "Catch-up token is invalid." });
  }
  try {
    const data = await service.catchUp({ limit: req.query.limit });
    return res.json({ success: true, message: "Catch-up finished.", data });
  } catch (error) {
    console.error("[social-inbox] catch-up:", error?.message || error);
    return res.status(500).json({ success: false, message: "Catch-up failed." });
  }
});

router.get("/callback", async (req, res) => {
  try {
    const outcome = await service.completeCallback(req.query);
    if (outcome.result === "pick") {
      return redirectToSettings(res, { social: "pick", pending: outcome.pendingId }, outcome.returnTo);
    }
    return redirectToSettings(
      res,
      { social: "connected", page: outcome.connection.page_name },
      outcome.returnTo,
    );
  } catch (error) {
    if ((error.status || 500) >= 500) console.error("[social-inbox] callback:", error?.message);
    return redirectToSettings(res, { social: "error", message: error.message }, error.returnTo);
  }
});

// ---- authenticated: POS ----------------------------------------------------

router.get(
  "/status",
  wrap(async (req, res) => {
    const data = await service.getStatus(companyIdFromRequest(req));
    res.json({ success: true, message: "Social inbox status", data });
  }),
);

function requireAdmin(req) {
  const roles = [].concat(req.user?.role || []);
  if (!roles.includes("ADMIN")) throw service.httpError(403, "Only an admin can change the Meta app keys.");
}

router.get(
  "/app-settings",
  wrap(async (req, res) => {
    requireAdmin(req);
    const data = await getAppSettings(companyIdFromRequest(req));
    res.json({ success: true, message: "Meta app settings", data });
  }),
);

router.put(
  "/app-settings",
  wrap(async (req, res) => {
    requireAdmin(req);
    const data = await saveAppSettings(companyIdFromRequest(req), {
      appId: req.body?.meta_app_id,
      appSecret: req.body?.meta_app_secret,
    });
    res.json({ success: true, message: "Meta app settings saved.", data });
  }),
);

router.get(
  "/integrations",
  wrap(async (req, res) => {
    const data = await service.listIntegrations(companyIdFromRequest(req));
    res.json({ success: true, message: "Stores", data });
  }),
);

router.get(
  "/connect-url",
  wrap(async (req, res) => {
    const url = await service.buildConnectUrl({
      companyId: companyIdFromRequest(req),
      userId: userIdFromRequest(req),
      returnTo: req.query?.return_to,
    });
    res.json({ success: true, message: "Facebook login URL", data: { url } });
  }),
);

router.get(
  "/pending/:id",
  wrap(async (req, res) => {
    const data = await service.getPendingPages(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Pages available", data });
  }),
);

router.post(
  "/connect-page",
  wrap(async (req, res) => {
    const data = await service.connectPendingPage(
      companyIdFromRequest(req),
      userIdFromRequest(req),
      req.body?.pending_id,
      req.body?.page_id,
      req.body?.integration_id,
    );
    res.json({ success: true, message: `Connected ${data.page_name}.`, data });
  }),
);

router.patch(
  "/connections/:id",
  wrap(async (req, res) => {
    const data = await service.mapConnection(
      companyIdFromRequest(req),
      req.params.id,
      req.body?.integration_id,
    );
    res.json({ success: true, message: "Store linked.", data });
  }),
);

router.post(
  "/connections/:id/resubscribe",
  wrap(async (req, res) => {
    const data = await service.resubscribe(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Live messages subscribed.", data });
  }),
);

router.get(
  "/connections/:id/bot-settings",
  wrap(async (req, res) => {
    const data = await bot.getSettings(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Bot settings", data });
  }),
);

router.put(
  "/connections/:id/bot-settings",
  wrap(async (req, res) => {
    const data = await bot.saveSettings(
      companyIdFromRequest(req),
      req.params.id,
      req.body || {},
      userIdFromRequest(req),
    );
    res.json({ success: true, message: "Bot settings saved.", data });
  }),
);

router.get(
  "/connections/:id/bot-prompt",
  wrap(async (req, res) => {
    const data = await bot.getPrompt(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Bot prompt", data });
  }),
);

router.put(
  "/connections/:id/bot-prompt",
  wrap(async (req, res) => {
    const data = await bot.savePrompt(companyIdFromRequest(req), req.params.id, req.body || {});
    res.json({ success: true, message: "Bot prompt saved.", data });
  }),
);

router.post(
  "/connections/:id/bot-prompt/preview",
  wrap(async (req, res) => {
    const data = await bot.preview(
      companyIdFromRequest(req),
      req.params.id,
      req.body?.sample_customer_message,
    );
    res.json({ success: true, message: "Preview ready.", data });
  }),
);

router.get(
  "/bot-logs",
  wrap(async (req, res) => {
    const data = await bot.listLogs(companyIdFromRequest(req), req.query);
    res.json({ success: true, message: "Bot logs", data });
  }),
);

router.post(
  "/disconnect",
  wrap(async (req, res) => {
    const data = await service.disconnect(companyIdFromRequest(req), req.body?.connection_id);
    res.json({ success: true, message: "Facebook Page disconnected.", data });
  }),
);

router.post(
  "/sync",
  wrap(async (req, res) => {
    const data = req.body?.live
      ? await service.liveCatchUp({
          companyId: companyIdFromRequest(req),
          connectionId: req.body?.connection_id,
        })
      : await service.syncCompany(companyIdFromRequest(req), req.body?.connection_id);
    res.json({ success: true, message: "Sync finished.", data });
  }),
);

router.get(
  "/conversations",
  wrap(async (req, res) => {
    const result = await service.listConversations(companyIdFromRequest(req), req.query);
    res.json({ success: true, message: "Conversations", ...result });
  }),
);

router.get(
  "/conversations/:id/messages",
  wrap(async (req, res) => {
    const result = await service.listMessages(
      companyIdFromRequest(req),
      req.params.id,
      req.query,
    );
    res.json({ success: true, message: "Messages", ...result });
  }),
);

router.post(
  "/conversations/:id/reply",
  wrap(async (req, res) => {
    const file = req.files?.file || req.files?.image || null;
    const messages = await service.reply(companyIdFromRequest(req), req.params.id, {
      text: req.body?.text,
      imageUrl: req.body?.attachment?.url || req.body?.image_url,
      file: Array.isArray(file) ? file[0] : file,
      replyToMid: req.body?.reply_to_mid,
      userId: userIdFromRequest(req),
    });
    res.json({ success: true, message: "Reply sent.", data: { messages } });
  }),
);

router.get(
  "/conversations/:id/bot-session",
  wrap(async (req, res) => {
    const data = await bot.getSession(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Bot session", data });
  }),
);

router.post(
  "/conversations/:id/handoff",
  wrap(async (req, res) => {
    const data = await bot.handoff(companyIdFromRequest(req), req.params.id, req.body?.reason);
    res.json({ success: true, message: "A staff member has this chat.", data });
  }),
);

router.post(
  "/conversations/:id/resume-bot",
  wrap(async (req, res) => {
    const data = await bot.resumeBot(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Bot resumed.", data });
  }),
);

router.post(
  "/conversations/:id/read",
  wrap(async (req, res) => {
    const data = await service.markRead(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Marked as read.", data });
  }),
);

// ---- post comments ---------------------------------------------------------

router.get(
  "/comments",
  wrap(async (req, res) => {
    const result = await comments.listCommentThreads(companyIdFromRequest(req), req.query);
    res.json({ success: true, message: "Comments", ...result });
  }),
);

router.get(
  "/comments/:id",
  wrap(async (req, res) => {
    const result = await comments.getCommentThread(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Comment thread", ...result });
  }),
);

router.post(
  "/comments/:id/reply",
  wrap(async (req, res) => {
    const data = await comments.replyToComment(companyIdFromRequest(req), req.params.id, {
      text: req.body?.text,
      userId: userIdFromRequest(req),
    });
    res.json({ success: true, message: "Public reply posted.", data });
  }),
);

router.post(
  "/comments/:id/read",
  wrap(async (req, res) => {
    const data = await comments.markCommentRead(companyIdFromRequest(req), req.params.id);
    res.json({ success: true, message: "Marked as read.", data });
  }),
);

module.exports = router;
