const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');

test('quita la marca manual sin perder la entrega ni revertir pagos respaldados', async t => {
  const pool = new PGlite();
  t.after(() => pool.close());
  class Pool {
    async connect() { return { query: sql => pool.exec(sql), release() {} }; }
    async end() {}
  }
  const { setupDatabase } = load('src/db/setup.js', { pg: { Pool } });
  await setupDatabase();
  await pool.exec(`
    INSERT INTO organizations (id, name, slug) VALUES (1, 'Tienda', 'tienda'), (2, 'Otra', 'otra');
    INSERT INTO conversations (id, organization_id, phone_number) VALUES (10, 1, '56911111111');
    INSERT INTO orders (id, organization_id, status, items, total_price, delivered_at) VALUES
      (101, 1, 'sent', '[]', '1000', NULL),
      (102, 1, 'entregado', '[]', '1000', '2026-12-01 12:00:00'),
      (103, 1, 'paid', '[]', '1000', NULL),
      (104, 1, 'paid', '[]', '1000', NULL),
      (105, 1, 'paid', '[]', '1000', NULL),
      (106, 2, 'paid', '[]', '1000', NULL),
      (107, 1, 'paid', '[]', '1000', NULL),
      (108, 1, 'paid', '[]', '1000', NULL),
      (109, 1, 'paid', '[]', '1000', NULL);
    UPDATE orders SET shopify_order_id = '12345' WHERE id = 108;
    UPDATE orders SET payment_method = 'transferencia', payment_marked_at = NOW() WHERE id = 102;
    INSERT INTO payment_proofs (organization_id, conversation_id, order_id, media_id, status)
      VALUES (1, 10, 103, 'test-media', 'verified');
    INSERT INTO bank_movements (organization_id, movement_key, date, kind, amount, status, matched_orders)
      VALUES (1, 'test-movement', '2026-12-01', 'abono', 1000, 'matched', '[{"source":"bot","id":"104"}]');
    INSERT INTO delivery_routes (id, organization_id, name, status, orders, stop_statuses, stop_payments, started_at) VALUES
      (10, 1, 'Cerrada', 'completed', '[{"source":"bot","id":105}]', '{"bot_105":"entregado"}', '{"bot_105":"efectivo"}', NULL),
      (11, 1, 'Activa', 'in_progress', '[{"source":"bot","id":107}]', '{}', '{}', '2026-12-01 12:00:00');
  `);
  const handlers = {};
  const router = Object.fromEntries(['get', 'post', 'put', 'delete', 'patch', 'use'].map(method =>
    [method, (path, handler) => { handlers[method + path] = handler; }]
  ));
  load('src/routes/orders.js', {
    express: { Router: () => router },
    '../db/database': { getPool: () => ({
      query: (sql, params) => pool.query(sql, params),
      connect: async () => ({ query: (sql, params) => pool.query(sql, params), release() {} }),
    }) },
    '../services/payment-collection': {},
    '../services/delivery-items': {},
    '../services/delivery-follow-up': { deliveryFollowUp: () => ({}) },
    '../middleware/auth': { requireAuth() {}, requireRole() {} },
  });
  async function patch(id, action) {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.body = data; } };
    await handlers[`patch/:id/${action}`]({ params: { id: String(id) }, body: { status: 'paid' }, orgId: 1 }, res);
    return res;
  }

  assert.equal((await patch(101, 'status')).body.data.payment_previous_status, 'sent');
  assert.equal((await patch(101, 'status')).body.data.payment_previous_status, 'sent');
  await setupDatabase();
  assert.equal((await pool.query('SELECT delivered_at FROM orders WHERE id = 101')).rows[0].delivered_at, null);
  assert.equal((await patch(101, 'unmark-paid')).body.data.status, 'sent');
  assert.equal((await patch(101, 'unmark-paid')).body.data.status, 'sent');

  assert.equal((await patch(102, 'status')).body.data.status, 'paid');
  const delivered = (await patch(102, 'unmark-paid')).body.data;
  assert.equal(delivered.status, 'entregado');
  assert.equal(delivered.payment_method, 'transferencia');
  assert.equal(delivered.delivered_at.toISOString().slice(0, 10), '2026-12-01');

  for (const id of [103, 104, 105, 108]) assert.equal((await patch(id, 'unmark-paid')).code, 409);
  assert.equal((await patch(106, 'unmark-paid')).code, 404);
  assert.equal((await patch(107, 'unmark-paid')).body.data.status, 'en_camino');
  assert.equal((await patch(109, 'unmark-paid')).body.data.status, 'nuevo');
});
