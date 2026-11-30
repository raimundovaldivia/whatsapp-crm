const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const pricing = require('../src/services/manual-order-pricing');
const promo = require('../src/services/diez-rios-box-ad');

test('activa y quita la promoción de un comprador sin alterar su historial ni su tarifa guardada', async t => {
  const pool = new PGlite();
  t.after(() => pool.close());
  await pool.exec(`
    CREATE TABLE organizations (id int, slug text);
    CREATE TABLE contacts (organization_id int, phone text, client_type text, updated_at timestamp);
    CREATE TABLE orders (organization_id int, customer_phone text, items text, status text);
    CREATE TABLE shopify_orders (organization_id int, customer_phone text, items jsonb, financial_status text, raw_json jsonb);
    CREATE TABLE products (id int, organization_id int, title text, sku text, price int, stock int,
      active bool, deprecated_at timestamp, is_business bool, position int);
    CREATE TABLE contact_price_overrides (organization_id int, phone text, product_id text,
      product_title text, custom_price int, updated_at timestamp);
    CREATE TABLE box_ad_customers (organization_id int, phone text, ad_id text, entry_message_id text,
      PRIMARY KEY (organization_id, phone, ad_id));
    INSERT INTO organizations VALUES (1, 'diez-rios-mrs96z69'), (2, 'otra-tienda');
    INSERT INTO contacts VALUES (1, '911111111', 'personal'), (1, '56922222222', 'empresa'), (2, '56911111111', 'personal');
    INSERT INTO orders VALUES (1, '56911111111', '[]', 'delivered');
    INSERT INTO products VALUES
      (1, 1, 'Huevos M cafés · Bandeja de 30', 'DR-EGG-V2-M-30-CAFE', 9900, 100, true, null, false, 1),
      (2, 1, 'Manjar', 'MANJAR', 7000, 100, true, null, false, 2);
    INSERT INTO contact_price_overrides VALUES
      (1, '911111111', '1', 'Huevos M cafés · Bandeja de 30', 9500),
      (1, '911111111', '2', 'Manjar', 6000);
  `);

  const db = { getPool: () => pool, getSetting: async () => null };
  const { requireRole } = load('src/middleware/auth.js');
  const auth = {
    requireRole,
    requireAuth(req, _res, next) {
      req.orgId = Number(req.get('test-org')) || 1;
      req.role = req.get('test-role') || 'admin';
      next();
    },
  };
  const router = load('src/routes/contacts.js', { '../db/database': db, '../middleware/auth': auth,
    '../services/diez-rios-box-ad': promo });
  const orderDb = {
    ...db,
    getPool: () => ({
      query(sql, args) {
        if (!sql.includes('INSERT INTO orders')) return pool.query(sql, args);
        return { rows: [{ total_price: Number(args[5]), items: JSON.parse(args[4]) }] };
      },
    }),
    getConversationById: async () => ({ phone_number: '56911111111', contact_name: 'Cliente de prueba' }),
    getContact: async () => null,
    createOrder: async ({ totalPrice, items }) => ({ total_price: totalPrice, items }),
  };
  const orderDependencies = { '../db/database': orderDb, '../middleware/auth': auth, '../services/manual-order-pricing': pricing };
  const app = express();
  app.use(express.json());
  app.use('/orders', load('src/routes/orders.js', orderDependencies));
  app.use('/conversations', load('src/routes/conversations.js', orderDependencies));
  app.use(router);
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.on('error', reject);
  });
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  async function request(phone, body, extraHeaders = {}) {
    const res = await fetch(`${endpoint}/${encodeURIComponent(phone)}/promotional-pricing`, {
      method: body ? 'PUT' : 'GET',
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  }

  const phone = '+56 9 1111 1111';
  const order = { items: [{ productId: 1, quantity: 2 }, { productId: 2, quantity: 1 }] };
  const quote = () => pricing.quoteOrder(db, 1, phone, order);
  const before = await quote();
  assert.equal(before.total, 25000);
  assert.deepEqual((await request(phone)).data, { eligible: true, active: false });
  assert.equal((await request(phone, { active: 'true' })).status, 400);
  assert.equal((await request(phone, { active: true }, { 'test-role': 'supervisor' })).status, 403);
  assert.equal((await request(phone, { active: true }, { 'test-org': '2' })).status, 404);
  assert.equal((await request('922222222', { active: true })).status, 404);
  assert.equal((await request('933333333', { active: true })).status, 404);
  assert.deepEqual((await request(phone, { active: true })).data, { active: true });
  assert.deepEqual((await request('911111111', { active: true })).data, { active: true });
  assert.deepEqual((await request('56911111111')).data, { eligible: true, active: true });

  const after = await quote();
  assert.equal(after.total, 20900);
  assert.equal(after.items[0].pricing_source, 'customer_promotion');
  assert.equal(after.items[1].line_total, 6000);
  assert.throws(() => pricing.verify(after, before.signature), { status: 409 });
  for (const [path, expectedStatus] of [['/orders', 201], ['/conversations/1/orders', 200]]) {
    const submit = signature => fetch(endpoint + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...order, customerName: 'Cliente de prueba', phone, manualPricing: true,
        quoteSignature: signature, sendSummary: false }),
    });
    assert.equal((await submit(before.signature)).status, 409);
    const result = await submit(after.signature);
    assert.equal(result.status, expectedStatus);
    const { order: saved } = await result.json();
    assert.equal(saved.total_price, 20900);
    assert.equal(saved.items[0].price, 7450);
  }
  const products = (await pool.query('SELECT * FROM products')).rows;
  const boxInput = { pool, orgId: 1, phone, products, isDiezRios: true, allowEnrollment: false };
  const offer = await promo.resolve(boxInput);
  assert.equal(offer.fresh, false);
  assert.match(promo.directPriceReply('Precio bandeja M café', offer), /\$14\.900/);
  assert.equal(await promo.resolve({ ...boxInput, allowManual: false }), null);

  assert.deepEqual((await request(phone, { active: false })).data, { active: false });
  assert.equal(await promo.resolve(boxInput), null);
  assert.equal((await quote()).total, before.total);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM orders')).rows[0].count, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM contact_price_overrides')).rows[0].count, 2);
});
