const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const businessDate = require('../src/services/business-date');
const { deliveryPaymentBreakdown, orderIsPaid, paymentBreakdown } = require('../src/utils/payment-breakdown');
const { summarize } = require('../src/services/cash-register');

test('cash amounts preserve zero and leave legacy calls intact', () => {
  assert.deepEqual(deliveryPaymentBreakdown('efectivo', 14900, 11000), { cash: 11000, transfer: 0 });
  assert.deepEqual(deliveryPaymentBreakdown('efectivo', 14900, 0), { cash: 0, transfer: 0 });
  assert.deepEqual(paymentBreakdown('efectivo', 14900, 0), { cash: 14900, transfer: 0 });
  for (const value of [14901, -1, 0.5, '11000', null]) {
    assert.throws(() => deliveryPaymentBreakdown('efectivo', 14900, value), { status: 400 });
  }
});

test('cash corrections are scoped, transactional and replace the receipt with no delivery event', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE delivery_routes (id int, organization_id int, driver_user_id int, status text,
        orders jsonb, stop_statuses jsonb, stop_payments jsonb, stop_payment_amounts jsonb);
      CREATE TABLE orders (id int, organization_id int, total_price text, status text, payment_method text,
        payment_cash_amount int, payment_transfer_amount int, payment_record_source text, payment_marked_at timestamp,
        payment_marked_by int, updated_at timestamp, delivery_modified boolean, dispatch_details jsonb);
      CREATE TABLE payment_proofs (organization_id int, order_id int, order_ids int[], status text, bank_movement_id int);
      CREATE TABLE bank_movements (organization_id int, status text, matched_orders jsonb);
      CREATE TABLE users (id int, organization_id int, name text, email text, merged_into_user_id int);
      INSERT INTO orders VALUES (40, 2, '14900', 'paid', 'efectivo', 14900, 0, NULL, '2025-12-30', 5, NOW(), false, '{}');
      INSERT INTO users VALUES (7, 2, 'Receptor de prueba', NULL, NULL), (8, 3, 'Otra tienda', NULL, NULL);
      INSERT INTO delivery_routes VALUES (9, 2, 5, 'cancelled', '[{"source":"bot","id":40}]',
        '{"bot_40":"entregado"}', '{"bot_40":"efectivo"}', '{"bot_40":{"cash":14900,"transfer":0}}');
    `);
    const source = readFileSync(join(__dirname, '../src/routes/delivery.js'), 'utf8');
    const start = source.indexOf("router.patch('/routes/:id/correct-stop-payment'");
    const end = source.indexOf('\n});', start) + '\n});'.length;
    let handler;
    const router = { patch(_path, _roles, callback) { handler = callback; } };
    const client = { query: db.query.bind(db), release() {} };
    const setup = new Function('router', 'requireRole', 'getPool', 'splitStopKey', 'jsonList', 'orderKey',
      'businessDate', 'orderIsPaid', 'deliveryPaymentBreakdown', 'installmentTotal', source.slice(start, end));
    setup(router, () => {}, () => ({ connect: async () => client }), key => key.split('_'), rows => rows,
      row => row.source + '_' + row.id, businessDate, orderIsPaid, deliveryPaymentBreakdown, async () => 0);
    const base = { stopKey: 'bot_40', paymentMethod: 'efectivo', previousPaymentMethod: 'efectivo',
      paymentCashAmount: 11000, expectedTotal: 14900 };
    async function call(body, role = 'owner', orgId = 2, userId = 5) {
      const res = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
      await handler({ params: { id: '9' }, body, role, orgId, userId }, res);
      return res;
    }
    const administration = { cashPaidOn: '2025-12-29', receivedBy: 7, agreedPrice: true, reason: 'Precio acordado' };
    assert.equal((await call({ ...base, ...administration }, 'repartidor')).code, 403);
    assert.equal((await call(base, 'repartidor', 3)).code, 404);
    assert.equal((await call({ ...base, ...administration, receivedBy: 8 })).code, 400);
    assert.equal((await call({ ...base, expectedTotal: 14800 })).code, 409);
    const partial = await call(base, 'repartidor');
    assert.equal(partial.code, 200, JSON.stringify(partial.data));
    assert.equal(partial.data.cashBalance, 3900);
    assert.equal((await db.query('SELECT status FROM orders')).rows[0].status, 'entregado');
    const cashPaid = await call({ ...base, ...administration });
    assert.equal(cashPaid.code, 200, JSON.stringify(cashPaid.data));
    assert.equal(cashPaid.data.cashBalance, 0);
    assert.equal((await call({ ...base, ...administration, expectedTotal: 11000 })).code, 200);
    const [order] = (await db.query(`SELECT 'bot' AS source, id, status, total_price, payment_method,
      payment_cash_amount, dispatch_details, payment_marked_at AT TIME ZONE 'UTC' AS payment_marked_at FROM orders`)).rows;
    const [route] = (await db.query("SELECT *, '2025-12-30T00:00:00Z' as completed_at FROM delivery_routes")).rows;
    assert.equal(order.status, 'paid');
    assert.equal(order.total_price, '11000');
    assert.equal(order.payment_cash_amount, 11000);
    assert.equal(route.stop_payment_amounts.bot_40.cashCorrections.length, 2);
    const report = summarize([route], [order], [], '2025-12-29', '2025-12-30');
    assert.equal(report.receipts.length, 1);
    assert.equal(report.receipts[0].cash, 11000);
    assert.equal(report.receipts[0].day, '2025-12-29');
    assert.equal(report.receipts[0].driverId, 7);
  } finally {
    await db.close();
  }
});

test('the dispatch list loads the current payment for deliveries on cancelled routes', async () => {
  const route = {
    id: 9, status: 'cancelled', created_at: '2025-12-29T17:00:00Z',
    orders: [{ source: 'bot', id: 40, totalPrice: 14900 }, { source: 'bot', id: 41 }],
    stop_statuses: { bot_40: 'entregado' }, stop_payments: { bot_40: 'efectivo' },
    stop_payment_amounts: { bot_40: { cash: 11000, transfer: 0, cashDeclared: true } },
  };
  const pool = { async query(sql, args) {
    if (sql.includes('FROM delivery_routes')) return { rows: sql.includes("status <> 'draft'") ? [route] : [] };
    if (sql.includes('FROM orders WHERE')) {
      assert.deepEqual(args, [2, [40, 41]]);
      return { rows: [{ id: '40', total_price: '11000', status: 'paid', payment_method: 'efectivo' }] };
    }
    if (sql.includes('FROM delivery_cash_collections')) return { rows: [] };
    throw new Error('Unexpected query');
  } };
  const source = readFileSync(join(__dirname, '../src/routes/delivery.js'), 'utf8');
  const start = source.indexOf("router.get('/dispatches'");
  const end = source.indexOf('\n});', start) + '\n});'.length;
  let handler;
  const setup = new Function('router', 'requireRole', 'getPool', 'jsonList', 'collection',
    'normalizeOrderLabel', 'addressDetails', 'cashCollectionJson', source.slice(start, end));
  setup({ get(_path, _roles, callback) { handler = callback; } }, () => {}, () => pool, rows => rows || [],
    { getPendingCharges: async () => [] }, label => label, () => ({}), 'NULL');
  let result;
  await handler({ orgId: 2, query: { from: '2025-12-29', to: '2025-12-29' } }, {
    json(data) { result = data; },
    status(code) { throw new Error('Dispatch list failed: ' + code); },
  });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].total, 11000);
  assert.equal(result.rows[0].cash_balance, 0);
  assert.equal(result.rows[0].paid, true);
});
