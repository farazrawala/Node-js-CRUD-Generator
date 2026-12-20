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
const { mapWebhookMessage, mapGraphMessage, isStatusForward, replyWindow } = require("../src/socialInbox/mappers");
const graph = require("../src/socialInbox/graph");
const service = require("../src/socialInbox/service");
const { SocialConnection, SocialConversation, SocialMessage } = require("../src/socialInbox/models");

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

// ---- database ------------------------------------------------------------

const MONGO_URI = process.env.SOCIAL_INBOX_TEST_MONGO_URI || "mongodb://127.0.0.1:27017/social_inbox_unit_test";
let dbReady = false;

test.before(async () => {
  try {
    await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 2000 });
    await mongoose.connection.db.dropDatabase();
    await Promise.all([SocialConnection.syncIndexes(), SocialConversation.syncIndexes(), SocialMessage.syncIndexes()]);
    dbReady = true;
  } catch {
    dbReady = false;
  }
});

test.after(async () => {
  graph.setFetch(null);
  if (dbReady) {
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  }
});

function dbTest(name, fn) {
  test(name, async (t) => {
    if (!dbReady) return t.skip(`MongoDB not reachable at ${MONGO_URI}`);
    await Promise.all([SocialConnection.deleteMany({}), SocialConversation.deleteMany({}), SocialMessage.deleteMany({})]);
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
