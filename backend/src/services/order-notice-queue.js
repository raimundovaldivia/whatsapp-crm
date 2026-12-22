const db = require('../db/database');
const evolution = require('./evolution-whatsapp');
const policy = require('./outbound-policy');
const { todayISOChile } = require('./business-date');

const ORDER_NOTICE_PHONE = '56942876413';

const GAP_SECONDS = 120;
const LEASE_MINUTES = 10;
const terminalStops = new Set(['entregado', 'partial', 'postponed', 'cancelled', 'not_delivered']);

async function transaction(pool, action) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function notifyChat(io, orgId, message) {
  if (!io || !message) return;
  try {
    const conversation = await db.getConversationById(message.conversation_id, orgId);
    io.to(`org_${orgId}`).emit(`new_message_${orgId}`, { message, conversation });
  } catch (error) {
    console.warn('[OrderNoticeQueue] No se pudo actualizar la vista del chat:', error.message);
  }
}

function resultFor(message) {
  const state = message.outbound_queue.state;
  if (!['queued', 'processing', 'sent'].includes(state)) {
    throw Object.assign(new Error('Revisa el intento anterior en el chat antes de reenviar.'), { code: 'NOTICE_REQUIRES_REVIEW' });
  }
  return { queued: state !== 'sent', sent: state === 'sent', text: message.content, message,
    messageId: message.whatsapp_message_id, conversationId: message.conversation_id, via: 'text', provider: 'evolution' };
}

async function existing(client, conversationId, ref) {
  if (ref.key) {
    const { rows } = await client.query(`SELECT * FROM messages WHERE conversation_id=$1
      AND outbound_queue->'orderNotice'->'ref'->>'key'=$2 ORDER BY id DESC LIMIT 1`, [conversationId, ref.key]);
    if (rows[0]) return rows[0];
  }
  if (ref.charges?.length) {
    const { rows } = await client.query(`SELECT m.* FROM messages m WHERE conversation_id=$1
      AND outbound_queue->>'state' IN ('queued','processing','uncertain') AND ((
        $3::boolean AND m.outbound_queue->'orderNotice'->'ref' ? 'charges'
      ) OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(m.outbound_queue->'orderNotice'->'ref'->'charges') stored
        JOIN jsonb_array_elements($2::jsonb) requested
          ON requested->>'source'=stored->>'source' AND requested->>'id'=stored->>'id'))
      LIMIT 1`, [conversationId, JSON.stringify(ref.charges), !!ref.dailyDay]);
    if (rows[0]) throw Object.assign(new Error('Ya hay un aviso de cobro pendiente para este pedido.'), { code: 'envio_pendiente' });
  }
  return null;
}

