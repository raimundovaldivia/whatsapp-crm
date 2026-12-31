const { test } = require('node:test');
const assert = require('node:assert/strict');
const { deliveryVisitStops, groupDeliveryOrders, deliveryBalance } = require('../src/services/delivery-visits');
const { summarize } = require('../src/services/cash-register');

const date = '2026-12-22';
const order = (id, extra = {}) => ({
  id, source: 'bot', phone: '+56 9 4000 0000', address: 'Calle Los Aromos 125', city: 'La Serena',
  deliveryDate: date, orderName: '#DR-' + id, customerName: 'Laura',
  totalPrice: 8792, amountDue: 8792, items: [{ name: 'Huevos', quantity: 1 }], ...extra,
});

test('la parada conserva cada pedido y cobra solo los saldos pendientes', () => {
  const members = [
    order(1245),
    order(1244, { phone: '940000000', totalPrice: 10000, amountDue: deliveryBalance(10000, false, 2000), items: [{ name: 'Queso', quantity: 1 }] }),
    order(1243, { source: 'shopify', totalPrice: 4500, amountDue: deliveryBalance(4500, true, 0), prepaid: true }),
  ];
  const [visit, another] = deliveryVisitStops([...members, order(1242, { phone: '56940000001' })]);
  assert.equal(visit.totalPrice, 23292);
  assert.equal(visit.amountDue, 16792);
  assert.deepEqual(visit.visitOrderKeys, ['bot_1245', 'bot_1244', 'shopify_1243']);
  assert.equal(visit.items.length, 3);
  assert.equal(another.stopNumber, 2);

  const [remaining] = deliveryVisitStops(members, { bot_1245: 'entregado' });
  assert.deepEqual(remaining.visitOrderKeys, ['bot_1244', 'shopify_1243']);
  assert.equal(remaining.amountDue, 8000);
  assert.equal(remaining.id, 1244);
});

test('requiere revisar otro domicilio, departamento o día del mismo cliente', () => {
  for (const difference of [{ address: 'Calle Los Aromos 126' }, { address2: 'Depto. 15' }, { deliveryDate: '2026-12-23' }]) {
    const orders = [order(1), order(2, difference)];
    assert.throws(() => groupDeliveryOrders(orders, { strict: true, date }), { status: 409 });
    assert.equal(groupDeliveryOrders(orders, { date }).length, 2);
  }
  assert.equal(groupDeliveryOrders([order(1), order(2, { source: 'return' })], { strict: true, date }).length, 2);
  assert.equal(groupDeliveryOrders([order(1, { phone: '' }), order(2, { phone: '' })], { strict: true, date }).length, 2);
});

