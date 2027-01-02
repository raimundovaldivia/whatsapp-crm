/**
 * kapso-webhook.js — Recibe mensajes entrantes de WhatsApp via Kapso
 *
 * Configura este webhook en app.kapso.ai:
 *   Tu número → Webhooks → Add webhook
 *   URL:    POST https://whatsapp-crm-api-production-f804.up.railway.app/kapso-webhook
 *   Events: whatsapp.message.received, whatsapp.message.sent, whatsapp.message.delivered, whatsapp.message.read, whatsapp.message.failed
 *   Habilita firma y copia el secret → guárdalo en KAPSO_WEBHOOK_SECRET
 *
 * Kapso envía JSON con Content-Type: application/json.
 * La org se identifica por el phone_number_id que viene en cada evento.
 */

const express        = require('express');
const router         = express.Router();
const db             = require('../db/database');
const kapsoService   = require('../services/kapso-whatsapp');
const pipeline       = require('../services/pipeline');
const { recordMarketingOptOut } = require('../services/marketing-opt-out');
const { notifyAdminHandoff, notifyAdminHumanPendingReply, notifyAgentsNewMessage, notifyAgentsPayment } = require('../services/notifications');
const secretary = require('../services/admin-secretary');
const { analyzePaymentProof }   = require('../services/analyzePaymentProof');
const { createBotExecution } = require('../services/bot-execution');
const { createBotLogger }       = require('../services/bot-logger');
const mediaCache                = require('../services/media-cache');
const { handleAgentCommand, hasActiveCampaign } = require('../services/agent-commands');
const pipelineOutbound          = require('../services/pipeline-outbound');
const { notifyAdmin, markAdminWindowOpen } = require('../services/admin-notify');
const { getInboundConversation, resumeDivaOnInbound, resumeDivaAfterTerminalReply, keepHumanAfterReply } = require('../services/conversation-mode');
const { isDeliveredOrder, buildPaymentProofReply } = require('../services/payment-proof-reply');
const campaignGuard = require('../services/broadcast-campaign-guard');
const { isTerminalConversationReply } = require('../services/inbound-message-policy');
const { client: aiClient, modelFor, responseText } = require('../services/ai-provider');
const audioTranscription = require('../services/audio-transcription');

let io;
function setSocketIO(socketIO) { io = socketIO; }

// Debounce and exclusion live in PostgreSQL streams. The worker persists
// each message in the batch before running its latest scheduled response.
function schedulePipeline(orgId, conversationId, fn, onGrouped, messageId) {
  return require('../services/webhook-inbox').defer(orgId + ':' + conversationId, fn, onGrouped, messageId);
}

async function preserveInboundMedia(orgId, message, parsed, whatsappConfig, service = kapsoService) {
  if (!message || (!parsed.mediaUrl && !parsed.mediaId)) return;
  const mediaRef = parsed.mediaUrl || parsed.mediaId;
  const cacheKey = `${orgId}:${mediaRef}`;
  try {
    let media = mediaCache.get(cacheKey);
    if (!media) {
      const url = parsed.mediaUrl || (await service.getMediaUrl(parsed.mediaId, whatsappConfig)).url;
      media = await service.downloadMedia(url, whatsappConfig);
      mediaCache.set(cacheKey, media.data, media.contentType);
    }
    await db.saveMessageMediaBlob(orgId, message.id, media.data, media.contentType);
  } catch (err) {
    // El webhook debe terminar aunque Meta todavía no tenga listo el archivo.
    // El proxy vuelve a intentarlo cuando el ejecutivo abra el mensaje.
    console.warn('[KapsoWebhook] No se pudo conservar el adjunto:', err.message);
  }
}

/**
 * POST /kapso-webhook
 * Kapso envía JSON; ya está parseado por express.json() en index.js
 */
