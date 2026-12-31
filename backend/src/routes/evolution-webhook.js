const crypto = require('node:crypto');
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const evolution = require('../services/evolution-whatsapp');
const { processInboundText } = require('../services/inbound-text');
const { durableWebhook } = require('../services/webhook-inbox');
const audioTranscription = require('../services/audio-transcription');

let io;
function setSocketIO(socketIO) { io = socketIO; }

function sameToken(received, expected) {
  const a = Buffer.from(String(received || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function authenticate(req, res, next) {
  try {
    const orgId = Number(req.params.orgId);
    const channel = await db.getWhatsappChannel(orgId, Number(req.params.channelId));
    if (!channel || channel.provider !== 'evolution' || !sameToken(req.params.token, channel.webhook_token)) {
      return res.sendStatus(401);
    }
    req.evolutionChannel = channel;
    next();
  } catch (error) {
    console.error('[EvolutionWebhook] autenticación:', error.message);
    res.sendStatus(500);
  }
}

router.post('/:orgId/:channelId/:token', authenticate, durableWebhook('evolution', async (req, res) => {
  res.sendStatus(200);
  const orgId = Number(req.params.orgId);
  const channelId = Number(req.params.channelId);
  const [org, channel] = await Promise.all([
    db.getOrgById(orgId),
    db.getWhatsappChannel(orgId, channelId),
  ]);
  if (!org || channel?.provider !== 'evolution') return;

  const connection = evolution.parseConnectionUpdate(req.body);
  if (connection) {
    const updated = await db.updateWhatsappChannelStatus(orgId, channelId, channel.assigned_user_id && connection.status === 'connected'
      ? (!connection.phoneNumber ? 'pending_verification' : connection.phoneNumber === channel.expected_phone ? 'connected' : 'wrong_number')
      : connection.status, connection.phoneNumber);
    if (updated) io?.to(`org_${orgId}`).emit(`whatsapp_channel_update_${orgId}`, {
      id: channelId,
      status: updated.status,
      phoneNumber: connection.phoneNumber || updated.phone_number || null,
    });
    console.log(`[EvolutionWebhook] [Org:${org.name}] canal ${channelId}: ${connection.status}`);
    return;
  }

  const status = evolution.parseStatusUpdate(req.body);
  if (status) {
    const updated = await db.updateMessageStatus(status.messageId, status.status, status.error, orgId);
    if (updated) io?.to(`org_${orgId}`).emit(`status_update_${orgId}`, { ...status, error: updated.delivery_error });
    return;
  }

  const messages = Array.isArray(req.body.data) ? req.body.data : [req.body.data];
  for (const data of messages) {
    const reaction = evolution.parseWebhookReaction({ ...req.body, data });
    if (reaction) {
      const updated = await db.setEvolutionMessageReaction(orgId, channelId, reaction.whatsappMessageId, reaction);
      if (updated) io?.to(`org_${orgId}`).emit(`message_reaction_${orgId}`, updated);
      continue;
    }
    const parsed = evolution.parseWebhookMessage({ ...req.body, data }, {
      includeOwn: true,
      ownPhone: channel.phone_number || channel.expected_phone,
    });
    if (!parsed) continue;
    // Evolution can replay the same phone message after reconnecting. Check it
    // before upserting the conversation so a stale echo cannot leave an empty chat.
    if (db.getMessageByWhatsappId && await db.getMessageByWhatsappId(org.id, parsed.messageId)) continue;
    const dispatcher = Boolean(channel.assigned_user_id);
    if (parsed.type === 'location') {
      const conversation = await db.upsertConversation(org.id, parsed.from, parsed.contactName, channel.id);
      const message = await db.saveMessage({
        conversationId: conversation.id, whatsappMessageId: parsed.messageId,
        direction: parsed.fromMe ? 'outbound' : 'inbound', content: parsed.text,
        type: 'location', sentBy: parsed.fromMe ? 'human' : 'client',
      });
      if (message) {
        await db.updateConversationLastMessage(conversation.id, '📍 Ubicación en tiempo real', !parsed.fromMe);
        const updatedConversation = await db.getConversationById(conversation.id, org.id);
        io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message, conversation: updatedConversation });
        if (dispatcher && !parsed.fromMe) {
          require('../services/delivery-inbound-notifications')
            .notifyAssignedDriversForInbound(org.id, updatedConversation, '📍 Ubicación en tiempo real').catch(() => {});
        }
      }
      continue;
    }
    const image = parsed.type === 'image' || (parsed.type === 'document' && /^image\/(jpeg|png|gif|webp)(;|$)/i.test(parsed.mimeType || ''));
    const markAsRead = () => dispatcher
      ? Promise.resolve()
      : evolution.markAsRead(parsed.messageId, parsed.remoteJid, channel);
    const customerProofAttachment = !parsed.fromMe && (image
      || (parsed.type === 'document' && require('../services/pdf-payment-proof').isPdfAttachment(parsed)));
    let mediaService;
    if (customerProofAttachment || (!dispatcher && !parsed.fromMe && parsed.type !== 'text')) {
      parsed.mediaId = evolution.mediaReference(channel.id, parsed.messageId);
      mediaService = {
        getMediaUrl: async () => ({ url: parsed.mediaId }),
        downloadMedia: async () => {
          const media = await evolution.downloadMessageMedia(parsed, channel);
          require('../services/media-cache').set(`${org.id}:${parsed.mediaId}`, media.data, media.contentType);
          return media;
        },
        markAsRead,
        sendTextMessage: (to, text, config) => evolution.sendTextMessage(to, text, config, { botReply: true }),
      };
    }
    if (customerProofAttachment) {
      await require('./kapso-webhook').handlePaymentProof(org, channel, parsed, {
        service: mediaService, io, channelId: channel.id, dispatcher,
      });
      continue;
    }
    if (dispatcher) {
      // Dispatch conversations stay in manual mode.
      const conversation = await db.upsertConversation(org.id, parsed.from, parsed.contactName, channel.id);
      await db.setAgentMode(conversation.id, 'human');
      const content = parsed.text || (parsed.type === 'audio' ? '🎤 [Audio]' : '📎 [Archivo]');
      const message = await db.saveMessage({ conversationId: conversation.id, whatsappMessageId: parsed.messageId,
        direction: parsed.fromMe ? 'outbound' : 'inbound', content, type: parsed.type,
        sentBy: parsed.fromMe ? 'human' : 'client',
        mediaId: parsed.type === 'text' ? null : evolution.mediaReference(channel.id, parsed.messageId) });
      if (message) {
        await db.updateConversationLastMessage(conversation.id, content);
        const updatedConversation = await db.getConversationById(conversation.id, org.id);
        io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message, conversation: updatedConversation });
        if (!parsed.fromMe) {
          const deliveryInbound = require('../services/delivery-inbound-notifications');
          if (typeof deliveryInbound.notifyAssignedDriversForInbound === 'function') {
            deliveryInbound.notifyAssignedDriversForInbound(org.id, updatedConversation, content).catch(() => {});
          }
        }
      }
      continue;
    }
    if (parsed.fromMe) {
      if (await evolution.isApiMessage(parsed.messageId, channel)) continue;
      const conversation = await db.upsertConversation(org.id, parsed.from, null, channel.id);
      const content = parsed.text || (parsed.type === 'audio' ? '🎤 [Audio enviado]' : '📎 [Archivo enviado]');
      const message = await db.saveMessage({ conversationId: conversation.id, whatsappMessageId: parsed.messageId,
        direction: 'outbound', content, type: parsed.type, sentBy: 'human',
        mediaId: parsed.type === 'text' ? null : evolution.mediaReference(channel.id, parsed.messageId) });
      if (message) {
        const mode = require('../services/conversation-mode');
        const paused = parsed.type === 'text'
          ? await mode.keepHumanAfterEvolutionText(conversation.id, db)
          : (await mode.keepHumanAfterReply(conversation.id, db), true);
        if (paused) io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: conversation.id, mode: 'human' });
        await db.updateConversationLastMessage(conversation.id, content);
        io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message, conversation: await db.getConversationById(conversation.id, org.id) });
      }
      continue;
    }
    let prepareMedia = null;
    if (parsed.type !== 'text' && parsed.type !== 'sticker') {
      const caption = parsed.text || (parsed.type === 'document' ? parsed.fileName : null);
      parsed.text = caption || (parsed.type === 'audio' ? '🎤 [Audio]' : parsed.type === 'video' ? '🎥 [Video]' : '📎 [Documento]');
      prepareMedia = async () => {
        if (parsed.type === 'audio' && audioTranscription.isConfigured()) {
          try {
            const transcript = await require('./kapso-webhook').transcribeAudio(parsed, channel, mediaService);
            if (transcript) return { text: `🎤 ${transcript}` };
          } catch (error) { console.warn('[EvolutionWebhook] No se pudo transcribir el audio:', error.message); }
        }
        if (caption) return { text: caption };
        return { fallback: parsed.type === 'audio'
          ? 'Recibí tu audio, pero no pude transcribirlo esta vez. ¿Puedes escribirme lo que necesitas?'
          : 'Recibí tu archivo. ¿Puedes contarme por escrito qué necesitas revisar?' };
      };
    }
    await processInboundText({
      org,
      whatsappConfig: channel,
      parsed,
      io,
      whatsappChannelId: channel.id,
      markAsRead,
      prepareMedia,
      scheduleResponse: (fn, onGrouped, messageId) => require('../services/webhook-inbox').defer(`${org.id}:${channel.id}:${parsed.from}${parsed.type === 'sticker' ? ':sticker' : ''}`, fn, onGrouped, messageId),
    });
  }
}));

module.exports = router;
module.exports.setSocketIO = setSocketIO;
