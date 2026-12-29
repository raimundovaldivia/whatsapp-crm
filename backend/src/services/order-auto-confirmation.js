const db = require('../db/database');
const { AUTO_CONFIRM_REVIEW } = require('./order-checkout');
const { processMessage } = require('./pipeline');
const provider = require('./whatsapp-provider');
const { deferOutsideHours } = require('./outbound-message-queue');
const { evaluatePipelineResult, coordinateConversation } = require('./pipeline-outbound');

async function confirmReview(review, io) {
  const orgId = review.organization_id;
  const conversationId = review.id;
  const config = review.whatsapp_channel_id == null
    ? await db.getWhatsappConfig(orgId)
    : await db.getWhatsappChannel(orgId, review.whatsapp_channel_id);
  if (!config || config.assigned_user_id != null) return;

  const contact = await db.getContact(orgId, review.phone_number);
  if (contact?.opt_out) return;

  // Reuse checkout validation without adding a customer message to the chat.
  const result = await processMessage(orgId, conversationId, 'Confirmo el pedido', null, {
    autoConfirmReview: {
      messageId: review.review_message_id,
      draft: review.order_draft,
      version: AUTO_CONFIRM_REVIEW,
    },
  });
  if (!result.orderCreated && !result.switchToHuman) {
    if (result.reason === 'ORDER_REVIEW_CHANGED') {
      await db.getPool().query(`UPDATE messages m SET prompt_version = $4
        FROM conversations c WHERE c.organization_id = $1 AND c.id = $2
        AND m.conversation_id = c.id AND m.id = $3 AND m.prompt_version = $5`,
      [orgId, conversationId, review.review_message_id, AUTO_CONFIRM_REVIEW + ':stopped', AUTO_CONFIRM_REVIEW]);
    }
    return;
  }

  if (result.orderCreated) {
    io?.to(`org_${orgId}`).emit(`order_created_${orgId}`, { conversationId, order: result.orderCreated });
    console.info('[OrderAutoConfirmation] Pedido creado', { orgId, conversationId, orderId: result.orderCreated.orderId });
  }

  const conversation = await db.getConversationById(conversationId, orgId);
  if (!conversation || conversation.agent_mode === 'human' || conversation.campaign_manual_hold
      || await db.getSetting(orgId, 'ai_enabled_global') === 'false') return;

  const decision = await evaluatePipelineResult({ orgId, conversationId, userMessage: '', result });
  if (decision.escalate) {
    await coordinateConversation({
      orgId, conversationId, conversation, userMessage: '', reason: decision.reason,
      botWasGoingToSay: decision.botWasGoingToSay, io,
    });
  }
  const message = decision.escalate ? decision.response : result.response;
  if (!message) return;
  const agentType = decision.escalate ? 'orchestrator' : 'orders';
  const queued = await deferOutsideHours({
    orgId, conversationId, text: message, agentType, sendingProvider: config.provider, io,
  });
  if (queued) return;
  const sent = await provider.sendTextMessage(conversation.phone_number, message, config, { botReply: true });
  const saved = await db.saveMessage({
    conversationId, whatsappMessageId: provider.messageId(sent), direction: 'outbound',
    content: message, sentBy: 'ai', agentType,
  });
  await db.updateConversationLastMessage(conversationId, message);
  io?.to(`org_${orgId}`).emit(`new_message_${orgId}`, {
    message: saved, conversation: await db.getConversationById(conversationId, orgId),
  });
}

async function tick(io) {
  for (const review of await db.getDueOrderReviews(AUTO_CONFIRM_REVIEW)) {
    try {
      await confirmReview(review, io);
    } catch (error) {
      console.warn('[OrderAutoConfirmation] No se pudo procesar el resumen', {
        reviewId: review.review_message_id, code: error.code, status: error.response?.status,
      });
    }
  }
}

function start(io) {
  let ready = false;
  async function run() {
    try {
      await tick(io);
      if (!ready) {
        ready = true;
        console.info('[OrderAutoConfirmation] Revisión de pedidos pendientes iniciada');
      }
    } catch (error) {
      console.warn('[OrderAutoConfirmation] No se pudo consultar los resúmenes', { code: error.code });
    } finally {
      setTimeout(run, 10000).unref();
    }
  }
  void run();
}

module.exports = { start };
