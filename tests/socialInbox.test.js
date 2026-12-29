process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = "unit-test-social-token-key";
process.env.META_APP_ID = "123";
process.env.META_APP_SECRET = "unit-test-app-secret";
process.env.META_VERIFY_TOKEN = "unit-test-verify-token";
process.env.META_OAUTH_REDIRECT_URL = "https://pos.example.com/api/social-inbox/callback";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const http = require("http");
const express = require("express");
const mongoose = require("mongoose");

const { encryptToken, decryptToken } = require("../src/socialInbox/tokenCrypto");
const {
  signState,
  verifyState,
  verifyWebhookSignature,
  verifyWebhookHandshake,
} = require("../src/socialInbox/signatures");
const {
  mapWebhookMessage,
  mapGraphMessage,
  isStatusForward,
  replyWindow,
  mapFacebookCommentChange,
  mapInstagramCommentChange,
} = require("../src/socialInbox/mappers");
const comments = require("../src/socialInbox/comments");
const graph = require("../src/socialInbox/graph");
const service = require("../src/socialInbox/service");
const {
  SocialConnection,
  SocialConversation,
  SocialMessage,
  SocialCommentThread,
  SocialComment,
  SocialBotSettings,
  SocialBotPrompt,
  SocialBotSession,
  SocialBotLog,
} = require("../src/socialInbox/models");
const Integration = require("../models/integration");
const bot = require("../src/socialInbox/bot");

const SECRET = process.env.META_APP_SECRET;
const COMPANY_A = new mongoose.Types.ObjectId("64b00000000000000000000a");
const COMPANY_B = new mongoose.Types.ObjectId("64b00000000000000000000b");
const PAGE_ID = "111";
const IG_ID = "222";
const PSID = "999";

// ---- pure ----------------------------------------------------------------

test("page tokens encrypt at rest and decrypt for Graph calls", () => {
  const stored = encryptToken("EAAG-page-token");
  assert.match(stored, /^enc:v1:/);
  assert.equal(stored.includes("EAAG-page-token"), false);
  assert.equal(decryptToken(stored), "EAAG-page-token");
});

test("oauth state is signed, scoped and expires", () => {
  const state = signState({ company_id: "c1", user_id: "u1" }, SECRET, 1000);
  assert.equal(verifyState(state, SECRET, 1000).company_id, "c1");
  assert.equal(verifyState(state, "other-secret", 1000), null);
  assert.equal(verifyState(state, SECRET, 1000 + 16 * 60), null);
  const [body, sig] = state.split(".");
  const forged = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url")), company_id: "c2" }),
  ).toString("base64url");
  assert.equal(verifyState(`${forged}.${sig}`, SECRET, 1000), null);
});

test("webhook handshake succeeds only with the verify token", () => {
  const query = { "hub.mode": "subscribe", "hub.verify_token": "unit-test-verify-token", "hub.challenge": "42" };
  assert.equal(verifyWebhookHandshake(query, "unit-test-verify-token"), "42");
  assert.equal(verifyWebhookHandshake({ ...query, "hub.verify_token": "nope" }, "unit-test-verify-token"), null);
  assert.equal(verifyWebhookHandshake({ ...query, "hub.mode": "x" }, "unit-test-verify-token"), null);
});

test("webhook signature rejects tampered bodies", () => {
  const raw = Buffer.from(JSON.stringify({ object: "page", entry: [] }));
  const good = `sha256=${crypto.createHmac("sha256", SECRET).update(raw).digest("hex")}`;
  assert.equal(verifyWebhookSignature(raw, good, SECRET), true);
  assert.equal(verifyWebhookSignature(Buffer.from("{}"), good, SECRET), false);
  assert.equal(verifyWebhookSignature(raw, "sha256=00", SECRET), false);
  assert.equal(verifyWebhookSignature(raw, "", SECRET), false);
});