async function enqueue({ orgId, conversationId, phone, channelId, kind, text, agentType, respectSendingHours, ref = {}, io }, pool = db.getPool()) {
  if (!text?.trim() || text.length > 4096) throw new Error('El aviso excede el largo permitido o está vacío.');
  const message = await transaction(pool, async client => {
    const { rows: [conversation] } = await client.query(`SELECT id FROM conversations
      WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [orgId, conversationId]);
    if (!conversation) throw new Error('Conversación no encontrada');
    const prior = await existing(client, conversationId, ref);
    if (prior) return prior;
    await client.query('INSERT INTO order_notice_lanes (organization_id) VALUES ($1) ON CONFLICT DO NOTHING', [orgId]);
    const orderNotice = { kind, phone, channelId, respectSendingHours, ref };
    const { rows } = await client.query(`INSERT INTO messages
      (conversation_id,direction,content,type,status,sent_by,agent_type,outbound_queue)
      VALUES ($1,'outbound',$2,'text','pending','ai',$3,
        jsonb_build_object('state','queued','queuedAt',NOW(),'dueAt',NOW(),'sendingProvider','evolution','orderNotice',$4::jsonb)) RETURNING *`,
    [conversationId, text, agentType, JSON.stringify(orderNotice)]);
    return rows[0];
  });
  await notifyChat(io, orgId, message);
  return resultFor(message);
}

// A committed claim protects the transport call even if the process exits between sending and recording its receipt.
async function claim(pool, orgId, now) {
  return transaction(pool, async client => {
    const { rows: [lane] } = await client.query(`SELECT * FROM order_notice_lanes
      WHERE organization_id=$1 AND available_at <= $2 FOR UPDATE SKIP LOCKED`, [orgId, now]);
    if (!lane) return null;
    if (lane.active_message_id) {
      await client.query(`UPDATE messages SET outbound_queue=outbound_queue ||
        CASE WHEN outbound_queue ? 'transportAt' THEN '{"state":"uncertain","reason":"Envío interrumpido; verificar en WhatsApp"}'::jsonb
        ELSE '{"state":"queued"}'::jsonb END WHERE id=$1 AND outbound_queue->>'state'='processing'`, [lane.active_message_id]);
      await client.query(`UPDATE order_notice_lanes SET active_message_id=NULL,
        available_at=$2::timestamptz+make_interval(secs=>$3) WHERE organization_id=$1`, [orgId, now, GAP_SECONDS]);
      return null;
    }
    const { rows: [message] } = await client.query(`SELECT m.*, c.phone_number, c.whatsapp_channel_id, c.pipeline_state
      FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.organization_id=$1
      AND m.outbound_queue ? 'orderNotice' AND m.outbound_queue->>'state'='queued'
      AND (m.outbound_queue->>'dueAt')::timestamptz <= $2::timestamptz
      AND (NOT COALESCE((m.outbound_queue->'orderNotice'->>'respectSendingHours')::boolean,false) OR $3)
      AND (m.outbound_queue->'orderNotice'->>'kind' NOT IN ('scheduled_order','customer_feedback') OR $4)
      ORDER BY m.id LIMIT 1 FOR UPDATE OF m`,
    [orgId, now, policy.isChatMessagingHour(now), policy.isCustomerMessagingHour(now)]);
    if (!message) return null;
    const { rows: [claimed] } = await client.query(`UPDATE messages SET outbound_queue=outbound_queue ||
      jsonb_build_object('state','processing','startedAt',$2::timestamptz) WHERE id=$1 RETURNING outbound_queue->>'startedAt' AS stamp`, [message.id, now]);
    message.claimedAt = claimed.stamp;
    await client.query(`UPDATE order_notice_lanes SET active_message_id=$2, available_at=$3::timestamptz+make_interval(mins=>$4)
      WHERE organization_id=$1`, [orgId, message.id, now, LEASE_MINUTES]);
    return message;
  });
}

async function staleReason(pool, orgId, message, now) {
  const { phone, channelId, ref, kind } = message.outbound_queue.orderNotice;
  if (db.normalizePhone(message.phone_number) !== phone || message.whatsapp_channel_id !== channelId) return 'Cambió el destinatario o el canal';
  const { rows: [opt] } = await pool.query(`SELECT 1 FROM contacts WHERE organization_id=$1 AND opt_out
    AND regexp_replace(phone,'[^0-9]','','g')=$2 LIMIT 1`, [orgId, phone]);
  if (opt || message.pipeline_state === 'opted_out') return 'El contacto solicitó dejar de recibir mensajes';
  if (['delivery_consolidated', 'delivery'].includes(kind)) {
    if (!ref.routeId || !ref.stopKey) return 'El aviso no tiene una parada verificable';
    const { rows: [route] } = await pool.query(`SELECT status, orders, stop_statuses, started_at FROM delivery_routes WHERE organization_id=$1 AND id=$2`, [orgId, ref.routeId]);
    const stops = typeof route?.orders === 'string' ? JSON.parse(route.orders) : route?.orders;
    const statuses = typeof route?.stop_statuses === 'string' ? JSON.parse(route.stop_statuses) : route?.stop_statuses;
    if (route?.status !== 'in_progress' || !stops?.some(stop => stop.source + '_' + stop.id === ref.stopKey)
        || terminalStops.has(statuses?.[ref.stopKey])) return 'La parada ya no está en reparto';
    const departure = new Date(route.started_at || message.outbound_queue.queuedAt);
    if (!Number.isFinite(departure.getTime()) || todayISOChile(departure) !== todayISOChile(now)) {
      return 'El aviso de reparto corresponde a otro día';
    }
  }
  if (ref.summaryOrderId) {
    const queuedAt = message.outbound_queue.queuedAt;
    const { rows: [order] } = await pool.query(`SELECT status, delivery_date::text AS delivery_date,
      (COALESCE(updated_at,created_at) AT TIME ZONE 'UTC') > $3::timestamptz AS changed
      FROM orders WHERE id=$1 AND organization_id=$2`, [ref.summaryOrderId, orgId, queuedAt]);
    if (!order || order.changed || ['cancelled','cancelado','entregado','delivered'].includes(order.status)) return 'El pedido cambió después de preparar el resumen';
    if (ref.manualOrder && order.delivery_date !== ref.deliveryDate) return 'Cambió la fecha programada del pedido';
    if (!ref.manualOrder && !policy.isChatMessagingHour(new Date(queuedAt))) {
      const { rows: [chat] } = await pool.query(`SELECT agent_mode, EXISTS(SELECT 1 FROM messages newer
        WHERE newer.conversation_id=c.id AND newer.id>$3 AND (newer.outbound_queue IS NULL OR newer.outbound_queue->>'state'='sent')) AS changed
        FROM conversations c WHERE c.id=$1 AND c.organization_id=$2`, [message.conversation_id, orgId, message.id]);
      if (chat?.changed || chat?.agent_mode === 'human' || String(await db.getSetting(orgId, 'ai_enabled_global')) === 'false') return 'El chat cambió durante la espera';
      const day = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', dateStyle: 'short' }).format(date);
      if (day(new Date(queuedAt)) !== day(now) && /\b(hoy|ayer|mañana|esta noche|esta tarde)\b/i.test(message.content)) return 'Cambió el día del resumen';
      const fresh = await require('./response-guardrail').checkResponseFreshness(orgId, message.conversation_id, message.content, {});
      if (!fresh.ok) return 'Los datos del resumen requieren revisión';
    }
  }
  if (ref.charges) {
    const collection = require('./payment-collection');
    let pending = await collection.getPendingCharges(orgId, {}, { includeFuturePromises: !!ref.dailyDay });
    if (ref.dailyDay) {
      if (process.env.RESEL_DAILY_COLLECTION_MODE !== 'send') return 'Cobranza diaria desactivada';
      const proofs = await collection.getCustomerReviewableProofs(orgId, pool);
      if (proofs.has(phone)) return 'El cliente tiene un comprobante pendiente de revisión';
      const { groupEligibleCollections } = require('./daily-collection-policy');
      const { groups } = groupEligibleCollections(pending.filter(order => db.normalizePhone(order.customer_phone) === phone),
        proofs, db.normalizePhone, now);
      pending = groups.flat();
    }
    const byOrder = new Map(pending.map(order => [`${order.source}:${order.id}`, order]));
    const current = [];
    for (const item of ref.charges) {
      const order = byOrder.get(`${item.source}:${item.id}`);
      if (!order || Number(order.total_price) !== item.total || db.normalizePhone(order.customer_phone) !== phone
        || ['pending', 'pre_verified'].includes(order.proof_status)) return 'Cambió el saldo o se recibió un comprobante';
      if (item.count != null && (Number(order.charge_request_count) || 0) !== item.count) {
        return 'Se registró otro recordatorio después de poner este aviso en cola';
      }
      current.push(order);
    }
    if (!ref.dailyDay) {
      const proofs = await collection.getCustomerReviewableProofs(orgId, pool, db.normalizePhone, current);
      if (proofs.has(phone)) return 'El cliente tiene un comprobante pendiente de revisión';
    }
    if ((ref.dailyDay || ref.automatic) && await collection.hasUnreviewedReceiptAttachment(orgId, phone, current, pool)) {
      return 'El cliente envió un adjunto que requiere revisión antes de cobrar';
    }
  }
  if (ref.feedbackId) {
    const { rows: [request] } = await pool.query('SELECT * FROM customer_feedback_requests WHERE id=$1 AND organization_id=$2', [ref.feedbackId, orgId]);
    if (!request || !['sending','pending'].includes(request.status)) return 'La encuesta ya no está pendiente';
    const state = await require('./customer-feedback').requestEligibility(pool, request);
    if (!state.eligible) return state.reason;
  }
  if (ref.scheduledId) {
    const { rows } = await pool.query("SELECT id FROM scheduled_orders WHERE id=$1 AND organization_id=$2 AND status='pending'", [ref.scheduledId, orgId]);
    if (!rows.length) return 'El pedido agendado ya no está pendiente';
  }
  if (ref.deliveryFollowUpOrders && !await require('./delivery-follow-up').stillCurrent(pool, orgId, ref.deliveryFollowUpOrders, phone)) {
    return 'Cambió el estado de entrega o el destinatario del pedido';
  }
  return null;
}

async function finish(pool, orgId, message, state, reason, messageId, now, attempted) {
  const { ref } = message.outbound_queue.orderNotice;
  return transaction(pool, async client => {
    const { rows: [lane] } = await client.query('SELECT active_message_id FROM order_notice_lanes WHERE organization_id=$1 FOR UPDATE', [orgId]);
    if (lane?.active_message_id !== message.id) return null;
    const sent = state === 'sent';
    const result = await client.query(`UPDATE messages SET whatsapp_message_id=$2, status=$3,
      created_at=CASE WHEN $4='sent' THEN $5::timestamptz AT TIME ZONE 'UTC' ELSE created_at END,
      outbound_queue=outbound_queue || jsonb_build_object('state',$4::text,'reason',$6::text)
        || CASE WHEN $4='sent' THEN jsonb_build_object('sentAt',$5::timestamptz)
          WHEN $4='queued' THEN jsonb_build_object('dueAt',$5::timestamptz+interval '30 seconds') ELSE '{}'::jsonb END
      WHERE id=$1 AND outbound_queue->>'state'='processing' AND outbound_queue->>'startedAt'=$7 RETURNING *`,
    [message.id, messageId, sent || ['queued','uncertain'].includes(state) ? 'pending' : 'failed', state, now, reason, message.claimedAt]);
    if (!result.rows.length) throw new Error('El aviso perdió su turno.');
    const delay = attempted ? GAP_SECONDS : state === 'queued' ? 30 : 0;
    await client.query(`UPDATE order_notice_lanes SET active_message_id=NULL, available_at=$2::timestamptz+make_interval(secs=>$3)
      WHERE organization_id=$1`, [orgId, now, delay]);
    if (ref.deliveryEventId && (sent || state === 'cancelled')) {
      await client.query(`UPDATE delivery_customer_events SET status=$3, sent_at=CASE WHEN $3='sent' THEN NOW() END,
        last_error=$4, updated_at=NOW() WHERE organization_id=$1 AND id=$2`, [orgId, ref.deliveryEventId, sent ? 'sent' : 'failed', reason]);
    }
    if (ref.feedbackId && (sent || state === 'cancelled')) {
      await require('./customer-feedback').setRequestStatus(client, ref.feedbackId, orgId, sent ? 'sent' : 'skipped', reason, message.conversation_id);
    }
    if (sent && ref.scheduledId) await client.query("UPDATE scheduled_orders SET status='sent', sent_at=NOW() WHERE id=$1 AND organization_id=$2 AND status='pending'", [ref.scheduledId, orgId]);
    if (sent && ref.charges) {
      const { phone } = message.outbound_queue.orderNotice;
      await db.lockCollectionCustomer(client, orgId, phone);
      for (const order of ref.charges) await require('./payment-collection').registerChargeSent(order.source, order.id, orgId, messageId, client, phone);
    }
    return result.rows[0];
  });
}

async function tick(orgId, { pool = db.getPool(), io, clock = () => new Date(), send = evolution.sendTextMessage,
  refreshChannel = require('./evolution-connection').refreshChannel } = {}) {
  const message = await claim(pool, orgId, clock());
  if (!message) return;
  let state = 'queued', reason = null, receipt = null, attempted = false;
  const notice = message.outbound_queue.orderNotice;
  try {
    reason = await staleReason(pool, orgId, message, clock());
    if (reason) state = 'cancelled';
    else {
      let config = await db.getWhatsappChannel(orgId, notice.channelId);
      if (config?.status !== 'connected' && config?.provider === 'evolution' && !config.assigned_user_id
        && db.normalizePhone(config.phone_number || '') === ORDER_NOTICE_PHONE) {
        const checked = await refreshChannel(orgId, config.id).catch(() => null);
        if (checked?.channel) config = checked.channel;
      }
      if (!config || config.id !== notice.channelId || config.provider !== 'evolution' || config.assigned_user_id
        || db.normalizePhone(config.phone_number || '') !== ORDER_NOTICE_PHONE) {
        state = 'review'; reason = 'El canal del aviso no corresponde al WhatsApp terminado en 6413';
      } else if (config.status !== 'connected') reason = 'Esperando conexión de Evolution';
      else if ((notice.respectSendingHours && !policy.isChatMessagingHour(clock())) ||
        (['scheduled_order','customer_feedback'].includes(notice.kind) && !policy.isCustomerMessagingHour(clock()))) reason = 'Esperando horario de atención';
      else {
        const boundary = await pool.query(`UPDATE messages m SET outbound_queue=m.outbound_queue || jsonb_build_object('transportAt',clock_timestamp())
          FROM order_notice_lanes l WHERE m.id=$1 AND l.organization_id=$2 AND l.active_message_id=m.id
          AND m.outbound_queue->>'state'='processing' AND m.outbound_queue->>'startedAt'=$3
          RETURNING m.id`, [message.id, orgId, message.claimedAt]);
        if (!boundary.rows.length) return;
        attempted = true;
        receipt = (await send(notice.phone, message.content, config))?.messageId || null;
        state = receipt ? 'sent' : 'uncertain';
        if (!receipt) reason = 'Evolution no confirmó el envío';
      }
    }
  } catch (error) {
    state = attempted ? 'uncertain' : 'queued';
    reason = attempted ? 'Verificar en WhatsApp antes de reenviar' : 'No se pudo verificar el aviso antes del envío';
    console.warn('[OrderNoticeQueue]', message.id, reason, error.code || error.name);
  }
  const updated = await finish(pool, orgId, message, state, reason, receipt, clock(), attempted);
  if (updated && (state !== 'queued' || reason !== message.outbound_queue.reason)) {
    console.log('[OrderNoticeQueue]', JSON.stringify({ messageId: message.id, channelId: notice.channelId,
      kind: notice.kind, stopKey: notice.ref.stopKey, state, reason, acknowledged: Boolean(receipt) }));
  }
  await notifyChat(io, orgId, updated);
  if (updated && state === 'sent') {
    await db.updateConversationLastMessage(message.conversation_id, message.content);
    if (notice.ref.scheduledId) {
      await require('./conversation-mode').activateDivaForAutomatedMessage(message.conversation_id, db);
      await db.updatePipelineState(message.conversation_id, 'collecting_order', notice.ref.confirmationDraft);
    }
  }
  return updated;
}

// One-time cleanup of confirmed pending notices. The cutoff makes restarts safe.
async function purgeConfirmedNotices() {
  const scope = ['diez-rios-mrs96z69', '2026-12-22T12:01:35.388Z'];
  const result = await transaction(db.getPool(), async client => {
    const { rows: [before] } = await client.query(`SELECT COUNT(*)::int AS sent
  FROM messages m JOIN conversations c ON c.id=m.conversation_id
  JOIN organizations o ON o.id=c.organization_id
  WHERE o.slug=$1 AND m.direction='outbound' AND m.outbound_queue ? 'orderNotice'
    AND (m.whatsapp_message_id IS NOT NULL OR m.status IN ('sent','delivered','read')
      OR m.outbound_queue->>'state'='sent' OR m.outbound_queue->>'sentAt' IS NOT NULL)
    AND m.created_at <= ($2::timestamptz AT TIME ZONE 'UTC')`, scope);
    const { rows: [deleted] } = await client.query(`WITH target AS MATERIALIZED (
  SELECT m.id, c.organization_id, m.outbound_queue->>'state' AS state,
         m.outbound_queue->'orderNotice'->'ref' AS ref
  FROM messages m
  JOIN conversations c ON c.id=m.conversation_id
  JOIN organizations o ON o.id=c.organization_id
  WHERE o.slug=$1 AND m.direction='outbound' AND m.outbound_queue ? 'orderNotice'
    AND m.whatsapp_message_id IS NULL
    AND m.status IN ('pending','failed')
    AND m.outbound_queue->>'state' IS DISTINCT FROM 'sent'
    AND m.outbound_queue->>'sentAt' IS NULL
    AND m.created_at <= ($2::timestamptz AT TIME ZONE 'UTC')
  FOR UPDATE OF m
), released AS (
  UPDATE order_notice_lanes l SET active_message_id=NULL
  FROM target t WHERE l.organization_id=t.organization_id AND l.active_message_id=t.id
  RETURNING l.organization_id
), delivery AS (
  UPDATE delivery_customer_events e SET status='failed', last_error='Aviso eliminado por solicitud', updated_at=NOW()
  FROM target t WHERE e.organization_id=t.organization_id AND e.id::text=t.ref->>'deliveryEventId'
    AND e.status IN ('pending','failed') AND e.sent_at IS NULL
  RETURNING e.id
), feedback AS (
  UPDATE customer_feedback_requests f SET status='skipped', last_error='Aviso eliminado por solicitud', updated_at=NOW()
  FROM target t WHERE f.organization_id=t.organization_id AND f.id::text=t.ref->>'feedbackId'
    AND f.status IN ('pending','sending','failed') AND f.sent_at IS NULL
  RETURNING f.id
), scheduled AS (
  UPDATE scheduled_orders s SET status='cancelled'
  FROM target t WHERE s.organization_id=t.organization_id AND s.id::text=t.ref->>'scheduledId'
    AND s.status='pending' AND s.sent_at IS NULL
  RETURNING s.id
), removed AS (
  DELETE FROM messages m USING target t WHERE m.id=t.id RETURNING t.state
)
SELECT (SELECT COUNT(*)::int FROM removed) AS deleted,
       (SELECT COUNT(*)::int FROM removed WHERE state='uncertain') AS uncertain,
       (SELECT COUNT(*)::int FROM released) AS released,
       (SELECT COUNT(*)::int FROM delivery) AS delivery,
       (SELECT COUNT(*)::int FROM feedback) AS feedback,
       (SELECT COUNT(*)::int FROM scheduled) AS scheduled`, scope);
    const { rows: [after] } = await client.query(`SELECT COUNT(*)::int AS sent
  FROM messages m JOIN conversations c ON c.id=m.conversation_id
  JOIN organizations o ON o.id=c.organization_id
  WHERE o.slug=$1 AND m.direction='outbound' AND m.outbound_queue ? 'orderNotice'
    AND (m.whatsapp_message_id IS NOT NULL OR m.status IN ('sent','delivered','read')
      OR m.outbound_queue->>'state'='sent' OR m.outbound_queue->>'sentAt' IS NOT NULL)
    AND m.created_at <= ($2::timestamptz AT TIME ZONE 'UTC')`, scope);
    const { rows: [remaining] } = await client.query(`SELECT COUNT(*)::int AS remaining
  FROM messages m JOIN conversations c ON c.id=m.conversation_id
  JOIN organizations o ON o.id=c.organization_id
  WHERE o.slug=$1 AND m.direction='outbound' AND m.outbound_queue ? 'orderNotice'
    AND m.whatsapp_message_id IS NULL AND m.status IN ('pending','failed')
    AND m.outbound_queue->>'state' IS DISTINCT FROM 'sent'
    AND m.outbound_queue->>'sentAt' IS NULL
    AND m.created_at <= ($2::timestamptz AT TIME ZONE 'UTC')`, scope);
    if (remaining.remaining !== 0 || before.sent !== after.sent) {
      throw new Error('La limpieza no superó la verificación');
    }
    return { ...deleted, ...remaining, sentPreserved: after.sent };
  });
  console.log('[OrderNoticeQueue] Limpieza confirmada', JSON.stringify(result));
}

let timer, running;
function start(io) {
  if (timer) return;
  if (process.env.RESEL_ORDER_NOTICE_QUEUE_PAUSED === 'true') {
    console.log('[OrderNoticeQueue] Pausada por configuración');
    if (!running && process.env.NODE_ENV === 'production') {
      running = purgeConfirmedNotices()
        .catch(error => console.error('[OrderNoticeQueue] Limpieza fallida', error.code || error.message))
        .finally(() => { running = null; });
    }
    return;
  }
  let inventoryLogged = false;
  const poll = async () => {
    if (!inventoryLogged) {
      const { rows: backlog } = await db.getPool().query(`SELECT outbound_queue->'orderNotice'->>'channelId' AS channel_id,
        outbound_queue->>'state' AS state, COUNT(*)::int AS count
        FROM messages WHERE outbound_queue ? 'orderNotice' AND outbound_queue->>'state' IN ('queued','processing')
        GROUP BY 1, 2 ORDER BY 1, 2`);
      console.log('[OrderNoticeQueue] Pendientes al iniciar', JSON.stringify(backlog));
      inventoryLogged = true;
    }
    const { rows } = await db.getPool().query(`SELECT organization_id FROM order_notice_lanes l WHERE available_at<=NOW()
      AND (active_message_id IS NOT NULL OR EXISTS(SELECT 1 FROM conversations c JOIN messages m ON m.conversation_id=c.id
        WHERE c.organization_id=l.organization_id AND m.outbound_queue ? 'orderNotice' AND m.outbound_queue->>'state'='queued'))`);
    for (const row of rows) await tick(row.organization_id, { io });
  };
  timer = setInterval(() => {
    if (!running) running = poll().catch(error => console.warn('[OrderNoticeQueue]', error.message)).finally(() => { running = null; });
  }, 5000);
  timer.unref?.();
}
async function stop() { clearInterval(timer); timer = null; await running; }

module.exports = { ORDER_NOTICE_PHONE, enqueue, tick, start, stop, existing, resultFor };
