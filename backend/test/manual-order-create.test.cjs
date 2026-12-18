const test = require('node:test');
const assert = require('node:assert/strict');
const { load, handler, noop, response } = require('./helpers.cjs');
const { PGlite } = require('@electric-sql/pglite');
const { ensureWarehouseSalesSchema } = require('../src/db/setup');

test('el pedido manual guarda las cantidades y los precios explícitos, incluido un regalo', async () => {
  const writes = [];
  const router = load('src/routes/orders.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': { getPool: () => ({ query: async (sql, values) => {
      writes.push(values);
      return { rows: [{ id: 1 }] };
    } }) },
  });
  async function submit(items) {
    const res = response();
    await handler(router, 'post', '/')({ orgId: 1, body: { customerName: 'Prueba', items } }, res);
    return res.code;
  }
  const egg = { name: 'Huevos L', price: '9490.00', quantity: '2' };
  const gift = { title: 'Manjar', price: 0 };
  for (const invalid of [{ quantity: '' }, { quantity: 0 }, { quantity: '-1' }, { quantity: 1.5 }, { price: '' }, { price: -10 }]) {
    assert.equal(await submit([gift, { ...egg, ...invalid }]), 400);
  }
  assert.equal(writes.length, 0);
  assert.equal(await submit([egg, gift]), 201);
  assert.deepEqual(JSON.parse(writes[0][4]), [
    { name: 'Huevos L', quantity: 2, price: 9490 },
    { name: 'Manjar', quantity: 1, price: 0 },
  ]);
  assert.equal(writes[0][5], '18980');
});

test('la venta en bodega exige el medio de pago y queda entregada con o sin teléfono', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, organization_id INTEGER, role TEXT, merged_into_user_id INTEGER);
    INSERT INTO users VALUES (17, 7, 'repartidor', NULL), (18, 8, 'coordinador', NULL),
      (19, 7, 'admin', NULL), (20, 7, 'repartidor', 17);
    CREATE TABLE orders (
      id SERIAL PRIMARY KEY, organization_id INTEGER, customer_name TEXT, customer_phone TEXT,
      shipping_address TEXT, manual_delivery_point JSONB, items TEXT, total_price TEXT, status TEXT, created_at TIMESTAMP,
      delivered_at TIMESTAMP, payment_marked_at TIMESTAMP, payment_method TEXT,
      payment_cash_amount NUMERIC, payment_transfer_amount NUMERIC, payment_record_source TEXT,
      CONSTRAINT orders_payment_method_check
        CHECK(payment_method IS NULL OR payment_method IN ('efectivo','transferencia','mixto','otro'))
    );
    CREATE TABLE shopify_orders (
      organization_id INTEGER, total_price NUMERIC, financial_status TEXT, shopify_created_at TIMESTAMP
    );
    INSERT INTO shopify_orders VALUES (7, 4000, 'paid', NOW()), (7, 6000, 'voided', NOW());
    INSERT INTO orders (organization_id, total_price, status) VALUES (7, '4000', 'paid');
  `);
  await ensureWarehouseSalesSchema(db);
  await ensureWarehouseSalesSchema(db);
  const router = load('src/routes/orders.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': { getPool: () => db },
    '../services/customer-identity': require('../src/services/customer-identity'),
  });
  const payload = {
    customerName: '  Cliente de prueba  ', saleType: 'warehouse', receiverId: 17,
    items: [{ name: 'Maple', price: 5000, quantity: 2 }],
    address: 'Dirección anterior', status: 'por_despachar',
  };
  async function submit(overrides, orgId = 7) {
    const res = response();
    await handler(router, 'post', '/')({ orgId, body: { ...payload, ...overrides } }, res);
    return res;
  }
  const missingPayment = await submit({});
  assert.equal(missingPayment.code, 400, JSON.stringify(missingPayment.body));
  assert.equal((await submit({ phone: 'foo 987654321', paymentMethod: 'efectivo' })).code, 400);
  for (const paymentMethod of [undefined, 'transferencia']) {
    assert.equal((await submit({ phone: '987654321', paymentMethod })).code, 400);
  }
  for (const receiverId of [undefined, 18, 19, 20, '17']) {
    assert.equal((await submit({ paymentMethod: 'efectivo', receiverId })).code, 400);
  }
  for (const warehouseNote of [42, 'x'.repeat(1001)]) {
    assert.equal((await submit({ paymentMethod: 'efectivo', warehouseNote })).code, 400);
  }
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM orders')).rows[0].count, 1);

  for (const paymentMethod of ['tarjeta', 'efectivo']) {
    const res = await submit({ phone: '+56 9 8765 4321', paymentMethod });
    assert.equal(res.code, 201);
    const order = res.body.order;
    assert.equal(order.customer_phone, '56987654321');
    assert.equal(order.customer_name, 'Cliente de prueba');
    assert.equal(order.shipping_address, null);
    assert.equal(order.status, 'paid');
    assert.equal(order.warehouse_sale, true);
    assert.equal(order.payment_method, paymentMethod);
    assert.equal(order.warehouse_payment_receiver_id, 17);
    assert.equal(order.warehouse_note, null);
    assert.equal(Number(order.payment_cash_amount), paymentMethod === 'efectivo' ? 10000 : 0);
    assert.equal(Number(order.payment_transfer_amount), 0);
    assert.equal(order.payment_record_source, 'warehouse');
    assert.ok(order.delivered_at);
    assert.equal(+order.delivered_at, +order.payment_marked_at);
  }
  assert.equal((await submit({ phone: '987654321', paymentMethod: 'efectivo', receiverId: 18 }, 8)).code, 201);
  const withoutPhone = await submit({ customerName: '  ', paymentMethod: 'tarjeta', warehouseNote: '  Retiró en bodega\nPidió bolsa.  ' });
  assert.equal(withoutPhone.code, 201);
  assert.equal(withoutPhone.body.order.customer_name, null);
  assert.equal(withoutPhone.body.order.customer_phone, null);
  assert.equal(withoutPhone.body.order.warehouse_payment_receiver_id, 17);
  assert.equal(withoutPhone.body.order.warehouse_note, 'Retiró en bodega\nPidió bolsa.');
  assert.equal(withoutPhone.body.order.status, 'paid');
  assert.ok(withoutPhone.body.order.delivered_at);
  assert.equal((await submit({ saleType: 'delivery', customerName: undefined })).code, 400);
  const summary = response();
  await handler(router, 'get', '/stats')({ orgId: 7 }, summary);
  assert.equal(summary.body.data.ventasTotal, 34000);
  assert.equal(summary.body.data.pedidosTotal, 4);
});