test("webhook and graph messages map to directions and customers", () => {
  const inbound = mapWebhookMessage(
    { sender: { id: PSID }, recipient: { id: PAGE_ID }, timestamp: 1700000000000, message: { mid: "m1", text: "hi" } },
    PAGE_ID,
  );
  assert.equal(inbound.direction, "inbound");
  assert.equal(inbound.customer_id, PSID);
  const echo = mapWebhookMessage(
    { sender: { id: PAGE_ID }, recipient: { id: PSID }, message: { mid: "m2", text: "yo", is_echo: true } },
    PAGE_ID,
  );
  assert.equal(echo.direction, "outbound");
  assert.equal(echo.customer_id, PSID);
  const fromGraph = mapGraphMessage(
    { id: "m3", created_time: "2026-01-01T00:00:00+0000", from: { id: PAGE_ID }, to: { data: [{ id: PSID }] }, message: "ok" },
    new Set([PAGE_ID]),
  );
  assert.equal(fromGraph.direction, "outbound");
  assert.equal(fromGraph.customer_id, PSID);
  assert.equal(isStatusForward("sent", "read"), true);
  assert.equal(isStatusForward("read", "delivered"), false);
  assert.equal(replyWindow(new Date(Date.now() - 25 * 3600e3)).can_reply, false);
  assert.equal(replyWindow(new Date()).can_reply, true);
});

test("Meta window errors become a clear reply_window_closed error", () => {
  const error = graph.graphError({ code: 10, error_subcode: 2018278, message: "(#10) outside of allowed window" }, 400);
  assert.equal(error.code, "reply_window_closed");
  assert.equal(error.status, 422);
});

function fbCommentChange({ id = "post1_c1", parent = "111_post1", from = { id: "555", name: "Sara" }, message = "Price?", verb = "add" } = {}) {
  return {
    field: "feed",
    value: {
      item: "comment",
      verb,
      comment_id: id,
      parent_id: parent,
      post_id: "111_post1",
      from,
      message,
      created_time: 1700000000,
      post: { message: "New arrivals" },
    },
  };
}

function igCommentChange({ id = "igc1", parent, from = { id: "777", username: "ali.k" }, text = "Size?" } = {}) {
  return { field: "comments", value: { id, text, from, media: { id: "media1" }, ...(parent ? { parent_id: parent } : {}) } };
}

test("facebook feed comment webhooks map to threads and replies", () => {
  const own = new Set([PAGE_ID, IG_ID]);
  const top = mapFacebookCommentChange(fbCommentChange(), own);
  assert.equal(top.platform, "messenger");
  assert.equal(top.is_reply, false);
  assert.equal(top.root_comment_id, "post1_c1");
  assert.equal(top.direction, "inbound");
  assert.equal(top.author_name, "Sara");
  assert.equal(top.sent_at.getTime(), 1700000000 * 1000);
  assert.equal(top.post_snippet, "New arrivals");
  const ours = mapFacebookCommentChange(fbCommentChange({ id: "post1_c2", parent: "post1_c1", from: { id: PAGE_ID, name: "Shop" } }), own);
  assert.equal(ours.is_reply, true);
  assert.equal(ours.root_comment_id, "post1_c1");
  assert.equal(ours.direction, "outbound");
  assert.equal(mapFacebookCommentChange({ field: "feed", value: { item: "reaction", verb: "add" } }, own), null);
  assert.equal(mapFacebookCommentChange(fbCommentChange({ verb: "remove" }), own).deleted, true);
});

test("instagram comment webhooks map to threads and replies", () => {
  const own = new Set([PAGE_ID, IG_ID]);
  const top = mapInstagramCommentChange(igCommentChange(), own);
  assert.equal(top.platform, "instagram");
  assert.equal(top.root_comment_id, "igc1");
  assert.equal(top.post_id, "media1");
  assert.equal(top.author_name, "ali.k");
  const reply = mapInstagramCommentChange(igCommentChange({ id: "igc2", parent: "igc1", from: { id: IG_ID, username: "shop" } }), own);
  assert.equal(reply.root_comment_id, "igc1");
  assert.equal(reply.direction, "outbound");
  assert.equal(mapInstagramCommentChange({ field: "mentions", value: {} }, own), null);
});

// ---- database ------------------------------------------------------------

const MONGO_URI = process.env.SOCIAL_INBOX_TEST_MONGO_URI || "mongodb://127.0.0.1:27017/social_inbox_unit_test";
let dbReady = false;

