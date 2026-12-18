const { randomUUID } = require('node:crypto');
const router = require('express').Router();
const { getPool } = require('../db/database');
const { requireRole } = require('../middleware/auth');
const { openInstallmentBalance, recordInstallmentInTransaction } = require('../services/order-installments');
const { normalizeOrderLabel } = require('../utils/order-reference');
const { shippingObject } = require('../utils/address-details');

const today = "(NOW() AT TIME ZONE 'America/Santiago')::date";
const managers = requireRole('owner', 'admin', 'supervisor', 'coordinador');
const drivers = requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor');
const error = (status, message) => Object.assign(new Error(message), { status });
const routeDate = "(COALESCE(r.started_at, r.sent_at, r.created_at) AT TIME ZONE 'America/Santiago')::date";
const activeToday = `r.status IN ('draft','sent','in_progress') AND r.driver_user_id IS NOT NULL AND ${routeDate} = ${today}`;

function orderReference(input) {
  const { source, id } = input;
  const key = String(id ?? '');
  if (!['bot','shopify'].includes(source) || !/^[1-9]\d{0,29}$/.test(key)
      || (source === 'bot' && Number(key) > 2147483647)) throw error(400, 'Pedido inválido.');
  return { source, key, stopKey: `${source}_${key}` };
}

async function getOrder(client, orgId, ref, lock = false) {
  const { source, key } = ref;
  const { rows: [order] } = await client.query(
    `SELECT * FROM ${source === 'bot' ? 'orders WHERE id' : 'shopify_orders WHERE shopify_order_id'}
     = $1 AND organization_id=$2 ${lock ? 'FOR UPDATE' : ''}`, [key, orgId]);
  if (!order) throw error(404, 'Pedido no encontrado.');
  return order;
}

async function lastDestination(pool, orgId, ref, order) {
  const { rows: [row] } = await pool.query(
    `SELECT stop
       FROM delivery_routes r
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(r.optimized_route)='array' AND r.optimized_route <> '[]'::jsonb THEN r.optimized_route
              WHEN jsonb_typeof(r.orders)='array' THEN r.orders ELSE '[]'::jsonb END
       ) stop
      WHERE r.organization_id=$1 AND r.stop_statuses->>$2 IN ('entregado','partial')
        AND (stop->>'source') || '_' || (stop->>'id')=$2
      ORDER BY COALESCE(r.stop_times->>$2, r.completed_at::text, r.created_at::text) DESC LIMIT 1`,
    [orgId, ref.stopKey]);
  const stop = row?.stop || {};
  const shipping = shippingObject(order.shipping_address);
  for (const address of [stop, shipping]) {
    if (address.lat != null && address.lng != null && Math.abs(Number(address.lat)) <= 90 &&
        Math.abs(Number(address.lng)) <= 180 && (Number(address.lat) || Number(address.lng))) {
      return `${address.lat}, ${address.lng}`;
    }
  }
  return stop.fullAddress || [stop.address || shipping.address1 || shipping.address, stop.city || shipping.city].filter(Boolean).join(', ');
}

function handle(handler, { transaction = false } = {}) {
  return async (req, res) => {
    let client;
    try {
      const pool = getPool();
      client = transaction ? await pool.connect() : pool;
      if (transaction) await client.query('BEGIN');
      const result = await handler(client, req);
      if (transaction) await client.query('COMMIT');
      res.json({ success: true, ...result });
    } catch (err) {
      if (transaction && client) await client.query('ROLLBACK').catch(() => {});
      if (!err.status) console.error('[Delivery/cash-collections]', err.message);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo procesar el cobro.' });
    } finally {
      if (transaction) client?.release();
    }
  };
}

router.get('/options', managers, handle(async (pool, req) => {
  const ref = orderReference(req.query);
  const order = await getOrder(pool, req.orgId, ref);
  const [balance, destination, routes, scheduled] = await Promise.all([
    openInstallmentBalance(pool, req.orgId, ref.source, ref.key, order),
    lastDestination(pool, req.orgId, ref, order),
    pool.query(`SELECT r.id, r.name, COALESCE(u.name,r.driver_name) AS driver_name FROM delivery_routes r
      JOIN users u ON u.id=r.driver_user_id AND u.organization_id=r.organization_id
      WHERE r.organization_id=$1 AND ${activeToday} ORDER BY r.started_at DESC NULLS LAST, r.sent_at DESC`, [req.orgId]),
    pool.query(`SELECT c.id, c.route_id, r.name AS route_name FROM delivery_cash_collections c
      JOIN delivery_routes r ON r.id=c.route_id AND r.organization_id=c.organization_id
      WHERE c.organization_id=$1 AND c.source=$2 AND c.order_id=$3 AND c.status='pending'
      AND r.status <> 'cancelled' AND ${routeDate} = ${today}`, [req.orgId, ref.source, ref.key]),
  ]);
  return { balance, destination, routes: routes.rows, scheduled: scheduled.rows[0] || null };
}));

