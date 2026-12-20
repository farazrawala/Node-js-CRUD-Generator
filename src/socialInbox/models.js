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
  },
  { timestamps, collection: "social_connection" },
);
connectionSchema.index({ company_id: 1, page_id: 1 }, { unique: true });
connectionSchema.index({ page_id: 1, status: 1 });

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

const SocialConnection = register("social_connection", connectionSchema);
const SocialConversation = register("social_conversation", conversationSchema);
const SocialMessage = register("social_message", messageSchema);
const SocialOAuthPending = register("social_oauth_pending", pendingSchema);

module.exports = {
  PLATFORMS,
  SocialConnection,
  SocialConversation,
  SocialMessage,
  SocialOAuthPending,
};