test.before(async () => {
  try {
    await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 2000 });
    await mongoose.connection.db.dropDatabase();
    await Promise.all([
      SocialConnection.syncIndexes(),
      SocialConversation.syncIndexes(),
      SocialMessage.syncIndexes(),
      SocialCommentThread.syncIndexes(),
      SocialComment.syncIndexes(),
      SocialBotSettings.syncIndexes(),
      SocialBotPrompt.syncIndexes(),
      SocialBotSession.syncIndexes(),
      SocialBotLog.syncIndexes(),
      SocialConnection.syncIndexes(),
    ]);
    dbReady = true;
  } catch {
    dbReady = false;
  }
});

test.after(async () => {
  graph.setFetch(null);
  bot.setGenerate(null);
  if (dbReady) {
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  }
});

function dbTest(name, fn) {
  test(name, async (t) => {
    if (!dbReady) return t.skip(`MongoDB not reachable at ${MONGO_URI}`);
    await Promise.all([
      SocialConnection.deleteMany({}),
      SocialConversation.deleteMany({}),
      SocialMessage.deleteMany({}),
      SocialCommentThread.deleteMany({}),
      SocialComment.deleteMany({}),
      SocialBotSettings.deleteMany({}),
      SocialBotPrompt.deleteMany({}),
      SocialBotSession.deleteMany({}),
      SocialBotLog.deleteMany({}),
      Integration.deleteMany({ company_id: { $in: [COMPANY_A, COMPANY_B] } }),
    ]);
    return fn(t);
  });
}

async function seedConnection(companyId, token = "PAGE-TOKEN-A") {
  return SocialConnection.create({
    company_id: companyId,
    page_id: PAGE_ID,
    page_name: "Shop",
    page_access_token: encryptToken(token),
    instagram_business_account_id: IG_ID,
    status: "connected",
  });
}

function inboundBody(mid, text = "hello") {
  return {
    object: "page",
    entry: [{ id: PAGE_ID, time: Date.now(), messaging: [
      { sender: { id: PSID }, recipient: { id: PAGE_ID }, timestamp: Date.now(), message: { mid, text } },
    ] }],
  };
}

function fakeFetch(handler) {
  const calls = [];
  graph.setFetch(async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const body = handler(String(url), init);
    return { ok: !body?.error, status: body?.error ? 400 : 200, json: async () => body };
  });
  return calls;
}

dbTest("webhook and sync upserts do not duplicate messages or conversations", async () => {
  await seedConnection(COMPANY_A);
  fakeFetch(() => ({ first_name: "Ali", last_name: "Khan" }));
  await service.ingestWebhook(inboundBody("mid.1"));
  await service.ingestWebhook(inboundBody("mid.1"));
  assert.equal(await SocialConversation.countDocuments(), 1);
  assert.equal(await SocialMessage.countDocuments(), 1);
  const conversation = await SocialConversation.findOne();
  assert.equal(conversation.unread_count, 1);
  assert.equal(conversation.customer_name, "Ali Khan");

  // Sync returns the same message under its conversation id.
  fakeFetch((url) => {
    if (url.includes(`/${PAGE_ID}/conversations`) && url.includes("platform=messenger")) {
      return { data: [{
        id: "t_1",
        participants: { data: [{ id: PSID, name: "Ali Khan" }, { id: PAGE_ID, name: "Shop" }] },
        messages: { data: [{ id: "mid.1", created_time: new Date().toISOString(), from: { id: PSID }, to: { data: [{ id: PAGE_ID }] }, message: "hello" }] },
      }] };
    }
    return { data: [] };
  });
  await service.syncCompany(COMPANY_A);
  await service.syncCompany(COMPANY_A);
  assert.equal(await SocialConversation.countDocuments(), 1);
  assert.equal(await SocialMessage.countDocuments(), 1);
  assert.equal((await SocialConversation.findOne()).meta_conversation_id, "t_1");
});

