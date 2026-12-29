/**
 * Pulls recent Messenger / Instagram conversations when Meta webhooks are quiet.
 * Live chat still prefers POST /webhook; this job fills the gap until the first
 * successful delivery and whenever deliveries stop.
 * @module src/jobs/socialInboxLive.job
 */

const DEFAULT_INTERVAL_MS = 15_000;

let timer = null;
let initialTimer = null;
let running = false;

function isEnabled() {
  const flag = String(process.env.SOCIAL_INBOX_LIVE_POLL ?? "true")
    .trim()
    .toLowerCase();
  return flag !== "false" && flag !== "0" && flag !== "off";
}

function intervalMs() {
  const raw = Number(process.env.SOCIAL_INBOX_LIVE_POLL_MS);
  if (Number.isFinite(raw) && raw >= 8000) return raw;
  return DEFAULT_INTERVAL_MS;
}

async function tick() {
  if (running || !isEnabled()) return;
  running = true;
  try {
    const service = require("../socialInbox/service");
    await service.liveCatchUp({ limit: 10 });
  } catch (error) {
    console.error("[social-inbox] live poll:", error?.message || error);
  } finally {
    running = false;
  }
}

function startSocialInboxLiveJob() {
  if (!isEnabled()) {
    console.log("[social-inbox] live poll disabled");
    return { started: false };
  }
  if (timer) return { started: true };
  initialTimer = setTimeout(tick, 4000);
  timer = setInterval(tick, intervalMs());
  if (typeof timer.unref === "function") timer.unref();
  if (typeof initialTimer.unref === "function") initialTimer.unref();
  console.log(`[social-inbox] live poll every ${Math.round(intervalMs() / 1000)}s when webhooks are quiet`);
  return { started: true };
}

function stopSocialInboxLiveJob() {
  if (initialTimer) clearTimeout(initialTimer);
  if (timer) clearInterval(timer);
  initialTimer = null;
  timer = null;
}

module.exports = {
  startSocialInboxLiveJob,
  stopSocialInboxLiveJob,
};
