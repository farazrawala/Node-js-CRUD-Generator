/**
 * Background tracking sync — every hour by default.
 * Stops syncing once the shipment is Delivered, or the order is tagged return_received.
 * @module src/jobs/trackingSync.job
 */

const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
const CourierService = require("../services/CourierService");
const courierLogger = require("../utils/courierLogger");
const { emailTrackingSyncSummary } = require("../utils/trackingSyncSummaryMail");

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const MAX_SYNC_BATCH_SIZE = 25;
const DEFAULT_SYNC_PAGES = 8;
const MAX_SYNC_PAGES = 40;
const ENV_PATH = path.join(__dirname, "..", "..", ".env");
const FLAG_WATCH_MS = 15_000;

let timer = null;
let initialTimer = null;
let watchTimer = null;
let running = false;
let loggedDisabled = false;

/**
 * Prefer the app `.env` file over a stale PM2/process value.
 * dotenv does not override a variable that is already set, so a live edit to
 * `COURIER_TRACKING_SYNC_ENABLED=false` would otherwise be ignored until the
 * process environment itself changed.
 */
function readEnabledFlag() {
  try {
    if (fs.existsSync(ENV_PATH)) {
      const parsed = dotenv.parse(fs.readFileSync(ENV_PATH));
      if (Object.prototype.hasOwnProperty.call(parsed, "COURIER_TRACKING_SYNC_ENABLED")) {
        return parsed.COURIER_TRACKING_SYNC_ENABLED;
      }
    }
  } catch (_) {
    // Fall back to the process environment when the file cannot be read.
  }
  return process.env.COURIER_TRACKING_SYNC_ENABLED;
}

function isEnabled() {
  const flag = String(readEnabledFlag() ?? "true")
    .trim()
    .toLowerCase();
  return flag !== "false" && flag !== "0" && flag !== "no";
}

function getIntervalMs() {
  const n = Number(process.env.COURIER_TRACKING_SYNC_MS);
  return Number.isFinite(n) && n >= 60_000 ? n : DEFAULT_INTERVAL_MS;
}

function getSyncBatchSize() {
  const configured = Number(process.env.COURIER_TRACKING_SYNC_LIMIT);
  if (!Number.isFinite(configured) || configured <= 0) return MAX_SYNC_BATCH_SIZE;
  return Math.max(1, Math.min(Math.floor(configured), MAX_SYNC_BATCH_SIZE));
}

function getSyncMaxPages() {
  const configured = Number(process.env.COURIER_TRACKING_SYNC_PAGES);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_SYNC_PAGES;
  return Math.max(1, Math.min(Math.floor(configured), MAX_SYNC_PAGES));
}

async function runOnce() {
  if (!isEnabled()) {
    applyEnabledState();
    return { skipped: true, reason: "disabled" };
  }
  if (running) {
    console.error(
      "[tracking-sync] skipped this run because the previous sync is still going, so no summary email was sent",
    );
    return { skipped: true };
  }
  running = true;
  const started = Date.now();
  let summary;
  try {
    courierLogger.syncJob({ phase: "start" });
    summary = await CourierService.syncOpenShipments({
      limit: getSyncBatchSize(),
      pages: getSyncMaxPages(),
      shouldContinue: () => isEnabled(),
    });
    const { changes, failures, ...counts } = summary;
    courierLogger.syncJob({
      phase: "done",
      durationMs: Date.now() - started,
      ...counts,
    });
  } catch (err) {
    courierLogger.apiError({
      event: "sync_job_failed",
      error: err.message,
      stack: err.stack,
    });
    summary = { error: err.message };
  } finally {
    running = false;
  }

  const mail = await emailTrackingSyncSummary(summary, {
    startedAt: new Date(started),
    durationMs: Date.now() - started,
    trigger: "scheduled",
  });
  if (!mail.sent && mail.reason !== "disabled") {
    const detail =
      mail.reason === "smtp_not_configured"
        ? "SMTP is not configured. Set ORDER_UPDATE_SMTP_USER and ORDER_UPDATE_SMTP_PASS in .env"
        : mail.error || mail.reason || "unknown";
    console.error(`[tracking-sync] summary email was not sent: ${detail}`);
    courierLogger.apiError({
      event: "sync_summary_email_failed",
      reason: mail.reason,
      error: mail.error,
    });
  }
  return summary;
}

function clearSchedule() {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function scheduleRuns() {
  if (timer) return;

  const intervalMs = getIntervalMs();
  // Initial delay so boot is not blocked by outbound courier calls.
  const initialDelay = Math.min(15_000, intervalMs);
  initialTimer = setTimeout(() => {
    initialTimer = null;
    if (!isEnabled()) {
      applyEnabledState();
      return;
    }
    void runOnce();
  }, initialDelay);

  timer = setInterval(() => {
    if (!isEnabled()) {
      applyEnabledState();
      return;
    }
    void runOnce();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  if (initialTimer && typeof initialTimer.unref === "function") initialTimer.unref();

  loggedDisabled = false;
  courierLogger.syncJob({ phase: "scheduled", intervalMs });
}

/**
 * Start or stop the interval from the current `.env` flag.
 * A watcher keeps reading the file, so setting the flag to false stops the
 * job without waiting for another code deploy.
 */
function applyEnabledState() {
  if (!isEnabled()) {
    const wasScheduled = Boolean(timer || initialTimer);
    clearSchedule();
    if (wasScheduled || !loggedDisabled) {
      courierLogger.syncJob({ phase: "disabled" });
      loggedDisabled = true;
    }
    return { started: false, reason: "disabled" };
  }
  if (timer) return { started: true, already: true };
  scheduleRuns();
  return { started: true, intervalMs: getIntervalMs() };
}

/**
 * Start the interval job (idempotent).
 */
function startTrackingSyncJob() {
  const result = applyEnabledState();
  if (!watchTimer) {
    watchTimer = setInterval(() => {
      applyEnabledState();
    }, FLAG_WATCH_MS);
    if (typeof watchTimer.unref === "function") watchTimer.unref();
  }
  return result;
}

function stopTrackingSyncJob() {
  clearSchedule();
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
}

function getTrackingSyncStatus() {
  return {
    enabled: isEnabled(),
    running,
    scheduled: Boolean(timer),
    intervalMs: getIntervalMs(),
  };
}

module.exports = {
  startTrackingSyncJob,
  stopTrackingSyncJob,
  runOnce,
  isEnabled,
  getTrackingSyncStatus,
  getIntervalMs,
  getSyncBatchSize,
  getSyncMaxPages,
};