dbTest("reply uses the company's Page token and rejects another company's conversation", async () => {
  await seedConnection(COMPANY_A, "PAGE-TOKEN-A");
  fakeFetch(() => ({}));
  await service.ingestWebhook(inboundBody("mid.2"));
  const conversation = await SocialConversation.findOne();

  const calls = fakeFetch(() => ({ recipient_id: PSID, message_id: "mid.out.1" }));
  const [sent] = await service.reply(COMPANY_A, conversation._id, { text: "Thanks!" });
  assert.equal(sent.status, "sent");
  assert.equal(sent.meta_message_id, "mid.out.1");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, new RegExp(`/${PAGE_ID}/messages\\?access_token=PAGE-TOKEN-A`));
  const payload = JSON.parse(calls[0].init.body);
  assert.deepEqual(payload.recipient, { id: PSID });
  assert.equal(payload.messaging_type, "RESPONSE");

  await assert.rejects(
    service.reply(COMPANY_B, conversation._id, { text: "leak" }),
    (error) => error.status === 404,
  );
  assert.equal(calls.length, 1);

  // Echo webhook for the same mid does not create a second row.
  await service.ingestWebhook({
    object: "page",
    entry: [{ id: PAGE_ID, messaging: [{ sender: { id: PAGE_ID }, recipient: { id: PSID }, timestamp: Date.now(), message: { mid: "mid.out.1", text: "Thanks!", is_echo: true } }] }],
  });
  assert.equal(await SocialMessage.countDocuments({ direction: "outbound" }), 1);
});

dbTest("a failed send is stored as failed and returns Meta's message", async () => {
  await seedConnection(COMPANY_A);
  fakeFetch(() => ({}));
  await service.ingestWebhook(inboundBody("mid.3"));
  const conversation = await SocialConversation.findOne();
  fakeFetch(() => ({ error: { code: 10, error_subcode: 2018278, message: "outside of allowed window" } }));
  await assert.rejects(
    service.reply(COMPANY_A, conversation._id, { text: "late" }),
    (error) => error.code === "reply_window_closed" && error.failedMessage?.status === "failed",
  );
});

dbTest("disconnect disables the connection and clears its token", async () => {
  const connection = await seedConnection(COMPANY_A);
  const calls = fakeFetch(() => ({ success: true }));
  await service.disconnect(COMPANY_A);
  const fresh = await SocialConnection.findById(connection._id).select("+page_access_token");
  assert.equal(fresh.status, "disconnected");
  assert.equal(fresh.page_access_token, "");
  assert.equal(calls[0].init.method, "DELETE");
  const list = await service.listConversations(COMPANY_A, {});
  assert.equal(list.data.length, 0);
  await assert.rejects(service.disconnect(COMPANY_B), (error) => error.status === 404);
});

dbTest("comment webhooks and sync dedupe; own top-level comments are ignored", async () => {
  await seedConnection(COMPANY_A);
  const fbBody = { object: "page", entry: [{ id: PAGE_ID, time: Date.now(), changes: [fbCommentChange()] }] };
  await service.ingestWebhook(fbBody);
  await service.ingestWebhook(fbBody);
  await service.ingestWebhook({ object: "page", entry: [{ id: PAGE_ID, changes: [fbCommentChange({ id: "post1_own", parent: "111_post1", from: { id: PAGE_ID } })] }] });
  await service.ingestWebhook({ object: "instagram", entry: [{ id: IG_ID, time: Date.now(), changes: [igCommentChange()] }] });
  assert.equal(await SocialCommentThread.countDocuments(), 2);
  assert.equal(await SocialComment.countDocuments(), 2);
  const fbThread = await SocialCommentThread.findOne({ platform: "messenger" });
  assert.equal(fbThread.unread_count, 1);
  assert.equal(fbThread.comment_text, "Price?");

  fakeFetch((url) => {
    if (url.includes(`/${PAGE_ID}/posts`)) {
      return { data: [{ id: "111_post1", message: "New arrivals", comments: { data: [
        { id: "post1_c1", message: "Price?", from: { id: "555", name: "Sara" }, created_time: "2023-11-14T22:13:20+0000",
          comments: { data: [{ id: "post1_c9", message: "1500", from: { id: PAGE_ID, name: "Shop" }, created_time: "2023-11-14T23:00:00+0000" }] } },
      ] } }] };
    }
    if (url.includes(`/${IG_ID}/media`)) {
      return { data: [{ id: "media1", caption: "Drop", comments: { data: [{ id: "igc1", text: "Size?", username: "ali.k", from: { id: "777", username: "ali.k" } }] } }] };
    }
    return { data: [] };
  });
  await service.syncCompany(COMPANY_A);
  await service.syncCompany(COMPANY_A);
  assert.equal(await SocialCommentThread.countDocuments(), 2);
  assert.equal(await SocialComment.countDocuments(), 3);
  assert.equal((await SocialCommentThread.findOne({ platform: "instagram" })).post_snippet, "Drop");
  const list = await comments.listCommentThreads(COMPANY_A, { platform: "messenger" });
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].last_direction, "outbound");
});