async function handleOfficialWebhook(req, res, provider = 'kapso', service = kapsoService) {
  res.sendStatus(200);
  const body = req.body;
  const event = req.headers['x-webhook-event'] || body?.event;
  if (provider === 'kapso' && !event) return;
  if (provider === 'meta' && body?.object !== 'whatsapp_business_account') return;
  const phoneNumberId = provider === 'meta'
    ? body?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id
    : body?.phone_number_id;
  if (!phoneNumberId) return;
  const orgResult = await db.getOrgByPhoneNumberId(phoneNumberId);
  if (!orgResult) return;
  // Signed Kapso deliveries already persisted before cutover still belong to
  // this number. Drain them via the new transport; message IDs deduplicate
  // overlapping Meta deliveries. New Kapso requests fail at authentication.
  const activeProvider = orgResult.whatsappConfig?.provider;
  if (activeProvider !== provider && !(provider === 'kapso' && activeProvider === 'meta')) return;
  const { org, whatsappConfig } = orgResult;

  // ── Actualizar estado de mensaje (delivered/read/failed) ─────────────
  const statusUpdate = service.parseStatusUpdate(body, event);
  if (statusUpdate) {
    const updated = await db.updateMessageStatus(statusUpdate.messageId, statusUpdate.status, statusUpdate.error, org.id);
    if (updated) io?.to(`org_${org.id}`).emit(`status_update_${org.id}`, { ...statusUpdate, error: updated.delivery_error });
    if (statusUpdate.status === 'failed' && campaignGuard.isPaymentFailure(statusUpdate.error)) {
      const paused = await campaignGuard.pauseForPaymentFailure(org.id, {
        messageId: statusUpdate.messageId,
        errors: statusUpdate.error,
      });
      if (paused) {
        io?.to(`org_${org.id}`).emit(`broadcast_campaign_paused_${org.id}`, {
          campaignId: paused.id,
          code: campaignGuard.META_PAYMENT_ERROR,
          reason: paused.pause_reason,
          processed: paused.processed_count,
          total: paused.total_count,
        });
      }
    }
    return;
  }

  // ── Parsear mensaje entrante ─────────────────────────────────────────
  const parsed = service.parseWebhookMessage(body, event);
  if (!parsed) {
    if (event === 'whatsapp.message.received') {
      console.warn('[KapsoWebhook] parseWebhookMessage retornó null — body.message:', JSON.stringify(body?.message).slice(0, 600));
    }
    return;
  }
  console.log(`[KapsoWebhook] ✅ parsed: type=${parsed.type} | from=${parsed.from} | mediaId=${parsed.mediaId} | mediaUrl=${parsed.mediaUrl?.slice(0,60)}`);

  // Si quien escribe es un miembro del equipo (admin, coordinador, agente con
  // teléfono cargado), reabrir su ventana de 24h. Así el aviso preventivo de
  // cierre se mide por persona y sus respuestas por WhatsApp siguen entregándose.
  if (parsed.from) db.touchUserWaWindow(org.id, parsed.from).catch(() => {});

  // ── Admin relay: si el mensaje viene del teléfono del admin → enrutar al cliente ──
  const adminPhone = await db.getSetting(org.id, 'admin_alert_phone');
  if (adminPhone && parsed.from && db.normalizePhone(parsed.from) === db.normalizePhone(adminPhone)) {
    // El admin escribió → su ventana de 24h se reabre. Registrarlo y entregar
    // las alertas que quedaron en cola mientras el canal estaba cerrado.
    markAdminWindowOpen(org.id, whatsappConfig).catch(e =>
      console.warn('[KapsoWebhook] drenado de cola admin falló:', e.message));
    await handleAdminReply(org, whatsappConfig, parsed, service);
    return;
  }

  // ── Equipo registrado ────────────────────────────────────────────────
  // Dueños y administradores siempre entran al asistente de gestión. Así no
  // caen por error en el bot de ventas ni reciben capacidades inventadas.
  // Supervisores conservan el prefijo # para no cambiar su uso actual.
  if (parsed.from && parsed.type === 'text' && parsed.text) {
    const agent = await db.getUserByWhatsappPhone(org.id, parsed.from).catch(() => null);
    const prefixed = parsed.text.trimStart().startsWith('#');
    if (agent && (prefixed || ['owner', 'admin'].includes(agent.role))) {
      const commandText = prefixed ? parsed.text.trimStart().slice(1).trim() : parsed.text.trim();
      console.log(`[KapsoWebhook] 🤖 Comando de agente ${agent.name || agent.email}: "${commandText.slice(0, 80)}"`);
      await handleAgentCommand(org, whatsappConfig, agent, commandText);
      return;
    }
  }

  // ── Imagen o documento-imagen entrante → posible comprobante de pago ────
  // WhatsApp puede enviar imágenes como type:'image' o type:'document' (PNG/JPG como archivo)
  if ((parsed.type === 'image' || parsed.type === 'document') && (parsed.mediaId || parsed.mediaUrl)) {
    await handlePaymentProof(org, whatsappConfig, parsed, { service });
    return;
  }

  // ── Ubicación compartida → convertir a texto para el pipeline ────────
  // Antes un pin de Google Maps no generaba nada: ni respuesta ni registro.
  if (parsed.type === 'location' && parsed.location) {
    parsed.text = require('../services/shared-delivery-location').pinText(parsed.location.lat, parsed.location.lng);
  }

  // ── Audio sin transcript → usar el proveedor de transcripción configurado ──
  // Kapso ya transcribe si la opción está activa en su panel; esto es el
  // respaldo cuando no viene transcript.
  if (parsed.type === 'audio' && !parsed.text && await require('../services/commercial').permitted(org.id,'sales_ai') && audioTranscription.isConfigured() && (parsed.mediaUrl || parsed.mediaId)) {
    const transcript = await transcribeAudio(parsed, whatsappConfig, service).catch(e => {
      console.warn('[KapsoWebhook] transcripción falló:', e.message);
      return null;
    });
    if (transcript) parsed.text = `🎤 ${transcript}`;
  }

  // ── Audio (sin transcript) o video → avisar que no se puede procesar ──
  if ((parsed.type === 'audio' || parsed.type === 'video') && !parsed.text) {
    const isVideo   = parsed.type === 'video';
    const mediaRef  = parsed.mediaUrl || parsed.mediaId;
    const label     = isVideo ? '🎥 [Video]' : '🎤 [Audio]';
    const conversation = await db.upsertConversation(org.id, parsed.from, parsed.contactName);
    db.touchLead(org.id, parsed.from, parsed.contactName).catch(() => {});
    const inboundMediaMessage = await db.saveMessage({
      conversationId:    conversation.id,
      whatsappMessageId: parsed.messageId,
      direction:         'inbound',
      content:           label,
      type:              parsed.type,
      sentBy:            'client',
      mediaId:           mediaRef,
    });
    if (!inboundMediaMessage) return;
    await preserveInboundMedia(org.id, inboundMediaMessage, parsed, whatsappConfig, service);
    await db.updateConversationLastMessage(conversation.id, label, true);
    await db.updateLastInbound(conversation.id);
    await service.markAsRead(parsed.messageId, whatsappConfig).catch(() => {});
    // En modo humano activo el ejecutivo lo ve en el CRM. Si ese hilo ya
    // terminó, Diva retoma también los adjuntos sin transcripción.
    if (!await require('../services/commercial').permitted(org.id,'sales_ai')) {
      const updatedConv = await db.getConversationById(conversation.id);
      io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: { conversationId: conversation.id, direction: 'inbound', content: label, type: parsed.type, media_id: mediaRef }, conversation: updatedConv });
      return;
    }
    if (conversation.agent_mode && conversation.agent_mode !== 'ai') {
      const resumed = await resumeDivaOnInbound(conversation, db);
      if (!resumed) {
        const updatedConv = await db.getConversationById(conversation.id);
        io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: { conversationId: conversation.id, direction: 'inbound', content: label, type: parsed.type, media_id: mediaRef }, conversation: updatedConv });
        await notifyAdminHumanPendingReply(org.id, updatedConv, label);
        return;
      }
      io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: conversation.id, mode: 'ai' });
    }
    const reply = isVideo
      ? 'Recibí tu video, pero no puedo verlo por aquí 😊 ¿Me cuentas por escrito qué necesitas?'
      : '¡Hola! No puedo escuchar audios 😊 ¿Puedes escribirme lo que necesitas?';
    const sentMsg = await service.sendTextMessage(parsed.from, reply, whatsappConfig).catch(() => null);
    if (sentMsg) {
      await db.saveMessage({
        conversationId:    conversation.id,
        whatsappMessageId: sentMsg?.messages?.[0]?.id,
        direction:         'outbound',
        content:           reply,
        sentBy:            'ai',
      });
    }
    const updatedConv = await db.getConversationById(conversation.id);
    io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, {
      message: { conversationId: conversation.id, direction: 'inbound', content: label, type: parsed.type, media_id: mediaRef },
      conversation: updatedConv,
    });
    return;
  }

  if (!parsed.text) return;

  let execution;
  try {
    // 1. Obtener/crear conversación
    const conversation = await db.upsertConversation(org.id, parsed.from, parsed.contactName);

    // 1b. Registrar como lead (sin pisar tipo si ya es customer)
    db.touchLead(org.id, parsed.from, parsed.contactName).catch(() => {});

    // 2. Guardar mensaje del cliente — retorna null si ya existe (webhook duplicado)
    const savedMsg = await db.saveMessage({
      conversationId:    conversation.id,
      whatsappMessageId: parsed.messageId,
      direction:         'inbound',
      content:           parsed.text,
      type:              parsed.type === 'audio' ? 'audio' : 'text',
      sentBy:            'client',
      mediaId:           parsed.mediaUrl || parsed.mediaId,
      botExecution:      { organizationId: org.id, provider },
    });

    // Si el mensaje ya estaba en DB (otro webhook / otra instancia lo procesó primero),
    // salir sin ejecutar el pipeline para evitar respuestas duplicadas.
    if (!savedMsg) {
      console.log(`[KapsoWebhook] ⚠️ Mensaje duplicado ignorado: ${parsed.messageId}`);
      return;
    }
    execution = createBotExecution(db, org.id, savedMsg.id, parsed.messageId);
    if (parsed.type === 'audio') await preserveInboundMedia(org.id, savedMsg, parsed, whatsappConfig, service);

    if (parsed.attribution) {
      await db.saveWhatsappAttribution({
        organizationId: org.id,
        conversationId: conversation.id,
        messageId: savedMsg.id,
        whatsappMessageId: parsed.messageId,
        provider: whatsappConfig?.provider || 'kapso',
        attribution: parsed.attribution,
      });
    }

    await db.updateConversationLastMessage(conversation.id, parsed.text, true);
    await db.updateLastInbound(conversation.id);
    const optedOut = await recordMarketingOptOut(db, org.id, conversation, parsed.text);
    await service.markAsRead(parsed.messageId, whatsappConfig);

    // 3. Emitir al CRM en tiempo real (el mensaje siempre aparece inmediatamente)
    const updatedConv = await getInboundConversation(conversation.id, org.id, db);
    if (!updatedConv) return execution.record('skipped', { reason: 'CONVERSATION_NOT_FOUND' });
    io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: savedMsg, conversation: updatedConv });
    await execution.record('mode_checked', { mode: updatedConv.agent_mode, state: updatedConv.pipeline_state });
    if (optedOut) return execution.record('skipped', { reason: 'OPTED_OUT' });

    // 3b. Notificar a agentes con new_messages habilitado (sin await para no bloquear)
    notifyAgentsNewMessage(org.id, updatedConv, parsed.text).catch(() => {});

    // 4. Si Diva está coordinando o alguien tomó el control, mantener silencio
    //    durante ese hilo. Cuando la intervención ya venció, este nuevo mensaje
    //    inicia una atención activa con Diva y no se pierde.
    if (updatedConv.campaign_manual_hold) {
      await notifyAdminHumanPendingReply(org.id, updatedConv, parsed.text);
      return execution.record('skipped', { reason: 'MANUAL_HOLD' });
    }
    if (updatedConv.agent_mode !== 'ai') {
      await require('../services/customer-feedback').recordFeedbackAfterHandoff?.(org.id, updatedConv, parsed.text);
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
        await notifyAdminHumanPendingReply(org.id, updatedConv, parsed.text);
        return execution.record('skipped', { reason: 'TEAM_HANDLING', mode: updatedConv.agent_mode });
      }
      io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: conversation.id, mode: 'ai' });
      console.log(`[KapsoWebhook] 🔁 Conv ${conversation.id} inicia un hilo nuevo y vuelve a Diva`);
    }

    // 5. Debounce: esperar 3s desde el ÚLTIMO mensaje antes de ejecutar pipeline.
    //    Si el cliente manda varios mensajes rápidos, solo se procesa el último.
    const capturedText  = parsed.text;
    const capturedFrom  = parsed.from;
    const capturedConvId = conversation.id;
    const capturedUnsupported = parsed.unsupported === true;

    await execution.record('queued');
    await schedulePipeline(org.id, capturedConvId, () => execution.run(async () => {
      const liveConversation = await db.getConversationById(capturedConvId, org.id);
      if (!liveConversation || liveConversation.campaign_manual_hold || liveConversation.agent_mode !== 'ai') {
        return execution.record('skipped', { reason: 'MODE_CHANGED_BEFORE_RESPONSE', mode: liveConversation?.agent_mode });
      }
      const log = createBotLogger(org.name, capturedFrom);
      const pipelineLog = { ...log };
      for (const name of Object.keys(execution.logger)) {
        pipelineLog[name] = (...args) => {
          execution.logger[name](...args);
          log[name](...args);
        };
      }
      // Leer de la DB los mensajes del cliente que llegaron seguidos (pueden ser
      // varios durante el debounce: "Buenas tardes" + "¿Mañana reparten?").
      // Se procesan JUNTOS como un solo texto — así el bot responde una vez a
      // la pregunta real y no una vez al saludo y otra a la pregunta.
      // OJO: getLastMessages() devuelve orden ASCENDENTE (más antiguo primero).
      const lastMessages = await db.getLastMessages(capturedConvId, 10).catch(() => []);
      let trailing = [];
      for (const m of (lastMessages || [])) {
        if (m.direction === 'inbound') trailing.push(m); else trailing = [];
      }
      // Solo los de los últimos 2 minutos: lo anterior ya tuvo su turno (o el
      // bot estaba en modo humano y no corresponde reprocesarlo).
      const recentCut = Date.now() - 2 * 60 * 1000;
      trailing = trailing.filter(m => !m.created_at || new Date(m.created_at).getTime() >= recentCut);
      const lastInbound = trailing[trailing.length - 1];
      // Red de seguridad: si por lo que sea el inbound recuperado es anterior al mensaje
      // que disparó este pipeline, usar el texto capturado en el webhook.
      const inboundIsStale = lastInbound && savedMsg?.created_at
        && new Date(lastInbound.created_at).getTime() < new Date(savedMsg.created_at).getTime();
      const merged = trailing.map(m => String(m.content || '').trim()).filter(Boolean).join('\n');
      const textToProcess = (!inboundIsStale && merged) || capturedText;
      if (trailing.length > 1) console.log(`[KapsoWebhook] 🧩 ${trailing.length} mensajes seguidos de ${capturedFrom} se procesan juntos`);
      log.in(textToProcess);

      try {
        io?.to(`org_${org.id}`).emit(`bot_typing_${org.id}`, { conversationId: capturedConvId, typing: true });
        await execution.record('processing');
        const tPipeline = Date.now();
        const result = capturedUnsupported
          ? { response: 'Recibí un mensaje que WhatsApp no pudo interpretar. ¿Puedes reenviarlo como texto, foto o audio?', agentType: 'system' }
          : await pipeline.processMessage(org.id, capturedConvId, textToProcess, pipelineLog);
        await execution.result(result);
        io?.to(`org_${org.id}`).emit(`bot_typing_${org.id}`, { conversationId: capturedConvId, typing: false });

        if (result.skipped) {
          log.done();
          return execution.record('skipped', { reason: result.reason || 'NO_RESPONSE' });
        }
        if (result.duplicate) {
          log.step('duplicate', 'pedido ya creado por otro proceso — respuesta silenciada');
          log.done();
          return execution.record('skipped', { reason: 'DUPLICATE' });
        }

        log.response(result.response, Date.now() - tPipeline);

        // ── Guardrail de frescura ──────────────────────────────────────────
        // Último filtro antes de enviar: si el mensaje le afirma al cliente algo
        // que la DB no respalda (una fecha que ya pasó, un pedido cerrado o
        // estancado), no sale. El bot no se equivoca al razonar — se equivoca
        // porque le pasamos un dato viejo. Ante eso, mejor que hable un humano.
        // Acuse al cliente cuando el bot pausa y pasa el hilo al equipo.
        // Antes el cliente recibía silencio; si nadie respondía, se quedaba
        // así para siempre. Ahora: acuse inmediato + recordatorio si el equipo
        // tarda (escalation-watch.js) + vuelta al bot a las 24 h.
        const escalateWithAck = async (ackText, reason, botWasGoingToSay) => {
          await pipelineOutbound.coordinateConversation({
            orgId: org.id,
            conversationId: capturedConvId,
            conversation: updatedConv || conversation,
            userMessage: textToProcess,
            reason,
            botWasGoingToSay,
            io,
          });

          const queuedAck = await require('../services/outbound-message-queue').deferOutsideHours({
            orgId: org.id, conversationId: capturedConvId, text: ackText, sentBy: 'ai', agentType: 'orchestrator', sendingProvider: activeProvider, io,
            inboundMessageId: savedMsg.id, inboundTimestamp: parsed.timestamp, handoff: true,
          });
          if (queuedAck) return execution.record('deferred_outside_hours', { outboundMessageId: queuedAck.id });
          let ackSent = null;
          try {
            await execution.record('sending');
            const current = await db.getConversationById(capturedConvId, org.id);
            if (!current || current.campaign_manual_hold || current.agent_mode !== 'coordinating') {
              return execution.record('skipped', { reason: 'MODE_CHANGED_BEFORE_SEND', mode: current?.agent_mode });
            }
            ackSent = await service.sendTextMessage(capturedFrom, ackText, whatsappConfig);
            const whatsappMessageId = ackSent?.messages?.[0]?.id;
            await execution.record(whatsappMessageId ? 'provider_accepted' : 'provider_unconfirmed', { whatsappMessageId });
          } catch (e) {
            await execution.failed(e);
            if (!e.is24hWindow) console.warn('[KapsoWebhook] no se pudo enviar acuse de escalación:', e.message);
          }
          const ackMsg = await db.saveMessage({
            conversationId:    capturedConvId,
            whatsappMessageId: ackSent?.messages?.[0]?.id || null,
            direction:         'outbound',
            content:           ackText,
            sentBy:            'ai',
            agentType:         'orchestrator',
            status:            ackSent ? 'sent' : 'failed',
          });
          await execution.record(ackMsg ? 'response_saved' : 'response_record_unconfirmed', { outboundMessageId: ackMsg?.id });
          await db.updateConversationLastMessage(capturedConvId, ackText);
          const convNow = await db.getConversationById(capturedConvId);
          io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: ackMsg, conversation: convNow });
        };

        const outboundDecision = await pipelineOutbound.evaluatePipelineResult({
          orgId: org.id,
          conversationId: capturedConvId,
          userMessage: textToProcess,
          result,
        });
        if (outboundDecision.escalate) {
          log.step(outboundDecision.code, outboundDecision.reason);
          await execution.record('escalated', { reason: outboundDecision.code });
          await escalateWithAck(
            outboundDecision.response,
            outboundDecision.reason,
            outboundDecision.botWasGoingToSay
          );
          log.done();
          return;
        }

        // Enviar respuesta por WhatsApp via Kapso
        const queued = await require('../services/outbound-message-queue').deferOutsideHours({
          orgId: org.id, conversationId: capturedConvId, text: result.response, sentBy: 'ai', sendingProvider: activeProvider,
          inboundMessageId: savedMsg.id, inboundTimestamp: parsed.timestamp,
          agentType: result.agentType, aiProvider: result.aiProvider, aiModel: result.aiModel, promptVersion: result.promptVersion, productMedia: result.productMedia, io,
        });
        let sentResult = null;
        let windowExpired = false;
        const tSend = Date.now();
        try {
          if (queued) {
            await execution.record('deferred_outside_hours', { outboundMessageId: queued.id });
          } else {
            await execution.record('sending');
            const current = await db.getConversationById(capturedConvId, org.id);
            if (!current || current.campaign_manual_hold || current.agent_mode !== 'ai') {
              return execution.record('skipped', { reason: 'MODE_CHANGED_BEFORE_SEND', mode: current?.agent_mode });
            }
            sentResult = await service.sendTextMessage(capturedFrom, result.response, whatsappConfig);
            const whatsappMessageId = sentResult?.messages?.[0]?.id;
            await execution.record(whatsappMessageId ? 'provider_accepted' : 'provider_unconfirmed', { whatsappMessageId });
            log.sent(Date.now() - tSend);
          }
        } catch (sendErr) {
          if (sendErr.is24hWindow) {
            windowExpired = true;
            await execution.record('blocked', { reason: 'WHATSAPP_WINDOW_EXPIRED' });
            log.windowExpired(capturedFrom);
            io?.to(`org_${org.id}`).emit(`window_expired_${org.id}`, { conversationId: capturedConvId, phone: capturedFrom });
          } else {
            throw sendErr;
          }
        }

        const outMsg = queued || await db.saveMessage({
          conversationId:    capturedConvId,
          whatsappMessageId: sentResult?.messages?.[0]?.id || null,
          direction:         'outbound',
          content:           windowExpired
            ? `⏰ [Mensaje bloqueado — ventana 24h expirada]\n${result.response}`
            : result.response,
          sentBy:            'ai',
          agentType:         result.agentType,
          status:            windowExpired ? 'failed' : 'sent',
          aiProvider:        result.aiProvider,
          aiModel:           result.aiModel,
          promptVersion:     result.promptVersion,
        });

        if (!queued) {
          await execution.record(outMsg ? 'response_saved' : 'response_record_unconfirmed', { outboundMessageId: outMsg?.id, blocked: windowExpired });
          await db.updateConversationLastMessage(capturedConvId, result.response);
        }

        if (result.orderCreated) {
          io?.to(`org_${org.id}`).emit(`order_created_${org.id}`, {
            conversationId: capturedConvId,
            order: result.orderCreated,
          });
        }
        // Aviso al admin como copia (el bot sigue atendiendo, no pasa a modo humano)
        if (result.adminNotice) {
          notifyAdmin(org.id, { body: result.adminNotice, kind: 'order', conversationId: capturedConvId }).catch(() => {});
        }
        if (result.orderUpdated || result.orderCancelled) {
          const ev = result.orderUpdated ? 'modificó' : 'canceló';
          const oid = (result.orderUpdated || result.orderCancelled).orderId;
          io?.to(`org_${org.id}`).emit(`order_updated_${org.id}`, { conversationId: capturedConvId, orderId: oid, event: result.orderUpdated ? 'updated' : 'cancelled' });
          const who = (updatedConv || conversation).contact_name || capturedFrom;
          const shopifyNote = result.orderUpdated?.shopifyDraftId ? '\n⚠️ Este pedido tiene Draft Order en Shopify — ajústalo allá también.' : '';
          notifyAdmin(org.id, {
            body: `✏️ *${who}* ${ev} su pedido #DR-${oid} desde WhatsApp.${shopifyNote}\n\nRevísalo en el CRM → Pedidos.`,
            kind: 'order',
            conversationId: capturedConvId,
          }).catch(() => {});
        }

        const finalConv = await db.getConversationById(capturedConvId);
        io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: outMsg, conversation: finalConv });

        if (!queued && !windowExpired && result.productMedia) {
          await require('../services/product-media-delivery').sendSuggested({
            suggestion: result.productMedia,
            orgId: org.id,
            conversation: finalConv || conversation,
            config: whatsappConfig,
            io,
            agentType: result.agentType,
          });
        }

        await execution.record('completed', { deferred: Boolean(queued), blocked: windowExpired });
        log.done();

      } catch (err) {
        io?.to(`org_${org.id}`).emit(`bot_typing_${org.id}`, { conversationId: capturedConvId, typing: false });
        if (err.response) {
          log.error('HTTP', new Error(`${err.response.status} ${err.config?.url} — ${JSON.stringify(err.response.data)}`));
        } else {
          log.error('pipeline', err);
        }
        log.done();
        throw err;
      }
    }), messageId => execution.record('grouped', { nextMessageId: messageId }), savedMsg.id);

  } catch (outerErr) {
    await execution?.failed(outerErr);
    console.error('[KapsoWebhook] Error procesando mensaje entrante:', outerErr.message);
    throw outerErr;
  }
}

