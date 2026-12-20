/**
 * Conversation and message writes shared by sync, webhooks and replies.
 * Meta ids are the dedupe keys, so sync and webhooks never duplicate rows.
 * @module src/socialInbox/store
 */

const { SocialConversation, SocialMessage } = require("./models");
const { previewText, isStatusForward } = require("./mappers");

function isDuplicateKey(error) {
  return error?.code === 11000;
}

/**
 * Finds or creates the conversation for one customer on one connection.
 * Matches by Meta conversation id when known, else by customer id.
 */
async function upsertConversation({
  companyId,
  connectionId,
  platform,
  customerId,
  metaConversationId,
  customerName,
  customerAvatar,
}) {
  const key = {
    company_id: companyId,
    connection_id: connectionId,
    platform,
    customer_id: String(customerId),
  };
  const set = {};
  if (metaConversationId) set.meta_conversation_id = String(metaConversationId);
  if (customerName) set.customer_name = customerName;
  if (customerAvatar) set.customer_avatar = customerAvatar;

  const run = async () => {
    if (metaConversationId) {
      const byMetaId = await SocialConversation.findOneAndUpdate(
        {
          company_id: companyId,
          platform,
          meta_conversation_id: String(metaConversationId),
        },
        { $set: { ...set, connection_id: connectionId, customer_id: key.customer_id } },
        { new: true },
      );
      if (byMetaId) return { conversation: byMetaId, created: false };
    }
    const existing = await SocialConversation.findOne(key);
    if (existing) {
      if (Object.keys(set).length) {
        existing.set(set);
        await existing.save();
      }
      return { conversation: existing, created: false };
    }
    const conversation = await SocialConversation.create({ ...key, ...set });
    return { conversation, created: true };
  };

  try {
    return await run();
  } catch (error) {
    // A webhook and a sync created the same row at once: the other write won.
    if (isDuplicateKey(error)) return run();
    throw error;
  }
}

/**
 * Inserts a message by Meta id, or moves an existing one's status forward.
 * Returns { message, inserted }.
 */
async function upsertMessage(conversation, data) {
  const filter = {
    company_id: conversation.company_id,
    meta_message_id: data.meta_message_id,
  };
  const existing = await SocialMessage.findOne(filter);
  if (existing) {
    if (data.status && isStatusForward(existing.status, data.status)) {
      existing.status = data.status;
      await existing.save();
    }
    return { message: existing, inserted: false };
  }
  try {
    const message = await SocialMessage.create({
      company_id: conversation.company_id,
      conversation_id: conversation._id,
      platform: conversation.platform,
      meta_message_id: data.meta_message_id,
      direction: data.direction,
      text: data.text || "",
      attachments: data.attachments || [],
      sender_id: data.sender_id || "",
      recipient_id: data.recipient_id || "",
      sent_at: data.sent_at || new Date(),
      status: data.status || (data.direction === "outbound" ? "sent" : "received"),
      reply_to_mid: data.reply_to_mid || "",
    });
    return { message, inserted: true };
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    return { message: await SocialMessage.findOne(filter), inserted: false };
  }
}

/** Moves the conversation preview forward when `message` is the newest one. */
async function touchConversation(conversation, message, { countUnread = false } = {}) {
  const sentAt = new Date(message.sent_at);
  const set = {};
  const inc = {};
  const newer =
    !conversation.last_message_at || sentAt >= new Date(conversation.last_message_at);
  if (newer) {
    set.last_message = previewText(message.text, message.attachments);
    set.last_message_at = sentAt;
    set.last_direction = message.direction;
  }
  if (
    message.direction === "inbound" &&
    (!conversation.last_inbound_at || sentAt > new Date(conversation.last_inbound_at))
  ) {
    set.last_inbound_at = sentAt;
  }
  if (countUnread && message.direction === "inbound") inc.unread_count = 1;
  if (!Object.keys(set).length && !Object.keys(inc).length) return conversation;
  const update = {};
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(inc).length) update.$inc = inc;
  const fresh = await SocialConversation.findOneAndUpdate(
    { _id: conversation._id, company_id: conversation.company_id },
    update,
    { new: true },
  );
  return fresh || conversation;
}

module.exports = {
  isDuplicateKey,
  upsertConversation,
  upsertMessage,
  touchConversation,
};