dbTest("comment replies post publicly with the company token and stay tenant-scoped", async () => {
  await seedConnection(COMPANY_A, "PAGE-TOKEN-A");
  await service.ingestWebhook({ object: "page", entry: [{ id: PAGE_ID, changes: [fbCommentChange()] }] });
  await service.ingestWebhook({ object: "instagram", entry: [{ id: IG_ID, changes: [igCommentChange()] }] });
  const fbThread = await SocialCommentThread.findOne({ platform: "messenger" });
  const igThread = await SocialCommentThread.findOne({ platform: "instagram" });
  // An old comment: no 24-hour window applies.
  await SocialComment.updateMany({}, { $set: { sent_at: new Date(Date.now() - 10 * 86400e3) } });

  let calls = fakeFetch(() => ({ id: "post1_r1" }));
  const fb = await comments.replyToComment(COMPANY_A, fbThread._id, { text: "Rs 1500" });
  assert.equal(fb.comment.status, "sent");
  assert.equal(fb.comment.meta_comment_id, "post1_r1");
  assert.match(calls[0].url, /\/post1_c1\/comments\?access_token=PAGE-TOKEN-A/);
  assert.equal(JSON.parse(calls[0].init.body).message, "Rs 1500");

  calls = fakeFetch(() => ({ id: "igr1" }));
  const ig = await comments.replyToComment(COMPANY_A, igThread._id, { text: "M and L" });
  assert.equal(ig.comment.meta_comment_id, "igr1");
  assert.match(calls[0].url, /\/igc1\/replies\?access_token=PAGE-TOKEN-A/);

  // Webhook echo of our reply is not stored twice.
  await service.ingestWebhook({ object: "page", entry: [{ id: PAGE_ID, changes: [fbCommentChange({ id: "post1_r1", parent: "post1_c1", from: { id: PAGE_ID }, message: "Rs 1500" })] }] });
  assert.equal(await SocialComment.countDocuments({ direction: "outbound" }), 2);

  calls = fakeFetch(() => ({ id: "leak" }));
  await assert.rejects(comments.replyToComment(COMPANY_B, fbThread._id, { text: "x" }), (e) => e.status === 404);
  await assert.rejects(comments.getCommentThread(COMPANY_B, fbThread._id), (e) => e.status === 404);
  await assert.rejects(comments.markCommentRead(COMPANY_B, fbThread._id), (e) => e.status === 404);
  assert.equal((await comments.listCommentThreads(COMPANY_B, {})).data.length, 0);
  assert.equal(calls.length, 0);

  const read = await comments.markCommentRead(COMPANY_A, fbThread._id);
  assert.equal(read.unread_count, 0);
});

dbTest("a failed comment reply is stored as failed", async () => {
  await seedConnection(COMPANY_A);
  await service.ingestWebhook({ object: "page", entry: [{ id: PAGE_ID, changes: [fbCommentChange()] }] });
  const thread = await SocialCommentThread.findOne();
  fakeFetch(() => ({ error: { code: 200, message: "(#200) Permissions error" } }));
  await assert.rejects(
    comments.replyToComment(COMPANY_A, thread._id, { text: "hi" }),
    (e) => e.code === "comment_permission_missing" && e.failedComment?.status === "failed",
  );
});

// ---- HTTP: webhook routes -----------------------------------------------

