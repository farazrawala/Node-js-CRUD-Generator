/**
 * Thin Meta Graph API client. Server-side only.
 * Tokens go in the query string or form body, never into logs.
 * @module src/socialInbox/graph
 */

const { graphBaseUrl, env } = require("./config");

let fetchImpl = (...args) => globalThis.fetch(...args);

/** Tests swap in a fake fetch. */
function setFetch(fn) {
  fetchImpl = fn || ((...args) => globalThis.fetch(...args));
}

/** Meta error codes that mean the reply window has closed. */
const WINDOW_SUBCODES = new Set([2018278, 2534022, 2018108]);

function isWindowClosedError(metaError) {
  if (!metaError) return false;
  const sub = Number(metaError.error_subcode);
  if (WINDOW_SUBCODES.has(sub)) return true;
  const text = String(metaError.message || "").toLowerCase();
  return (
    (Number(metaError.code) === 10 || Number(metaError.code) === 551) &&
    /window|outside of allowed|24 hour/.test(text)
  );
}

function graphError(metaError, status) {
  const windowClosed = isWindowClosedError(metaError);
  const message = windowClosed
    ? "Meta only allows replies within 24 hours of the customer's last message. Wait for the customer to message again."
    : metaError?.message || `Meta request failed (${status})`;
  const error = new Error(message);
  error.status = windowClosed ? 422 : status >= 500 ? 502 : 400;
  error.code = windowClosed ? "reply_window_closed" : "meta_error";
  error.meta = {
    code: metaError?.code,
    subcode: metaError?.error_subcode,
    type: metaError?.type,
    fbtrace_id: metaError?.fbtrace_id,
  };
  return error;
}

function buildUrl(path, params = {}) {
  const url = new URL(
    /^https?:\/\//.test(path) ? path : `${graphBaseUrl()}/${String(path).replace(/^\//, "")}`,
  );
  Object.entries(params).forEach(([key, value]) => {
    if (value != null && value !== "") url.searchParams.set(key, String(value));
  });
  return url;
}

async function parse(response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.error) throw graphError(body?.error, response.status);
  return body;
}

async function graphGet(path, params = {}) {
  const response = await fetchImpl(buildUrl(path, params).toString(), { method: "GET" });
  return parse(response);
}

async function graphPost(path, { token, json, form, params } = {}) {
  const url = buildUrl(path, { ...(params || {}), access_token: token });
  const init = { method: "POST" };
  if (form) {
    init.body = form;
  } else {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(json || {});
  }
  return parse(await fetchImpl(url.toString(), init));
}

async function graphDelete(path, { token, params } = {}) {
  const url = buildUrl(path, { ...(params || {}), access_token: token });
  return parse(await fetchImpl(url.toString(), { method: "DELETE" }));
}

/** Follows `paging.next` up to `maxPages` pages. */
async function graphGetAll(path, params, { maxPages = 5 } = {}) {
  const rows = [];
  let body = await graphGet(path, params);
  for (let page = 0; page < maxPages && body; page += 1) {
    rows.push(...(body.data || []));
    const next = body.paging?.next;
    if (!next || page + 1 >= maxPages) break;
    body = await parse(await fetchImpl(next, { method: "GET" }));
  }
  return rows;
}

// ---- OAuth ---------------------------------------------------------------

async function exchangeCode(code) {
  return graphGet("oauth/access_token", {
    client_id: env("META_APP_ID"),
    client_secret: env("META_APP_SECRET"),
    redirect_uri: env("META_OAUTH_REDIRECT_URL"),
    code,
  });
}

async function exchangeLongLived(shortToken) {
  return graphGet("oauth/access_token", {
    grant_type: "fb_exchange_token",
    client_id: env("META_APP_ID"),
    client_secret: env("META_APP_SECRET"),
    fb_exchange_token: shortToken,
  });
}

async function getMe(userToken) {
  return graphGet("me", { fields: "id,name", access_token: userToken });
}

/** Pages with their Page tokens and any linked Instagram professional account. */
async function listPages(userToken) {
  return graphGetAll("me/accounts", {
    fields: "id,name,access_token,instagram_business_account{id,username}",
    limit: 100,
    access_token: userToken,
  });
}

module.exports = {
  setFetch,
  graphGet,
  graphPost,
  graphDelete,
  graphGetAll,
  graphError,
  isWindowClosedError,
  exchangeCode,
  exchangeLongLived,
  getMe,
  listPages,
};
