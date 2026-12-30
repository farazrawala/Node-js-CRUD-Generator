/**
 * Facebook Page and Instagram post comments: webhook ingest, sync, reads and
 * public replies. Every read and write is scoped by company_id.
 * Meta comment ids are the dedupe keys, so webhooks and sync never duplicate rows.
 * @module src/socialInbox/comments
 */

const mongoose = require("mongoose");
const graph = require("./graph");
const { SocialConnection, SocialCommentThread, SocialComment } = require("./models");
const {
  mapGraphComment,
  previewText,
  presentCommentThread,
  presentComment,
} = require("./mappers");

// service.js requires this module, so load it lazily to avoid a require cycle.
const service = () => require("./service");

const PERMISSION_CODES = new Set([3, 10, 200, 210]);

function isDuplicateKey(error) {
  return error?.code === 11000;
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ownIdsOf(connection) {
  return new Set(
    [connection.page_id, connection.instagram_business_account_id].filter(Boolean).map(String),
  );
}

/** Graph permission errors get a hint to reconnect the Page. */
function withPermissionHint(error) {
  if (PERMISSION_CODES.has(Number(error?.meta?.code)) && !error.reconnectHint) {
    error.message = `${error.message} Reconnect the Page in Social inbox settings to grant comment permissions.`;
    error.code = "comment_permission_missing";
    error.reconnectHint = true;
  }
  return error;
}

// ---- store -----------------------------------------------------------------

async function findThread(companyId, platform, rootId) {
  return SocialCommentThread.findOne({
    company_id: companyId,
    platform,
    meta_comment_id: String(rootId),
  });
}

async function createThread(connection, data, extra = {}) {
  const set = {
    connection_id: connection._id,
    post_id: data.post_id || "",
    commenter_id: data.author_id || "",
    commenter_name: data.author_name || "",
    comment_text: data.is_reply ? "" : data.text || "",
  };
  if (extra.post_snippet || data.post_snippet) set.post_snippet = extra.post_snippet || data.post_snippet;
  if (extra.post_permalink || data.post_permalink) {
    set.post_permalink = extra.post_permalink || data.post_permalink;
  }
  try {
    return await SocialCommentThread.findOneAndUpdate(
      {
        company_id: connection.company_id,
        platform: data.platform,
        meta_comment_id: data.root_comment_id,
      },
      { $setOnInsert: set },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    return findThread(connection.company_id, data.platform, data.root_comment_id);
  }
}

async function upsertComment(thread, data) {
  const filter = { company_id: thread.company_id, meta_comment_id: data.meta_comment_id };
  const existing = await SocialComment.findOne(filter);
  if (existing) {
    let dirty = false;
    if (data.text && data.text !== existing.text && existing.status !== "deleted") {
      existing.text = data.text;
      dirty = true;
    }
    if (data.author_name && !existing.author_name) {
      existing.author_name = data.author_name;
      dirty = true;
    }
    if (dirty) await existing.save();
    return { comment: existing, inserted: false };
  }
  try {
    const comment = await SocialComment.create({
      company_id: thread.company_id,
      thread_id: thread._id,
      platform: thread.platform,
      meta_comment_id: data.meta_comment_id,
      parent_comment_id: data.parent_comment_id || "",
      direction: data.direction,
      text: data.text || "",
      author_id: data.author_id || "",
      author_name: data.author_name || "",
      sent_at: data.sent_at || new Date(),
      status: data.status || (data.direction === "outbound" ? "sent" : "received"),
    });
    return { comment, inserted: true };
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    return { comment: await SocialComment.findOne(filter), inserted: false };
  }
}

async function touchThread(thread, comment, { countUnread = false } = {}) {
  const sentAt = new Date(comment.sent_at);
  const set = {};
  const update = {};
  if (!thread.last_at || sentAt >= new Date(thread.last_at)) {
    set.last_text = previewText(comment.text);
    set.last_at = sentAt;
    set.last_direction = comment.direction;
  }
  if (!comment.parent_comment_id && comment.direction === "inbound" && !thread.comment_text) {
    set.comment_text = comment.text || "";
  }
  if (Object.keys(set).length) update.$set = set;
  if (countUnread && comment.direction === "inbound") update.$inc = { unread_count: 1 };
  if (!Object.keys(update).length) return thread;
  const fresh = await SocialCommentThread.findOneAndUpdate(
    { _id: thread._id, company_id: thread.company_id },
    update,
    { new: true },
  );
  return fresh || thread;
}

/**
 * Stores one mapped comment (webhook or sync). Our own top-level comments are
 * ignored; our own replies are stored only under a thread we already track.
 */
async function storeComment(connection, data, { countUnread = true, extra = {} } = {}) {
  if (!data) return null;
  if (data.deleted) {
    await SocialComment.updateOne(
      { company_id: connection.company_id, meta_comment_id: data.meta_comment_id },
      { $set: { status: "deleted" } },
    );
    return null;
  }
  let thread = await findThread(connection.company_id, data.platform, data.root_comment_id);
  if (!thread) {
    if (data.direction === "outbound") return null;
    thread = await createThread(connection, data, extra);
  }
  const { comment, inserted } = await upsertComment(thread, data);
  if (inserted) await touchThread(thread, comment, { countUnread });
  return { thread, comment, inserted };
}

// ---- webhook ---------------------------------------------------------------

/** One mapped webhook change for every trusted connection of the entry. */
async function ingestCommentChange(connection, data) {
  return storeComment(connection, data, { countUnread: true });
}

// ---- sync ------------------------------------------------------------------

async function syncFacebookComments(connection, token, { posts = 10, perPost = 25 } = {}) {
  const ownIds = ownIdsOf(connection);
  const fields = [
    "id",
    "message",
    "permalink_url",
    "created_time",
    `comments.limit(${perPost}).filter(toplevel).order(reverse_chronological){id,message,from,created_time,comments.limit(${perPost}){id,message,from,created_time}}`,
  ].join(",");
  const rows = await graph.graphGetAll(
    `${connection.page_id}/posts`,
    { fields, limit: posts, access_token: token },
    { maxPages: 1 },
  );
  return storeSynced(connection, "messenger", rows, ownIds, (post) => ({
    postId: String(post.id),
    snippet: String(post.message || ""),
    permalink: String(post.permalink_url || ""),
    comments: post.comments?.data || [],
    repliesOf: (comment) => comment.comments?.data || [],
  }));
}

async function syncInstagramComments(connection, token, { posts = 10, perPost = 25 } = {}) {
  const ownIds = ownIdsOf(connection);
  const fields = [
    "id",
    "caption",
    "permalink",
    "timestamp",
    `comments.limit(${perPost}){id,text,username,from,timestamp,replies.limit(${perPost}){id,text,username,from,timestamp}}`,
  ].join(",");
  const rows = await graph.graphGetAll(
    `${connection.instagram_business_account_id}/media`,
    { fields, limit: posts, access_token: token },
    { maxPages: 1 },
  );
  return storeSynced(connection, "instagram", rows, ownIds, (media) => ({
    postId: String(media.id),
    snippet: String(media.caption || ""),
    permalink: String(media.permalink || ""),
    comments: media.comments?.data || [],
    repliesOf: (comment) => comment.replies?.data || [],
  }));
}

async function storeSynced(connection, platform, posts, ownIds, shape) {
  let threads = 0;
  let added = 0;
  for (const raw of posts) {
    const post = shape(raw);
    const extra = { post_snippet: post.snippet.slice(0, 300), post_permalink: post.permalink };
    for (const rawComment of post.comments) {
      const root = mapGraphComment(platform, rawComment, { postId: post.postId, ownIds });
      if (!root || root.direction === "outbound") continue;
      const stored = await storeComment(connection, root, { countUnread: true, extra });
      if (!stored) continue;
      threads += 1;
      if (stored.inserted) added += 1;
      // Fill in post details on threads first seen through a webhook.
      if (!stored.thread.post_snippet && extra.post_snippet) {
        await SocialCommentThread.updateOne(
          { _id: stored.thread._id, company_id: connection.company_id },
          { $set: extra },
        );
      }
      const replies = post
        .repliesOf(rawComment)
        .map((row) => mapGraphComment(platform, row, { postId: post.postId, parentId: root.meta_comment_id, ownIds }))
        .filter(Boolean)
        .sort((a, b) => a.sent_at - b.sent_at);
      for (const reply of replies) {
        const saved = await storeComment(connection, reply, { countUnread: true });
        if (saved?.inserted) added += 1;
      }
    }
  }
  return { threads, new_comments: added };
}

/** Imports recent post comments for one connection. Errors per platform are returned, not thrown. */
async function syncComments(connection, token) {
  const result = {};
  const errors = [];
  const jobs = [["messenger", syncFacebookComments]];
  if (connection.instagram_business_account_id) jobs.push(["instagram", syncInstagramComments]);
  for (const [platform, job] of jobs) {
    try {
      result[platform] = await job(connection, token);
    } catch (error) {
      withPermissionHint(error);
      console.warn(`[social-inbox] sync ${platform} comments:`, error?.message || String(error));
      result[platform] = { error: error.message };
      errors.push(`${platform} comments: ${error.message}`);
    }
  }
  return { result, errors };
}

// ---- reads -----------------------------------------------------------------

async function connectedIds(companyId) {
  const rows = await SocialConnection.find({
    company_id: companyId,
    status: { $in: ["connected", "error"] },
  })
    .select("_id")
    .lean();
  return rows.map((row) => row._id);
}

async function listCommentThreads(companyId, query = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 30));
  const { ids, connections } = await service().scopedConnectionIds(companyId, query);
  const base = { company_id: companyId, connection_id: { $in: ids } };
  const filter = { ...base };
  if (query.platform === "messenger" || query.platform === "instagram") {
    filter.platform = query.platform;
  }
  const search = String(query.search || "").trim();
  if (search) {
    const pattern = { $regex: escapeRegex(search.slice(0, 100)), $options: "i" };
    filter.$or = [{ commenter_name: pattern }, { comment_text: pattern }, { last_text: pattern }];
  }
  const [rows, total, unread] = await Promise.all([
    SocialCommentThread.find(filter)
      .sort({ last_at: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    SocialCommentThread.countDocuments(filter),
    SocialCommentThread.aggregate([
      { $match: base },
      { $group: { _id: "$platform", unread: { $sum: "$unread_count" } } },
    ]),
  ]);
  const unreadBy = Object.fromEntries(unread.map((row) => [row._id, row.unread]));
  return {
    data: rows.map((row) => presentCommentThread(service().attachStore(row, connections))),
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
    unread: {
      all: (unreadBy.messenger || 0) + (unreadBy.instagram || 0),
      messenger: unreadBy.messenger || 0,
      instagram: unreadBy.instagram || 0,
    },
  };
}

async function loadThread(companyId, threadId) {
  if (!mongoose.isValidObjectId(threadId)) throw service().httpError(404, "Unknown comment.");
  const thread = await SocialCommentThread.findOne({ _id: threadId, company_id: companyId });
  if (!thread) throw service().httpError(404, "Comment not found.");
  return thread;
}

async function getCommentThread(companyId, threadId) {
  const thread = await loadThread(companyId, threadId);
  const rows = await SocialComment.find({ company_id: companyId, thread_id: thread._id })
    .sort({ sent_at: 1, _id: 1 })
    .limit(500)
    .lean();
  const connections = await service().connectionMap(companyId);
  return {
    thread: presentCommentThread(service().attachStore(thread.toObject(), connections)),
    data: rows.map(presentComment),
  };
}

async function markCommentRead(companyId, threadId) {
  const thread = await loadThread(companyId, threadId);
  thread.unread_count = 0;
  await thread.save();
  return presentCommentThread(thread.toObject());
}

// ---- reply -----------------------------------------------------------------

/**
 * Posts a public reply on the thread's top-level comment with the company's
 * Page token. There is no 24-hour window for comment replies.
 */
async function replyToComment(companyId, threadId, { text, userId }) {
  const { httpError, loadConnectionWithToken } = service();
  const thread = await loadThread(companyId, threadId);
  const message = String(text || "").trim();
  if (!message) throw httpError(400, "Type a reply.");
  if (message.length > 2000) throw httpError(400, "Replies can be at most 2000 characters.");

  const { connection, token } = await loadConnectionWithToken(companyId, thread.connection_id);
  const instagram = thread.platform === "instagram";
  const pending = await SocialComment.create({
    company_id: thread.company_id,
    thread_id: thread._id,
    platform: thread.platform,
    parent_comment_id: thread.meta_comment_id,
    direction: "outbound",
    text: message,
    author_id: instagram ? connection.instagram_business_account_id : connection.page_id,
    author_name: instagram ? connection.instagram_username : connection.page_name,
    sent_at: new Date(),
    status: "sending",
    sent_by: userId,
  });

  let result;
  try {
    // Facebook: POST /{comment-id}/comments. Instagram: POST /{ig-comment-id}/replies.
    const path = `${thread.meta_comment_id}/${instagram ? "replies" : "comments"}`;
    result = await graph.graphPost(path, { token, json: { message } });
  } catch (error) {
    withPermissionHint(error);
    if (error.code === "reply_window_closed") {
      error.code = "meta_error";
      error.status = 400;
    }
    pending.status = "failed";
    pending.error_message = String(error.message || "Reply failed").slice(0, 500);
    await pending.save();
    error.failedComment = presentComment(pending.toObject());
    throw error;
  }

  const id = String(result?.id || "");
  let saved = pending;
  pending.status = "sent";
  if (id) pending.meta_comment_id = id;
  try {
    await pending.save();
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    // The webhook stored our reply first: keep that row.
    await SocialComment.deleteOne({ _id: pending._id });
    saved = await SocialComment.findOne({ company_id: thread.company_id, meta_comment_id: id });
  }
  const freshThread = await touchThread(thread, saved);
  return {
    comment: presentComment(saved.toObject()),
    thread: presentCommentThread(freshThread.toObject ? freshThread.toObject() : freshThread),
  };
}

module.exports = {
  ingestCommentChange,
  syncComments,
  listCommentThreads,
  getCommentThread,
  markCommentRead,
  replyToComment,
};
