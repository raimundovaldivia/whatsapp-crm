'use strict';

const db = require('../db/database');
const provider = require('./whatsapp-provider');
const { latestDirectMessage } = require('./evolution-whatsapp');
const {
  CUSTOMER_TIME_ZONE, CUSTOMER_WINDOW_START_HOUR, CUSTOMER_WINDOW_END_HOUR,
  isCustomerMessagingHour, shouldSkipAutomatedFollowUp,
} = require('./outbound-policy');
const { isMarketingOptOut, isPurchaseDecline } = require('./inbound-message-policy');
const { REVIEW_REMINDER } = require('./order-checkout');
const { resolveCoveredPlace } = require('./delivery-coverage');
const { sameDayPolicy, chileParts, deliveryCutoff, weekdaysOnlySchedule } = require('./sales-closing');

const { XL_OPENING_AD_IDS, XL_OPENING_PROMPT, mFollowUpReply } = require('./diez-rios-box-ad');
const { adDeliveryReply } = require('./delivery-timing');
const { loadBotCatalog } = require('./bot-catalog');
const DELAY_MINUTES = 25;
const XL_DELAY_SECONDS = 60;
const XL_DELIVERY_DELAY_SECONDS = 3;
const XL_DELIVERY_EXPIRY_MINUTES = 1;
const XL_EXPIRY_MINUTES = 4;
const EXPIRY_MINUTES = 30;
const { AGENT_TYPE, PREFIX, expectedAnswer, quoteOnly } = require('./ad-follow-up-reply');
const plain = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const amount = /\$\s*\d+(?:[.,]\d+)*/;
const eggs = /\b(?:huevos?|huevitos?|bandejas?|cajas?)\b/i;

function decode(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
}

function latestPrompt(text) {
  const normalized = plain(text);
  if (/revisa el resumen antes de crear tu pedido/.test(normalized) && amount.test(text)) return 'summary';
  if (/mixtas|solo cafe|solo blancas/.test(normalized) && /te sirve esa presentacion|prefieres|quieres/.test(normalized)
      && !amount.test(text)) return 'color';
  if (amount.test(text) && eggs.test(normalized)) return 'quote';
  return null;
}

function quoteOffer(text) {
  const lines = String(text).split('\n').filter(line => amount.test(line) && eggs.test(plain(line)));
  if (lines.length !== 1) return null;
  const line = lines[0];
  const pair = line.match(/\b2 bandejas de 30 huevos de primera[^\n]*?(\$\s*\d+(?:[.,]\d+)*)/i);
  if (pair) return 'las dos bandejas de primera por ' + pair[1];
  const box = line.match(/\b(Caja de \d+ huevos (?:XL|Jumbo)):\s*(\$\s*\d+(?:[.,]\d+)*)/i);
  return box ? 'la ' + box[1].replace(/^Caja/, 'caja') + ' por ' + box[2] : null;
}

