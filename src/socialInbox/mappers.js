/**
 * Pure mapping from Meta payloads (Graph reads and webhooks) to our rows.
 * @module src/socialInbox/mappers
 */

const { REPLY_WINDOW_MS, CONNECTION_FEATURES_VERSION } = require("./config");

const STATUS_RANK = { sending: 0, sent: 1, delivered: 2, read: 3 };

function toDate(value) {
  if (value == null || value === "") return new Date();
  if (typeof value === "number") return new Date(value);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function attachmentType(raw) {
  const mime = String(raw?.mime_type || "");
  if (raw?.type) return String(raw.type);
  if (raw?.image_data || mime.startsWith("image/")) return "image";
  if (raw?.video_data || mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}

/** Accepts Graph `attachments.data[]` or webhook `message.attachments[]`. */
function mapAttachments(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
  return list
    .map((item) => ({
      type: attachmentType(item),
      url: String(
        item?.payload?.url ||
          item?.image_data?.url ||
          item?.video_data?.url ||
          item?.file_url ||
          item?.url ||
          "",
      ),
      name: String(item?.name || item?.title || ""),
      mime_type: String(item?.mime_type || ""),
    }))
    .filter((item) => item.url || item.name);
}

function previewText(text, attachments = []) {
  const clean = String(text || "").trim();
  if (clean) return clean.slice(0, 500);
  if (attachments.length) {
    const kind = attachments[0].type || "file";
    return `[${kind}]`;
  }
  return "";
}

/**
 * Graph message (from /{conversation}?fields=messages{...}).
 * `ownIds` holds the Page id and Instagram account id.
 */
function mapGraphMessage(raw, ownIds) {
  if (!raw?.id) return null;
  const fromId = String(raw.from?.id || "");
  const toId = String(raw.to?.data?.[0]?.id || "");
  const outbound = ownIds.has(fromId);
  return {
    meta_message_id: String(raw.id),
    direction: outbound ? "outbound" : "inbound",
    text: String(raw.message || ""),
    attachments: mapAttachments(raw.attachments),
    sender_id: fromId,
    recipient_id: toId,
    sent_at: toDate(raw.created_time),
    status: outbound ? "sent" : "received",
    customer_id: outbound ? toId : fromId,
    customer_name: outbound
      ? String(raw.to?.data?.[0]?.name || raw.to?.data?.[0]?.username || "")
      : String(raw.from?.name || raw.from?.username || ""),
  };
}

/** Customer participant of a Graph conversation. */
function customerParticipant(conversation, ownIds) {
  const people = conversation?.participants?.data || [];
  const found = people.find((person) => person?.id && !ownIds.has(String(person.id)));
  if (!found) return null;
  return {
    id: String(found.id),
    name: String(found.name || found.username || ""),
  };
}

/**
 * Webhook `entry.messaging[]` message or postback event.
 * Returns null for events this module does not store.
 */
function mapWebhookMessage(event, ownId) {
  const senderId = String(event?.sender?.id || "");
  const recipientId = String(event?.recipient?.id || "");
  if (event?.message) {
    const message = event.message;
    if (!message.mid || message.is_deleted || message.is_unsupported) return null;
    const outbound = Boolean(message.is_echo) || senderId === String(ownId);
    return {
      meta_message_id: String(message.mid),
      direction: outbound ? "outbound" : "inbound",
      text: String(message.text || ""),
      attachments: mapAttachments(message.attachments),
      sender_id: senderId,
      recipient_id: recipientId,
      sent_at: toDate(event.timestamp),
      status: outbound ? "sent" : "received",
      reply_to_mid: String(message.reply_to?.mid || ""),
      customer_id: outbound ? recipientId : senderId,
    };
  }
  if (event?.postback) {
    const postback = event.postback;
    return {
      meta_message_id: String(
        postback.mid || `postback:${senderId}:${event.timestamp || Date.now()}`,
      ),
      direction: "inbound",
      text: String(postback.title || postback.payload || ""),
      attachments: [],
      sender_id: senderId,
      recipient_id: recipientId,
      sent_at: toDate(event.timestamp),
      status: "received",
      reply_to_mid: "",
      customer_id: senderId,
    };
  }
  return null;
}

/** True when `next` moves an outbound status forward. */
function isStatusForward(current, next) {
  if (!(next in STATUS_RANK)) return false;
  if (!(current in STATUS_RANK)) return current !== "failed" && current !== "received";
  return STATUS_RANK[next] > STATUS_RANK[current];
}

function replyWindow(lastInboundAt, now = Date.now()) {
  if (!lastInboundAt) return { can_reply: false, reply_window_ends_at: null };
  const endsAt = new Date(new Date(lastInboundAt).getTime() + REPLY_WINDOW_MS);
  return { can_reply: endsAt.getTime() > now, reply_window_ends_at: endsAt };
}

function presentConnection(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    page_id: row.page_id,
    page_name: row.page_name || "",
    instagram_business_account_id: row.instagram_business_account_id || "",
    instagram_username: row.instagram_username || "",
    instagram_linked: Boolean(row.instagram_business_account_id),
    status: row.status,
    token_expires_at: row.token_expires_at || null,
    connected_at: row.connected_at || null,
    last_sync_at: row.last_sync_at || null,
    last_error: row.last_error || "",
    comments_enabled: Number(row.features_version || 0) >= CONNECTION_FEATURES_VERSION,
    needs_reconnect: Number(row.features_version || 0) < CONNECTION_FEATURES_VERSION,
    integration_id: row.integration_id ? String(row.integration_id) : "",
    integration_name: row.integration_name || "",
    store_type: row.store_type || "",
    store_url: row.store_url || "",
    mapping_required: !row.integration_id,
    webhook_subscribed: Boolean(row.webhook_subscribed),
    webhook_subscribed_at: row.webhook_subscribed_at || null,
    last_webhook_at: row.last_webhook_at || null,
    last_webhook_error: row.last_webhook_error || "",
    live:
      row.status === "connected" &&
      !row.last_webhook_error &&
      !/Webhook subscription failed/i.test(row.last_error || ""),
  };
}

function presentConversation(row, now = Date.now()) {
  return {
    id: String(row._id),
    connection_id: String(row.connection_id),
    platform: row.platform,
    customer_id: row.customer_id,
    customer_name: row.customer_name || "",
    customer_avatar: row.customer_avatar || "",
    last_message: row.last_message || "",
    last_message_at: row.last_message_at || null,
    last_direction: row.last_direction || "",
    unread_count: row.unread_count || 0,
    bot_draft: row.bot_draft || "",
    bot_session_status: row.bot_session_status || "bot",
    page_name: row.page_name || "",
    integration_id: row.integration_id ? String(row.integration_id) : "",
    integration_name: row.integration_name || "",
    ...replyWindow(row.last_inbound_at, now),
  };
}

function presentMessage(row) {
  return {
    id: String(row._id),
    conversation_id: String(row.conversation_id),
    platform: row.platform,
    meta_message_id: row.meta_message_id || "",
    direction: row.direction,
    text: row.text || "",
    attachments: (row.attachments || []).map((item) => ({
      type: item.type,
      url: item.url,
      name: item.name,
      mime_type: item.mime_type,
    })),
    sent_at: row.sent_at,
    status: row.status,
    error_message: row.error_message || "",
    sent_by_bot: Boolean(row.sent_by_bot),
  };
}

// ---- post comments -------------------------------------------------------

/** Webhook times come in Unix seconds; Graph reads in ISO strings. */
function commentDate(value) {
  if (typeof value === "number" || /^\d+$/.test(String(value || ""))) {
    const n = Number(value);
    return new Date(n < 1e12 ? n * 1000 : n);
  }
  return toDate(value);
}

function commentRow({ platform, id, parentId, postId, text, from, createdAt, ownIds, deleted }) {
  if (!id) return null;
  const authorId = String(from?.id || "");
  const outbound = Boolean(authorId) && ownIds.has(authorId);
  const parent = String(parentId || "");
  const post = String(postId || "");
  // A Facebook top-level comment names the post as its parent.
  const isReply = Boolean(parent) && parent !== post;
  return {
    platform,
    meta_comment_id: String(id),
    parent_comment_id: isReply ? parent : "",
    root_comment_id: isReply ? parent : String(id),
    is_reply: isReply,
    post_id: post,
    direction: outbound ? "outbound" : "inbound",
    text: String(text || ""),
    author_id: authorId,
    author_name: String(from?.name || from?.username || ""),
    sent_at: commentDate(createdAt),
    status: deleted ? "deleted" : outbound ? "sent" : "received",
    deleted: Boolean(deleted),
  };
}

/**
 * Facebook Page webhook `changes[]` item with field "feed".
 * Returns null for anything that is not a comment add/edit/remove.
 */
function mapFacebookCommentChange(change, ownIds) {
  if (change?.field !== "feed") return null;
  const value = change.value || {};
  if (value.item !== "comment" || !value.comment_id) return null;
  if (!["add", "edited", "remove"].includes(value.verb)) return null;
  const row = commentRow({
    platform: "messenger",
    id: value.comment_id,
    parentId: value.parent_id,
    postId: value.post_id,
    text: value.message,
    from: value.from,
    createdAt: value.created_time,
    ownIds,
    deleted: value.verb === "remove",
  });
  if (row) row.post_snippet = String(value.post?.message || "").slice(0, 300);
  if (row) row.post_permalink = String(value.post?.permalink_url || "");
  return row;
}

/** Instagram webhook `changes[]` item with field "comments". */
function mapInstagramCommentChange(change, ownIds) {
  if (change?.field !== "comments") return null;
  const value = change.value || {};
  return commentRow({
    platform: "instagram",
    id: value.id,
    parentId: value.parent_id,
    postId: value.media?.id,
    text: value.text,
    from: value.from,
    createdAt: value.timestamp || value.created_time || Date.now(),
    ownIds,
  });
}

/** Graph comment from /{post}/comments (Facebook) or /{media}?fields=comments (Instagram). */
function mapGraphComment(platform, raw, { postId, parentId, ownIds }) {
  if (!raw?.id) return null;
  const from =
    raw.from || (raw.username ? { id: raw.from?.id || "", username: raw.username } : null);
  return commentRow({
    platform,
    id: raw.id,
    parentId: parentId || "",
    postId,
    text: platform === "instagram" ? raw.text : raw.message,
    from,
    createdAt: raw.created_time || raw.timestamp,
    ownIds,
  });
}

function presentCommentThread(row) {
  return {
    id: String(row._id),
    connection_id: String(row.connection_id),
    platform: row.platform,
    meta_comment_id: row.meta_comment_id,
    post_id: row.post_id || "",
    post_snippet: row.post_snippet || "",
    post_permalink: row.post_permalink || "",
    commenter_id: row.commenter_id || "",
    commenter_name: row.commenter_name || "",
    comment_text: row.comment_text || "",
    last_text: row.last_text || "",
    last_at: row.last_at || null,
    last_direction: row.last_direction || "",
    unread_count: row.unread_count || 0,
    page_name: row.page_name || "",
    integration_id: row.integration_id ? String(row.integration_id) : "",
    integration_name: row.integration_name || "",
    // Comment replies are public and have no 24-hour window.
    can_reply: true,
  };
}

function presentComment(row) {
  return {
    id: String(row._id),
    thread_id: String(row.thread_id),
    platform: row.platform,
    meta_comment_id: row.meta_comment_id || "",
    parent_comment_id: row.parent_comment_id || "",
    direction: row.direction,
    text: row.text || "",
    author_name: row.author_name || "",
    sent_at: row.sent_at,
    status: row.status,
    error_message: row.error_message || "",
  };
}

module.exports = {
  STATUS_RANK,
  mapFacebookCommentChange,
  mapInstagramCommentChange,
  mapGraphComment,
  presentCommentThread,
  presentComment,
  mapAttachments,
  previewText,
  mapGraphMessage,
  customerParticipant,
  mapWebhookMessage,
  isStatusForward,
  replyWindow,
  presentConnection,
  presentConversation,
  presentMessage,
};
