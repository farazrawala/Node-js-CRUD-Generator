/**
 * Social inbox collections. Every row is scoped by company_id.
 * @module src/socialInbox/models
 */

const mongoose = require("mongoose");

const { Schema } = mongoose;

const timestamps = { createdAt: "created_at", updatedAt: "updated_at" };

function register(name, schema) {
  return mongoose.models[name] || mongoose.model(name, schema);
}

const companyRef = {
  type: Schema.Types.ObjectId,
  ref: "company",
  required: true,
  index: true,
};

const PLATFORMS = ["messenger", "instagram"];

const connectionSchema = new Schema(
  {
    company_id: companyRef,
    facebook_user_id: { type: String, default: "" },
    page_id: { type: String, required: true, trim: true },
    page_name: { type: String, default: "" },
    page_access_token: { type: String, default: "", select: false },
    instagram_business_account_id: { type: String, default: "", index: true },
    instagram_username: { type: String, default: "" },
    status: {
      type: String,
      enum: ["connected", "disconnected", "error"],
      default: "connected",
      index: true,
    },
    token_expires_at: { type: Date, default: null },
    connected_by: { type: Schema.Types.ObjectId, ref: "user" },
    connected_at: { type: Date, default: null },
    disconnected_at: { type: Date, default: null },
    last_sync_at: { type: Date, default: null },
    last_error: { type: String, default: "" },
    /** CONNECTION_FEATURES_VERSION the Page was last connected under. 0 = before comments. */
    features_version: { type: Number, default: 0 },
    /** Store this Page answers for. One connected Page maps to one integration. */
    integration_id: { type: Schema.Types.ObjectId, ref: "integration", default: null, index: true },
    webhook_subscribed: { type: Boolean, default: false },
    webhook_subscribed_at: { type: Date, default: null },
    last_webhook_at: { type: Date, default: null },
    last_webhook_error: { type: String, default: "" },
  },
  { timestamps, collection: "social_connection" },
);
connectionSchema.index({ company_id: 1, page_id: 1 }, { unique: true });
connectionSchema.index({ page_id: 1, status: 1 });
connectionSchema.index(
  { company_id: 1, integration_id: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: "connected",
      integration_id: { $type: "objectId" },
    },
  },
);

const conversationSchema = new Schema(
  {
    company_id: companyRef,
    connection_id: {
      type: Schema.Types.ObjectId,
      ref: "social_connection",
      required: true,
    },
    platform: { type: String, enum: PLATFORMS, required: true },
    meta_conversation_id: { type: String, default: undefined },
    /** PSID for Messenger, IGSID for Instagram. */
    customer_id: { type: String, required: true },
    customer_name: { type: String, default: "" },
    customer_avatar: { type: String, default: "" },
    last_message: { type: String, default: "" },
    last_message_at: { type: Date, default: null, index: true },
    last_direction: { type: String, enum: ["inbound", "outbound", ""], default: "" },
    last_inbound_at: { type: Date, default: null },
    unread_count: { type: Number, default: 0, min: 0 },
    bot_draft: { type: String, default: "" },
    bot_session_status: { type: String, enum: ["bot", "human", "paused"], default: "bot" },
  },
  { timestamps, collection: "social_conversation" },
);
conversationSchema.index(
  { company_id: 1, platform: 1, meta_conversation_id: 1 },
  {
    unique: true,
    partialFilterExpression: { meta_conversation_id: { $type: "string" } },
  },
);
conversationSchema.index(
  { company_id: 1, connection_id: 1, platform: 1, customer_id: 1 },
  { unique: true },
);
conversationSchema.index({ company_id: 1, last_message_at: -1 });

const attachmentSchema = new Schema(
  {
    type: { type: String, default: "file" },
    url: { type: String, default: "" },
    name: { type: String, default: "" },
    mime_type: { type: String, default: "" },
  },
  { _id: false },
);

