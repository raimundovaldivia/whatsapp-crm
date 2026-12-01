const { createHash } = require('node:crypto');
const db = require('../db/database');
const notices = require('./order-notices');
const { crmOrderLabel, normalizeOrderLabel } = require('../utils/order-reference');
const { todayISOChile } = require('./business-date');

const MAX_ORDERS = 20;
const unresolved = new Set(['no_entregado', 'sin_resolver', 'reprogramado']);
const cancelled = new Set(['cancelled', 'cancelado', 'cancelado_definitivo']);

function deliveryFollowUp(order) {
  const status = order.crm_status ?? order.status;
  const lastAttempt = order.last_attempt_status;
  const repeated = Number(order.dispatch_count) > 1;
  const closed = cancelled.has(status) || lastAttempt === 'cancelado_definitivo' || Boolean(order.raw_json?.cancelled_at);
  const completed = order.delivered_at || status === 'entregado' || status === 'delivered'
    || String(order.fulfillment_status || '').toLowerCase() === 'fulfilled';
  const inTransit = ['en_camino', 'asignado_ruta'].includes(status);
  const pending = !closed && !completed && !inTransit
    && (unresolved.has(status) || unresolved.has(lastAttempt) || Boolean(order.partial_parent_id));
  return { repeated, pending, canSend: !closed && !inTransit && (pending || repeated) };
}

function selectionKey({ source, id }) {
  return `${source}:${id}`;
}

function validSelection(selection) {
  return Array.isArray(selection) && selection.length >= 1 && selection.length <= MAX_ORDERS
    && selection.every(item => item && ['bot', 'shopify'].includes(item.source)
      && ['string', 'number'].includes(typeof item.id) && /^[1-9]\d{0,19}$/.test(String(item.id)));
}

async function loadOrders(pool, orgId, selection) {
  const botIds = selection.filter(item => item.source === 'bot').map(item => String(item.id));
  const shopifyIds = selection.filter(item => item.source === 'shopify').map(item => String(item.id));
  const { rows } = await pool.query(`
    SELECT 'bot' AS source, o.id::text AS id, o.status, o.delivered_at, o.dispatch_count,
           o.last_attempt_status, o.last_attempt_at, o.partial_parent_id, o.customer_name,
           COALESCE(NULLIF(TRIM(o.customer_phone), ''), c.phone_number) AS customer_phone,
           NULL AS shopify_name, NULL AS fulfillment_status, NULL::jsonb AS raw_json
      FROM orders o
      LEFT JOIN conversations c ON c.id = o.conversation_id AND c.organization_id = o.organization_id
      WHERE o.organization_id = $1 AND o.id::text = ANY($2::text[])
    UNION ALL
    SELECT 'shopify', shopify_order_id, crm_status, delivered_at, dispatch_count,
           last_attempt_status, last_attempt_at, NULL, customer_name, customer_phone,
           shopify_name, fulfillment_status, jsonb_build_object('cancelled_at', raw_json->>'cancelled_at')
      FROM shopify_orders
      WHERE organization_id = $1 AND shopify_order_id = ANY($3::text[])
  `, [orgId, botIds, shopifyIds]);
  return new Map(rows.map(order => [selectionKey(order), order]));
}

function orderState(order) {
  return JSON.stringify([order.status, order.delivered_at, order.fulfillment_status,
    order.dispatch_count, order.last_attempt_status, order.last_attempt_at]);
}

async function stillCurrent(pool, orgId, recorded, phone) {
  const current = await loadOrders(pool, orgId, recorded);
  return recorded.every(item => {
    const order = current.get(selectionKey(item));
    return order && deliveryFollowUp(order).canSend && orderState(order) === item.state
      && db.normalizePhone(order.customer_phone) === phone;
  });
}

async function enqueue(orgId, selection, io) {
  const pool = db.getPool();
  const current = await loadOrders(pool, orgId, selection);
  const results = [];
  const groups = new Map();
  const day = todayISOChile();
  for (const [key, item] of new Map(selection.map(item => [selectionKey(item), item]))) {
    const order = current.get(key);
    if (!order || !deliveryFollowUp(order).canSend) {
      results.push({ label: key, reason: 'ORDER_UNAVAILABLE' });
      continue;
    }
    const rawPhone = String(order.customer_phone || '').trim();
    const phone = db.normalizePhone(rawPhone);
    const label = order.source === 'bot' ? crmOrderLabel(order.id)
      : normalizeOrderLabel(order.shopify_name) || `#${order.id}`;
    if (!/^\+?[\d ()-]+(?:@s\.whatsapp\.net)?$/i.test(rawPhone) || !/^[1-9]\d{7,14}$/.test(phone)) {
      results.push({ label, reason: 'NO_PHONE' });
      continue;
    }
    if (!groups.has(phone)) groups.set(phone, []);
    groups.get(phone).push({ ...order, label });
  }

  for (const [phone, orders] of groups) {
    const label = orders.map(order => order.label).join(', ');
    const recorded = orders.map(order => ({ source: order.source, id: order.id, state: orderState(order) }))
      .sort((a, b) => selectionKey(a).localeCompare(selectionKey(b)));
    const key = 'delivery-follow-up:' + createHash('sha256').update(JSON.stringify([day, recorded])).digest('hex');
    const kind = orders.every(order => deliveryFollowUp(order).pending) ? 'delivery_follow_up_pending' : 'delivery_follow_up';
    try {
      const result = await notices.send(orgId, { phone, customerName: orders[0].customer_name, orderName: label }, {
        kind, respectSendingHours: true, queueRef: { key, deliveryFollowUpOrders: recorded }, io,
      });
      results.push({ label, queued: result.queued, sent: result.sent });
    } catch (error) {
      results.push({ label, reason: error.code || 'QUEUE_FAILED' });
    }
  }
  return results;
}

module.exports = { MAX_ORDERS, deliveryFollowUp, validSelection, stillCurrent, enqueue, enabled: notices.enabled };
