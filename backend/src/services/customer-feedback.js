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

function isSeparateRequest(text) {
  return /\b(no me (?:escriban|contacten)|no quiero (?:mas )?mensajes|no me manden (?:mas )?(?:mensajes|encuestas)|dejen de escribir|dar de baja)\b/.test(text)
    || /\b(?:quiero|quisiera|necesito|puedo)\s+(?:comprar|pedir|encargar|cotizar|hacer un pedido)\b/.test(text)
    || /\b(?:quiero|quisiera|dame|deme|mandame|enviame|anotame|agregame)\s+(?:\d+|un[ao]?|dos|tres|cuatro|cinco|seis)\s*(?:bandejas?|cajas?|huevos?|quesos?|manjar(?:es)?)\b/.test(text)
    || /^(?:\d+\s*(?:bandejas?|cajas?|huevos?|quesos?|manjar(?:es)?))(?:\s+(?:por favor|porfa|xl|l|m|jumbo|extra|blancos?|caf[eé]s?))*[.!\s]*$/.test(text)
    || /\b(?:cuanto(?:s)?\s+(?:cuesta(?:n)?|vale(?:n)?|sale(?:n)?|esta(?:n)?)|a cuanto)\b.{0,45}\b(?:bandejas?|cajas?|huevos?|queso|manjar|aceitunas|despacho|reparto)\b/.test(text)
    || /\b(?:precio|valor|stock|tienen|les queda)\s+(?:de\s+)?(?:(?:los?|las?|el|una?)\s+)?(?:bandejas?|cajas?|huevos?|queso|manjar|aceitunas)\b/.test(text)
    || /^(?:cuando (?:entregan|reparten|despachan|llega|llegaria)|donde (?:entregan|reparten|despachan)|hacen (?:despacho|reparto)|pueden (?:despachar|entregar)|me (?:mandas|envias|muestras) (?:una )?foto)\b/.test(text.replace(/^[¿?]+/, ''))
    || /\b(?:comprobante|transferencia|deposito)\b.{0,35}\b(?:adjunto|enviado|realizado|bancario)\b|\b(?:ya pague|ya transferi|adjunto el comprobante|datos de transferencia)\b/.test(text);
}

function parseFeedbackReply(message) {
  const raw = String(message || '').trim();
  if (!raw) return null;
  const text = normalizeText(raw);
  if (isSeparateRequest(text)) return null;
  const answer = text.replace(/^(?:hola|(?:muchas )?gracias)[!,.:\s]+/u, '');
  const scoreMatch = answer.match(/^(?:(?:mi nota es|les? doy|les? pongo|nota)\s*[:=]?\s*)?(?:un\s+)?([1-5])(?:\s*(?:\/\s*5|de\s+5|estrellas?))?(?=$|[\s.,!⭐★])/u);
  const afterScore = scoreMatch ? answer.slice(scoreMatch[0].length).trimStart() : '';
  if (scoreMatch && !/^(?:[.,/]\s*\d|\d|bandejas?\b|cajas?\b|huevos?\b|quesos?\b)/.test(afterScore)) {
    const score = Number(scoreMatch[1]);
    return { score, sentiment: score >= 4 ? 'positive' : 'negative', text: raw.slice(0, 500) };
  }

  if (/^[¿?]|\?$/.test(text)) return null;
  const negative = /\b(mal[oa]s?|pesim[oa]s?|regular|decepcionad[oa]s?|rot[oa]s?|quebrad[oa]s?|atrasad[oa]s?|no\s+me\s+gust(?:o|aron)|no\s+quede\s+conforme|podria\s+mejorar|lleg(?:o|aron)\s+(?:mal|tarde)|entrega (?:fue )?lenta|se demoraron|falto la entrega)\b/.test(text);
  const positive = /\b(excelente(?:s)?|muy\s+bien|todo\s+(?:bien|perfecto)|muy\s+buen[oa]s?|buena\s+experiencia|me\s+encant(?:o|aron)|me\s+gust(?:o|aron)|feliz|conforme|impecable(?:s)?)\b/.test(text);
  if (negative) return { score: null, sentiment: 'negative', text: raw.slice(0, 500) };
  if (positive) return { score: null, sentiment: 'positive', text: raw.slice(0, 500) };
  return null;
}

