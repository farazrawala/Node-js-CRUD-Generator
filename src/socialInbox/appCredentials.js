/**
 * Meta app id/secret per company (company.meta_app_id / meta_app_secret),
 * falling back to META_APP_ID / META_APP_SECRET from the environment.
 * @module src/socialInbox/appCredentials
 */

const mongoose = require("mongoose");
const Company = require("../../models/company");
const { env } = require("./config");
const { encryptToken, decryptToken } = require("./tokenCrypto");

async function storedFields(companyId) {
  // Without a database (unit tests) only the environment applies.
  if (!companyId || mongoose.connection.readyState !== 1) return {};
  const row = await Company.findById(companyId).select("meta_app_id +meta_app_secret").lean();
  return row || {};
}

/** { appId, appSecret } used for this company. A half-filled pair is ignored. */
async function appCredentials(companyId) {
  const row = await storedFields(companyId);
  if (row.meta_app_id && row.meta_app_secret) {
    return { appId: row.meta_app_id, appSecret: decryptToken(row.meta_app_secret) };
  }
  return { appId: env("META_APP_ID"), appSecret: env("META_APP_SECRET") };
}

/** What the settings form shows. The secret itself never leaves the server. */
async function getAppSettings(companyId) {
  const row = await storedFields(companyId);
  return { meta_app_id: row.meta_app_id || "", has_secret: Boolean(row.meta_app_secret) };
}

/** A blank secret keeps the saved one. A blank app id clears both. */
async function saveAppSettings(companyId, { appId, appSecret }) {
  const id = String(appId || "").trim();
  const secret = String(appSecret || "").trim();
  const set = { meta_app_id: id };
  if (!id) set.meta_app_secret = "";
  else if (secret) set.meta_app_secret = encryptToken(secret);
  await Company.updateOne({ _id: companyId }, { $set: set });
  return getAppSettings(companyId);
}

/** True when any configured app secret (environment or company) passes the check. */
async function anyAppSecret(check) {
  if (env("META_APP_SECRET") && check(env("META_APP_SECRET"))) return true;
  if (mongoose.connection.readyState !== 1) return false;
  const rows = await Company.find({ meta_app_secret: { $nin: ["", null] } })
    .select("+meta_app_secret")
    .lean();
  return rows.some((row) => check(decryptToken(row.meta_app_secret)));
}

module.exports = { anyAppSecret, appCredentials, getAppSettings, saveAppSettings };