async function withServer(fn) {
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }));
  app.use("/api/social-inbox", require("../src/socialInbox/routes"));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/api/social-inbox`);
  } finally {
    server.close();
  }
}

test("GET /webhook echoes the challenge or returns 403", async () => {
  await withServer(async (base) => {
    const ok = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=unit-test-verify-token&hub.challenge=777`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "777");
    const bad = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=777`);
    assert.equal(bad.status, 403);
  });
});

test("POST /webhook rejects a bad signature", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": "sha256=deadbeef" },
      body: JSON.stringify({ object: "page", entry: [] }),
    });
    assert.equal(response.status, 401);
  });
});

async function seedStore(companyId, name = "Nightsuit.pk") {
  return Integration.create({
    store_type: "shopify",
    name,
    url: "https://nightsuit.pk",
    key: "k",
    secret: "s",
    description: name,
    company_id: companyId,
    status: "active",
  });
}

dbTest("webhook ingest stores a customer reply without running Sync", async () => {
  await seedConnection(COMPANY_A);
  fakeFetch((url) => {
    if (String(url).includes("/messages")) return { recipient_id: PSID, message_id: "mid.out.live" };
    return { first_name: "Ali", last_name: "Khan" };
  });
  await service.ingestWebhook(inboundBody("mid.live.1", "first"));
  const conversation = await SocialConversation.findOne();
  await service.reply(COMPANY_A, conversation._id, { text: "Thanks" });
  await service.ingestWebhook(inboundBody("mid.live.2", "customer replied again"));
  const inbound = await SocialMessage.find({ direction: "inbound" }).sort({ sent_at: 1 });
  assert.equal(inbound.length, 2);
  assert.equal(inbound[1].text, "customer replied again");
  const connection = await SocialConnection.findOne();
  assert.ok(connection.last_webhook_at);
  const listed = await service.listConversations(COMPANY_A, {});
  assert.equal(listed.data[0].last_message, "customer replied again");
});

dbTest("one Page links to one store and a store cannot be shared", async () => {
  const connection = await seedConnection(COMPANY_A);
  const store = await seedStore(COMPANY_A);
  const other = await seedStore(COMPANY_A, "Other.pk");
  const mapped = await service.mapConnection(COMPANY_A, connection._id, store._id);
  assert.equal(mapped.integration_id, String(store._id));
  assert.equal(mapped.integration_name, "Nightsuit.pk");
  assert.equal(mapped.mapping_required, false);

  const second = await SocialConnection.create({
    company_id: COMPANY_A,
    page_id: "333",
    page_name: "Other Page",
    page_access_token: encryptToken("PAGE-TOKEN-B"),
    status: "connected",
  });
  await assert.rejects(
    service.mapConnection(COMPANY_A, second._id, store._id),
    (error) => error.status === 409 && error.code === "integration_already_linked",
  );
  await service.mapConnection(COMPANY_A, second._id, other._id);
  await assert.rejects(service.mapConnection(COMPANY_B, connection._id, store._id), (error) => error.status === 404);

  fakeFetch(() => ({ first_name: "Ali", last_name: "Khan" }));
  await service.ingestWebhook(inboundBody("mid.store.1"));
  const listed = await service.listConversations(COMPANY_A, { integration_id: String(store._id) });
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].integration_name, "Nightsuit.pk");
});

dbTest("bot preview and auto-reply stay on the linked store; staff reply pauses the bot", async () => {
  const connection = await seedConnection(COMPANY_A);
  const store = await seedStore(COMPANY_A);
  await service.mapConnection(COMPANY_A, connection._id, store._id);
  await bot.saveSettings(COMPANY_A, connection._id, { enabled: true, mode: "auto", pause_on_staff_reply: true });
  bot.setGenerate(async ({ orders }) => (orders.length ? `Order ${orders[0].order_no} is ${orders[0].status}` : "How can I help?"));

  const preview = await bot.preview(COMPANY_A, connection._id, "Hi");
  assert.equal(preview.draft, "How can I help?");

  fakeFetch((url) => {
    if (String(url).includes("/messages")) return { recipient_id: PSID, message_id: `mid.bot.${Date.now()}` };
    return { first_name: "Ali", last_name: "Khan" };
  });
  await service.ingestWebhook(inboundBody("mid.bot.1", "hello"));
  let outbound = [];
  for (let i = 0; i < 20 && !outbound.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    outbound = await SocialMessage.find({ direction: "outbound", sent_by_bot: true });
  }
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].text, "How can I help?");

  const conversation = await SocialConversation.findOne();
  await service.reply(COMPANY_A, conversation._id, { text: "Staff here" });
  const session = await bot.getSession(COMPANY_A, conversation._id);
  assert.equal(session.status, "bot");
  assert.ok(session.last_staff_at);

  await service.ingestWebhook(inboundBody("mid.bot.2", "still there?"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await SocialMessage.countDocuments({ sent_by_bot: true }), 1);
});

dbTest("sync of a new inbound message lets the bot reply when webhooks missed it", async () => {
  const connection = await seedConnection(COMPANY_A);
  const store = await seedStore(COMPANY_A);
  await service.mapConnection(COMPANY_A, connection._id, store._id);
  await bot.saveSettings(COMPANY_A, connection._id, { enabled: true, mode: "auto", pause_on_staff_reply: false });
  bot.setGenerate(async () => "Assalam o alaikum, Night Suit here.");
  fakeFetch((url) => {
    if (String(url).includes("/messages")) return { recipient_id: PSID, message_id: "mid.bot.sync" };
    if (String(url).includes(`/${PAGE_ID}/conversations`) && String(url).includes("platform=messenger")) {
      return { data: [{
        id: "t_sync",
        participants: { data: [{ id: PSID, name: "Ali Khan" }, { id: PAGE_ID, name: "Shop" }] },
        messages: { data: [{ id: "mid.sync.1", created_time: new Date().toISOString(), from: { id: PSID }, to: { data: [{ id: PAGE_ID }] }, message: "price?" }] },
      }] };
    }
    return { data: [] };
  });
  await service.syncCompany(COMPANY_A);
  const outbound = await SocialMessage.find({ sent_by_bot: true });
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].text, "Assalam o alaikum, Night Suit here.");
});

dbTest("live catch-up imports a missed customer message and lets the bot reply", async () => {
  const connection = await seedConnection(COMPANY_A);
  const store = await seedStore(COMPANY_A);
  await service.mapConnection(COMPANY_A, connection._id, store._id);
  await bot.saveSettings(COMPANY_A, connection._id, { enabled: true, mode: "auto", pause_on_staff_reply: false });
  bot.setGenerate(async () => "Night Suit can help with that.");
  fakeFetch((url) => {
    if (String(url).includes("/messages")) return { recipient_id: PSID, message_id: "mid.bot.livepoll" };
    if (String(url).includes(`/${PAGE_ID}/conversations`) && String(url).includes("platform=messenger")) {
      return { data: [{
        id: "t_live",
        participants: { data: [{ id: PSID, name: "Ali Khan" }, { id: PAGE_ID, name: "Shop" }] },
        messages: { data: [{ id: "mid.livepoll.1", created_time: new Date().toISOString(), from: { id: PSID }, to: { data: [{ id: PAGE_ID }] }, message: "Koi acha suit btao" }] },
      }] };
    }
    return { data: [] };
  });
  const first = await service.liveCatchUp({ companyId: COMPANY_A });
  assert.equal(first.ran, 1);
  const inbound = await SocialMessage.findOne({ meta_message_id: "mid.livepoll.1" });
  assert.equal(inbound.text, "Koi acha suit btao");
  const outbound = await SocialMessage.find({ sent_by_bot: true });
  assert.equal(outbound.length, 1);

  await SocialConnection.updateOne({ _id: connection._id }, { $set: { last_webhook_at: new Date() } });
  const skipped = await service.liveCatchUp({ companyId: COMPANY_A });
  assert.equal(skipped.ran, 0);
});

test("connect URL carries a safe POS return address in the signed state", async () => {
  assert.equal(service.cleanReturnTo("https://pos.ordershub.pk/social-inbox/settings?x=1"), "https://pos.ordershub.pk/social-inbox/settings");
  assert.equal(service.cleanReturnTo("https://testv3.websitedemolynk.com/pos/social-inbox/settings"), "https://testv3.websitedemolynk.com/pos/social-inbox/settings");
  assert.equal(service.cleanReturnTo("http://localhost:5173/social-inbox/settings"), "http://localhost:5173/social-inbox/settings");
  assert.equal(service.cleanReturnTo("http://evil.com/social-inbox/settings"), "");
  assert.equal(service.cleanReturnTo("https://evil.com/login"), "");
  assert.equal(service.cleanReturnTo("javascript:alert(1)"), "");
  const url = new URL(await service.buildConnectUrl({ companyId: COMPANY_A, userId: "u1", returnTo: "https://pos.ordershub.pk/social-inbox/settings" }));
  const state = verifyState(url.searchParams.get("state"), SECRET);
  assert.equal(state.return_to, "https://pos.ordershub.pk/social-inbox/settings");
});