router.post('/', require('../middleware/webhook-auth').verifyWebhook('kapso'), require('../services/webhook-inbox').durableWebhook('kapso', handleOfficialWebhook));

/**
 * Maneja respuestas del admin desde su WhatsApp personal.
 * Cuando el admin responde, su mensaje se reenvía al cliente pendiente más reciente.
 */
async function handleAdminReply(org, whatsappConfig, parsed, service = kapsoService) {
  if (!parsed.text) return;
  const salesEnabled = await require('../services/commercial').permitted(org.id, 'sales_ai');

  try {
    // Buscar pendiente activo para esta org
    const pending = await db.getLatestPendingAdminReply(org.id);

    // Verificar si hay sesión de secretaria activa aunque no haya pendiente nuevo
    const hasActiveSession = !!secretary.getSession(org.id);

    // Las consultas de gestión explícitas no pertenecen al cliente pendiente.
    // Se enrutan al asistente administrativo incluso si hay una sesión abierta.
    const managementIntent = parsed.text.trimStart().startsWith('#') ||
      /\b(template|plantilla|campa[nñ]a|promoci[oó]n|mensajes? masiv|m[uú]ltiples mensajes|ayuda del bot)\b/i.test(parsed.text) ||
      /puedes?.*enviar.*(m[aá]s|varios|m[uú]ltiples)/i.test(parsed.text);

    const registered = await db.getUserByWhatsappPhone(org.id, parsed.from).catch(() => null);
    const agent = registered || {
      id: `admin-phone-${org.id}`,
      name: 'Administrador',
      email: '',
      role: 'owner',
      whatsapp_phone: parsed.from,
      wa_notifications: {},
    };

    if ((!pending && !hasActiveSession) || managementIntent || hasActiveCampaign(org.id, agent)) {
      const commandText = parsed.text.trimStart().startsWith('#')
        ? parsed.text.trimStart().slice(1).trim()
        : parsed.text.trim();
      await handleAgentCommand(org, whatsappConfig, agent, commandText);
      return;
    }

    // El relay hacia clientes pertenece al agente de ventas. Las consultas
    // administrativas de arriba pueden funcionar aunque ese módulo esté apagado.
    if (!salesEnabled) return;

    console.log(`[AdminRelay] 📨 Admin escribe — conv #${pending?.conversation_id || 'sesión activa'}`);

    // ── Procesar con la secretaria (IA conversacional) ────────────────
    const result = await secretary.processAdminMessage(org.id, parsed.text, pending);

    if (!result) {
      await service.sendTextMessage(parsed.from, 'ℹ️ Sin conversación activa.', whatsappConfig).catch(() => {});
      return;
    }

    const { type, adminMessage, customerMessage, session } = result;

    // ── TAKEOVER: admin quiere atender directamente ───────────────────
    if (type === 'takeover') {
      const handoffMsg = 'En un momento alguien del equipo te escribe directamente 🙏';
      const sentHandoff = await service.sendTextMessage(session.customerPhone, handoffMsg, whatsappConfig).catch(() => null);
      if (sentHandoff) {
        const hMsg = await db.saveMessage({
          conversationId:    session.convId,
          whatsappMessageId: sentHandoff?.messages?.[0]?.id || null,
          direction:         'outbound',
          content:           handoffMsg,
          sentBy:            'ai',
          status:            'sent',
        });
        await db.updateConversationLastMessage(session.convId, handoffMsg);
        const hConv = await db.getConversationById(session.convId);
        io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: hMsg, conversation: hConv });
      }
      // El administrador tomó el control: este sí es el modo humano real.
      await db.setAgentMode(session.convId, 'human');
      io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: session.convId, mode: 'human' });
      if (pending) await db.markAdminReplyHandled(pending.id);
      secretary.closeSession(org.id);

      await service.sendTextMessage(
        parsed.from,
        `${adminMessage}\n\nRespondé aquí para escribirle a *${session.customerName}*, o atiéndelo desde el CRM.`,
        whatsappConfig
      ).catch(() => {});
      return;
    }

    // ── ANSWER: el admin preguntó algo sobre el cliente — solo responderle a él ──
    if (type === 'answer') {
      await service.sendTextMessage(parsed.from, adminMessage, whatsappConfig).catch(() => {});
      // La sesión sigue abierta — el admin continúa la conversación
      return;
    }

    // ── SEND: enviar al cliente el mensaje generado ───────────────────
    const sentMsg = await service.sendTextMessage(session.customerPhone, customerMessage, whatsappConfig);

    const outMsg = await db.saveMessage({
      conversationId:    session.convId,
      whatsappMessageId: sentMsg?.messages?.[0]?.id || null,
      direction:         'outbound',
      content:           customerMessage,
      // 'human': lo dictó el admin. Además es lo que mira minutesSinceLastHumanReply()
      // para el auto-reset de 24h — si se guardara como 'ai', la conversación
      // quedaría en modo humano para siempre.
      sentBy:            'human',
      agentType:         'human_guided',
      status:            'sent',
    });
    await db.updateConversationLastMessage(session.convId, customerMessage);

    // Una persona ya intervino. Mantener el hilo en modo humano para que la
    // respuesta inmediata del cliente vuelva a esa misma persona y Diva no
    // interrumpa ni genere una segunda escalación. El modo vuelve a IA por el
    // cierre explícito o por inactividad (conversation-mode-watch.js).
    await keepHumanAfterReply(session.convId, db);
    io?.to(`org_${org.id}`).emit(`agent_mode_changed_${org.id}`, { conversationId: session.convId, mode: 'human' });
    if (pending) await db.markAdminReplyHandled(pending.id);
    secretary.closeSession(org.id);

    const finalConv = await db.getConversationById(session.convId);
    io?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: outMsg, conversation: finalConv });

    // Confirmar al admin qué se mandó
    const preview = customerMessage.slice(0, 100);
    await service.sendTextMessage(
      parsed.from,
      `${adminMessage}\n\n📤 _"${preview}${customerMessage.length > 100 ? '...' : ''}"_\n\nDiva envió tu respuesta a *${session.customerName}* y dejó el chat en atención humana para que puedas continuar el hilo.`,
      whatsappConfig
    ).catch(() => {});

    // Avisar si hay otro cliente esperando
    const nextPending = await db.getLatestPendingAdminReply(org.id);
    if (nextPending) {
      const nextConv = await db.getConversationById(nextPending.conversation_id).catch(() => null);
      const nextName = nextConv?.contact_name || nextPending.customer_phone;
      await service.sendTextMessage(
        parsed.from,
        `📨 Hay otro cliente esperando: *${nextName}*\n"${nextPending.context || '(sin contexto)'}"\n\nRespondé cuando quieras.`,
        whatsappConfig
      ).catch(() => {});
    }

  } catch (err) {
    console.error('[AdminRelay] Error:', err.message);
    throw err;
  }
}

