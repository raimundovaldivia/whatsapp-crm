const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { PGlite } = require(process.env.RESEL_TEST_PGLITE || '@electric-sql/pglite');

const paymentHistory = require('../src/services/order-payment-history');

test('Cobranza revierte solo la marcación seleccionada y conserva los respaldos', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE organizations (id integer PRIMARY KEY);
    INSERT INTO organizations VALUES (1), (2);
    CREATE TABLE conversations (id integer, organization_id integer, contact_name text, phone_number text);
    CREATE TABLE orders (
      id integer PRIMARY KEY, organization_id integer, status text, shopify_order_id text,
      created_at timestamp DEFAULT NOW(), updated_at timestamp DEFAULT NOW(), delivered_at timestamp,
      payment_method text DEFAULT 'transferencia', payment_previous_status text, payment_record_source text,
      payment_marked_at timestamp, payment_marked_by integer, payment_cash_amount numeric,
      payment_transfer_amount numeric, total_price numeric DEFAULT 18063, dispatch_details jsonb,
      last_attempt_status text, delivery_date date
    );
    CREATE TABLE shopify_orders (
      shopify_order_id text PRIMARY KEY, organization_id integer, financial_status text, crm_status text,
      payment_method text DEFAULT 'transferencia', payment_previous_status text, payment_record_source text,
      payment_marked_at timestamp, payment_marked_by integer, payment_cash_amount numeric,
      payment_transfer_amount numeric, total_price numeric DEFAULT 18063, dispatch_details jsonb,
      delivered_at timestamp, updated_at timestamp DEFAULT NOW()
    );
    CREATE TABLE payment_proofs (
      organization_id integer, order_id integer, order_ids integer[], status text, bank_movement_id integer, verification_method text
    );
    CREATE TABLE bank_movements (organization_id integer, status text, matched_orders jsonb);
    CREATE TABLE delivery_routes (
      id integer, organization_id integer, status text, stop_statuses jsonb, stop_payments jsonb, orders jsonb
    );
    INSERT INTO orders (id, organization_id, status, delivered_at) VALUES
      (1, 1, 'entregado', '2026-12-09 13:00'), (2, 2, 'entregado', '2026-12-09 13:00'),
      (3, 1, 'entregado', NULL), (4, 1, 'entregado', NULL), (5, 1, 'paid', '2026-12-09 13:00');
    UPDATE orders SET payment_previous_status='entregado', payment_marked_at='2026-12-09 13:10'
      WHERE id=5;
    INSERT INTO shopify_orders (shopify_order_id, organization_id, financial_status, crm_status, delivered_at)
      VALUES ('gid://shopify/Order/42', 1, 'partially_paid', 'entregado', '2026-12-09 13:00');
    INSERT INTO payment_proofs (organization_id, order_id, status, bank_movement_id, verification_method) VALUES
      (1, 1, 'pending', NULL, NULL), (1, 1, 'verified', NULL, 'chat_installment'),
      (1, 3, 'verified', 12, NULL);
    INSERT INTO delivery_routes VALUES
      (20, 1, 'completed', '{"bot_4":"entregado"}', '{"bot_4":"efectivo"}', '[]');
  `);
  await db.exec(paymentHistory.PAYMENT_HISTORY_SCHEMA);
  const handlers = new Map();
  const router = {
    use() {}, get() {}, post() {}, delete() {},
    patch(route, handler) { handlers.set(route, handler); },
  };
  const stubs = {
    express: { Router: () => router },
    '../db/database': { getPool: () => ({ connect: async () => ({
      query: db.query.bind(db), release() {},
    }) }) },
    '../middleware/auth': { requireRole: () => () => {} },
    '../services/order-payment-history': paymentHistory,
    '../services/delivery-follow-up': { deliveryFollowUp: () => null },
    '../services/order-installments': { installmentTotal: async () => 7000, transferAmount: () => 18063 },
    '../utils/payment-breakdown': require('../src/utils/payment-breakdown'),
  };
  const route = fs.readFileSync(path.join(__dirname, '../src/routes/orders.js'), 'utf8');
  vm.runInNewContext(route, { require: name => stubs[name] || {}, module: {}, console });

  async function invoke(handler, request) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; } };
    await handlers.get(handler)({ orgId: 1, userId: 8, ...request }, res);
    return res;
  }

  const mark = (source, id) => invoke('/history-payment', { body: { source, id, paymentMethod: 'transferencia' } });
  const reset = (id, paymentMark) => invoke('/:id/unmark-paid', {
    path: `/${id}/unmark-paid`, params: { id: String(id) }, body: { paymentMark },
  });
  const tokenFor = async id => (await db.query('SELECT payment_marked_at::text AS token FROM orders WHERE id=$1', [id])).rows[0].token;

  const marked = (await mark('bot', 1)).body.order;
  assert.equal(marked.status, 'paid');
  const token = await tokenFor(1);
  assert.equal((await reset(1, undefined)).statusCode, 409);
  assert.equal((await reset(1, 'marca anterior')).statusCode, 409);
  const restored = await reset(1, token);
  assert.equal(restored.body.data.status, 'entregado');
  assert.equal(restored.body.data.delivered_at.toISOString(), marked.delivered_at.toISOString());
  assert.equal(restored.body.data.payment_marked_at, null);
  assert.equal(restored.body.data.payment_method, 'transferencia');
  assert.equal(Number(restored.body.data.payment_transfer_amount), 18063);
  assert.equal((await reset(1, token)).statusCode, 200);
  assert.deepEqual((await db.query(
    "SELECT action FROM order_payment_history WHERE organization_id=1 AND source='bot' AND order_id='1' ORDER BY id"
  )).rows.map(row => row.action), ['marked', 'reset']);
  assert.equal((await db.query('SELECT * FROM payment_proofs WHERE order_id=1')).rows.length, 2);
  assert.equal((await reset(2, token)).statusCode, 404);

  for (const id of [3, 4]) {
    assert.equal((await mark('bot', id)).statusCode, 200);
    assert.equal((await reset(id, await tokenFor(id))).statusCode, 409);
  }

  const originalMark = await tokenFor(5);
  const existingAction = await invoke('/:id/unmark-paid', { params: { id: '5' } });
  assert.equal(existingAction.body.data.status, 'entregado');
  assert.equal(await tokenFor(5), originalMark);

  const shopifyId = 'gid://shopify/Order/42';
  assert.equal((await mark('shopify', shopifyId)).statusCode, 200);
  const shopifyMark = (await db.query('SELECT payment_marked_at::text AS token FROM shopify_orders')).rows[0].token;
  const resetShopify = () => invoke('/shopify/:id/unmark-paid', {
    path: '/shopify/gid%3A%2F%2Fshopify%2FOrder%2F42/unmark-paid',
    params: { id: shopifyId }, body: { paymentMark: shopifyMark },
  });
  await db.exec(`INSERT INTO bank_movements VALUES (1, 'matched', '[{"source":"shopify","id":"gid://shopify/Order/42"}]')`);
  assert.equal((await resetShopify()).statusCode, 409);
  await db.exec(`UPDATE bank_movements SET status='pending'`);
  const shopify = await resetShopify();
  assert.equal(shopify.body.data.financial_status, 'partially_paid');
  assert.equal(shopify.body.data.crm_status, 'entregado');
});
