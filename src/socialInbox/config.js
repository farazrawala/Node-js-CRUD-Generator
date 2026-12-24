/**
 * Meta (Facebook / Instagram) messaging configuration.
 * Every value comes from the backend environment. Nothing here reaches the browser.
 * @module src/socialInbox/config
 */

const OAUTH_SCOPES = [
  "pages_show_list",
  "pages_manage_metadata",
  "pages_messaging",
  "pages_read_engagement",
  "business_management",
  "instagram_basic",
  "instagram_manage_messages",
];

/** Page webhook fields the app subscribes each connected Page to. */
const PAGE_SUBSCRIBED_FIELDS = [
  "messages",
  "messaging_postbacks",
  "message_deliveries",
  "message_reads",
  "message_echoes",
];

const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

function env(name) {
  return String(process.env[name] || "").trim();
}

function graphVersion() {
  const raw = env("META_GRAPH_VERSION") || "v21.0";
  return raw.startsWith("v") ? raw : `v${raw}`;
}

function graphBaseUrl() {
  return `https://graph.facebook.com/${graphVersion()}`;
}

function frontendUrl() {
  const raw = env("POS_FRONTEND_URL") || "http://localhost:5173";
  return raw.replace(/\/$/, "");
}

function configError(missing) {
  const error = new Error(
    `Social inbox is not configured on the server. Missing: ${missing.join(", ")}.`,
  );
  error.status = 503;
  error.code = "social_inbox_not_configured";
  return error;
}

/** Throws a 503 naming each missing variable. */
function assertConfigured(names = ["META_APP_ID", "META_APP_SECRET", "META_OAUTH_REDIRECT_URL"]) {
  const missing = names.filter((name) => !env(name));
  if (missing.length) throw configError(missing);
}

function missingConfig({ appId, appSecret } = {}) {
  const own = { META_APP_ID: appId, META_APP_SECRET: appSecret };
  return [
    "META_APP_ID",
    "META_APP_SECRET",
    "META_VERIFY_TOKEN",
    "META_OAUTH_REDIRECT_URL",
  ].filter((name) => !(name in own ? own[name] || env(name) : env(name)));
}

module.exports = {
  OAUTH_SCOPES,
  PAGE_SUBSCRIBED_FIELDS,
  REPLY_WINDOW_MS,
  env,
  graphVersion,
  graphBaseUrl,
  frontendUrl,
  assertConfigured,
  missingConfig,
};
