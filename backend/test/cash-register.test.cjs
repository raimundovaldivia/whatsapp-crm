const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize, report, validDate } = require('../src/services/cash-register');
const { recordInstallment, recordInstallmentInTransaction } = require('../src/services/order-installments');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');
const makeRoute = (id, key, method, amount, status = 'entregado') => ({
  id, orders: [{ source: 'bot', id: key, totalPrice: 10000, customerName: 'Test' }],
  stop_statuses: { ['bot_' + key]: status }, stop_payments: { ['bot_' + key]: method },
  stop_payment_amounts: amount ? { ['bot_' + key]: { cash: amount } } : {},
  stop_times: { ['bot_' + key]: '2026-10-06T12:00:00Z' },
});
test('cash accountability is grouped by driver and subtracts only that driver expenses', () => {
  const ana = { ...makeRoute(1, 1, 'efectivo'), driver_user_id: 10, driver_name: 'Ana' };
  const leo = { ...makeRoute(2, 2, 'mixto', 4000), driver_user_id: 20, driver_name: 'Leo' };
  const result = summarize([ana, leo], [], [
    { day: '2026-10-06', amount: 1000, driver_user_id: 10, driver_name: 'Ana' },
    { day: '2026-10-06', amount: 500, driver_user_id: 20, driver_name: 'Leo' },
  ], '2026-10-06', '2026-10-06');
  const byName = Object.fromEntries(result.byDriver.map(row => [row.driver, row]));
  assert.equal(byName.Ana.deliveries, 1);
  assert.equal(byName.Ana.cash, 10000);
  assert.equal(byName.Ana.expectedCash, 9000);
  assert.equal(byName.Leo.cash, 4000);
  assert.equal(byName.Leo.expectedCash, 3500);
});
test('cash counts delivered receipts once, splits mixed payments, excludes transfers and flags unknowns', () => {
  const routes = [makeRoute(1,1,'efectivo'), makeRoute(2,1,'efectivo'), makeRoute(3,2,'mixto',4000),
    makeRoute(4,3,'transferencia'), makeRoute(5,4,'efectivo',null,'not_delivered'),
    makeRoute(6,5,null), makeRoute(7,6,'mixto')];
  const result = summarize(routes, [], [{day:'2026-10-06',amount:3000}], '2026-10-06','2026-10-06');
  assert.equal(result.cash,14000);
  assert.equal(result.expenses,3000);
  assert.equal(result.receipts.length,2);
  assert.equal(result.unresolved.length,2);
  assert.deepEqual(result.byDay,[{day:'2026-10-06',cash:14000,expenses:3000}]);
  assert.equal(summarize(routes,[],[],'2026-10-07','2026-10-07').cash,0);
});
test('cash date validation rejects impossible and inverted dates', async () => {
  assert.equal(validDate('2026-02-30'), false);
  assert.equal(validDate('2026-10-06'), true);
  const router=load('src/routes/delivery.js',{
    '../services/cash-register': { validDate },
    '../middleware/auth': {requireAuth:noop,requireRole:()=>noop},
  });
  const res=response();
  await handler(router,'get','/cash-register')({query:{from:'2026-10-07',to:'2026-10-06'}},res);
  assert.equal(res.code,400);
});
test('cash report scopes every source to the organization and counts expenses beyond the 500-row UI limit', async () => {
  const engine = new PGlite();
  try {
    await load('src/db/setup.js',{pg:{Pool:class {
      async query(sql,params){return params?.length ? engine.query(sql,params) : (await engine.exec(sql)).at(-1);}
      async connect(){return {query:this.query.bind(this),release(){}};}
      async end(){}
    }}}).setupDatabase();
    await engine.exec(`INSERT INTO organizations(id,name,slug) VALUES (1,'A','a'),(2,'B','b');
      INSERT INTO delivery_expenses(organization_id,driver_user_id,amount,created_at)
        SELECT 1,1,100,'2026-10-06 12:00:00' FROM generate_series(1,501);
      INSERT INTO delivery_expenses(organization_id,driver_user_id,amount,created_at) VALUES
        (2,2,99999,'2026-10-06 12:00:00'),(1,1,888,'2026-10-06 01:00:00');`);
    const route=makeRoute(1,1,'efectivo');
    for (const org of [1,2]) await engine.query(`INSERT INTO delivery_routes(organization_id,name,status,orders,stop_statuses,stop_payments,stop_times,created_at)
      VALUES($1,'Ruta','completed',$2,$3,$4,$5,'2026-01-01')`,[org,JSON.stringify(route.orders),JSON.stringify(route.stop_statuses),JSON.stringify(route.stop_payments),JSON.stringify(route.stop_times)]);
    await engine.exec(`
      INSERT INTO users (id, organization_id, email, password_hash, name, role)
      VALUES (10, 1, 'ana@fixture.invalid', 'test-only', 'Ana', 'repartidor'),
             (20, 2, 'leo@fixture.invalid', 'test-only', 'Leo', 'repartidor');
      INSERT INTO orders (id, organization_id, items, status, warehouse_sale, payment_method,
        payment_cash_amount, payment_marked_at, warehouse_payment_receiver_id)
      VALUES (10, 1, '[]', 'paid', TRUE, 'efectivo', 4000, '2026-10-07 01:00:00', 10),
             (11, 1, '[]', 'paid', TRUE, 'tarjeta', 0, '2026-10-06 12:00:00', 10),
             (12, 1, '[]', 'cancelled', TRUE, 'efectivo', 7000, '2026-10-06 12:00:00', 10),
             (13, 2, '[]', 'paid', TRUE, 'efectivo', 9000, '2026-10-06 12:00:00', 20),
             (14, 1, '[]', 'paid', TRUE, 'efectivo', 2000, '2026-10-06 01:00:00', 10);
    `);
    const result=await report(engine,1,'2026-10-06','2026-10-06');
    assert.equal(result.cash,14000,'old routes and attributed warehouse cash sales must be included');
    assert.equal(result.byDriver.find(row => row.driverId === 10).expectedCash, 4000);
    assert.equal(result.byDriver.find(row => row.driverId === 10).warehouseCashSales, 1);
    assert.equal(result.byDriver.find(row => row.driverId === 10).deliveries, 0);
    assert.equal(result.expenses,50100,'all expenses, Chile date and tenant scoped');
    assert.equal(result.expenseCount,501);

    await engine.exec(`
      INSERT INTO users (id, organization_id, email, password_hash, name, role)
      VALUES (30,1,'caja@fixture.invalid','test-only','Caja','admin');
      INSERT INTO orders (id, organization_id, items, status, total_price, payment_method, payment_cash_amount,
        payment_transfer_amount, customer_name, delivered_at)
      VALUES (31,1,'[]','entregado',9000,'mixto',4000,5000,'Prueba','2026-10-06 12:00:00'),
             (32,2,'[]','entregado',9000,'transferencia',0,9000,'Otra empresa','2026-10-06 12:00:00');
      INSERT INTO shopify_orders (organization_id, shopify_order_id, shopify_name, customer_name, total_price,
        financial_status, crm_status, payment_method, delivered_at)
      VALUES (1,'100','#100','Cliente Shopify',6000,'pending','entregado','transferencia','2026-10-06 12:00:00');
    `);
    const mixedRoute = makeRoute(31, 31, 'mixto', 4000);
    await engine.query(`INSERT INTO delivery_routes(organization_id,name,status,orders,stop_statuses,stop_payments,
      stop_payment_amounts,stop_times,driver_user_id) VALUES(1,'Ruta','completed',$1,$2,$3,$4,$5,10)`,
    [mixedRoute.orders, mixedRoute.stop_statuses, mixedRoute.stop_payments, mixedRoute.stop_payment_amounts, mixedRoute.stop_times]
      .map(value => JSON.stringify(value)));

    const pool = { connect: async () => ({ query: engine.query.bind(engine), release() {} }) };
    const installment = { source: 'bot', id: 31, amount: 2000, method: 'efectivo',
      receivedBy: 10, receivedOn: '2026-10-07', requestId: '83d49082-36e0-4906-90ad-634d9c557d77' };
    await assert.rejects(recordInstallment(pool, 1, 30, { ...installment, receivedBy: 20 }), { status: 400 });
    await assert.rejects(recordInstallment(pool, 1, 30, { ...installment, receivedOn: '2026-02-30' }), { status: 400 });
    await assert.rejects(recordInstallment(pool, 1, 30, { ...installment, receivedOn: '9999-12-31' }), { status: 400 });
    await assert.rejects(recordInstallment(pool, 1, 30, { ...installment, receivedBy: undefined }), { status: 400 });
    assert.deepEqual(await recordInstallment(pool, 1, 30, installment), { balance: 3000, paid: false });
    assert.deepEqual(await recordInstallment(pool, 1, 30, installment), { alreadyRecorded: true });
    await assert.rejects(recordInstallment(pool, 1, 30, { ...installment, receivedOn: '2026-10-06' }), { status: 409 });
    await assert.rejects(recordInstallment(pool, 1, 30, { ...installment, receivedBy: 30 }), { status: 409 });
    const receipt = await engine.query("SELECT received_by, created_by FROM order_installments WHERE order_id='31'");
    assert.deepEqual(receipt.rows, [{ received_by: 10, created_by: 30 }]);
    await recordInstallmentInTransaction(engine, 1, 30, { ...installment, receivedBy: null, receivedOn: null,
      method: 'transferencia', amount: 1000, requestId: '43d49082-36e0-4906-90ad-634d9c557d77' });
    assert.deepEqual(await recordInstallment(pool, 1, 30, { ...installment, amount: 2000, method: 'transferencia',
      requestId: '13d49082-36e0-4906-90ad-634d9c557d77' }), { balance: 0, paid: true });
    await recordInstallment(pool, 2, 20, { ...installment, id: 32, receivedBy: 20 });
    await recordInstallment(pool, 1, 30, { ...installment, source: 'shopify', id: '100', receivedBy: 30,
      method: 'transferencia' });
    await engine.exec("UPDATE users SET name='Ana actualizada' WHERE id=10");
    const previousDay = await report(engine,1,'2026-10-06','2026-10-06');
    assert.equal(previousDay.cash,18000);
    assert.equal(previousDay.transferInstallments.length,0);
    const paymentDay = await report(engine,1,'2026-10-07','2026-10-07');
    assert.equal(paymentDay.cash,2000);
    assert.equal(paymentDay.receipts.length,1);
    assert.equal(paymentDay.receipts[0].driver,'Ana');
    assert.equal(paymentDay.receipts[0].label,'#DR-31 · Abono');
    assert.equal(paymentDay.byDriver.find(row => row.driverId === 10).expectedCash,2000);
    assert.deepEqual(paymentDay.transferInstallments.map(({ label, amount }) => [label, amount]),
      [['#100 · Abono', 2000], ['#DR-31 · Abono', 2000]]);
  } finally { await engine.close(); }
});