function buildMessage(quote, history, draft, delivery, now) {
  const mode = latestPrompt(quote);
  const inbound = history.filter(message => message.direction === 'inbound');
  const lastInbound = inbound.at(-1)?.content || '';
  if (!mode || shouldSkipAutomatedFollowUp(history) || isMarketingOptOut(lastInbound) || isPurchaseDecline(lastInbound) ||
      quoteOnly(lastInbound)) return null;

  const today = chileParts(now).isoDate;
  const policy = sameDayPolicy({ now, cutoffTime: deliveryCutoff(delivery, now), weekdaysOnly: weekdaysOnlySchedule(delivery),
    startedAt: draft.sales_started_at, holdUntil: draft.same_day_hold_until });
  if (mode === 'summary') {
    if (draft.delivery_date && (draft.delivery_date < today || draft.delivery_date === today && !policy.orderOpen)) {
      return '¿Quieres que revisemos el próximo reparto disponible para tu pedido?';
    }
    return REVIEW_REMINDER;
  }
  if (mode === 'color') {
    const priorQuote = history.slice(0, -1).some(message => message.direction === 'outbound' &&
      latestPrompt(message.content) === 'quote');
    return priorQuote ? quote : null;
  }

  const offer = quoteOffer(quote);
  if (!offer) {
    const grades = [...new Set(plain(quote).match(/\b(?:m|l|xl|jumbo)\b/g) || [])];
    if (grades.length === 1 && grades[0] === 'xl' && /\bbandeja\b/.test(plain(quote)) && /\bcaja\b/.test(plain(quote))) {
      return '¿Te acomoda más la bandeja XL o la caja XL? Así te ayudo a elegir y vemos el despacho.';
    }
    if (grades.length === 1 && /\b(?:bandeja|bandejas)\b/.test(plain(quote))) {
      return '¿Cuántas bandejas quieres llevar? Así te confirmo el total y cuándo podemos despachar.';
    }
    return '¿Buscas bandejas para la casa o prefieres una caja? Así te ayudo a elegir y revisamos el próximo despacho.';
  }

  const places = resolveCoveredPlace(draft.city || lastInbound, delivery.zone);
  const hasSector = Boolean(draft.city || places);
  if (!hasSector) return '¿En qué sector estás? Así te confirmo el despacho para ' + offer + '.';
  if (policy.canContinueSameDay) return '¿Quieres que revise si todavía alcanzamos a llevarte ' + offer + ' hoy?';
  if (draft.delivery_date && draft.delivery_date > today) {
    return '¿Confirmamos si podemos llevarte ' + offer + ' en la fecha que pediste?';
  }
  return '¿Te reviso el próximo reparto para ' + offer + ' en tu sector?';
}

