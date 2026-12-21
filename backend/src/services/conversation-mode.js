const { isLikelyAutomaticReply, isPurchaseDecline, normalizeInboundText } = require('./inbound-message-policy');

const HUMAN_IDLE_MINUTES = 120;
const COORDINATION_IDLE_MINUTES = 24 * 60;

function minutesSince(value, now = Date.now()) {
  if (!value) return Infinity;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? Math.max(0, (now - time) / 60000) : Infinity;
}

/**
 * Decide si un mensaje entrante inicia un hilo nuevo y Diva debe retomarlo.
 * Se recibe la conversación tal como estaba ANTES de guardar el nuevo mensaje,
 * para que ese mensaje no prolongue artificialmente el modo humano.
 */
async function shouldResumeDivaOnInbound(conversation, database, now = Date.now()) {
  const mode = conversation?.agent_mode || 'ai';
  if (mode === 'ai' || conversation?.campaign_manual_hold) return false;

  const ages = [
    minutesSince(conversation.agent_mode_changed_at, now),
    minutesSince(conversation.last_message_at, now),
  ];

  if (mode === 'human') {
    const lastHumanMinutes = await database.minutesSinceLastHumanReply(conversation.id);
    if (Number.isFinite(lastHumanMinutes)) ages.push(lastHumanMinutes);
  } else if (mode === 'coordinating') {
    ages.push(minutesSince(conversation.last_escalation_at, now));
  }

  const mostRecentActivityMinutes = Math.min(...ages);
  const threshold = mode === 'human' ? HUMAN_IDLE_MINUTES : COORDINATION_IDLE_MINUTES;
  return mostRecentActivityMinutes >= threshold;
}

async function resumeDivaOnInbound(conversation, database, now = Date.now()) {
  if (!await shouldResumeDivaOnInbound(conversation, database, now)) return false;
  if (await database.setAgentMode(conversation.id, 'ai') === false) return false;
  if (typeof database.clearLastEscalation === 'function') {
    await database.clearLastEscalation(conversation.id).catch(() => {});
  }
  return true;
}

function requestsCampaignOrder(message) {
  const text = normalizeInboundText(message);
  if (isLikelyAutomaticReply(text) || isPurchaseDecline(text)
    || /\b(?:no|cancel\w*|anul\w*|reclamo)\b/u.test(text)) return false;
  return /\b(?:hacer|realizar|dejar|armar)\s+(?:un\s+|otro\s+|un\s+nuevo\s+)?pedido\b/u.test(text)
    || /\b(?:quiero|quisiera|necesito|deseo|me gustaria|puedo|podria|voy a)\s+(?:pedir|comprar|encargar)\b/u.test(text)
    || /\b(?:quiero|quisiera|necesito|deme|mandeme|envieme|me da|me das|me deja|me dejas)\s+(?:\d+|una?|dos|tres|cuatro|cinco)\s+(?:bandejas?|cajas?|huevos?|huevitos?|docenas?|quesos?)\b/u.test(text);
}

async function releaseCampaignHoldForOrder(organizationId, conversation, parsed, database) {
  if (!conversation.campaign_manual_hold || conversation.agent_mode === 'coordinating'
    || (parsed.type && parsed.type !== 'text') || !requestsCampaignOrder(parsed.text)) return false;
  if (await database.getSetting(organizationId, 'bot_sales_enabled') === 'false') return false;
  const result = await database.getPool().query(
    `UPDATE conversations
        SET agent_mode = 'ai', campaign_manual_hold = FALSE,
            agent_mode_changed_at = CURRENT_TIMESTAMP, human_pending_notified_at = NULL,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND organization_id = $2 AND campaign_manual_hold
        AND agent_mode = $3 AND last_escalation_at IS NULL
        AND ($3 <> 'human' OR 'human' IS DISTINCT FROM (
          SELECT m.sent_by FROM messages m
          WHERE m.conversation_id = conversations.id AND m.direction = 'outbound'
            AND m.status IS DISTINCT FROM 'failed'
          ORDER BY m.created_at DESC, m.id DESC LIMIT 1
        ))`,
    [conversation.id, organizationId, conversation.agent_mode],
  );
  return result.rowCount > 0;
}

async function activateDivaForAutomatedMessage(conversationId, database) {
  await database.setAgentMode(conversationId, 'ai');
  if (typeof database.clearLastEscalation === 'function') {
    await database.clearLastEscalation(conversationId).catch(() => {});
  }
}

/**
 * Cuando una persona responde al cliente, conserva el hilo en modo humano.
 * El cliente suele contestar con una aclaración inmediatamente después y Diva
 * no debe interrumpir ni volver a escalar una conversación ya atendida.
 */
async function keepHumanAfterReply(conversationId, database) {
  await database.setAgentMode(conversationId, 'human');
  if (typeof database.clearLastEscalation === 'function') {
    await database.clearLastEscalation(conversationId).catch(() => {});
  }
}

// An operator can answer a question about a live combo without taking over the chat.
async function keepHumanAfterEvolutionText(conversationId, database) {
  const { rows: [conversation] } = await database.getPool().query(
    `SELECT c.agent_mode, EXISTS (
         SELECT 1 FROM campaign_offers o
         WHERE o.organization_id = c.organization_id AND o.conversation_id = c.id
           AND o.status = 'sent' AND o.expires_at > NOW() AND o.scope ? 'combo_groups'
           AND (
             o.id::text = NULLIF(c.order_draft, '')::jsonb #>> '{campaign_combo,id}'
             OR o.message_id = (
               SELECT m.id FROM messages m
               WHERE m.conversation_id = c.id AND m.direction = 'outbound'
                 AND m.sent_by = 'ai' AND m.status IS DISTINCT FROM 'failed'
               ORDER BY m.id DESC LIMIT 1
             )
           )
       ) AS active_combo
       FROM conversations c WHERE c.id = $1`,
    [conversationId],
  );
  if (!conversation || conversation.agent_mode === 'human') return false;
  if (conversation.agent_mode === 'ai' && conversation.active_combo) return false;
  await keepHumanAfterReply(conversationId, database);
  return true;
}

module.exports = {
  HUMAN_IDLE_MINUTES,
  COORDINATION_IDLE_MINUTES,
  minutesSince,
  shouldResumeDivaOnInbound,
  resumeDivaOnInbound,
  releaseCampaignHoldForOrder,
  activateDivaForAutomatedMessage,
  keepHumanAfterReply,
  keepHumanAfterEvolutionText,
};
