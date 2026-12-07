const crypto = require("crypto");
const fs = require("fs");

function read(p) {
  return fs.readFileSync(p, "utf8");
}
function upsert(text, key, value) {
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, "m");
  if (re.test(text)) return text.replace(re, line);
  return `${text.replace(/\s*$/, "")}\n${line}\n`;
}

const pluginPath = "C:/xampp/htdocs/Shopify_plugin/.env";
const nodePath = "C:/xampp/htdocs/Node-js-CRUD-Generator/.env";
let plugin = read(pluginPath);
let nodeEnv = read(nodePath);
const current = (plugin.match(/^POS_SHARED_SECRET=(.*)$/m) || [])[1] || "";
const secret = current.trim() || crypto.randomBytes(32).toString("hex");
plugin = upsert(plugin, "POS_SHARED_SECRET", secret);
plugin = upsert(plugin, "POS_REDIRECT_URL", "http://localhost:5173/settings/integrations/shopify");
fs.writeFileSync(pluginPath, plugin);

const key = (plugin.match(/^SHOPIFY_API_KEY=(.*)$/m) || [])[1] || "";
const apiSecret = (plugin.match(/^SHOPIFY_API_SECRET=(.*)$/m) || [])[1] || "";
nodeEnv = upsert(nodeEnv, "ORDEXA_APP_URL", "http://localhost:51879");
nodeEnv = upsert(nodeEnv, "ORDEXA_SHARED_SECRET", secret);
if (key.trim()) nodeEnv = upsert(nodeEnv, "SHOPIFY_API_KEY", key.trim());
if (apiSecret.trim()) nodeEnv = upsert(nodeEnv, "SHOPIFY_API_SECRET", apiSecret.trim());
fs.writeFileSync(nodePath, nodeEnv);
console.log(JSON.stringify({
  secretSet: secret.length > 20,
  copiedApiKey: Boolean(key.trim()),
  copiedApiSecret: Boolean(apiSecret.trim()),
  redirect: "http://localhost:5173/settings/integrations/shopify",
  plugin: "http://localhost:51879",
}));