async function findCandidates(pool, now, quoteId = null, { xlOpening = false, xlDelivery = false } = {}) {
  if (!xlDelivery && !isCustomerMessagingHour(now)) return [];
  const xl = xlOpening || xlDelivery;
  const claimTable = xlDelivery ? 'ad_xl_delivery_follow_ups' : 'ad_quote_follow_ups';
  // The overnight interval is recomputed from the current local date, so a
  // worker restart cannot lose a deferred follow-up or revive older quotes.
  const { rows } = await pool.query(
    `WITH local_day AS (
       SELECT date_trunc('day', $1::timestamptz AT TIME ZONE $5::text) AS starts_at
     ), overnight AS (
       SELECT ((starts_at - INTERVAL '1 day' + make_interval(hours => $7::int)) AT TIME ZONE $5::text)
                AT TIME ZONE 'UTC' AS closed_at,
              ((starts_at + make_interval(hours => $6::int)) AT TIME ZONE $5::text)
                AT TIME ZONE 'UTC' AS opened_at
       FROM local_day
     )
     SELECT c.id, c.organization_id, c.phone_number, c.whatsapp_channel_id, c.order_draft,
            c.sales_started_at, c.same_day_hold_until,
            q.id AS quote_id, q.content AS quote, q.created_at AT TIME ZONE 'UTC' AS quote_at,
            ${xlOpening ? 'q.last_outbound_at' : "q.created_at AT TIME ZONE 'UTC'"} AS last_outbound_at
       FROM settings cfg
       CROSS JOIN overnight
       JOIN conversations c ON c.organization_id = cfg.organization_id
       ${xlDelivery ? `JOIN messages opening_source ON opening_source.conversation_id = c.id
         AND opening_source.prompt_version = $8 AND opening_source.direction = 'outbound'
         AND opening_source.created_at > ($1::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => $3::int)` : ''}
       JOIN whatsapp_channels w ON w.id = c.whatsapp_channel_id AND w.organization_id = c.organization_id
       JOIN LATERAL (
         ${xlOpening ? `SELECT opening.*, latest.created_at AT TIME ZONE 'UTC' AS last_outbound_at
           FROM (SELECT m.id, m.created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) latest
           LEFT JOIN ad_xl_delivery_follow_ups delivery ON delivery.sent_message_id = latest.id
           JOIN messages opening ON opening.id = COALESCE(delivery.quote_message_id, latest.id)`
           : `SELECT m.* FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1`}
       ) q ON TRUE
      WHERE cfg.key = 'ad_quote_follow_up_since'
        AND c.source_channel = 'whatsapp' AND w.provider = 'evolution' AND w.assigned_user_id IS NULL
        AND c.phone_number ~ '^(56)?9[0-9]{8}$'
        AND c.agent_mode = 'ai' AND c.pipeline_state IN ('interested', 'exploring', 'collecting_order')
        AND NOT COALESCE(c.hot_lead_excluded, FALSE) AND NOT COALESCE(c.campaign_manual_hold, FALSE)
        AND (c.agent_mode_changed_at IS NULL OR c.agent_mode_changed_at <= q.created_at)
        AND q.direction = 'outbound' AND q.sent_by = 'ai' AND q.agent_type IN ('sales', 'orders')
        AND q.type = 'text' AND q.status IN ('sent', 'delivered', 'read')
        AND q.created_at >= (cfg.value::timestamptz AT TIME ZONE 'UTC')
        AND q.created_at <= ($1::timestamptz AT TIME ZONE 'UTC') - ($2::int * INTERVAL '1 second')
        ${xl ? `AND q.prompt_version = $8
          AND c.pipeline_state = 'interested'
          AND c.last_message_at > ($1::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => $3::int)
          AND q.created_at > ($1::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => $3::int)`
          : `AND (
          (c.last_message_at BETWEEN ($1::timestamptz AT TIME ZONE 'UTC') - INTERVAL '31 minutes'
                                 AND ($1::timestamptz AT TIME ZONE 'UTC') - INTERVAL '24 minutes'
            AND q.created_at > ($1::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => $3::int))
          OR (q.created_at > overnight.closed_at - make_interval(mins => $3::int)
            AND q.created_at < overnight.opened_at - make_interval(secs => $2::double precision))
        )`}
        ${xlDelivery ? 'AND q.id = opening_source.id' : ''}
        AND ($4::int IS NULL OR q.id = $4)
        AND ($4::int IS NOT NULL OR NOT EXISTS (SELECT 1 FROM ${claimTable} f WHERE f.quote_message_id = q.id))
        AND EXISTS (
          SELECT 1 FROM whatsapp_attributions a
          WHERE a.organization_id = c.organization_id AND a.conversation_id = c.id AND a.provider = 'evolution'
            AND a.source_type IS DISTINCT FROM 'manual_recovery' AND a.message_id IS NOT NULL
            AND (a.ad_id IS NOT NULL OR a.ctwa_clid IS NOT NULL)
            AND a.last_seen_at >= cfg.value::timestamptz
            ${xl ? 'AND a.ad_id = ANY($9::text[])' : ''}
        )
        AND EXISTS (
          SELECT 1 FROM messages i WHERE i.conversation_id = c.id AND i.direction = 'inbound'
            AND i.created_at BETWEEN q.created_at - INTERVAL '2 hours' AND q.created_at
            AND i.created_at > ($1::timestamptz AT TIME ZONE 'UTC') - INTERVAL '24 hours'
        )
        AND NOT EXISTS (
          SELECT 1 FROM contacts ct WHERE ct.organization_id = c.organization_id AND ct.opt_out = TRUE
            AND right(regexp_replace(ct.phone, '[^0-9]', '', 'g'), 9) = right(c.phone_number, 9)
        )
        AND NOT EXISTS (
          SELECT 1 FROM conversations related
          JOIN messages recent ON recent.conversation_id = related.id
          WHERE related.organization_id = c.organization_id AND related.id <> c.id
            AND related.source_channel = 'whatsapp'
            AND related.phone_number IN (right(c.phone_number, 9), '56' || right(c.phone_number, 9))
            AND recent.created_at > q.created_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM messages h WHERE h.conversation_id = c.id AND h.direction = 'outbound' AND h.sent_by = 'human'
            AND h.created_at >= c.last_inbound_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM orders o WHERE o.organization_id = c.organization_id
            AND (o.conversation_id = c.id OR right(regexp_replace(o.customer_phone, '[^0-9]', '', 'g'), 9) = right(c.phone_number, 9))
            AND COALESCE(o.status, '') NOT IN ('cancelled', 'cancelado', 'refunded')
            AND o.created_at >= q.created_at - INTERVAL '2 hours'
        )
        AND NOT EXISTS (
          SELECT 1 FROM shopify_orders o WHERE o.organization_id = c.organization_id
            AND right(regexp_replace(o.customer_phone, '[^0-9]', '', 'g'), 9) = right(c.phone_number, 9)
            AND COALESCE(upper(o.financial_status), '') NOT IN ('VOIDED', 'REFUNDED')
            AND COALESCE(o.raw_json->>'cancelled_at', '') = ''
            AND COALESCE(o.shopify_created_at, o.synced_at) >= q.created_at - INTERVAL '2 hours'
        )
        AND NOT EXISTS (
          SELECT 1 FROM payment_proofs p WHERE p.organization_id = c.organization_id AND p.conversation_id = c.id
            AND p.created_at >= q.created_at - INTERVAL '2 hours'
        )
      ORDER BY q.created_at ASC
      LIMIT 50`,
    [now, xlDelivery ? XL_DELIVERY_DELAY_SECONDS : xlOpening ? XL_DELAY_SECONDS : DELAY_MINUTES * 60,
      xlDelivery ? XL_DELIVERY_EXPIRY_MINUTES : xlOpening ? XL_EXPIRY_MINUTES : EXPIRY_MINUTES, quoteId,
      CUSTOMER_TIME_ZONE, CUSTOMER_WINDOW_START_HOUR, CUSTOMER_WINDOW_END_HOUR,
      ...(xl ? [XL_OPENING_PROMPT, XL_OPENING_AD_IDS] : [])]
  );
  return rows;
}

