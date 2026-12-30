const db = require('../db/database');
const deliveryNotifications = require('./delivery-notifications');
const { isCustomerMessagingHour } = require('./outbound-policy');

const DISCOVERY_SQL = `
  WITH delivered AS (
    SELECT o.organization_id, 'bot'::text AS source, o.id::text AS order_id,
           ('#DR-' || o.id::text) AS order_label, o.conversation_id,
           o.customer_phone, o.customer_name, o.delivered_at
      FROM orders o
     WHERE o.delivered_at IS NOT NULL
    UNION ALL
    SELECT so.organization_id, 'shopify'::text, so.shopify_order_id,
           COALESCE(so.shopify_name, '#' || so.shopify_order_id), NULL::integer,
           so.customer_phone, so.customer_name, so.delivered_at
      FROM shopify_orders so
     WHERE so.delivered_at IS NOT NULL
  ), ranked AS (
    SELECT d.*,
           RIGHT(regexp_replace(COALESCE(d.customer_phone, ''), '[^0-9]', '', 'g'), 9) AS phone_key,
           ROW_NUMBER() OVER (
             PARTITION BY d.organization_id,
                          RIGHT(regexp_replace(COALESCE(d.customer_phone, ''), '[^0-9]', '', 'g'), 9)
             ORDER BY d.delivered_at, d.source, d.order_id
           ) AS purchase_number
      FROM delivered d
     WHERE length(regexp_replace(COALESCE(d.customer_phone, ''), '[^0-9]', '', 'g')) >= 9
  ), candidates AS (
    SELECT r.*, COALESCE(r.conversation_id, matched_conversation.id) AS resolved_conversation_id
      FROM ranked r
      LEFT JOIN LATERAL (
        SELECT c.id
          FROM conversations c
         WHERE c.organization_id = r.organization_id
           AND RIGHT(regexp_replace(COALESCE(c.phone_number, ''), '[^0-9]', '', 'g'), 9) = r.phone_key
         ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC
         LIMIT 1
      ) matched_conversation ON TRUE
     WHERE r.purchase_number = 1
       AND r.delivered_at <= NOW() - INTERVAL '24 hours'
       AND r.delivered_at > NOW() - INTERVAL '72 hours'
  )
  INSERT INTO customer_feedback_requests
    (organization_id, conversation_id, source, order_id, order_label,
     customer_phone, customer_name, status, scheduled_for)
  SELECT organization_id, resolved_conversation_id, source, order_id, order_label,
         phone_key, customer_name, 'pending', delivered_at + INTERVAL '24 hours'
    FROM candidates
   WHERE resolved_conversation_id IS NOT NULL
  ON CONFLICT (organization_id, customer_phone) DO NOTHING`;

