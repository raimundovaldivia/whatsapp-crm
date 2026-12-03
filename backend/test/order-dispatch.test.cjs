const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');

test('registrar despacho separa la entrega del pago y actualiza la parada en la misma transacción', async t => {
  const pool = new PGlite();
  t.after(() => pool.close());
  class Pool {
    async connect() { return { query: sql => pool.exec(sql), release() {} }; }
    async end() {}
  }
  await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
  await pool.exec(`
    INSERT INTO organizations (id, name, slug) VALUES (1, 'Tienda', 'tienda'), (2, 'Otra', 'otra');
    INSERT INTO orders (id, organization_id, status, items, total_price, payment_method) VALUES
      (101, 1, 'paid', '[]', '1000', NULL),
      (102, 1, 'en_camino', '[]', '2000', 'efectivo'),
      (103, 1, 'por_despachar', '[]', '3000', NULL),
      (104, 2, 'por_despachar', '[]', '4000', NULL),
      (105, 1, 'cancelled', '[]', '5000', NULL),
      (106, 1, 'paid', '[]', '6000', 'transferencia');
    INSERT INTO shopify_orders (organization_id, shopify_order_id, crm_status, financial_status, total_price)
      VALUES (1, 'gid://shopify/Order/123', 'nuevo', 'pending', 1900);
    INSERT INTO delivery_routes (id, organization_id, name, status, orders) VALUES
      (10, 1, 'Ruta 10', 'in_progress', '[{"source":"bot","id":102}]'),
      (11, 1, 'Ruta 11', 'sent', '[{"source":"bot","id":"105"}]'),
      (12, 2, 'Ruta 12', 'sent', '[{"source":"bot","id":102}]');
  `);
  const handlers = {};
  const router = Object.fromEntries(['get', 'post', 'put', 'delete', 'patch', 'use'].map(method =>
    [method, (path, handler) => { handlers[method + path] = handler; }]
  ));
  load('src/routes/orders.js', {
    express: { Router: () => router },
    '../db/database': { getPool: () => ({ connect: async () => ({
      query: (sql, params) => pool.query(sql, params),
      release() {},
    }) }) },
    '../services/payment-collection': {},
    '../services/delivery-items': {},
    '../services/delivery-follow-up': { deliveryFollowUp: () => ({}) },
    '../middleware/auth': { requireAuth() {}, requireRole() {} },
  });
  async function dispatch(id, paymentMethod, source = 'bot') {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; } };
    await handlers['patch/mark-dispatched']({ body: { source, id, paymentMethod }, orgId: 1, userId: null }, res);
    return { code: res.statusCode, order: res.body?.data };
  }

  const prepaid = (await dispatch(101, 'transferencia')).order;
  assert.equal(prepaid.status, 'paid');
  assert.equal(Number(prepaid.payment_transfer_amount), 1000);
  assert.equal(+new Date((await dispatch(101, 'transferencia')).order.delivered_at), +new Date(prepaid.delivered_at));
  assert.equal((await dispatch(101, 'efectivo')).code, 409);
  assert.equal((await dispatch(106, 'efectivo')).code, 409);
  assert.equal((await dispatch(106, null)).order.payment_method, 'transferencia');

  const transfer = (await dispatch(102, 'transferencia')).order;
  assert.equal(transfer.status, 'entregado');
  assert.equal(transfer.payment_method, 'transferencia');
  assert.equal(transfer.payment_marked_at, null);
  const { rows: routes } = await pool.query('SELECT * FROM delivery_routes ORDER BY id');
  assert.equal(routes[0].status, 'completed');
  assert.equal(routes[0].stop_statuses.bot_102, 'entregado');
  assert.equal(routes[0].stop_payments.bot_102, 'transferencia');
  assert.equal(routes[1].status, 'sent');
  assert.equal(routes[2].status, 'sent');
  assert.equal((await dispatch(105, 'efectivo')).code, 409);
  assert.equal((await pool.query('SELECT status FROM delivery_routes WHERE id = 11')).rows[0].status, 'sent');

  const cash = (await dispatch(103, 'efectivo')).order;
  assert.equal(cash.status, 'paid');
  assert.ok(cash.payment_marked_at);
  assert.equal(Number(cash.payment_cash_amount), 3000);
  const shopify = (await dispatch('gid://shopify/Order/123', 'efectivo', 'shopify')).order;
  assert.equal(shopify.crm_status, 'entregado');
  assert.equal(shopify.financial_status, 'paid');
  assert.equal((await dispatch(104, 'efectivo')).code, 404);
  assert.equal((await dispatch(104, 'otro')).code, 400);
});
