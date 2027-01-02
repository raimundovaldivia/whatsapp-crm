const db = require('../db/database');
const { createBotExecution } = require('./bot-execution');
const pipeline = require('./pipeline');
const { getInboundConversation, resumeDivaOnInbound, resumeDivaAfterTerminalReply } = require('./conversation-mode');
const { notifyAdminHumanPendingReply } = require('./notifications');
const provider = require('./whatsapp-provider');
const { isCourtesyOnly, isMarketingOptOut, isTerminalConversationReply } = require('./inbound-message-policy');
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
    botExecution: { organizationId: org.id, provider: whatsappConfig?.provider || 'evolution' },
  });
  if (!savedMsg) return;
  const execution = createBotExecution(db, org.id, savedMsg.id, parsed.messageId);
  return execution.run(async () => {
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

    const updatedConv = await getInboundConversation(conversation.id, org.id, db);
    if (!updatedConv) return execution.record('skipped', { reason: 'CONVERSATION_NOT_FOUND' });
    await execution.record('mode_checked', { mode: updatedConv.agent_mode, state: updatedConv.pipeline_state });
    io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: savedMsg, conversation: updatedConv });
    if (optedOut) return execution.record('skipped', { reason: 'OPTED_OUT' });
    if (typeof deliveryInboundNotifications.notifyAssignedDriversForInbound === 'function') {
      deliveryInboundNotifications.notifyAssignedDriversForInbound(org.id, updatedConv, parsed.text).catch(() => {});
    }

    // El mensaje entrante siempre llega al CRM, incluso con el bot apagado.
    if (await db.getSetting(org.id, 'ai_enabled_global') === 'false') return execution.record('skipped', { reason: 'DIVA_DISABLED' });

    const isSticker = parsed.type === 'sticker';
    if (isSticker && updatedConv.agent_mode !== 'ai') return execution.record('skipped', { reason: 'TEAM_HANDLING' });
    if (updatedConv.campaign_manual_hold) {
      await notifyAdminHumanPendingReply(org.id, updatedConv, parsed.text);
      return execution.record('skipped', { reason: 'CAMPAIGN_MANUAL_HOLD' });
    }

    if (updatedConv.agent_mode !== 'ai') {
      await require('./customer-feedback').recordFeedbackAfterHandoff?.(org.id, updatedConv, parsed.text);
      const recentHistory = await db.getLastMessages(conversation.id, 20).catch(() => []);
      if (!(updatedConv.agent_mode === 'coordinating' && updatedConv.last_escalation_at) && isTerminalConversationReply(parsed.text, recentHistory)) {
        const resumed = await resumeDivaAfterTerminalReply(conversation, updatedConv, db);
        if (resumed) {
          io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: conversation.id, mode: 'ai' });
        }
        return execution.record('skipped', { reason: resumed ? 'TERMINAL_REPLY' : 'TERMINAL_REPLY_HUMAN' });
      }
      const resumed = await resumeDivaOnInbound(conversation, db);
      if (!resumed) {
        if (updatedConv.agent_mode === 'human') {
          await notifyAdminHumanPendingReply(org.id, updatedConv, parsed.text);
        }
        return execution.record('skipped', { reason: 'TEAM_HANDLING', mode: updatedConv.agent_mode });
      }
      io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: conversation.id, mode: 'ai' });
    }

    let prepared = null;
    if (prepareMedia) {
      if (!await require('./commercial').permitted(org.id, 'sales_ai')) return execution.record('skipped', { reason: 'COMMERCIAL_ACCESS' });
      await execution.record('preparing_media');
      prepared = await prepareMedia();
      if (prepared.text) {
        parsed.text = prepared.text;
        await db.getPool().query(`UPDATE messages SET content=$1 WHERE id=$2 AND conversation_id IN
          (SELECT id FROM conversations WHERE organization_id=$3)`, [parsed.text, savedMsg.id, org.id]);
        await db.updateConversationLastMessage(conversation.id, parsed.text);
        io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: { ...savedMsg, content: parsed.text }, conversation: await db.getConversationById(conversation.id) });
      }
    }
    const respond = () => respondToInbound({
      org, whatsappConfig, conversation, parsed, savedMsg, execution, io, prepared, scheduleResponse,
    });
    if (scheduleResponse) {
      await execution.record('queued');
      await scheduleResponse(() => execution.run(respond),
        messageId => execution.record('grouped', { nextMessageId: messageId }), savedMsg.id);
    } else {
      await respond();
    }
  });
}