const messageSchema = new Schema(
  {
    company_id: companyRef,
    conversation_id: {
      type: Schema.Types.ObjectId,
      ref: "social_conversation",
      required: true,
    },
    platform: { type: String, enum: PLATFORMS, required: true },
    /** Empty only while an outbound send is in flight or after it failed. */
    meta_message_id: { type: String, default: undefined },
    direction: { type: String, enum: ["inbound", "outbound"], required: true },
    text: { type: String, default: "" },
    attachments: { type: [attachmentSchema], default: [] },
    sender_id: { type: String, default: "" },
    recipient_id: { type: String, default: "" },
    sent_at: { type: Date, default: Date.now },
    status: {
      type: String,
      enum: ["sending", "received", "sent", "delivered", "read", "failed"],
      default: "received",
    },
    error_message: { type: String, default: "" },
    reply_to_mid: { type: String, default: "" },
    sent_by: { type: Schema.Types.ObjectId, ref: "user" },
    sent_by_bot: { type: Boolean, default: false },
  },
  { timestamps, collection: "social_message" },
);
messageSchema.index(
  { company_id: 1, meta_message_id: 1 },
  {
    unique: true,
    partialFilterExpression: { meta_message_id: { $type: "string" } },
  },
);
messageSchema.index({ company_id: 1, conversation_id: 1, sent_at: -1 });

/**
 * One thread per top-level post comment. Replies (ours and the customer's)
 * are SocialComment rows under it.
 */
const commentThreadSchema = new Schema(
  {
    company_id: companyRef,
    connection_id: {
      type: Schema.Types.ObjectId,
      ref: "social_connection",
      required: true,
    },
    /** "messenger" = Facebook Page post, "instagram" = Instagram media. */
    platform: { type: String, enum: PLATFORMS, required: true },
    /** Meta id of the top-level comment. */
    meta_comment_id: { type: String, required: true },
    post_id: { type: String, default: "" },
    post_snippet: { type: String, default: "" },
    post_permalink: { type: String, default: "" },
    commenter_id: { type: String, default: "" },
    commenter_name: { type: String, default: "" },
    comment_text: { type: String, default: "" },
    last_text: { type: String, default: "" },
    last_at: { type: Date, default: null },
    last_direction: { type: String, enum: ["inbound", "outbound", ""], default: "" },
    unread_count: { type: Number, default: 0, min: 0 },
  },
  { timestamps, collection: "social_comment_thread" },
);
commentThreadSchema.index({ company_id: 1, platform: 1, meta_comment_id: 1 }, { unique: true });
commentThreadSchema.index({ company_id: 1, last_at: -1 });

const commentSchema = new Schema(
  {
    company_id: companyRef,
    thread_id: {
      type: Schema.Types.ObjectId,
      ref: "social_comment_thread",
      required: true,
    },
    platform: { type: String, enum: PLATFORMS, required: true },
    /** Empty only while a reply is in flight or after it failed. */
    meta_comment_id: { type: String, default: undefined },
    parent_comment_id: { type: String, default: "" },
    direction: { type: String, enum: ["inbound", "outbound"], required: true },
    text: { type: String, default: "" },
    author_id: { type: String, default: "" },
    author_name: { type: String, default: "" },
    sent_at: { type: Date, default: Date.now },
    status: {
      type: String,
      enum: ["sending", "received", "sent", "failed", "deleted"],
      default: "received",
    },
    error_message: { type: String, default: "" },
    sent_by: { type: Schema.Types.ObjectId, ref: "user" },
  },
  { timestamps, collection: "social_comment" },
);
commentSchema.index(
  { company_id: 1, meta_comment_id: 1 },
  {
    unique: true,
    partialFilterExpression: { meta_comment_id: { $type: "string" } },
  },
);
commentSchema.index({ company_id: 1, thread_id: 1, sent_at: 1 });

