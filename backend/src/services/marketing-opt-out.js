const { isMarketingOptOut } = require('./inbound-message-policy');

async function recordMarketingOptOut(db, orgId, conversation, message) {
  if (!conversation || !isMarketingOptOut(message)) return false;
  if (conversation.phone_number) await db.setContactOptOut(orgId, conversation.phone_number, true);
  await db.updatePipelineState(conversation.id, 'opted_out', {});
  return true;
}

module.exports = { recordMarketingOptOut };
