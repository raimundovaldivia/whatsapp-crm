'use strict';

const db = require('../db/database');
const provider = require('./whatsapp-provider');
const { latestDirectMessage } = require('./evolution-whatsapp');
const { isCustomerMessagingHour, shouldSkipAutomatedFollowUp } = require('./outbound-policy');
const { isMarketingOptOut, isPurchaseDecline } = require('./inbound-message-policy');
const { resolveCoveredPlace } = require('./delivery-coverage');
const { deliveryCutoff, deliverySchedule, sameDayPolicy, weekdaysOnlySchedule } = require('./sales-closing');
const { AGENT_TYPE, PREFIX, PROMO_QUANTITY_QUESTION, quoteOnly } = require('./ad-follow-up-reply');

const SETTING = 'ad_promo_third_follow_up_since';
const LOCK_ID = 92708431;
const START_MINUTES = 8 * 60;
const BATCH_SIZE = 10;
const MESSAGE_INTERVAL_MS = 60_000;
const BATCH_INTERVAL_MS = 300_000;

function parseObject(value) {
  if (!value || typeof value !== 'string') return value || {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

function buildMessage(delivery, draft, previousIncoming, now) {
  const sector = resolveCoveredPlace(draft.city, delivery.zone)
    || previousIncoming.map(text => resolveCoveredPlace(text, delivery.zone)).find(Boolean);
  const cutoffTime = deliveryCutoff(delivery, now);
  const sameDay = delivery.enabled !== false && Boolean(deliverySchedule(delivery) && cutoffTime)
    && sameDayPolicy({ now, cutoffTime, weekdaysOnly: weekdaysOnlySchedule(delivery) }).offerOpen;
  const place = sector === 'la serena' ? ' en La Serena' : sector === 'coquimbo' ? ' en Coquimbo' : '';
  if (sameDay) {
    return '¡Hola! 🥚 Puedo revisar si queda cupo para despacho hoy'
      + (place ? place + '. ' : ' según tu sector. ') + PROMO_QUANTITY_QUESTION;
  }
  return '¡Hola! 🥚 Puedo revisar el próximo reparto disponible'
    + (place ? place + '. ' : ' para tu sector. ') + PROMO_QUANTITY_QUESTION;
}

async function enqueue(pool) {
  await pool.query(
    `INSERT INTO ad_promo_third_follow_ups (organization_id, phone, second_message_id, due_at)
     SELECT DISTINCT ON (c.organization_id, right(c.phone_number, 9))
            c.organization_id, right(c.phone_number, 9), m.id,
            (((m.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date + 1)
              + time '08:00') AT TIME ZONE 'America/Santiago'
       FROM settings cfg
       JOIN conversations c ON c.organization_id = cfg.organization_id
       JOIN messages m ON m.conversation_id = c.id
      WHERE cfg.key = $1 AND NULLIF(cfg.value, '') IS NOT NULL
        AND c.source_channel = 'whatsapp' AND c.phone_number ~ '^(56)?9[0-9]{8}$'
        AND m.created_at >= (NULLIF(cfg.value, '')::timestamptz AT TIME ZONE 'UTC')
        AND m.direction = 'outbound' AND m.sent_by = 'ai' AND m.agent_type = 'ad_quote_follow_up'
        AND m.type = 'text' AND m.status IN ('sent', 'delivered', 'read')
        AND m.content ILIKE '%las dos bandejas de primera por $%'
        AND EXISTS (
          SELECT 1 FROM messages incoming WHERE incoming.conversation_id = c.id AND incoming.direction = 'inbound'
            AND incoming.created_at BETWEEN (NULLIF(cfg.value, '')::timestamptz AT TIME ZONE 'UTC') AND m.created_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM ad_promo_third_follow_ups f
           WHERE f.organization_id = c.organization_id AND f.phone = right(c.phone_number, 9)
             AND (f.status <> 'skipped' OR f.second_message_id >= m.id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM messages recent WHERE recent.conversation_id = c.id AND recent.id > m.id
        )
      ORDER BY c.organization_id, right(c.phone_number, 9), m.id DESC
     ON CONFLICT (organization_id, phone) DO UPDATE
       SET second_message_id = EXCLUDED.second_message_id, due_at = EXCLUDED.due_at, status = 'pending'
       WHERE ad_promo_third_follow_ups.status = 'skipped'
         AND ad_promo_third_follow_ups.second_message_id < EXCLUDED.second_message_id`,
    [SETTING]
  );
}

async function nextDue(pool, now, secondId = null) {
  const { rows } = await pool.query(
    `SELECT f.organization_id, f.phone, f.second_message_id, c.id, c.phone_number,
            c.whatsapp_channel_id, c.order_draft, m.created_at AT TIME ZONE 'UTC' AS second_at,
            (c.agent_mode = 'ai' AND c.pipeline_state IN ('interested', 'exploring', 'collecting_order')
              AND COALESCE(c.agent_mode_changed_at <= m.created_at, TRUE)
              AND NOT COALESCE(c.hot_lead_excluded, FALSE) AND NOT COALESCE(c.campaign_manual_hold, FALSE)
              AND c.phone_number IN (f.phone, '56' || f.phone)
              AND w.provider = 'evolution' AND w.assigned_user_id IS NULL
              AND m.status IN ('sent', 'delivered', 'read')
              AND NOT EXISTS (
                SELECT 1 FROM contacts ct WHERE ct.organization_id = f.organization_id AND ct.opt_out = TRUE
                  AND right(regexp_replace(ct.phone, '[^0-9]', '', 'g'), 9) = f.phone
              )
              AND NOT EXISTS (
                SELECT 1 FROM conversations related JOIN messages recent ON recent.conversation_id = related.id
                 WHERE related.organization_id = f.organization_id AND related.source_channel = 'whatsapp'
                   AND related.phone_number IN (f.phone, '56' || f.phone)
                   AND (recent.created_at, recent.id) > (m.created_at, m.id)
              )
              AND NOT EXISTS (
                SELECT 1 FROM orders o
                 WHERE o.organization_id = f.organization_id
                   AND (o.conversation_id = c.id OR
                     right(regexp_replace(o.customer_phone, '[^0-9]', '', 'g'), 9) = f.phone)
                   AND COALESCE(o.status, '') NOT IN ('cancelled', 'cancelado', 'refunded')
                   AND (o.created_at >= m.created_at - interval '2 hours'
                     OR (o.status IN ('draft', 'nuevo', 'sent', 'payment_received', 'por_despachar',
                                      'asignado_ruta', 'en_camino', 'no_entregado')
                       AND (COALESCE(o.updated_at, o.created_at) > $1::timestamptz AT TIME ZONE 'UTC' - interval '7 days'
                         OR o.delivery_date >= ($1::timestamptz AT TIME ZONE 'America/Santiago')::date)))
              )
              AND NOT EXISTS (
                SELECT 1 FROM shopify_orders o WHERE o.organization_id = f.organization_id
                  AND right(regexp_replace(o.customer_phone, '[^0-9]', '', 'g'), 9) = f.phone
                  AND COALESCE(upper(o.financial_status), '') NOT IN ('VOIDED', 'REFUNDED')
                  AND COALESCE(o.raw_json->>'cancelled_at', '') = ''
                  AND COALESCE(o.shopify_created_at, o.synced_at) >= m.created_at - interval '2 hours'
              )
              AND NOT EXISTS (
                SELECT 1 FROM payment_proofs p JOIN conversations related ON related.id = p.conversation_id
                 WHERE p.organization_id = f.organization_id
                   AND related.phone_number IN (f.phone, '56' || f.phone)
                   AND p.created_at >= m.created_at - interval '2 hours'
              )
            ) AS eligible
       FROM ad_promo_third_follow_ups f
       JOIN messages m ON m.id = f.second_message_id
       JOIN conversations c ON c.id = m.conversation_id
       JOIN whatsapp_channels w ON w.id = c.whatsapp_channel_id AND w.organization_id = c.organization_id
       JOIN settings cfg ON cfg.organization_id = f.organization_id AND cfg.key = $2
      WHERE f.status = 'pending' AND f.due_at <= $1
        AND m.created_at >= (NULLIF(cfg.value, '')::timestamptz AT TIME ZONE 'UTC')
        AND ($3::integer IS NULL OR f.second_message_id = $3)
      ORDER BY f.due_at, f.second_message_id
      LIMIT 1`,
    [now, SETTING, secondId]
  );
  return rows[0];
}

async function canAttempt(pool, now) {
  const { rows: [pace] } = await pool.query(
    `SELECT count(*)::int AS attempts, max(attempted_at) AS last_attempt
       FROM ad_promo_third_follow_ups
      WHERE attempted_at >= date_trunc('day', $1::timestamptz, 'America/Santiago')`,
    [now]
  );
  if (!pace.last_attempt) return true;
  const wait = pace.attempts % BATCH_SIZE === 0 ? BATCH_INTERVAL_MS : MESSAGE_INTERVAL_MS;
  return now.getTime() - new Date(pace.last_attempt).getTime() >= wait;
}

async function setStatus(pool, candidate, status) {
  const result = await pool.query(
    `UPDATE ad_promo_third_follow_ups
        SET status = $3, attempted_at = CASE WHEN $3 = 'attempted' THEN now() END
      WHERE organization_id = $1 AND phone = $2 AND status = 'pending'`,
    [candidate.organization_id, candidate.phone, status]
  );
  return result.rowCount === 1;
}

async function processCandidate(pool, candidate, io) {
  const org = candidate.organization_id;
  const commercial = require('./commercial');
  const [history, config, delivery, ai, sales, permitted, deliveryEnabled] = await Promise.all([
    db.getLastMessages(candidate.id, 10), provider.configForConversation(org, candidate),
    db.getSetting(org, 'delivery_info'), db.getSetting(org, 'ai_enabled_global'),
    db.getSetting(org, 'bot_sales_enabled'), commercial.permitted(org, 'marketing'), commercial.permitted(org, 'delivery'),
  ]);
  const incoming = history.filter(message => message.direction === 'inbound').reverse().map(message => message.content);
  const last = incoming[0];
  if (!permitted || ai === 'false' || sales === 'false' || config?.provider !== 'evolution'
      || shouldSkipAutomatedFollowUp(history) || isMarketingOptOut(last) || isPurchaseDecline(last) || quoteOnly(last)) {
    await setStatus(pool, candidate, 'skipped');
    return;
  }
  const remote = await latestDirectMessage(candidate.phone_number, config);
  const now = new Date();
  const current = await nextDue(pool, now, candidate.second_message_id);
  if (!current) return;
  if (!current.eligible || (remote && remote.at > new Date(current.second_at).getTime())) {
    await setStatus(pool, candidate, 'skipped');
    return;
  }
  if (!isCustomerMessagingHour(now, START_MINUTES)) return;

  // Reserve before calling Evolution. An ambiguous result needs reconciliation, not an automatic resend.
  if (!await setStatus(pool, candidate, 'attempted')) return;
  const message = buildMessage({ ...parseObject(delivery), enabled: deliveryEnabled }, parseObject(current.order_draft), incoming, now);
  const result = await provider.sendTextMessage(current.phone_number, message, config);
  const messageId = provider.messageId(result);
  if (!messageId) throw new Error('Evolution no devolvió identificador de mensaje');
  await pool.query(
    `UPDATE ad_promo_third_follow_ups SET status = 'sent', sent_at = now(), provider_message_id = $3
      WHERE organization_id = $1 AND phone = $2 AND status = 'attempted'`,
    [org, candidate.phone, messageId]
  );
  const saved = await db.saveMessage({
    conversationId: candidate.id, whatsappMessageId: messageId, direction: 'outbound', content: message,
    sentBy: 'ai', agentType: AGENT_TYPE, promptVersion: PREFIX + 'promo_quantity',
  });
  await db.updateConversationLastMessage(candidate.id, message, false);
  if (io && saved) {
    const conversation = await db.getConversationById(candidate.id, org);
    io.to('org_' + org).emit('new_message_' + org, { message: saved, conversation });
  }
}

async function run(io) {
  const now = new Date();
  if (!isCustomerMessagingHour(now, START_MINUTES)) return;
  const client = await db.getPool().connect();
  let locked = false;
  let releaseError;
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_ID]);
    locked = rows[0].locked;
    if (!locked) return;
    await enqueue(client);
    if (!await canAttempt(client, now)) return;
    for (let checked = 0; checked < 25; checked++) {
      const candidate = await nextDue(client, now);
      if (!candidate) return;
      if (candidate.eligible) {
        try {
          await processCandidate(client, candidate, io);
        } catch (error) {
          // Defer errors before the send claim, so one unavailable channel does not stall the queue.
          await client.query(
            "UPDATE ad_promo_third_follow_ups SET due_at = now() + interval '5 minutes' WHERE organization_id = $1 AND phone = $2 AND status = 'pending'",
            [candidate.organization_id, candidate.phone]
          );
          console.error('[AdPromoThirdFollowUp] Conversación ' + candidate.id + ':', error.message);
        }
        return;
      }
      await setStatus(client, candidate, 'skipped');
    }
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    } catch (error) {
      releaseError = error;
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
}

module.exports = { run, enqueue, nextDue, canAttempt, buildMessage };