/** Short-lived hand-off between the OAuth callback and the Page picker. */
const pendingSchema = new Schema(
  {
    company_id: companyRef,
    user_id: { type: Schema.Types.ObjectId, ref: "user", required: true },
    facebook_user_id: { type: String, default: "" },
    user_token: { type: String, default: "", select: false },
    token_expires_at: { type: Date, default: null },
    pages: {
      type: [
        new Schema(
          {
            id: String,
            name: String,
            instagram_business_account_id: String,
            instagram_username: String,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    expires_at: { type: Date, required: true },
  },
  { timestamps, collection: "social_oauth_pending" },
);
pendingSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

const botSettingsSchema = new Schema(
  {
    company_id: companyRef,
    connection_id: { type: Schema.Types.ObjectId, ref: "social_connection", required: true },
    integration_id: { type: Schema.Types.ObjectId, ref: "integration", default: null },
    enabled: { type: Boolean, default: false },
    mode: { type: String, enum: ["off", "suggest", "auto"], default: "off" },
    timezone: { type: String, default: "Asia/Karachi" },
    business_hours: {
      type: [
        new Schema(
          {
            day: { type: Number, min: 0, max: 6 },
            start: { type: String, default: "09:00" },
            end: { type: String, default: "21:00" },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    away_message: { type: String, default: "" },
    handoff_keywords: { type: [String], default: ["agent", "human", "staff"] },
    pause_on_staff_reply: { type: Boolean, default: true },
    pause_minutes_after_staff: { type: Number, default: 30, min: 0 },
    language: { type: String, enum: ["en", "ur", "auto"], default: "auto" },
    updated_by: { type: Schema.Types.ObjectId, ref: "user" },
  },
  { timestamps, collection: "social_bot_settings" },
);
botSettingsSchema.index({ company_id: 1, connection_id: 1 }, { unique: true });

const botPromptSchema = new Schema(
  {
    company_id: companyRef,
    connection_id: { type: Schema.Types.ObjectId, ref: "social_connection", required: true },
    integration_id: { type: Schema.Types.ObjectId, ref: "integration", default: null },
    system_prompt: { type: String, default: "" },
    store_instructions: { type: String, default: "" },
    faq: {
      type: [new Schema({ q: String, a: String }, { _id: false })],
      default: [],
    },
    forbidden_topics: { type: String, default: "" },
    fallback_message: { type: String, default: "" },
    version: { type: Number, default: 1 },
    is_active: { type: Boolean, default: true },
  },
  { timestamps, collection: "social_bot_prompt" },
);
botPromptSchema.index({ company_id: 1, connection_id: 1, is_active: 1 });

const botSessionSchema = new Schema(
  {
    company_id: companyRef,
    conversation_id: { type: Schema.Types.ObjectId, ref: "social_conversation", required: true },
    connection_id: { type: Schema.Types.ObjectId, ref: "social_connection", required: true },
    status: { type: String, enum: ["bot", "human", "paused"], default: "bot" },
    last_bot_at: { type: Date, default: null },
    last_staff_at: { type: Date, default: null },
    last_away_at: { type: Date, default: null },
    handoff_reason: { type: String, default: "" },
  },
  { timestamps, collection: "social_bot_session" },
);
botSessionSchema.index({ company_id: 1, conversation_id: 1 }, { unique: true });

const botLogSchema = new Schema(
  {
    company_id: companyRef,
    connection_id: { type: Schema.Types.ObjectId, ref: "social_connection", required: true },
    conversation_id: { type: Schema.Types.ObjectId, ref: "social_conversation", default: null },
    inbound_message_id: { type: String, default: "" },
    prompt_version: { type: Number, default: 0 },
    tools_used: { type: [String], default: [] },
    draft_text: { type: String, default: "" },
    sent_text: { type: String, default: "" },
    mode: { type: String, default: "" },
    error: { type: String, default: "" },
    latency_ms: { type: Number, default: 0 },
  },
  { timestamps, collection: "social_bot_log" },
);
botLogSchema.index({ company_id: 1, connection_id: 1, created_at: -1 });
botLogSchema.index({ company_id: 1, conversation_id: 1, created_at: -1 });

const SocialConnection = register("social_connection", connectionSchema);
const SocialConversation = register("social_conversation", conversationSchema);
const SocialMessage = register("social_message", messageSchema);
const SocialOAuthPending = register("social_oauth_pending", pendingSchema);
const SocialCommentThread = register("social_comment_thread", commentThreadSchema);
const SocialComment = register("social_comment", commentSchema);
const SocialBotSettings = register("social_bot_settings", botSettingsSchema);
const SocialBotPrompt = register("social_bot_prompt", botPromptSchema);
const SocialBotSession = register("social_bot_session", botSessionSchema);
const SocialBotLog = register("social_bot_log", botLogSchema);

module.exports = {
  PLATFORMS,
  SocialConnection,
  SocialConversation,
  SocialMessage,
  SocialOAuthPending,
  SocialCommentThread,
  SocialComment,
  SocialBotSettings,
  SocialBotPrompt,
  SocialBotSession,
  SocialBotLog,
};