async function respondToInbound({
  org, whatsappConfig, conversation, parsed, savedMsg, execution, io,
  prepared = null, scheduleResponse = null, isCurrent = null,
}) {
  const isSticker = parsed.type === 'sticker';
  if (await db.getSetting(org.id, 'ai_enabled_global') === 'false') return execution.record('skipped', { reason: 'DIVA_DISABLED' });
  const beforeResponse = await db.getConversationById(conversation.id, org.id);
  if (!beforeResponse || beforeResponse.agent_mode !== 'ai') return execution.record('skipped', { reason: 'MODE_CHANGED_BEFORE_RESPONSE', mode: beforeResponse?.agent_mode });
  if (isCurrent && !await isCurrent()) return execution.record('skipped', { reason: 'CHAT_ADVANCED' });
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
  if (!isSticker && isCourtesyOnly(textToProcess)) {
    return execution.record('skipped', { reason: 'COURTESY_REPLY' });
  }
  await execution.record('processing');
  let result;
  if (isSticker) {
    if (beforeResponse.pipeline_state !== 'collecting_order') return execution.record('skipped', { reason: 'NO_PENDING_STICKER_CONFIRMATION' });
    if (await db.getSetting(org.id, 'bot_sales_enabled') === 'false') return execution.record('skipped', { reason: 'SALES_DISABLED' });
    const [draft, history] = await Promise.all([
      db.getOrderDraft(conversation.id),
      db.getLastMessages(conversation.id, 30, { includeQueued: true, excludeStickers: true }),
    ]);
    if (!draft._reviewed_order || !checkout.shouldRequestStickerConfirmation(history, savedMsg.id)) return execution.record('skipped', { reason: 'NO_PENDING_STICKER_CONFIRMATION' });
    if (!await require('./commercial').permitted(org.id, 'sales_ai')) return execution.record('skipped', { reason: 'COMMERCIAL_ACCESS' });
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
      : await pipeline.processMessage(org.id, conversation.id, textToProcess, execution.logger, replyTo ? { replyTo } : undefined);
  }
  await execution.result(result);
  if (result.skipped || result.duplicate || !result.response) {
    return execution.record('skipped', { reason: result.reason || (result.duplicate ? 'DUPLICATE' : 'NO_RESPONSE') });
  }

  if (isCurrent && !await isCurrent()) return execution.record('skipped', { reason: 'CHAT_ADVANCED' });
  const outboundDecision = isSticker ? {} : await pipelineOutbound.evaluatePipelineResult({
    orgId: org.id,
    conversationId: conversation.id,
    userMessage: textToProcess,
    result,
  });
  if (outboundDecision.escalate) {
    await execution.record('escalated', { reason: outboundDecision.code });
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

  const beforeSend = await db.getConversationById(conversation.id, org.id);
  if (await db.getSetting(org.id, 'ai_enabled_global') === 'false') return execution.record('skipped', { reason: 'DIVA_DISABLED' });
  if (!beforeSend || beforeSend.agent_mode === 'human') return execution.record('skipped', { reason: 'MODE_CHANGED_BEFORE_SEND', mode: beforeSend?.agent_mode });
  if (isCurrent && !await isCurrent()) return execution.record('skipped', { reason: 'CHAT_ADVANCED' });
  const queued = await require('./outbound-message-queue').deferOutsideHours({
    orgId: org.id, conversationId: conversation.id, text: result.response, sentBy: 'ai', sendingProvider: whatsappConfig.provider || 'meta',
    inboundMessageId: savedMsg.id, inboundTimestamp: parsed.timestamp, handoff: outboundDecision.escalate,
    agentType: result.agentType, aiProvider: result.aiProvider, aiModel: result.aiModel, promptVersion: result.promptVersion, productMedia: result.productMedia, io,
  });
  if (!queued) {
    await execution.record('sending');
    const current = await db.getConversationById(conversation.id, org.id);
    const expectedMode = outboundDecision.escalate ? 'coordinating' : 'ai';
    if (!current || current.campaign_manual_hold || current.agent_mode !== expectedMode || (isCurrent && !await isCurrent())) {
      return execution.record('skipped', { reason: 'MODE_CHANGED_BEFORE_SEND', mode: current?.agent_mode });
    }
  }
  const sentResult = queued ? null : await provider.sendTextMessage(parsed.from, result.response, whatsappConfig, { botReply: true });
  const sentMessageId = queued ? null : provider.messageId(sentResult);
  if (queued) {
    await execution.record('deferred_outside_hours', { outboundMessageId: queued.id });
  } else {
    await execution.record(sentMessageId ? 'provider_accepted' : 'provider_unconfirmed', { whatsappMessageId: sentMessageId });
  }
  const outMsg = queued || await db.saveMessage({
    conversationId: conversation.id,
    whatsappMessageId: sentMessageId,
    direction: 'outbound',
    content: result.response,
    sentBy: 'ai',
    agentType: result.agentType,
    aiProvider: result.aiProvider,
    aiModel: result.aiModel,
    promptVersion: result.promptVersion,
  });
  if (!queued) {
    await execution.record(outMsg ? 'response_saved' : 'response_record_unconfirmed', { outboundMessageId: outMsg?.id });
    await db.updateConversationLastMessage(conversation.id, result.response);
  }

  const updatedConv = await db.getConversationById(conversation.id, org.id);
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
  await execution.record('completed', { deferred: Boolean(queued) });
}

async function resumePendingEvolutionReply(orgId, conversationId, messageId, io) {
  const conversation = await db.getConversationById(conversationId, orgId);
  if (conversation?.agent_mode !== 'ai' || conversation.campaign_manual_hold
      || conversation.pipeline_state === 'opted_out') return;
  if (await db.getSetting(orgId, 'ai_enabled_global') === 'false') return;

  const channel = await db.getWhatsappChannel(orgId, conversation.whatsapp_channel_id);
  if (channel?.provider !== 'evolution' || channel.status !== 'connected') return;

  const pool = db.getPool();
  // Use the latest row, including queued replies, so an existing team's or bot's
  // outbound message closes the turn. Include an ID tie-breaker for webhook batches.
  const latestMessage = `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.id = $1 AND c.organization_id = $2
    ORDER BY m.created_at DESC NULLS LAST, m.id DESC LIMIT 1`;
  const keys = [conversationId, orgId];
  const { rows: [message] } = await pool.query(latestMessage, keys);
  if (message?.id !== messageId || message.direction !== 'inbound' || message.sent_by !== 'client' || message.type !== 'text'
      || !message.content?.trim() || isCourtesyOnly(message.content) || isMarketingOptOut(message.content)) return;

  // Assigned Evolution lines store incoming messages in manual mode without a bot
  // execution. On other lines, only resume executions that stopped before processing.
  const claim = await pool.query(`INSERT INTO bot_message_executions AS execution
    (message_id, organization_id, provider, events)
    SELECT latest.id, $2, 'evolution',
      jsonb_build_array(jsonb_build_object('stage', 'operator_resumed', 'at', clock_timestamp()))
    FROM (${latestMessage}) latest
    JOIN conversations c ON c.id = latest.conversation_id
    WHERE latest.id = $3 AND c.agent_mode = 'ai' AND NOT c.campaign_manual_hold
      AND c.whatsapp_channel_id = $5
      AND ($4 OR EXISTS (
        SELECT 1 FROM bot_message_executions prior
        WHERE prior.organization_id = $2 AND prior.message_id = latest.id
      ))
    ON CONFLICT (message_id) DO UPDATE
      SET events = execution.events || EXCLUDED.events, updated_at = clock_timestamp()
      WHERE execution.organization_id = EXCLUDED.organization_id
        AND execution.provider = EXCLUDED.provider
        AND execution.events->-1->>'stage' = 'skipped'
        AND execution.events->-1->>'reason' IN ('TEAM_HANDLING', 'CAMPAIGN_MANUAL_HOLD', 'MODE_CHANGED_BEFORE_RESPONSE')
        AND NOT execution.events @> '[{"stage":"operator_resumed"}]'::jsonb
    RETURNING message_id`, [...keys, message.id, Boolean(channel.assigned_user_id), channel.id]);
  if (!claim.rowCount) return;

  const execution = createBotExecution(db, orgId, message.id, message.whatsapp_message_id);
  const isCurrent = async () => {
    const { rows: [latest] } = await pool.query(latestMessage, keys);
    return latest?.id === message.id;
  };
  await execution.run(() => respondToInbound({
    org: { id: orgId },
    whatsappConfig: channel,
    conversation,
    savedMsg: message,
    parsed: { from: conversation.phone_number, text: message.content, timestamp: message.created_at },
    execution,
    io,
    isCurrent,
  }));
}

module.exports = { processInboundText, resumePendingEvolutionReply };