function normalizeText(value = '') {
  return String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

const PRICE_ACK = '¡Muchas gracias por contarnos! Tendremos presente tu comentario sobre el precio. 🙏';
const POSITIVE_ACK = '¡Muchas gracias por contarnos! Nos alegra saber que tu primera experiencia fue buena 😊';
const NEGATIVE_ACK = 'Gracias por contarnos. Lamento que tu primera experiencia no haya sido la esperada. Le paso tu comentario al equipo para que lo revise contigo por aquí.';
const SCORE_WORDS = { uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
const SCORE_TOKEN = '([1-5]|uno|dos|tres|cuatro|cinco)';
const SCORE_SUFFIX = '(?:\\s*\\/\\s*5\\b|\\s+de\\s+5\\b|\\s*estrellas?\\b)?';
const SCORE_BOUNDARY = '(?![.,]\\d|\\s+(?:\\d|(?:mil|lucas|pesos)\\b))(?=$|\\s|[.,!?;:]|\\p{Extended_Pictographic})';
const EXPLICIT_SCORE = new RegExp('\\b(?:nota(?:\\s+es)?|calificacion|(?:les?|te)\\s+(?:doy|pongo)|(?:doy|pongo))\\s*:?\\s*(?:un\\s+)?'
  + SCORE_TOKEN + SCORE_SUFFIX + SCORE_BOUNDARY, 'u');
const START_SCORE = new RegExp('^(?:un\\s+)?([1-5])' + SCORE_SUFFIX + SCORE_BOUNDARY, 'u');
const END_SCORE = /(?:^|[\s.!?,])([1-5])(?:\s*(?:\/\s*5|de\s+5|estrellas?))?[\s.!]*(?:\p{Extended_Pictographic}[\s.!]*)*$/u;
const PRODUCT_QUANTITY = /^(?:\d+|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:de\s+(?:las?\s+|los?\s+)?)?(?:unidades?|bandejas?|cajas?|huevos?|quesos?|aceitunas?|packs?|xl|jumbo|para\s+(?:hoy|manana))\b/u;
const PURCHASE_REQUEST = /\b(?:quiero|quisiera|necesito|voy a (?:pedir|encargar|llevar)|me gustaria (?:pedir|comprar|encargar|llevar)|mandame|enviame|dame|pedido nuevo|(?:me )?(?:pueden|podrian|puedes|podrias) (?:mandar|enviar|cotizar|agregar|sumar|reservar)|les encargo)\b/u;
const CATALOG_QUESTION = /\b(?:cuanto (?:cuesta[n]?|vale[n]?|sale[n]?|queda[n]?)|que precio|cual es el precio|(?:en|a) cuanto|tienen|venden|hay stock|me (?:da|dan|dice[sn]?|mandas?|mandan|envias?|envian|puede[n]? dar) (?:el |los )?precios?|lista de precios)\b/u;
const PAYMENT_MESSAGE = /\b(?:pague|transferi|comprobante|saldo|deuda|cobro|cuanto debo|datos (?:para|de) transferir)\b/u;

function hasBusinessIntent(text) {
  return PURCHASE_REQUEST.test(text) || CATALOG_QUESTION.test(text) || PAYMENT_MESSAGE.test(text)
    || PRODUCT_QUANTITY.test(text.replace(/^[¿¡\s]+/u, ''))
    || /^(?:¿\s*)?(?:precio|valor) de\b/u.test(text) && !isPriceFeedback(text);
}

function isPriceFeedback(text) {
  return /\b(?:precios?|car[oa]s?|costos?)\b/u.test(text)
    && /\b(?:[bv]aj\w*|car[oa]s?|costos[oa]s?|alt[oa]s?|elevad[oa]s?|excesiv[oa]s?|economicos?|barat[oa]s?|mejor\w*|mas (?:bajo|accesible)|un poco menos)\b/u.test(text);
}

function parseFeedbackReply(message) {
  const raw = String(message || '').trim();
  if (!raw || raw.length > 500) return null;
  const text = normalizeText(raw);
  const rating = text.replace(/^(?:[¡¿]?\s*(?:hola|buen[oa]s?\s+(?:dias?|tardes?|noches?))[\s,.!¡?¿]+)+/u, '');
  if (hasBusinessIntent(rating)) return null;

  const price = isPriceFeedback(text);
  const negative = /\b(mala?|pesim[oa]|regular|decepcionad[oa]|no\s+me\s+gust\w*|no\s+quede\s+conforme|llego\s+mal|venia\s+mal|lleg(?:o|aron)\s+tarde|se\s+demoraron|quebrad[oa]s?)\b/u.test(text)
    || (!price && /\bpodria\s+mejorar\b/u.test(text));
  const positive = /\b(excelente|muy\s+bien|todo\s+bien|buena\s+experiencia|me\s+(?:encant\w*|gust\w*)|estan\s+ric[oa]s?|feliz|conforme|impecable|(?:muy\s+)?amable[s]?|lleg(?:o|aron)\s+(?:a tiempo|puntual(?:es)?))\b/u.test(text);
  const hasComment = Boolean(positive || negative || price);
  const stars = rating.replace(/[\s\uFE0F]/gu, '');
  const scoreMatch = rating.match(EXPLICIT_SCORE) || rating.match(START_SCORE)
    || (hasComment && !/\b(?:precio|valor|cuesta|vale|recibi|llegaron|compre)\s+[1-5][.!]*$/u.test(text) && text.match(END_SCORE));
  const score = scoreMatch ? (SCORE_WORDS[scoreMatch[1]] || Number(scoreMatch[1]))
    : /^⭐{1,5}$/u.test(stars) ? Array.from(stars).length : null;
  if (!score && !hasComment) return null;
  const sentiment = score ? (score >= 4 ? 'positive' : 'negative') : negative ? 'negative' : positive ? 'positive' : null;
  return { score, sentiment, text: raw, hasComment, price };
}

function feedbackBoundaries(message) {
  return Array.from(message.matchAll(/[\n;]+|[.,!?](?=\s|¿)|\s+(?:y|pero|además|también)\s+|\s+(?=¿)/giu), match => [
    message.slice(0, match.index + (/^[!?]$/.test(match[0]) ? 1 : 0)).trim().replace(/[,;]+$/u, '').trimEnd(),
    message.slice(match.index + match[0].length).replace(/^\s*(?:(?:y|pero)\s+)*/iu, '').trim(),
  ]);
}

function trailingFeedback(parts) {
  for (const [rest, feedback] of parts) {
    const parsed = parseFeedbackReply(feedback);
    if (parsed && hasBusinessIntent(normalizeText(rest))) return { parsed, remainingMessage: rest };
  }
  return null;
}

function splitFeedbackTurn(message) {
  const raw = String(message || '').trim();
  const whole = parseFeedbackReply(raw);
  if (whole) return { parsed: whole, remainingMessage: null };
  if (!raw || !hasBusinessIntent(normalizeText(raw))) return null;

  // The inbound queue can join separate WhatsApp messages with newlines.
  const parts = feedbackBoundaries(raw);
  for (const [feedback, rest] of parts.slice().reverse()) {
    const parsed = parseFeedbackReply(feedback);
    if (!parsed || !hasBusinessIntent(normalizeText(rest))) continue;
    const trailing = trailingFeedback(feedbackBoundaries(rest));
    if (trailing) {
      const combined = parseFeedbackReply(parsed.text + '\n' + trailing.parsed.text);
      if (combined) return { parsed: combined, remainingMessage: trailing.remainingMessage };
    }
    return { parsed, remainingMessage: rest };
  }
  return trailingFeedback(parts);
}

async function discoverFirstPurchaseFeedback(pool = db.getPool()) {
  const result = await pool.query(DISCOVERY_SQL);
  return result.rowCount || 0;
}

async function claimDueRequests(pool = db.getPool(), limit = 20) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const { rows } = await pool.query(`
    WITH due AS (
      SELECT id
        FROM customer_feedback_requests
       WHERE (status = 'pending' OR (status = 'sending' AND updated_at < NOW() - INTERVAL '15 minutes'))
         AND scheduled_for <= NOW() AND attempt_count < 5
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=customer_feedback_requests.conversation_id
           AND m.outbound_queue->'orderNotice'->'ref'->>'feedbackId'=customer_feedback_requests.id::text
           AND m.outbound_queue->>'state' IN ('queued','processing','uncertain'))
       ORDER BY scheduled_for, id
       FOR UPDATE SKIP LOCKED
       LIMIT $1
    )
    UPDATE customer_feedback_requests f
       SET status = 'sending', attempt_count = attempt_count + 1, updated_at = NOW()
      FROM due
     WHERE f.id = due.id
     RETURNING f.*`, [safeLimit]);
  return rows;
}

async function requestEligibility(pool, request) {
  const { rows: [state] } = await pool.query(`
    SELECT c.agent_mode, c.pipeline_state, c.delivery_state,
           COALESCE(contact.opt_out, FALSE) AS opted_out,
           EXISTS (
             SELECT 1 FROM order_returns r
              WHERE r.organization_id = c.organization_id
                AND r.status IN ('requested','scheduled','in_progress','review')
                AND RIGHT(regexp_replace(COALESCE(r.customer->>'phone', ''), '[^0-9]', '', 'g'), 9)
                    = RIGHT(regexp_replace($3, '[^0-9]', '', 'g'), 9)
           ) AS unresolved_return
      FROM conversations c
      LEFT JOIN LATERAL (
        SELECT ct.opt_out
          FROM contacts ct
         WHERE ct.organization_id = c.organization_id
           AND RIGHT(regexp_replace(COALESCE(ct.phone, ''), '[^0-9]', '', 'g'), 9)
               = RIGHT(regexp_replace($3, '[^0-9]', '', 'g'), 9)
         ORDER BY ct.updated_at DESC NULLS LAST, ct.id DESC
         LIMIT 1
      ) contact ON TRUE
     WHERE c.id = $1 AND c.organization_id = $2
     LIMIT 1`, [request.conversation_id, request.organization_id, request.customer_phone]);
  if (!state) return { eligible: false, reason: 'CONVERSATION_NOT_FOUND' };
  if (state.opted_out || state.pipeline_state === 'opted_out') return { eligible: false, reason: 'OPTED_OUT' };
  if (state.agent_mode !== 'ai' || state.delivery_state === 'resolution_needed' || state.unresolved_return) {
    return { eligible: false, reason: 'ACTIVE_POST_SALE' };
  }
  return { eligible: true };
}

async function setRequestStatus(pool, id, organizationId, status, error = null, conversationId = null) {
  await pool.query(
    `UPDATE customer_feedback_requests
        SET status = $1, last_error = $2, conversation_id = COALESCE($5, conversation_id),
            sent_at = CASE WHEN $1 = 'sent' THEN NOW() ELSE sent_at END,
            updated_at = NOW()
      WHERE id = $3 AND organization_id = $4`,
    [status, error ? String(error).slice(0, 500) : null, id, organizationId, conversationId]
  );
}

async function runCustomerFeedback(io = null, now = new Date()) {
  const summary = { discovered: 0, sent: 0, skipped: 0, failed: 0 };
  if (!isCustomerMessagingHour(now)) return { ...summary, reason: 'outside_customer_hours' };
  const pool = db.getPool();
  summary.discovered = await discoverFirstPurchaseFeedback(pool);
  const requests = await claimDueRequests(pool);

  for (const request of requests) {
    try {
      const eligibility = await requestEligibility(pool, request);
      if (!eligibility.eligible) {
        await setRequestStatus(pool, request.id, request.organization_id, 'skipped', eligibility.reason);
        summary.skipped++;
        continue;
      }
      const result = await deliveryNotifications.sendCustomerFeedbackRequest(request.organization_id, {
        phone: request.customer_phone,
        customerName: request.customer_name,
        orderName: request.order_label,
        conversationId: request.conversation_id,
        queueRef: { key: 'feedback:' + request.id, feedbackId: request.id },
      });
      if (result.queued) { summary.queued = (summary.queued || 0) + 1; continue; }
      await setRequestStatus(pool, request.id, request.organization_id, 'sent', null, result.conversationId);
      if (io && result?.message) {
        const conversation = await db.getConversationById(result.conversationId || request.conversation_id, request.organization_id).catch(() => null);
        io.to(`org_${request.organization_id}`).emit(`new_message_${request.organization_id}`, { message: result.message, conversation });
      }
      summary.sent++;
    } catch (error) {
      const finalFailure = Number(request.attempt_count) >= 5;
      if (finalFailure) {
        await setRequestStatus(pool, request.id, request.organization_id, 'failed', error.code || error.message);
        summary.failed++;
      } else {
        await pool.query(
          `UPDATE customer_feedback_requests
              SET status = 'pending', scheduled_for = NOW() + INTERVAL '6 hours',
                  last_error = $1, updated_at = NOW()
            WHERE id = $2 AND organization_id = $3`,
          [String(error.code || error.message).slice(0, 500), request.id, request.organization_id]
        );
      }
    }
  }
  return summary;
}

async function handleInboundFeedback(orgId, conversationId, message, pool = db.getPool(), { followUpOnly = false } = {}) {
  const turn = splitFeedbackTurn(message);
  if (!turn) return null;
  const { parsed, remainingMessage } = turn;
  const { rows: [request] } = await pool.query(
    `WITH candidate AS (
       SELECT f.* FROM customer_feedback_requests f
        WHERE f.organization_id = $4 AND f.conversation_id = $5
          AND (
            (NOT $10::boolean AND f.status = 'sent' AND f.sent_at > NOW() - INTERVAL '7 days')
            OR (f.status = 'replied' AND f.replied_at > NOW() - INTERVAL '5 minutes'
                AND ($6::boolean OR (f.score IS NULL AND NOT EXISTS (
                  SELECT 1 FROM messages m WHERE m.conversation_id = f.conversation_id
                    AND m.direction = 'outbound' AND m.created_at >= f.replied_at
                    AND m.content NOT IN ($7, $8, $9)
                ))))
          )
        ORDER BY f.sent_at DESC, f.id DESC LIMIT 1 FOR UPDATE OF f
     ), data AS (
       SELECT c.*, COALESCE(c.score, $1::smallint) AS merged_score,
              (SELECT string_agg(line, E'\n' ORDER BY position)
                 FROM unnest(string_to_array($3, E'\n')) WITH ORDINALITY AS incoming(line, position)
                WHERE line <> '' AND NOT (line = ANY(string_to_array(COALESCE(c.feedback_text, ''), E'\n')))
              ) AS new_text
         FROM candidate c
     )
     UPDATE customer_feedback_requests f
        SET status = 'replied', replied_at = COALESCE(f.replied_at, NOW()),
            score = d.merged_score,
            sentiment = CASE WHEN d.merged_score >= 4 THEN 'positive'
                             WHEN d.merged_score < 4 THEN 'negative'
                             ELSE COALESCE($2, f.sentiment) END,
            feedback_text = CONCAT_WS(E'\n', f.feedback_text, d.new_text),
            updated_at = NOW()
       FROM data d WHERE f.id = d.id
       RETURNING f.*, d.sentiment AS previous_sentiment, d.new_text`,
    [parsed.score, parsed.sentiment, parsed.text, orgId, conversationId, parsed.hasComment, POSITIVE_ACK, PRICE_ACK, NEGATIVE_ACK, followUpOnly]
  );
  if (!request) return null;
  const needsHuman = parsed.sentiment === 'negative' && request.previous_sentiment !== 'negative';
  const duplicate = request.new_text === null;
  return {
    ...parsed,
    score: request.score ?? parsed.score,
    text: request.feedback_text || parsed.text,
    request,
    remainingMessage,
    needsHuman: needsHuman && !duplicate,
    response: duplicate ? null : needsHuman ? NEGATIVE_ACK : parsed.price ? PRICE_ACK : POSITIVE_ACK,
  };
}

async function recordFeedbackAfterHandoff(orgId, conversation, message) {
  if (conversation.agent_mode !== 'coordinating'
      || !conversation.last_escalation_reason?.startsWith('Feedback negativo de primera compra')) return;
  try {
    await handleInboundFeedback(orgId, conversation.id, message, db.getPool(), { followUpOnly: true });
  } catch (error) {
    console.warn('[CustomerFeedback] No se pudo completar la encuesta derivada:', error.message);
  }
}

function startCustomerFeedbackJob(io = null) {
  const intervalMs = 60 * 60 * 1000;
  setTimeout(() => {
    runCustomerFeedback(io).catch(error => console.error('[CustomerFeedback]', error.message));
    setInterval(() => runCustomerFeedback(io).catch(error => console.error('[CustomerFeedback]', error.message)), intervalMs);
  }, 7 * 60 * 1000);
}

module.exports = {
  DISCOVERY_SQL,
  parseFeedbackReply,
  discoverFirstPurchaseFeedback,
  claimDueRequests,
  requestEligibility,
  setRequestStatus,
  runCustomerFeedback,
  handleInboundFeedback,
  recordFeedbackAfterHandoff,
  startCustomerFeedbackJob,
};