function isSurveyOutbound(message) {
  return ['customer_feedback', 'customer_feedback_clarification', 'customer_feedback_ack'].includes(message?.agent_type);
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
            conversation_id = COALESCE($5, conversation_id),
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

async function handleInboundFeedback(orgId, conversationId, message, pool, history = []) {
  const lastOutbound = history.slice().reverse().find(entry => entry.direction === 'outbound' && entry.status !== 'failed');
  if (!isSurveyOutbound(lastOutbound)) return null;

  const text = normalizeText(message || '').replace(/^[🎤🎙️]+\s*/u, '');
  if (isSeparateRequest(text)) return null;
  const parsed = parseFeedbackReply(String(message || '').replace(/^[🎤🎙️]+\s*/u, ''));
  const { isNoResponseNeeded } = require('./inbound-message-policy');
  const acknowledgement = isNoResponseNeeded(message);
  const fresh = !lastOutbound.created_at
    || Date.now() - new Date(lastOutbound.created_at).getTime() < 7 * 86400000;
  if (!fresh) return null;
  const answered = lastOutbound.agent_type === 'customer_feedback_ack';
  if (acknowledgement && (answered || !parsed)) {
    return { reason: 'SURVEY_ACKNOWLEDGEMENT', response: null };
  }
  if (answered && (!parsed || parsed.score != null)) {
    return parsed ? { reason: 'SURVEY_ALREADY_REPLIED', response: null } : null;
  }

  const database = pool || db.getPool();
  if (answered) {
    const { rows } = await database.query(
      `UPDATE customer_feedback_requests
          SET feedback_text = LEFT(CONCAT_WS(E'\\n', NULLIF(feedback_text, ''), $1), 2000),
              sentiment = CASE WHEN $2 = 'negative' THEN 'negative' ELSE sentiment END,
              updated_at = NOW()
        WHERE organization_id = $3 AND conversation_id = $4
          AND status = 'replied' AND sent_at > NOW() - INTERVAL '7 days'
          AND STRPOS(COALESCE(feedback_text, ''), $1) = 0
        RETURNING id`,
      [parsed.text, parsed.sentiment, orgId, conversationId]
    );
    if (!rows.length || parsed.sentiment !== 'negative') {
      return { reason: 'SURVEY_ACKNOWLEDGEMENT', response: null };
    }
    return {
      ...parsed,
      needsHuman: true,
      reason: 'SURVEY_RECORDED',
      agentType: 'customer_feedback_ack',
      response: 'Gracias por contarnos. Le pasé tu comentario al equipo para que lo revise contigo por aquí.',
    };
  }

  if (!parsed) {
    const { rows } = await database.query(
      `SELECT id FROM customer_feedback_requests
        WHERE organization_id = $1 AND conversation_id = $2
          AND status = 'sent' AND sent_at > NOW() - INTERVAL '7 days'
        LIMIT 1`,
      [orgId, conversationId]
    );
    if (!rows.length) return null;
    return lastOutbound.agent_type === 'customer_feedback_clarification'
      ? { reason: 'SURVEY_WAITING', response: null }
      : {
        reason: 'SURVEY_CLARIFICATION',
        agentType: 'customer_feedback_clarification',
        response: 'Te preguntábamos cómo fue tu primera compra 😊 Si quieres responder, puedes enviarnos una nota del 1 al 5 o contarnos cómo te fue.',
      };
  }

  const { rows: [request] } = await database.query(
    `UPDATE customer_feedback_requests
        SET status = 'replied', replied_at = NOW(), score = $1,
            sentiment = $2, feedback_text = $3, updated_at = NOW()
      WHERE id = (
        SELECT id FROM customer_feedback_requests
         WHERE organization_id = $4 AND conversation_id = $5
           AND status = 'sent' AND sent_at > NOW() - INTERVAL '7 days'
         ORDER BY sent_at DESC LIMIT 1
      ) AND status = 'sent'
      RETURNING *`,
    [parsed.score, parsed.sentiment, parsed.text, orgId, conversationId]
  );
  if (!request) {
    const { rows } = await database.query(
      `SELECT id FROM customer_feedback_requests
        WHERE organization_id = $1 AND conversation_id = $2
          AND status = 'replied' AND sent_at > NOW() - INTERVAL '7 days'
        LIMIT 1`,
      [orgId, conversationId]
    );
    return rows.length ? { reason: 'SURVEY_ALREADY_REPLIED', response: null } : null;
  }
  const negative = parsed.sentiment === 'negative';
  return {
    ...parsed,
    needsHuman: negative,
    reason: 'SURVEY_RECORDED',
    agentType: 'customer_feedback_ack',
    response: negative
      ? 'Gracias por contarnos cómo fue tu compra. Le pasé tu evaluación al equipo para que la revise contigo por aquí.'
      : '¡Gracias por evaluar tu primera compra! Ya registramos tu respuesta 😊',
  };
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
  startCustomerFeedbackJob,
};