/**
 * Maneja una imagen entrante como posible comprobante de pago.
 * Guarda el comprobante, responde al cliente y notifica al admin.
 */
async function handlePdfAttachment(org, whatsappConfig, parsed, { service, eventIo, channelId, dispatcher }) {
  const { processPdfMessage } = require('../services/pdf-payment-proof');
  const mediaId = parsed.mediaUrl || parsed.mediaId;
  const conversation = await db.upsertConversation(org.id, parsed.from, parsed.contactName, channelId);
  if (dispatcher) await db.setAgentMode(conversation.id, 'human');
  const content = [parsed.fileName, parsed.text].filter((part, index, all) => part && all.indexOf(part) === index).join('\n') || 'Documento PDF';
  const message = await db.saveMessage({ conversationId: conversation.id, whatsappMessageId: parsed.messageId,
    direction: 'inbound', content, type: 'document', sentBy: 'client', mediaId });
  if (!message) return;
  await db.updateConversationLastMessage(conversation.id, content, true);
  await db.updateLastInbound(conversation.id);
  const emitMessage = async saved => eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, {
    message: saved, conversation: await db.getConversationById(conversation.id),
  });
  await emitMessage(message);
  if (!await require('../services/commercial').permitted(org.id, 'payments')) return;
  const proof = await processPdfMessage(org.id, message.id, async () => {
    const url = parsed.mediaUrl || (await service.getMediaUrl(parsed.mediaId, whatsappConfig)).url;
    return service.downloadMedia(url, whatsappConfig);
  });
  if (!proof || proof.duplicate || dispatcher
    || (await db.getConversationById(conversation.id))?.agent_mode !== 'ai') return;

  const reply = 'Recibimos tu comprobante. Vamos a revisarlo y te confirmamos por aquí. ¡Gracias!';
  const sent = await service.sendTextMessage(parsed.from, reply, whatsappConfig).catch(() => null);
  if (!sent) return;
  const saved = await db.saveMessage({ conversationId: conversation.id, direction: 'outbound',
    whatsappMessageId: require('../services/whatsapp-provider').messageId(sent) || null,
    content: reply, sentBy: 'ai', agentType: 'system' });
  if (!saved) return;
  await db.updateConversationLastMessage(conversation.id, reply);
  await emitMessage(saved);
}

