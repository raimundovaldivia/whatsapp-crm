const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { PGlite } = require(process.env.RESEL_TEST_PGLITE || '@electric-sql/pglite');
const { summarize } = require('../src/services/cash-register');

const paymentHistory = require('../src/services/order-payment-history');

test('corregir el medio de pago actualiza Cobranza y la rendición en la misma transacción', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE organizations (id integer PRIMARY KEY);
    INSERT INTO organizations VALUES (1), (2);
    CREATE TABLE users (id integer, organization_id integer, name text, email text, merged_into_user_id integer);
    INSERT INTO users VALUES (7,1,'Caja',NULL,NULL), (9,2,'Otra tienda',NULL,NULL);
    CREATE TABLE conversations (id integer, organization_id integer, contact_name text, phone_number text);
    CREATE TABLE orders (
      id integer PRIMARY KEY, organization_id integer, status text, shopify_order_id text,
      delivered_at timestamp, created_at timestamp DEFAULT NOW(), updated_at timestamp DEFAULT NOW(),
      total_price numeric DEFAULT 60000,
      payment_method text DEFAULT 'efectivo', payment_previous_status text, payment_record_source text,
      payment_marked_at timestamp, payment_marked_by integer, payment_cash_amount numeric DEFAULT 60000,
      payment_transfer_amount numeric DEFAULT 0, dispatch_details jsonb
    );
    CREATE TABLE delivery_routes (
      id integer, organization_id integer, status text, stop_statuses jsonb,
      stop_payments jsonb, stop_payment_amounts jsonb, orders jsonb DEFAULT '[]'::jsonb
    );
    CREATE TABLE payment_proofs (organization_id integer, order_id integer, status text, bank_movement_id integer, verification_method text, order_ids integer[]);
    CREATE TABLE bank_movements (organization_id integer, status text, matched_orders jsonb);
    CREATE TABLE order_installments (organization_id integer, source text, order_id text, amount numeric);
    CREATE TABLE delivery_cash_collections (organization_id integer, source text, order_id text, status text, collected_amount integer);
    INSERT INTO orders (id, organization_id, status, delivered_at, payment_marked_at) VALUES
      (1206,1,'paid','2026-12-21 13:00','2026-12-21 13:00'),
      (1207,1,'paid','2026-12-21 13:00','2026-12-21 13:00'),
      (1208,1,'paid','2026-12-21 13:00','2026-12-21 13:00'),
      (1209,2,'paid','2026-12-21 13:00','2026-12-21 13:00'),
      (1210,1,'paid','2026-12-21 13:00','2026-12-21 13:00'),
      (1211,1,'paid','2026-12-21 13:00','2026-12-21 13:00'),
      (1212,1,'paid','2026-12-21 13:00','2026-12-21 13:00'),
      (1213,1,'paid','2026-12-21 13:00','2026-12-21 13:00');
    INSERT INTO orders (id, organization_id, status, delivered_at, payment_method, payment_cash_amount)
      VALUES (1214,1,'entregado','2026-12-21 13:00','otro',0);
    UPDATE orders SET payment_method='transferencia', payment_cash_amount=0, payment_transfer_amount=60000 WHERE id IN (1212,1213);
    INSERT INTO payment_proofs (organization_id, order_id, status, verification_method, order_ids)
      VALUES (1,1212,'verified','chat_payment',ARRAY[1212,1213]);
    UPDATE orders SET payment_record_source='installments' WHERE id=1211;
    INSERT INTO delivery_cash_collections VALUES (1,'bot','1210','collected',60000);
    INSERT INTO delivery_routes (id, organization_id, status, stop_statuses, stop_payments, stop_payment_amounts) VALUES
      (20,1,'completed','{"bot_1206":"entregado"}','{"bot_1206":"efectivo"}','{"bot_1206":{"cash":60000,"transfer":0}}'),
      (21,2,'completed','{"bot_1206":"entregado"}','{"bot_1206":"efectivo"}','{"bot_1206":{"cash":60000,"transfer":0}}');
    INSERT INTO bank_movements VALUES (1,'matched','[{"source":"bot","id":1207}]');
    INSERT INTO order_installments VALUES (1,'bot','1208',5000);
  `);
  await db.exec(paymentHistory.PAYMENT_HISTORY_SCHEMA);
  const handlers = new Map();
  const router = { use() {}, get() {}, post() {}, delete() {}, patch(route, handler) { handlers.set(route, handler); } };
  const stubs = {
    express: { Router: () => router },
    '../db/database': { getPool: () => ({ query: db.query.bind(db), connect: async () => ({ query: db.query.bind(db), release() {} }) }) },
    '../services/order-installments': { installmentTotal: async (client, org, source, id) => {
      const { rows: [result] } = await client.query(
        'SELECT COALESCE(SUM(amount), 0) AS amount FROM order_installments WHERE organization_id=$1 AND source=$2 AND order_id=$3',
        [org, source, id]
      );
      return Number(result.amount);
    } },
    '../middleware/auth': { requireRole: () => () => {} },
    '../services/order-payment-history': paymentHistory,
    '../services/delivery-follow-up': { deliveryFollowUp: () => null },
    '../services/business-date': require('../src/services/business-date'),
    '../utils/payment-breakdown': require('../src/utils/payment-breakdown'),
  };
  const code = fs.readFileSync(path.join(__dirname, '../src/routes/orders.js'), 'utf8');
  vm.runInNewContext(code, { require: name => stubs[name] || {}, module: {}, console });

  const orderFor = async id => (await db.query('SELECT *, updated_at::text AS version, payment_marked_at::text AS payment_mark FROM orders WHERE id=$1', [id])).rows[0];
  const routeFor = async id => (await db.query('SELECT * FROM delivery_routes WHERE id=$1', [id])).rows[0];
  async function edit(id, paymentMethod, version, paidOn, keepPending, receivedBy) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    const paymentVersion = version ?? (await orderFor(id)).version;
    await handlers.get('/history-payment-method')({ orgId: 1, userId: 8, body: { source: 'bot', id, paymentMethod, paymentVersion, paidOn, keepPending, receivedBy } }, res);
    assert.notEqual(res.statusCode, 500, JSON.stringify(res.body));
    return res.statusCode;
  }

  await db.exec(`UPDATE orders SET payment_method='otro', payment_cash_amount=0, payment_transfer_amount=0,
    status='entregado', payment_marked_at=NULL WHERE id=1206`);
  assert.equal(await edit(1206, 'transferencia', null, null, true), 200);
  assert.equal((await orderFor(1206)).status, 'entregado');
  assert.equal((await routeFor(20)).stop_payments.bot_1206, 'transferencia');
  assert.equal(await edit(1206, 'otro', null, null, true), 200);
  assert.equal((await orderFor(1206)).payment_marked_at, null);
  assert.equal((await routeFor(20)).stop_payments.bot_1206, 'otro');
  assert.equal(await edit(1206, 'efectivo'), 200);
  assert.equal(await edit(1206, 'otro', null, '2026-12-22'), 200);
  const other = await orderFor(1206);
  assert.equal(other.status, 'paid');
  assert.equal(Number(other.payment_cash_amount), 0);
  assert.equal(Number(other.payment_transfer_amount), 0);
  assert.equal(other.payment_marked_at.toISOString().slice(0, 10), '2026-12-22');
  assert.deepEqual((await routeFor(20)).stop_payment_amounts.bot_1206, { cash: 0, transfer: 0 });
  assert.equal(await edit(1206, 'efectivo'), 200);

  assert.equal(await edit(1214, 'efectivo', null, null, false, 7), 400);
  assert.equal(await edit(1214, 'efectivo', null, '2026-12-23', false, 9), 400);
  assert.equal((await orderFor(1214)).payment_method, 'otro');
  assert.equal(await edit(1214, 'efectivo', null, null, true), 200);
  assert.equal((await orderFor(1214)).status, 'entregado');
  assert.equal(await edit(1214, 'efectivo', null, '2026-12-23', false, 7), 200);
  const { rows: [received] } = await db.query("SELECT *, payment_marked_at AT TIME ZONE 'UTC' AS payment_marked_at, delivered_at AT TIME ZONE 'UTC' AS dispatched_at FROM orders WHERE id=1214");
  assert.equal(received.status, 'paid');
  assert.equal(received.payment_marked_at.toISOString(), '2026-12-23T12:00:00.000Z');
  assert.equal(received.dispatch_details.cashReceivedBy.id, 7);
  const receivedDay = summarize([], [{ ...received, source: 'bot' }], [], '2026-12-23', '2026-12-23');
  assert.equal(receivedDay.cash, 60000);
  assert.equal(receivedDay.receipts[0].driverId, 7);

  const before = await orderFor(1206);
  assert.equal(await edit(1206, 'transferencia'), 200);
  const pending = await orderFor(1206);
  assert.equal(pending.status, 'entregado');
  assert.equal(pending.payment_method, 'transferencia');
  assert.equal(pending.payment_marked_at, null);
  assert.equal(pending.delivered_at.toISOString(), before.delivered_at.toISOString());
  assert.deepEqual((await routeFor(20)).stop_payment_amounts.bot_1206, { cash: 0, transfer: 60000 });
  assert.equal((await routeFor(21)).stop_payments.bot_1206, 'efectivo');
  assert.equal(await edit(1206, 'efectivo', before.version), 409);
  assert.equal(await edit(1206, 'efectivo'), 200);
  const paid = await orderFor(1206);
  assert.equal(paid.status, 'paid');
  assert.equal(Number(paid.payment_cash_amount), 60000);
  assert.equal(paid.payment_marked_at.toISOString(), before.payment_marked_at.toISOString());
  assert.deepEqual((await routeFor(20)).stop_payment_amounts.bot_1206, { cash: 60000, transfer: 0 });
  const paidOn = '2025-11-30';
  assert.equal(await edit(1206, 'efectivo', null, '2025-02-30'), 400);
  assert.equal(await edit(1206, 'efectivo', null, '2999-01-01'), 400);
  assert.equal(await edit(1206, 'efectivo', null, paidOn), 200);
  const dated = await orderFor(1206);
  assert.equal(dated.status, 'paid');
  assert.equal(dated.payment_marked_at.toISOString().slice(0, 10), paidOn);
  assert.equal(dated.delivered_at.toISOString(), before.delivered_at.toISOString());
  const cashRoute = { ...await routeFor(20), orders: [{ source: 'bot', id: 1206 }],
    stop_times: { bot_1206: '2026-12-21T13:00:00Z' }, driver_user_id: 8, driver_name: 'Repartidor' };
  const cashOrders = [{ ...dated, source: 'bot' }];
  const originalDay = summarize([cashRoute], cashOrders, [], '2026-12-21', '2026-12-21');
  assert.equal(originalDay.byDriver[0].deliveries, 1);
  assert.equal(originalDay.cash, 0);
  const correctedDay = summarize([cashRoute], cashOrders, [], paidOn, paidOn);
  assert.equal(correctedDay.byDriver[0].deliveries, 0);
  assert.equal(correctedDay.byDriver[0].driverId, 8);
  assert.equal(correctedDay.receipts[0].day, paidOn);
  assert.equal(correctedDay.cash, 60000);
  assert.equal(await edit(1206, 'transferencia', null, paidOn), 400);
  assert.equal(await edit(1207, 'transferencia'), 409);
  assert.equal(await edit(1208, 'transferencia'), 409);
  assert.equal(await edit(1209, 'transferencia'), 404);
  assert.equal(await edit(1213, 'efectivo'), 409);

  async function reset(id, version) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    const order = await orderFor(id);
    await handlers.get('/:id/unmark-paid')({ orgId: 1, userId: 8, params: { id: String(id) },
      body: { cashPaymentVersion: version ?? order.version, paymentMark: order.payment_mark } }, res);
    assert.notEqual(res.statusCode, 500, JSON.stringify(res.body));
    return res;
  }
  const staleReset = await reset(1206, before.version);
  assert.equal(staleReset.statusCode, 409);
  assert.equal(staleReset.body.code, 'PAYMENT_CHANGED');
  assert.equal((await reset(1207)).statusCode, 409);
  assert.equal((await reset(1208)).statusCode, 409);
  assert.equal((await reset(1210)).statusCode, 409);
  assert.equal((await reset(1211)).statusCode, 409);
  assert.equal(await edit(1210, 'transferencia', null, null, true), 409);
  assert.equal(await edit(1206, 'transferencia', null, null, true), 409);
  await db.query("UPDATE orders SET payment_record_source='historical_reconciliation', updated_at=NOW() WHERE id=$1", [1206]);
  assert.equal((await reset(1206)).statusCode, 200);
  const resetOrder = await orderFor(1206);
  assert.equal(resetOrder.status, 'entregado');
  assert.equal(resetOrder.payment_method, 'efectivo');
  assert.equal(resetOrder.payment_marked_at, null);
  assert.equal(Number(resetOrder.payment_cash_amount), 0);
  assert.equal(resetOrder.delivered_at.toISOString(), before.delivered_at.toISOString());
  const resetRoute = { ...cashRoute, ...await routeFor(20), orders: cashRoute.orders };
  assert.equal(resetRoute.stop_statuses.bot_1206, 'entregado');
  assert.equal(resetRoute.stop_payments.bot_1206, null);
  assert.deepEqual(resetRoute.stop_payment_amounts.bot_1206, { cash: 0, transfer: 0, cashPending: true });
  assert.equal((await routeFor(21)).stop_payments.bot_1206, 'efectivo');
  const resetReport = summarize([resetRoute], [{ ...resetOrder, source: 'bot' }], [], paidOn, '2026-12-21');
  assert.equal(resetReport.cash, 0);
  assert.equal(resetReport.byDriver[0].deliveries, 1);

  assert.equal(await edit(1206, 'transferencia', null, null, true), 200);
  const pendingTransfer = await orderFor(1206);
  assert.equal(pendingTransfer.status, 'entregado');
  assert.equal(pendingTransfer.payment_method, 'transferencia');
  assert.equal(pendingTransfer.payment_marked_at, null);
  assert.equal(Number(pendingTransfer.payment_transfer_amount), 60000);
  assert.equal(pendingTransfer.delivered_at.toISOString(), before.delivered_at.toISOString());
  assert.deepEqual((await routeFor(20)).stop_payment_amounts.bot_1206, { cash: 0, transfer: 60000 });
  assert.equal(await edit(1206, 'efectivo', null, null, true), 200);
  const cashAfterSwitch = await orderFor(1206);
  assert.equal(cashAfterSwitch.status, 'entregado');
  assert.equal(cashAfterSwitch.payment_method, 'efectivo');
  assert.equal(cashAfterSwitch.payment_marked_at, null);
  assert.equal(Number(cashAfterSwitch.payment_cash_amount), 0);
  assert.deepEqual((await routeFor(20)).stop_payment_amounts.bot_1206, { cash: 0, transfer: 0, cashPending: true });

  const blocked = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
  await handlers.get('/:id/status')({ orgId: 1, userId: 8, params: { id: '1206' }, body: { status: 'paid' } }, blocked);
  assert.equal(blocked.statusCode, 409);
  assert.equal((await orderFor(1206)).status, 'entregado');

  // Simula un estado pagado de antes de que el cambio de estado validara el efectivo pendiente.
  await db.query("UPDATE orders SET status='paid' WHERE id=$1", [1206]);
  const marked = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
  await handlers.get('/history-payment')({ orgId: 1, userId: 8, body: { source: 'bot', id: 1206, paymentMethod: 'efectivo' } }, marked);
  assert.equal(marked.statusCode, 200, JSON.stringify(marked.body));
  assert.equal(marked.body.alreadyPaid, false);
  assert.equal((await orderFor(1206)).status, 'paid');
  assert.equal((await orderFor(1206)).payment_previous_status, 'entregado');
  const markedRoute = await routeFor(20);
  assert.equal(markedRoute.stop_payments.bot_1206, 'efectivo');
  assert.equal(markedRoute.stop_payment_amounts.bot_1206.cash, 60000);
  assert.equal(markedRoute.stop_payment_amounts.bot_1206.cashPending, undefined);

  const cashVersion = (await orderFor(1206)).version;
  await db.query("UPDATE orders SET payment_method='transferencia', updated_at=NOW() WHERE id=$1", [1206]);
  const methodChanged = await reset(1206, cashVersion);
  assert.equal(methodChanged.statusCode, 409);
  assert.equal(methodChanged.body.code, 'PAYMENT_CHANGED');
  assert.equal((await orderFor(1206)).status, 'paid');
});

test('Cobranza muestra el efectivo restablecido como pendiente, aunque el estado anterior diga pagado', async () => {
  const paidOrder = {
    source: 'bot', id: '1061', label: '#DR-1061', customer_name: 'Cliente', phone: '56912345678',
    status: 'paid', payment_method: 'efectivo', total: 160000, cash_amount: 160000, transfer_amount: 0,
    charge_date: '2026-12-21T13:00:00Z', payment_date: '2026-12-21T14:00:00Z',
    payment_record_source: 'manual_history', payment_version: 'version',
  };
  const pendingOrder = {
    ...paidOrder, id: '1206', label: '#DR-1206', total: 90000, cash_amount: 0,
    payment_record_source: 'collection_cash_reset',
  };
  const stubs = {
    '../db/database': {
      getPool: () => ({ query: async sql => ({ rows: sql.includes('WITH account_orders') ? [paidOrder, pendingOrder] : [] }) }),
      normalizePhone: value => value,
    },
    '../utils/payment-breakdown': require('../src/utils/payment-breakdown'),
    './order-payment-history': paymentHistory,
    './payment-collection': {
      getCustomerReviewableProofs: async () => new Map(),
      getPendingCharges: async () => [],
    },
  };
  const module = {};
  const file = fs.readFileSync(path.join(__dirname, '../src/services/payment-accounts.js'), 'utf8');
  vm.runInNewContext(file, { require: name => stubs[name], module });
  const { accounts: [account] } = await module.exports.getAccounts(1, '2026-12', { canEditPayments: true });
  const pending = account.orders.find(order => order.id === '1206');
  const paid = account.orders.find(order => order.id === '1061');
  assert.equal(account.charges, 250000);
  assert.equal(account.payments, 160000);
  assert.equal(account.closing_balance, 90000);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.paid, false);
  assert.equal(pending.balance, 90000);
  assert.equal(pending.payment_date, undefined);
  assert.equal(pending.can_reset_payment, false);
  assert.equal(pending.editable_payment_version, 'version');
  assert.equal(paid.payment_date, '2026-12-21T14:00:00.000Z');
});

test('el despacho manual separa a quien entrega de quien recibe el efectivo, también sin ruta', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE orders (
      id integer PRIMARY KEY, organization_id integer, status text, customer_name text, total_price numeric DEFAULT 30000,
      delivered_at timestamp, updated_at timestamp DEFAULT NOW(), payment_method text, payment_marked_at timestamp,
      payment_marked_by integer, payment_cash_amount numeric, payment_transfer_amount numeric,
      payment_record_source text, dispatch_details jsonb
    );
    CREATE TABLE users (id integer, organization_id integer, name text, email text, merged_into_user_id integer);
    CREATE TABLE delivery_routes (id integer, organization_id integer, status text, orders jsonb, stop_statuses jsonb,
      stop_notes jsonb, stop_times jsonb, stop_payments jsonb, stop_payment_amounts jsonb, completed_at timestamptz);
    CREATE TABLE conversations (organization_id integer, delivery_route_id integer, delivery_stop_key text, delivery_state text, updated_at timestamp);
    INSERT INTO users VALUES (7,1,'Entrega',NULL,NULL), (8,1,'Caja',NULL,NULL), (9,2,'Otra tienda',NULL,NULL);
    INSERT INTO orders (id, organization_id, status, customer_name) VALUES (1,1,'nuevo','Mary'), (2,1,'nuevo','Cliente');
    INSERT INTO delivery_routes VALUES (10,1,'in_progress','[{"source":"bot","id":2,"totalPrice":30000}]','{}','{}','{}','{}','{}',NULL);
  `);
  const handlers = new Map();
  const router = { use() {}, get() {}, post() {}, delete() {}, patch(route, handler) { handlers.set(route, handler); } };
  const stubs = {
    express: { Router: () => router },
    '../db/database': { getPool: () => ({ connect: async () => ({ query: db.query.bind(db), release() {} }) }) },
    '../middleware/auth': { requireRole: () => () => {} },
    '../utils/payment-breakdown': require('../src/utils/payment-breakdown'),
    '../services/delivery-attempts': require('../src/services/delivery-attempts'),
    '../services/business-date': require('../src/services/business-date'),
    '../services/order-installments': { installmentTotal: async () => 0 },
    '../services/customer-delivery-location': { saveMissingCustomerLocation: async () => {} },
    '../services/delivery-follow-up': { deliveryFollowUp: () => null },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/routes/orders.js'), 'utf8'),
    { require: name => stubs[name] || {}, module: {}, console });
  const details = { deliveredOn: '2025-11-28', dispatchedBy: 7, receivedOn: '2025-11-29', receivedBy: 8 };
  async function dispatch(id, options = {}) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    await handlers.get('/mark-dispatched')({ orgId: 1, userId: 1,
      body: { source: 'bot', id, paymentMethod: 'efectivo', dispatchDetails: details, ...options } }, res);
    assert.notEqual(res.statusCode, 500, JSON.stringify(res.body));
    return res;
  }
  const invalid = await dispatch(2, { dispatchDetails: { ...details, receivedBy: 9 } });
  assert.equal(invalid.statusCode, 400);
  assert.equal((await db.query('SELECT status FROM delivery_routes WHERE id=10')).rows[0].status, 'in_progress');
  assert.equal((await dispatch(1)).statusCode, 200);
  assert.equal((await dispatch(2)).statusCode, 200);

  const { rows } = await db.query("SELECT *, 'bot' AS source, delivered_at AT TIME ZONE 'UTC' AS dispatched_at, payment_marked_at AT TIME ZONE 'UTC' AS payment_marked_at FROM orders ORDER BY id");
  const route = { ...(await db.query('SELECT * FROM delivery_routes WHERE id=10')).rows[0], driver_user_id: 99, driver_name: 'Titular' };
  assert.equal(route.stop_times.bot_2.slice(0, 10), details.deliveredOn);
  assert.equal(rows[0].payment_marked_by, 1);
  assert.equal(rows[0].dispatch_details.cashReceivedBy.id, 8);
  const report = summarize([route], rows, [], details.deliveredOn, details.receivedOn);
  assert.equal(report.cash, 60000);
  assert.equal(report.receipts.length, 2);
  assert.ok(report.receipts.every(receipt => receipt.driverId === 8 && receipt.day === details.receivedOn));
  assert.equal(report.byDriver.find(person => person.driverId === 7).deliveries, 2);
  assert.equal(report.byDriver.find(person => person.driverId === 7).cash, 0);

  const { rows: [order] } = await db.query('SELECT updated_at::text AS version FROM orders WHERE id=1');
  const corrected = await dispatch(1, { paymentMethod: null, updateDetails: true, paymentVersion: order.version,
    dispatchDetails: { ...details, receivedBy: 7 } });
  assert.equal(corrected.statusCode, 200);
  assert.equal(corrected.body.data.dispatch_details.cashReceivedBy.id, 7);
  assert.equal(corrected.body.data.status, 'paid');
});