test('la rendición presenta un efectivo por visita y conserva el detalle por pedido', () => {
  const at = date + 'T17:00:00Z';
  const totals = [8792, 10000, 4500];
  const members = totals.map((totalPrice, index) => order(index + 1, { totalPrice }));
  const route = {
    id: 45, orders: members, driver_user_id: 1, driver_name: 'Fer',
    stop_statuses: { bot_1: 'entregado', bot_2: 'entregado', bot_3: 'entregado' },
    stop_times: { bot_1: at, bot_2: at, bot_3: at },
    stop_payments: { bot_1: 'efectivo', bot_2: 'efectivo', bot_3: 'prepaid' },
    stop_payment_amounts: {
      bot_1: { cash: 8792, visitKey: 'bot_1' },
      bot_2: { cash: 8000, visitKey: 'bot_1' },
      bot_3: { cash: 0, visitKey: 'bot_1' },
    },
  };
  const result = summarize([route], [], [], date, date);
  assert.equal(result.cash, 16792);
  assert.equal(result.receipts.length, 1);
  assert.deepEqual(result.receipts[0].orders.map(entry => entry.cash), [8792, 8000]);
  assert.equal(result.byDriver[0].deliveries, 1);
  assert.equal(result.byDriver[0].cashDeliveries, 1);
});
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('confirmar una visita actualiza todos los pedidos en una transacción y rechaza saldos desactualizados', async () => {
  const engine = new PGlite();
  let failOrder = false;
  const notices = [];
  let automaticCharges = 0;
  const query = async (sql, params) => {
    if (failOrder && /UPDATE orders\s+SET status/.test(sql) && params[1] === 2) throw new Error('simulated update failure');
    if (sql.includes('INSERT INTO delivery_customer_events')) return { rows: [{ id: 1 }] };
    const result = params?.length ? await engine.query(sql, params) : (await engine.exec(sql)).at(-1);
    return { ...result, rowCount: result.affectedRows ?? result.rows?.length ?? 0 };
  };
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  try {
    await engine.exec(`
      CREATE TABLE delivery_routes (
        id int PRIMARY KEY, organization_id int, status text, driver_user_id int, orders jsonb,
        stop_statuses jsonb DEFAULT '{}', stop_payments jsonb, stop_payment_amounts jsonb,
        stop_notes jsonb, stop_extras jsonb, stop_partial_deliveries jsonb, stop_times jsonb,
        completed_at timestamptz
      );
      CREATE TABLE orders (
        id int PRIMARY KEY, organization_id int, status text, total_price numeric,
        delivered_at timestamptz, updated_at timestamptz, last_attempt_at timestamptz,
        last_attempt_status text, payment_method text, payment_cash_amount numeric, payment_transfer_amount numeric,
        payment_marked_at timestamptz, payment_record_source text, delivery_date date, delivery_note text, conversation_id int
      );
      CREATE TABLE order_installments (organization_id int, source text, order_id text, amount int);
      CREATE TABLE conversations (
        organization_id int, phone_number text, delivery_state text, delivery_route_id int,
        delivery_stop_key text, updated_at timestamptz
      );
      INSERT INTO orders (id, organization_id, status, total_price)
      VALUES (1, 1, 'en_camino', 8792), (2, 1, 'en_camino', 10000), (3, 1, 'paid', 4500);
      INSERT INTO order_installments VALUES (1, 'bot', '2', 2000), (2, 'bot', '2', 4000);
    `);
    await query(`INSERT INTO delivery_routes(id, organization_id, status, driver_user_id, orders)
      VALUES (1, 1, 'in_progress', 12, $1::jsonb)`, [JSON.stringify([order(1), order(2), order(3)])]);
    const router = load('src/routes/delivery.js', {
      '../db/database': { getPool: () => new Pool(), normalizePhone: value => String(value || '').replace(/\D/g, '') },
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
      './order-returns': noop,
      './delivery-cash-collections': noop,
      '../services/delivery-items': { routeItems: noop },
      '../services/customer-delivery-location': { saveMissingCustomerLocation: async () => {} },
      '../services/order-notices': {
        enabled: async () => true,
        send: async (orgId, _stop, options) => {
          assert.equal(orgId, 1);
          notices.push(options);
          return { queued: true };
        },
      },
      '../services/payment-collection': {
        getChargeSettings: async () => ({ autoSendOnTransfer: true }),
        getOrderForCharge: async () => ({ source: 'bot', id: 2 }),
        sendChargeRequest: async () => { automaticCharges++; return { ok: true }; },
        getCustomerReviewableProofs: async () => new Map(),
        getPendingCharges: async orgId => {
          assert.equal(orgId, 1);
          const { rows } = await engine.query("SELECT id FROM orders WHERE status = 'entregado' AND payment_method = 'transferencia'");
          assert.deepEqual(rows.map(row => row.id), [2]);
          return [
            { source: 'bot', id: 2, total_price: 8000 },
            { source: 'bot', id: 99, total_price: 14000 },
          ];
        },
      },
    });
    const submit = async (body = {}, scope = {}) => {
      const res = response();
      await handler(router, 'patch', '/routes/:id/stops')({
        orgId: 1, role: 'repartidor', userId: 12, params: { id: '1' }, ...scope,
        body: { stopKey: 'bot_1', status: 'entregado', paymentMethod: 'efectivo',
          visitOrderKeys: ['bot_1', 'bot_2', 'bot_3'], expectedDue: 16792, ...body },
      }, res);
      return res;
    };
    assert.equal((await submit({}, { orgId: 2 })).code, 404);
    assert.equal((await submit({}, { userId: 13 })).code, 404);
    assert.equal((await submit({ visitOrderKeys: ['bot_1', 'bot_2'] })).code, 409);
    assert.equal((await submit({ expectedDue: 23292 })).code, 409);
    failOrder = true;
    assert.equal((await submit()).code, 500);
    assert.deepEqual((await engine.query('SELECT stop_statuses FROM delivery_routes')).rows[0].stop_statuses, {});
    assert.equal((await engine.query('SELECT COUNT(*)::int AS marked FROM orders WHERE delivered_at IS NOT NULL')).rows[0].marked, 0);
    failOrder = false;
    const saved = await submit({ paymentMethod: 'mixto', paymentCashAmount: 8792, paymentTransferAmount: 8000 });
    assert.equal(saved.code, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.routeStatus, 'completed');
    assert.equal(saved.body.stopPaymentAmounts.bot_1.cash, 8792);
    assert.equal(saved.body.stopPaymentAmounts.bot_2.transfer, 8000);
    assert.equal(saved.body.stopPayments.bot_3, 'prepaid');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].paymentMethod, 'mixto');
    assert.equal(notices[0].transferBalance, 8000);
    assert.equal(automaticCharges, 0);
    assert.equal(saved.body.autoCharge, null);
    assert.equal((await engine.query('SELECT COUNT(*)::int AS marked FROM orders WHERE delivered_at IS NOT NULL')).rows[0].marked, 3);
    assert.equal((await submit()).code, 409);

    for (const paymentMethod of ['tarjeta_debito', 'tarjeta_credito']) {
      await engine.exec(`UPDATE delivery_routes SET status='in_progress', stop_statuses='{}', stop_payments='{}', stop_payment_amounts='{}';
        UPDATE orders SET status='en_camino', payment_method=NULL, delivered_at=NULL WHERE id IN (1, 2);`);
      const card = await submit({ paymentMethod });
      assert.equal(card.code, 200, JSON.stringify(card.body));
      assert.deepEqual(card.body.stopPayments, { bot_1: paymentMethod, bot_2: paymentMethod, bot_3: 'prepaid' });
      const { rows } = await engine.query('SELECT status, payment_method, payment_cash_amount, payment_transfer_amount FROM orders WHERE id IN (1,2)');
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.status, 'paid');
        assert.equal(row.payment_method, paymentMethod);
        assert.equal(Number(row.payment_cash_amount), 0);
        assert.equal(Number(row.payment_transfer_amount), 0);
      }
    }
    assert.equal(automaticCharges, 0);
  } finally {
    await engine.close();
  }
});