async function claim(pool, quoteId, { xlDelivery = false } = {}) {
  const table = xlDelivery ? 'ad_xl_delivery_follow_ups' : 'ad_quote_follow_ups';
  const { rowCount } = await pool.query(
    `INSERT INTO ${table} (quote_message_id) VALUES ($1) ON CONFLICT DO NOTHING`,
    [quoteId]
  );
  return rowCount === 1;
}

async function run(io, options = {}) {
  const now = new Date();
  if (!options.xlDelivery && !isCustomerMessagingHour(now)) return;
  const pool = db.getPool();
  for (const candidate of await findCandidates(pool, now, null, options)) {
    const org = candidate.organization_id;
    try {
      if (!latestPrompt(candidate.quote)) continue;
      if (!await require('./commercial').permitted(org, 'marketing')) continue;
      const [history, config, delivery, ai, sales] = await Promise.all([
        db.getLastMessages(candidate.id, 10), provider.configForConversation(org, candidate),
        db.getSetting(org, 'delivery_info'), db.getSetting(org, 'ai_enabled_global'), db.getSetting(org, 'bot_sales_enabled'),
      ]);
      if (ai === 'false' || sales === 'false' || config?.provider !== 'evolution') continue;

      let message = buildMessage(candidate.quote, history, {
        ...decode(candidate.order_draft), sales_started_at: candidate.sales_started_at, same_day_hold_until: candidate.same_day_hold_until,
      }, decode(delivery), new Date());
      if (!message) continue;
      if (options.xlOpening || options.xlDelivery) {
        if (await db.getSetting(org, 'promotions_enabled') === 'false'
          || await db.hasOpenFulfillmentOrder(org, candidate.id)) continue;
        if (options.xlDelivery && !await require('./commercial').permitted(org, 'delivery')) continue;
        message = options.xlDelivery ? adDeliveryReply(decode(delivery), new Date())
          : mFollowUpReply(await loadBotCatalog(db, org));
        if (!message) continue;
      }
      const remote = await latestDirectMessage(candidate.phone_number, config);
      if (remote && remote.at > new Date(candidate.last_outbound_at).getTime()) continue;
      if (!(await findCandidates(pool, new Date(), candidate.quote_id, options)).length) continue;
      if ((!options.xlDelivery && !isCustomerMessagingHour()) || !await claim(pool, candidate.quote_id, options)) continue;
      if ((options.xlOpening || options.xlDelivery) && !(await findCandidates(pool, new Date(), candidate.quote_id, options)).length) continue;

      const result = await provider.sendTextMessage(candidate.phone_number, message, config);
      const messageId = provider.messageId(result);
      if (!messageId) throw new Error('Evolution no devolvió identificador de mensaje');
      if (!options.xlDelivery) {
        await pool.query('UPDATE ad_quote_follow_ups SET sent_at = NOW() WHERE quote_message_id = $1', [candidate.quote_id]);
      }
      const saved = await db.saveMessage({
        conversationId: candidate.id, whatsappMessageId: messageId, direction: 'outbound', content: message,
        sentBy: 'ai', agentType: options.xlDelivery ? 'ad_xl_delivery' : AGENT_TYPE,
        promptVersion: options.xlDelivery ? 'ad_xl_delivery:v1' : PREFIX + expectedAnswer(message),
      });
      if (options.xlDelivery && saved) {
        await pool.query('UPDATE ad_xl_delivery_follow_ups SET sent_message_id = $2 WHERE quote_message_id = $1',
          [candidate.quote_id, saved.id]);
      }
      await db.updateConversationLastMessage(candidate.id, message, false);
      if (io && saved) {
        const conversation = await db.getConversationById(candidate.id, org);
        io.to('org_' + org).emit('new_message_' + org, { message: saved, conversation });
      }
    } catch (error) {
      console.error('[AdQuoteFollowUp] Conversación ' + candidate.id + ':', error.message);
    }
  }
}

