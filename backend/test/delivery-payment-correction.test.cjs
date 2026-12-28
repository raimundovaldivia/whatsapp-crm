const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');
const { summarize } = require('../src/services/cash-register');

test('a driver can correct a delivered order from route history and remove it from collection', async () => {
  const engine = new PGlite();
  const query = async (sql, params) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    return params?.length ? engine.query(sql, params) : (await engine.exec(sql)).at(-1);
  };
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }

  try {
    await engine.exec(`
      CREATE TABLE orders (
        id int, organization_id int, status text, total_price numeric, payment_method text,
        payment_cash_amount int, payment_transfer_amount int, delivered_at timestamp,
        payment_marked_at timestamp, updated_at timestamp, payment_record_source text
      );
      CREATE TABLE shopify_orders (
        id int, organization_id int, shopify_order_id text, crm_status text, financial_status text,
        total_price numeric, payment_method text, payment_cash_amount int, payment_transfer_amount int,
        payment_marked_at timestamp, updated_at timestamp, payment_record_source text
      );
      CREATE TABLE delivery_routes (
        id int, organization_id int, name text, status text, driver_user_id int,
        orders jsonb, stop_statuses jsonb, stop_payments jsonb, stop_payment_amounts jsonb
      );
      CREATE TABLE payment_proofs (organization_id int, order_id int, order_ids int[], status text, bank_movement_id int);
      CREATE TABLE bank_movements (organization_id int, status text, matched_orders jsonb);
      INSERT INTO orders(id,organization_id,status,total_price,payment_method,payment_transfer_amount,delivered_at)
        VALUES(1,1,'entregado',15000,'transferencia',15000,'2026-12-17 10:00');
      INSERT INTO shopify_orders(id,organization_id,shopify_order_id,crm_status,financial_status,total_price,payment_method)
        VALUES(1,1,'1001','entregado','pending',8000,'transferencia');
      INSERT INTO delivery_routes(id,organization_id,name,status,driver_user_id,orders,stop_statuses,stop_payments)
        VALUES(1,1,'Ruta A','completed',7,
          '[{"source":"bot","id":1},{"source":"shopify","id":"1001"}]',
          '{"bot_1":"entregado","shopify_1001":"partial"}',
          '{"bot_1":"transferencia","shopify_1001":"transferencia"}');
    `);
    const router = load('src/routes/delivery.js', {
      '../db/database': { getPool: () => new Pool() },
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    });
    const correct = async (overrides = {}) => {
      const res = response();
      await handler(router, 'patch', '/routes/:id/correct-stop-payment')({
        orgId: 1, userId: 7, role: 'repartidor', params: { id: '1' },
        body: { stopKey: 'bot_1', previousPaymentMethod: 'transferencia', paymentMethod: 'efectivo' },
        ...overrides,
      }, res);
      return res;
    };

    assert.equal((await correct({ userId: 8 })).code, 404);
    assert.equal((await correct({ orgId: 2 })).code, 404);
    const corrected = await correct();
    assert.equal(corrected.code, 200, JSON.stringify(corrected.body));
    assert.equal((await correct()).code, 200, 'retry after a lost response');
    const { rows: [order] } = await query('SELECT *, delivered_at::text AS delivered_stamp FROM orders WHERE id = 1');
    assert.equal(order.status, 'paid');
    assert.equal(Number(order.payment_cash_amount), 15000);
    assert.equal(Number(order.payment_transfer_amount), 0);
    assert.equal(order.delivered_stamp, '2026-12-17 10:00:00');

    const shopify = await correct({
      body: { stopKey: 'shopify_1001', previousPaymentMethod: 'transferencia', paymentMethod: 'efectivo' },
    });
    assert.equal(shopify.code, 200, JSON.stringify(shopify.body));
    const { rows: [shop] } = await query('SELECT * FROM shopify_orders WHERE id = 1');
    assert.equal(shop.financial_status, 'paid');
    assert.equal(Number(shop.payment_cash_amount), 8000);

    const { rows: [route] } = await query('SELECT * FROM delivery_routes WHERE id = 1');
    assert.equal(route.status, 'completed');
    assert.deepEqual(route.stop_statuses, { bot_1: 'entregado', shopify_1001: 'partial' });
    assert.deepEqual(route.stop_payment_amounts, { bot_1: { cash: 15000, transfer: 0 }, shopify_1001: { cash: 8000, transfer: 0 } });

    const cash = summarize([{ ...route, completed_at: '2026-12-17T15:00:00Z' }], [
      { ...order, source: 'bot' }, { ...shop, id: shop.shopify_order_id, source: 'shopify' },
    ], [], '2026-12-17', '2026-12-17');
    assert.equal(cash.byDriver[0].cash, 23000);

    const reversed = await correct({
      body: { stopKey: 'bot_1', previousPaymentMethod: 'efectivo', paymentMethod: 'transferencia' },
    });
    assert.equal(reversed.code, 200, JSON.stringify(reversed.body));
    assert.equal((await query('SELECT status FROM orders WHERE id = 1')).rows[0].status, 'entregado');
    await query("UPDATE orders SET status = 'paid' WHERE id = 1");
    assert.equal((await correct()).code, 409, 'a verified transfer cannot be reclassified by the driver');
  } finally {
    await engine.close();
  }
});