async function handlePaymentProof(org, whatsappConfig, parsed, options = {}) {
  const service = options.service || kapsoService;
  const eventIo = options.io || io;
  const channelId = options.channelId || null;
  const dispatcher = options.dispatcher === true;
  if (parsed.type === 'document' && require('../services/pdf-payment-proof').isPdfAttachment(parsed)) {
    try {
      return await handlePdfAttachment(org, whatsappConfig, parsed, { service, eventIo, channelId, dispatcher });
    } catch {
      console.warn('[Payments] No se pudo procesar el PDF recibido por WhatsApp.');
      return;
    }
  }
  try {
    const commercial = require('../services/commercial');
    const payments = await commercial.permitted(org.id,'payments');
    const sales = !dispatcher && await commercial.permitted(org.id,'sales_ai');
    if (!payments && !sales) {
      const conversation = await db.upsertConversation(org.id,parsed.from,parsed.contactName,channelId);
      if (dispatcher) await db.setAgentMode(conversation.id, 'human');
      const message = await db.saveMessage({conversationId:conversation.id,whatsappMessageId:parsed.messageId,direction:'inbound',content:'📷 [Imagen]',type:'image',sentBy:'client',mediaId:parsed.mediaUrl || parsed.mediaId});
      if (!message) return;
      if (whatsappConfig.provider === 'meta') await preserveInboundMedia(org.id, message, parsed, whatsappConfig, service);
      await db.updateConversationLastMessage(conversation.id,'📷 [Imagen]',true);
      await db.updateLastInbound(conversation.id);
      eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`,{message,conversation:await db.getConversationById(conversation.id)});
      return;
    }
    console.log(`[KapsoWebhook] 📸 Imagen de ${parsed.from} | mediaId: ${parsed.mediaId} — analizando con IA...`);

    const conversation = await db.upsertConversation(org.id, parsed.from, parsed.contactName, channelId);
    if (dispatcher) await db.setAgentMode(conversation.id, 'human');
    else db.touchLead(org.id, parsed.from, parsed.contactName).catch(() => {});
    await service.markAsRead(parsed.messageId, whatsappConfig).catch(() => {});
    const collection = payments && !dispatcher ? await db.getCollectionState(org.id, parsed.from) : null;

    // Evolution conserva el control humano de su conversación y registra el adjunto.
    const managedByHuman = dispatcher || (channelId && conversation.agent_mode && conversation.agent_mode !== 'ai'
        && !await resumeDivaOnInbound(conversation, db));
    if (managedByHuman && !payments) {
      const message = await db.saveMessage({ conversationId: conversation.id, whatsappMessageId: parsed.messageId,
        direction: 'inbound', content: parsed.text || '📷 [Imagen]', type: 'image', sentBy: 'client', mediaId: parsed.mediaId });
      if (!message) return;
      await db.updateConversationLastMessage(conversation.id, message.content, true);
      await db.updateLastInbound(conversation.id);
      const updated = await db.getConversationById(conversation.id);
      eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message, conversation: updated });
      await notifyAdminHumanPendingReply(org.id, updated, message.content);
      return;
    }

    // ── 1. Descargar imagen y analizar con el modelo visual activo ──
    // Kapso provee media_url directa en el webhook — usarla sin llamar getMediaUrl
    let analysis = { is_payment_proof: false };
    let data, contentType;
    const downloadUrl = parsed.mediaUrl; // URL directa de Kapso (preferred)
    try {
      if (downloadUrl) {
        ({ data, contentType } = await service.downloadMedia(downloadUrl, whatsappConfig));
      } else if (parsed.mediaId) {
        // Fallback: obtener URL a partir del media_id (más lento)
        const mediaInfo = await service.getMediaUrl(parsed.mediaId, whatsappConfig);
        ({ data, contentType } = await service.downloadMedia(mediaInfo.url, whatsappConfig));
      }
      if (data) {
        // Guardar en cache para que el proxy del browser pueda servirlo sin re-descargar
        const cacheKey = downloadUrl || parsed.mediaId;
        mediaCache.set(org.id + ':' + cacheKey, data, contentType);
        if (payments) analysis = await analyzePaymentProof(data, contentType);
        console.log(`[KapsoWebhook] 🤖 Análisis IA:`, JSON.stringify(analysis));
      }
    } catch (aiErr) {
      console.warn('[KapsoWebhook] Error descargando/analizando imagen:', aiErr.message);
      // Nunca alterar pagos por una imagen que no se pudo verificar. Se guarda
      // como foto normal y, si está disponible, Diva la interpreta por el flujo
      // general sin afirmar que recibió dinero.
      analysis = { is_payment_proof: false, confidence: 'low' };
    }

    // Referencia de media: usar la URL directa de Active Storage (app.kapso.ai).
    // El proxy la descarga con X-API-Key desde Railway — funciona correctamente.
    // getMediaUrl(numericId) devuelve 404, así que no usamos el ID numérico.
    const mediaRef = downloadUrl || parsed.mediaId;
    console.log(`[KapsoWebhook] 🔍 is_payment_proof=${analysis.is_payment_proof} | mediaRef=${mediaRef?.slice(0,60)}`);

    // ── 2. Si NO es comprobante → analizar con Vision y pasar al bot ────────
    if (!analysis.is_payment_proof) {
      const imageMessage = await db.saveMessage({
        conversationId:    conversation.id,
        whatsappMessageId: parsed.messageId,
        direction:         'inbound',
        content:           parsed.text || '📷 [Imagen]',
        type:              'image',
        sentBy:            'client',
        mediaId:           mediaRef,
      });
      if (!imageMessage) return;
      if (whatsappConfig.provider === 'meta') await preserveInboundMedia(org.id, imageMessage, parsed, whatsappConfig, service);
      await db.updateConversationLastMessage(conversation.id, '📷 [Imagen]', true);
      await db.updateLastInbound(conversation.id);

      // Emitir al CRM inmediatamente — no esperar Vision ni pipeline
      const earlyConv = await db.getConversationById(conversation.id);
      eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, {
        message: { conversationId: conversation.id, direction: 'inbound', content: '📷 [Imagen]', type: 'image', media_id: mediaRef },
        conversation: earlyConv,
      });

      if (managedByHuman) {
        if (dispatcher) {
          const deliveryInbound = require('../services/delivery-inbound-notifications');
          deliveryInbound.notifyAssignedDriversForInbound(org.id, earlyConv, imageMessage.content).catch(() => {});
        } else await notifyAdminHumanPendingReply(org.id, earlyConv, imageMessage.content);
        return;
      }
      if (!sales) return;
      // Analizar imagen con el proveedor de IA activo y pasar contexto al pipeline
      let imageContext = '[No se pudo interpretar la imagen; pide al cliente que explique su contenido]';
      if (data && contentType) {
        try {
          const base64img = Buffer.from(data).toString('base64');
          const visionResp = await aiClient.messages.create({
            model: modelFor('vision'),
            max_tokens: 200,
            messages: [{ role: 'user', content: [
              { type: 'image', source: { type: 'base64', media_type: contentType, data: base64img } },
              { type: 'text', text: 'Describe brevemente qué muestra esta imagen en 1-2 oraciones en español, sin saludar.' }
            ]}]
          });
          imageContext = `[imagen: ${responseText(visionResp, 'imagen enviada por el cliente')}]`;
        } catch (_) {}
      }

      if (parsed.text) imageContext += `\nTexto del cliente: ${parsed.text}`;
      if (channelId) {
        await db.getPool().query(`UPDATE messages SET content=$1 WHERE id=$2 AND conversation_id IN
          (SELECT id FROM conversations WHERE organization_id=$3)`, [imageContext, imageMessage.id, org.id]);
      }

      const imgLog = createBotLogger(org.name, parsed.from);
      imgLog.in(imageContext);
      eventIo?.to(`org_${org.id}`).emit(`bot_typing_${org.id}`, { conversationId: conversation.id, typing: true });
      if (channelId && (await db.getConversationById(conversation.id))?.agent_mode === 'human') return;
      let imgResult;
      try {
        imgResult = await pipeline.processMessage(org.id, conversation.id, imageContext, imgLog);
      } finally {
        eventIo?.to(`org_${org.id}`).emit(`bot_typing_${org.id}`, { conversationId: conversation.id, typing: false });
      }

      if (imgResult && !imgResult.duplicate && !imgResult.skipped && imgResult.response) {
        if (channelId && (await db.getConversationById(conversation.id))?.agent_mode === 'human') return;
        const sentMsg = await service.sendTextMessage(parsed.from, imgResult.response, whatsappConfig).catch(() => null);
        if (!sentMsg) return;
        const outMsg = await db.saveMessage({
          conversationId:    conversation.id,
          whatsappMessageId: require('../services/whatsapp-provider').messageId(sentMsg) || null,
          direction:         'outbound',
          content:           imgResult.response,
          sentBy:            'ai',
          agentType:         imgResult.agentType,
        });
        await db.updateConversationLastMessage(conversation.id, imgResult.response);
        const updatedConv = await db.getConversationById(conversation.id);
        eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, {
          message: { conversationId: conversation.id, direction: 'inbound', content: '📷 [Imagen]', type: 'image', media_id: mediaRef },
          conversation: updatedConv,
        });
        eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, { message: outMsg, conversation: updatedConv });
      } else {
        const updatedConv = await db.getConversationById(conversation.id);
        eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, {
          message: { conversationId: conversation.id, direction: 'inbound', content: '📷 [Imagen]', type: 'image', media_id: mediaRef },
          conversation: updatedConv,
        });
      }
      return;
    }

    // ── 3. ES un comprobante — guardar mensaje ───────────────────────
    const proofMessage = await db.saveMessage({
      conversationId:    conversation.id,
      whatsappMessageId: parsed.messageId,
      direction:         'inbound',
      content:           '📸 [Comprobante de pago]',
      type:              'image',
      sentBy:            'client',
      mediaId:           mediaRef,
    });
    if (!proofMessage) return;
    if (whatsappConfig.provider === 'meta') await preserveInboundMedia(org.id, proofMessage, parsed, whatsappConfig, service);
    await db.updateConversationLastMessage(conversation.id, '📸 [Comprobante de pago]', true);
    await db.updateLastInbound(conversation.id);

    // Emitir al CRM inmediatamente — no esperar análisis ni notificaciones
    const earlyConv2 = await db.getConversationById(conversation.id);
    eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, {
      message: { conversationId: conversation.id, direction: 'inbound', content: '📸 [Comprobante de pago]', type: 'image', media_id: mediaRef },
      conversation: earlyConv2,
    });

    // ── 4. Elegir el pedido al que corresponde el comprobante ─────────
    // Candidatos: pedidos ENTREGADOS por transferencia sin comprobante (se
    // les mandó el cobro) primero, luego pedidos en curso. Si el monto de la
    // captura calza con alguno, ese gana; si no, el de mayor prioridad.
    const candidates = collection
      ? collection.orders.map(order => ({ ...order, status: 'entregado', payment_due_amount: order.total_price }))
      : await db.getOrdersAwaitingPayment(conversation.id, { acrossChannels: dispatcher }).catch(() => []);
    const toNum = v => parseFloat(String(v ?? '').replace(/[^0-9.]/g, ''));
    const paidAmt = analysis.amount ? toNum(analysis.amount) : NaN;
    let pendingOrder = null;
    if (collection) {
      const matches = candidates.filter(order => Math.abs(toNum(order.payment_due_amount ?? order.total_price) - paidAmt) <= 1);
      const matched = matches.length === 1 ? matches[0] : null;
      if (matched?.source === 'bot') pendingOrder = matched;
    } else if (!isNaN(paidAmt)) {
      const matches = candidates.filter(o => Math.abs(toNum(o.payment_due_amount ?? o.total_price) - paidAmt) <= 1);
      const isLocalCurrency = !analysis.currency || analysis.currency.toUpperCase() === 'CLP';
      pendingOrder = dispatcher && (matches.length !== 1 || !isLocalCurrency) ? null : matches[0] || null;
    }
    if (!pendingOrder && !collection && !dispatcher) pendingOrder = candidates[0] || null;
    const wasDelivered = isDeliveredOrder(pendingOrder);

    let amountMatches  = null;
    let proofStatus    = 'pending';

    if (!isNaN(paidAmt) && (pendingOrder?.payment_due_amount || pendingOrder?.total_price)) {
      const orderAmt = toNum(pendingOrder.payment_due_amount ?? pendingOrder.total_price);
      if (!isNaN(orderAmt)) {
        amountMatches = Math.abs(orderAmt - paidAmt) <= 1; // tolerancia $1
        proofStatus   = amountMatches ? 'pre_verified' : 'pending';
        console.log(`[KapsoWebhook] 💰 Pedido #${pendingOrder.id} (${pendingOrder.status}) $${orderAmt} | Pagado: $${paidAmt} | Match: ${amountMatches}`);
      }
    }

    // ── 5. Guardar comprobante con datos extraídos ───────────────────
    const proof = await db.savePaymentProof({
      orgId:              org.id,
      conversationId:     conversation.id,
      orderId:            pendingOrder?.id || null,
      mediaId:            mediaRef,
      customerPhone:      parsed.from,
      customerName:       conversation.contact_name || parsed.contactName,
      orderSummary:       pendingOrder ? `${pendingOrder.customer_name || ''} — $${pendingOrder.total_price || '?'}` : null,
      extractedAmount:    analysis.amount    || null,
      extractedDate:      analysis.date      || null,
      extractedBank:      analysis.bank      || null,
      extractedReference: analysis.reference || null,
      aiConfidence:       analysis.confidence || null,
      amountMatches,
      status:             proofStatus,
    });

    if (!proof) return; // La misma transferencia ya llegó como PDF.

    // Actualizar estado del pedido. Un pedido YA ENTREGADO no retrocede a
    // "pago recibido": se queda en entregado y el comprobante pre_verified lo
    // saca de "Por cobrar" (la conciliación con la cartola lo pasa a pagado).
    if (pendingOrder && !wasDelivered && !dispatcher) {
      await db.updateOrder(pendingOrder.id, { status: 'payment_received' }).catch(() => {});
    }

    // ── 6. Responder al cliente ──────────────────────────────────────
    const firstName = (conversation.contact_name || parsed.contactName || '').trim().split(/\s+/)[0] || '';
    const amountTxt = analysis.amount ? `$${Number(analysis.amount).toLocaleString('es-CL')}` : '';
    const canReply = !managedByHuman && (!channelId || (await db.getConversationById(conversation.id))?.agent_mode !== 'human');
    const collectionReply = collection && canReply
      ? await require('../services/collection-bot').reply(org.id, 'El cliente acaba de enviar un comprobante por este WhatsApp.', collection, { receivedProof: true })
        .catch(error => { console.warn('[Cobranza] No se pudo generar el acuse:', error.message); return null; })
      : null;
    const reply = collection ? collectionReply?.response : buildPaymentProofReply({
      order: pendingOrder,
      amountMatches,
      amountText: amountTxt,
      firstName,
    });

    const sentMsg = canReply && reply ? await service.sendTextMessage(parsed.from, reply, whatsappConfig).catch(() => null) : null;
    if (sentMsg) {
      await db.saveMessage({
        conversationId: conversation.id, whatsappMessageId: require('../services/whatsapp-provider').messageId(sentMsg) || null,
        direction: 'outbound', content: reply, sentBy: 'ai', agentType: collectionReply?.agentType || 'system',
      });
      await db.updateConversationLastMessage(conversation.id, reply);
    }

    // ── 7. Notificar al admin (con cola si la ventana está cerrada) ───
    {
      const clientName  = conversation.contact_name || parsed.from;
      const orderLine   = pendingOrder
        ? `\n📦 *Pedido:* #DR-${pendingOrder.id} ${pendingOrder.customer_name || ''} — $${Number(pendingOrder.total_price || 0).toLocaleString('es-CL')}${wasDelivered ? ' (ya entregado — cobranza)' : ''}`
        : '\n📦 *Pedido:* no encontré uno pendiente para este cliente';
      const amountLine  = analysis.amount  ? `\n💵 *Monto pagado:* $${analysis.amount?.toLocaleString('es-CL')} ${analysis.currency || ''}` : '';
      const bankLine    = analysis.bank    ? `\n🏦 *Banco:* ${analysis.bank}` : '';
      const matchLine   = amountMatches === true  ? '\n✅ *Monto coincide — pre-verificado*'
                        : amountMatches === false ? '\n⚠️ *Monto NO coincide — revisar manualmente*'
                        : '';
      const requestedAction = amountMatches === true
        ? '👉 *Qué necesitas hacer:* confirmar el comprobante en CRM → Pagos.'
        : amountMatches === false
          ? '👉 *Qué necesitas hacer:* revisar la diferencia en CRM → Pagos y decidir si corresponde contactar al cliente.'
          : '👉 *Qué necesitas hacer:* revisar el comprobante en CRM → Pagos antes de confirmarlo.';
      const adminMsg = `📸 *Comprobante de pago recibido*\n\n👤 *Cliente:* ${clientName} (${parsed.from})${orderLine}${amountLine}${bankLine}${matchLine}\n\n${requestedAction}`;
      notifyAdmin(org.id, { body: adminMsg, kind: 'payment', conversationId: conversation.id })
        .catch(() => {});
    }

    // ── 7b. Notificar a agentes con payments habilitado ──────────────
    const clientName  = conversation.contact_name || parsed.from;
    const amountStr   = analysis.amount ? `$${Number(analysis.amount).toLocaleString('es-CL')} ${analysis.currency || ''}` : null;
    notifyAgentsPayment(org.id, clientName, parsed.from, amountStr).catch(() => {});

    // ── 8. Emitir al CRM en tiempo real ─────────────────────────────
    const updatedConv = await db.getConversationById(conversation.id);
    eventIo?.to(`org_${org.id}`).emit(`new_message_${org.id}`, {
      message: { conversationId: conversation.id, direction: 'inbound', content: '📸 [Comprobante de pago]', type: 'image', media_id: mediaRef },
      conversation: updatedConv,
    });
    eventIo?.to(`org_${org.id}`).emit(`payment_proof_${org.id}`, { proof, conversationId: conversation.id });

  } catch (err) {
    console.error('[KapsoWebhook] Error procesando imagen:', err.message, err.stack?.split('\n')[1]);
    throw err;
  }
}

/**
 * Descarga un audio de WhatsApp y lo entrega al proveedor de transcripción.
 * El texto resultante continúa por el mismo proveedor conversacional activo.
 */
async function transcribeAudio(parsed, whatsappConfig, service = kapsoService) {
  let data, contentType;
  if (parsed.mediaUrl) {
    ({ data, contentType } = await service.downloadMedia(parsed.mediaUrl, whatsappConfig));
  } else {
    const info = await service.getMediaUrl(parsed.mediaId, whatsappConfig);
    ({ data, contentType } = await service.downloadMedia(info.url, whatsappConfig));
  }
  if (!data) return null;
  return audioTranscription.transcribeBuffer(data, contentType);
}

module.exports = router;
module.exports.setSocketIO = setSocketIO;

module.exports.handlePaymentProof = handlePaymentProof;
module.exports.transcribeAudio = transcribeAudio;

module.exports.handleOfficialWebhook = handleOfficialWebhook;