const thirdFollowUp = require('./ad-promo-third-follow-up');
let timer;
let work;
let thirdWork;
let xlTimer;
let xlWork;
let deliveryTimer;
let deliveryWork;
function start(io) {
  if (timer) return;
  const tick = () => {
    if (!work) work = run(io).catch(error => console.error('[AdQuoteFollowUp]', error.message)).finally(() => { work = null; });
    if (!thirdWork) {
      thirdWork = thirdFollowUp.run(io)
        .catch(error => console.error('[AdPromoThirdFollowUp]', error.message))
        .finally(() => { thirdWork = null; });
    }
  };
  timer = setInterval(tick, 20_000);
  timer.unref();
  xlTimer = setInterval(() => {
    if (!xlWork) xlWork = run(io, { xlOpening: true })
      .catch(error => console.error('[AdXlOpeningFollowUp]', error.message))
      .finally(() => { xlWork = null; });
  }, 5_000);
  xlTimer.unref();
  deliveryTimer = setInterval(() => {
    if (!deliveryWork) deliveryWork = run(io, { xlDelivery: true })
      .catch(error => console.error('[AdXlDeliveryFollowUp]', error.message))
      .finally(() => { deliveryWork = null; });
  }, 1_000);
  deliveryTimer.unref();
  console.log('[AdXlDeliveryFollowUp] Información de despacho a los 3 segundos');
  console.log('[AdQuoteFollowUp] Seguimiento por Evolution activo (25 minutos y 1 minuto para la oferta XL)');
}

async function stop() {
  clearInterval(timer);
  timer = null;
  clearInterval(xlTimer);
  xlTimer = null;
  clearInterval(deliveryTimer);
  deliveryTimer = null;
  await Promise.all([work, thirdWork, xlWork, deliveryWork]);
}

module.exports = { start, stop, buildMessage, findCandidates, claim };
