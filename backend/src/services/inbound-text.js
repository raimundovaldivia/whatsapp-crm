const db = require('../db/database');
const pipeline = require('./pipeline');
const { resumeDivaOnInbound } = require('./conversation-mode');
const { notifyAdminHumanPendingReply } = require('./notifications');
const provider = require('./whatsapp-provider');
const { isTerminalConversationReply } = require('./inbound-message-policy');
const { recordMarketingOptOut } = require('./marketing-opt-out');
const deliveryInboundNotifications = require('./delivery-inbound-notifications');
const pipelineOutbound = require('./pipeline-outbound');
const { notifyAdmin } = require('./admin-notify');
const checkout = require('./order-checkout');

async function processInboundText({ org, whatsappConfig, parsed, io, markAsRead, whatsappChannelId = null, prepareMedia = null, scheduleResponse = null }) {
  if (!parsed?.from || !parsed?.text) return;

  const conversation = await db.upsertConversation(org.id, parsed.from, parsed.contactName, whatsappChannelId);
  const savedMsg = await db.saveMessage({
    conversationId: conversation.id,
    whatsappMessageId: parsed.messageId,
    direction: 'inbound',
    content: parsed.text,
    sentBy: 'client',
    type: parsed.type || 'text',
    mediaId: parsed.mediaId || null,
  });
  if (!savedMsg) return;
  const optedOut = await recordMarketingOptOut(db, org.id, conversation, parsed.text);

  if (parsed.attribution) {
    await db.saveWhatsappAttribution({
      organizationId: org.id,
      conversationId: conversation.id,
      messageId: savedMsg.id,
      whatsappMessageId: parsed.messageId,
      provider: whatsappConfig?.provider || (whatsappChannelId ? 'evolution' : 'meta'),
      attribution: parsed.attribution,
    });
  }

  if (parsed.adReferral) {
    await db.saveAdAttribution({
      organizationId: org.id,
      conversationId: conversation.id,
      messageId: savedMsg.id,
      referral: parsed.adReferral,
    }).catch(error => console.warn('[Ads] No se pudo guardar la atribución:', error.message));
  }

  await db.updateConversationLastMessage(conversation.id, parsed.text, true);
  if (db.updateLastInbound) await db.updateLastInbound(conversation.id);
  if (markAsRead) await markAsRead().catch(() => {});

  let updatedConv = await db.getConversationById(conversation.id);
  io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: savedMsg, conversation: updatedConv });
  if (optedOut) return;
  if (typeof deliveryInboundNotifications.notifyAssignedDriversForInbound === 'function') {
    deliveryInboundNotifications.notifyAssignedDriversForInbound(org.id, updatedConv, parsed.text).catch(() => {});
  }

  // El mensaje entrante siempre llega al CRM, incluso con el bot apagado.
  if (await db.getSetting(org.id, 'ai_enabled_global') === 'false') return;

  const isSticker = parsed.type === 'sticker';
  if (isSticker && updatedConv.agent_mode !== 'ai') return;
  if (updatedConv.campaign_manual_hold) {
    await notifyAdminHumanPendingReply(org.id, updatedConv, parsed.text);
    return;
  }

  if (updatedConv.agent_mode !== 'ai') {
    const recentHistory = await db.getLastMessages(conversation.id, 20).catch(() => []);
    if (!(updatedConv.agent_mode === 'coordinating' && updatedConv.last_escalation_at) && isTerminalConversationReply(parsed.text, recentHistory)) {
      await db.setAgentMode(conversation.id, 'ai');
      if (typeof db.clearLastEscalation === 'function') await db.clearLastEscalation(conversation.id).catch(() => {});
      io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: conversation.id, mode: 'ai' });
      return;
    }
    const resumed = await resumeDivaOnInbound(conversation, db);
    if (!resumed) {
      if (updatedConv.agent_mode === 'human') {
        await notifyAdminHumanPendingReply(org.id, updatedConv, parsed.text);
      }
      return;
    }
    io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: conversation.id, mode: 'ai' });
  }

  let prepared = null;
  if (prepareMedia) {
    if (!await require('./commercial').permitted(org.id, 'sales_ai')) return;
    prepared = await prepareMedia();
    if (prepared.text) {
      parsed.text = prepared.text;
      await db.getPool().query(`UPDATE messages SET content=$1 WHERE id=$2 AND conversation_id IN
        (SELECT id FROM conversations WHERE organization_id=$3)`, [parsed.text, savedMsg.id, org.id]);
      await db.updateConversationLastMessage(conversation.id, parsed.text);
      io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: { ...savedMsg, content: parsed.text }, conversation: await db.getConversationById(conversation.id) });
    }
  }
  const respond = async () => {
    if (await db.getSetting(org.id, 'ai_enabled_global') === 'false') return;
    const beforeResponse = await db.getConversationById(conversation.id);
    if (!beforeResponse || beforeResponse.agent_mode !== 'ai') return;
    let textToProcess = parsed.text;
    if (scheduleResponse && !isSticker) {
      const messages = await db.getLastMessages(conversation.id, 20);
      let trailing = [];
      for (const message of messages) {
        if (message.direction === 'inbound') trailing.push(message); else trailing = [];
      }
      const recent = trailing.filter(message => !message.created_at || new Date(message.created_at).getTime() >= Date.now() - 120000);
      textToProcess = recent.filter(message => message.type !== 'sticker').map(message => message.content).filter(Boolean).join('\n') || parsed.text;
    }
  let result;
  if (isSticker) {
    if (beforeResponse.pipeline_state !== 'collecting_order') return;
    if (await db.getSetting(org.id, 'bot_sales_enabled') === 'false') return;
    const [draft, history] = await Promise.all([
      db.getOrderDraft(conversation.id),
      db.getLastMessages(conversation.id, 30, { includeQueued: true, excludeStickers: true }),
    ]);
    if (!draft._reviewed_order || !checkout.shouldRequestStickerConfirmation(history, savedMsg.id)) return;
    if (!await require('./commercial').permitted(org.id, 'sales_ai')) return;
    result = { response: checkout.STICKER_REVIEW_REPLY, agentType: 'orders' };
  } else {
    let replyTo = null;
    if (!prepared?.fallback && parsed.quotedMessageId) {
      const quoted = await db.getMessageByWhatsappId(org.id, parsed.quotedMessageId).catch(error => {
        console.warn('[Inbound] No se pudo recuperar el mensaje citado:', error.message);
        return null;
      });
      if (quoted && String(quoted.conversation_id) === String(conversation.id) && quoted.content) {
        replyTo = { messageId: savedMsg.id, direction: quoted.direction, text: quoted.content };
      }
    }
    result = prepared?.fallback
      ? { response: prepared.fallback, agentType: 'system' }
      : await pipeline.processMessage(org.id, conversation.id, textToProcess, null, replyTo ? { replyTo } : undefined);
  }
  if (result.skipped || result.duplicate || !result.response) return;

  const outboundDecision = isSticker ? {} : await pipelineOutbound.evaluatePipelineResult({
    orgId: org.id,
    conversationId: conversation.id,
    userMessage: textToProcess,
    result,
  });
  if (outboundDecision.escalate) {
    const responseWasReplaced = outboundDecision.response !== result.response;
    await pipelineOutbound.coordinateConversation({
      orgId: org.id,
      conversationId: conversation.id,
      conversation: beforeResponse,
      userMessage: textToProcess,
      reason: outboundDecision.reason,
      botWasGoingToSay: outboundDecision.botWasGoingToSay,
      io,
    });
    result.response = outboundDecision.response;
    result.agentType = 'orchestrator';
    result.productMedia = null;
    if (responseWasReplaced) {
      result.aiProvider = null;
      result.aiModel = null;
      result.promptVersion = 'escalation-ack-v1';
    }
  }

  const beforeSend = await db.getConversationById(conversation.id);
  if (await db.getSetting(org.id, 'ai_enabled_global') === 'false') return;
  if (!beforeSend || beforeSend.agent_mode === 'human') return;
  const queued = await require('./outbound-message-queue').deferOutsideHours({
    orgId: org.id, conversationId: conversation.id, text: result.response, sentBy: 'ai', sendingProvider: whatsappConfig.provider || 'meta',
    inboundMessageId: savedMsg.id, inboundTimestamp: parsed.timestamp, handoff: outboundDecision.escalate,
    agentType: result.agentType, aiProvider: result.aiProvider, aiModel: result.aiModel, promptVersion: result.promptVersion, productMedia: result.productMedia, io,
  });
  const sentResult = queued ? null : await provider.sendTextMessage(parsed.from, result.response, whatsappConfig, { botReply: true });
  const outMsg = queued || await db.saveMessage({
    conversationId: conversation.id,
    whatsappMessageId: provider.messageId(sentResult),
    direction: 'outbound',
    content: result.response,
    sentBy: 'ai',
    agentType: result.agentType,
    aiProvider: result.aiProvider,
    aiModel: result.aiModel,
    promptVersion: result.promptVersion,
  });
  if (!queued) await db.updateConversationLastMessage(conversation.id, result.response);

  updatedConv = await db.getConversationById(conversation.id);
  io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: outMsg, conversation: updatedConv });

  if (!queued && result.productMedia) {
    await require('./product-media-delivery').sendSuggested({
      suggestion: result.productMedia,
      orgId: org.id,
      conversation: updatedConv || conversation,
      config: whatsappConfig,
      io,
      agentType: result.agentType,
    });
  }

  if (result.orderCreated) {
    io?.to(`org_${org.id}`).emit(`order_created_${org.id}`, {
      conversationId: conversation.id,
      order: result.orderCreated,
    });
  }
  if (result.adminNotice) {
    notifyAdmin(org.id, { body: result.adminNotice, kind: 'order', conversationId: conversation.id }).catch(() => {});
  }
  if (result.orderUpdated || result.orderCancelled) {
    const changed = result.orderUpdated || result.orderCancelled;
    io?.to(`org_${org.id}`).emit(`order_updated_${org.id}`, {
      conversationId: conversation.id,
      orderId: changed.orderId,
      event: result.orderUpdated ? 'updated' : 'cancelled',
    });
  }
  };
  if (scheduleResponse) scheduleResponse(respond);
  else await respond();
}

module.exports = { processInboundText };