router.post('/', managers, handle(async (client, req) => {
  const ref = orderReference(req.body);
  const routeId = Number(req.body.routeId);
  const destination = typeof req.body.destination === 'string' ? req.body.destination.trim() : '';
  if (!Number.isInteger(routeId) || routeId < 1 || routeId > 2147483647 || !destination || destination.length > 300)
    throw error(400, 'Selecciona la ruta y confirma la dirección o el pin.');
  const { rows: [route] } = await client.query(
    `SELECT r.id FROM delivery_routes r WHERE r.id=$1 AND r.organization_id=$2 AND ${activeToday} FOR UPDATE`,
    [routeId, req.orgId]);
  if (!route) throw error(409, 'La ruta debe estar asignada y abierta para hoy.');
  const order = await getOrder(client, req.orgId, ref, true);
  const balance = await openInstallmentBalance(client, req.orgId, ref.source, ref.key, order);
  await client.query(`UPDATE delivery_cash_collections c SET status='not_collected', resolved_at=NOW()
    FROM delivery_routes r WHERE r.id=c.route_id AND r.organization_id=c.organization_id
    AND c.organization_id=$1 AND c.source=$2 AND c.order_id=$3 AND c.status='pending'
    AND (r.status='cancelled' OR ${routeDate} < ${today})`, [req.orgId, ref.source, ref.key]);
  const { rows: [previous] } = await client.query(
    `SELECT * FROM delivery_cash_collections WHERE organization_id=$1 AND source=$2 AND order_id=$3 AND status='pending'`,
    [req.orgId, ref.source, ref.key]);
  if (previous) {
    if (previous.route_id === routeId && previous.destination === destination) return { collection: previous };
    throw error(409, 'El pedido ya tiene un cobro agendado.');
  }
  const label = normalizeOrderLabel(order.order_number || order.name, ref.source, ref.key) || `#${ref.key}`;
  const { rows: [collection] } = await client.query(
    `INSERT INTO delivery_cash_collections (id,organization_id,route_id,source,order_id,order_label,customer_name,destination,scheduled_balance)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [randomUUID(), req.orgId, routeId, ref.source, ref.key, label, order.customer_name || 'Cliente', destination, balance]);
  return { collection };
}, { transaction: true }));

router.patch('/:id', drivers, handle(async (client, req) => {
  const id = req.params.id;
  const amount = req.body.amount;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
      || !Number.isSafeInteger(amount) || amount < 0 || amount > 2147483647)
    throw error(400, 'Ingresa un monto válido.');
  const constraints = req.role === 'repartidor' ? req.userId : null;
  const { rows: [item] } = await client.query(
    `SELECT c.*, r.status AS route_status, r.driver_user_id, u.name AS driver_name
       FROM delivery_cash_collections c JOIN delivery_routes r ON r.id=c.route_id AND r.organization_id=c.organization_id
       LEFT JOIN users u ON u.id=r.driver_user_id AND u.organization_id=r.organization_id
      WHERE c.organization_id=$1 AND c.id=$2 AND ($3::int IS NULL OR r.driver_user_id=$3)
      FOR UPDATE OF r`, [req.orgId,id,constraints]);
  if (!item) throw error(404, 'Cobro no encontrado.');
  if (item.status !== 'pending') {
    if (Number(item.collected_amount) === amount) return { collection: item };
    throw error(409, 'Esta visita ya fue registrada.');
  }
  if (['cancelled','draft'].includes(item.route_status) || !item.driver_user_id) throw error(409, 'La ruta no está disponible.');
  const payment = amount > 0 ? await recordInstallmentInTransaction(client, req.orgId, req.userId, {
    source: item.source, id: item.order_id, amount, method: 'efectivo', requestId: id,
  }) : null;
  const { rows: [collection] } = await client.query(
    `UPDATE delivery_cash_collections SET status=$1, collected_amount=$2, resolved_at=NOW(),
        receiver_id=$3, receiver_name=$4 WHERE id=$5 RETURNING *`,
    [amount ? 'collected' : 'not_collected', amount, amount ? item.driver_user_id : null, amount ? item.driver_name : null, id]);
  return { collection, balance: payment?.balance };
}, { transaction: true }));

module.exports = router;
