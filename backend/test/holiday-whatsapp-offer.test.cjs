const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const holiday = require('../src/services/holiday-whatsapp-offer');
const offers = require('../src/services/campaign-offers');
const store = require('../src/services/campaign-offers-store');

const context = {
  orgId: 1, conversationId: 10, now: new Date('2026-12-19T13:00:00Z'), isDiezRios: true,
  conversation: { source_channel: 'whatsapp' },
  products: [
    { id: 51, title: 'Huevos XL blancos · Bandeja de 30' },
    { id: 52, title: 'Huevos L mixtos · Bandeja de 30' },
    { id: 53, title: 'Huevos M cafés · Bandeja de 30' },
    { id: 54, title: 'Huevos Jumbo blancos · Bandeja de 20' },
    { id: 55, title: 'Huevos XL cafés · Caja de 120' },
    { id: 57, title: 'Huevos L cafés · Caja de 180' },
    { id: 58, title: 'Huevos Jumbo cafés · Caja de 100' },
    { id: 59, title: 'Huevos XL cafés · Caja de 180', is_business: true },
    { id: 60, title: 'Huevos XL cafés · Caja de 180', active: false },
    { id: 56, title: 'Queso fresco' },
  ],
};

test('aplica Navidad en WhatsApp sin atribución y respeta el corte de Chile', () => {
  const [trays, boxes] = holiday.discountsFor(context);
  assert.deepEqual(trays.scope.product_ids, ['51', '52', '53']);
  assert.equal(trays.scope.discount_pct, 20);
  assert.deepEqual(boxes.scope.product_ids, ['55', '57']);
  assert.equal(boxes.scope.discount_pct, 10);

  for (const change of [
    { conversation: { source_channel: 'instagram' } },
    { isDiezRios: false },
    { now: new Date('2026-12-19T02:59:59.999Z') },
    { now: new Date('2027-01-02T03:00:00Z') },
  ]) assert.deepEqual(holiday.discountsFor({ ...context, ...change }), []);
  assert.equal(holiday.discountsFor({ ...context, now: new Date('2027-01-02T02:59:59.999Z') }).length, 2);
});

test('la cotización web aplica la promoción sobre la escala y sobre las cajas vigentes', () => {
  const { storePrices } = require('../src/services/quantity-pricing');
  const products = [
    { id: 1, title: 'Huevos M mixtos · Bandeja de 30', price: 8990, quantity_prices: [8990, 16255] },
    { id: 2, title: 'Huevos L mixtos · Bandeja de 30', price: 9990, quantity_prices: [9990] },
    { id: 3, title: 'Huevos XL mixtos · Bandeja de 30', price: 11990, quantity_prices: [11990] },
    { id: 4, title: 'Huevos XL mixtos · Caja de 180', price: 55000 },
    { id: 5, title: 'Huevos Jumbo blancos · Caja de 120', price: 44400 },
    { id: 6, title: 'Huevos Jumbo blancos · Bandeja de 20', price: 9490 },
    { id: 7, title: 'Huevos XL mixtos · Caja de 100', price: 32550 },
  ];
  const items = products.map(product => ({ ...product, quantity: product.id === 1 ? 2 : 1 }));
  const price = (enabled, date) => storePrices(items, products, { enabled, eligible: false }, new Date(date))
    .map(item => Math.round(item.price * item.quantity));
  const regular = [16255, 9990, 11990, 55000, 44400, 9490, 32550];
  assert.deepEqual(price(true, '2027-01-02T02:59:59.999Z'), [13004, 7992, 9592, 49500, 39960, 9490, 32550]);
  assert.deepEqual(price(true, '2027-01-02T03:00:00Z'), regular);
  assert.deepEqual(price(false, '2027-01-02T02:59:59.999Z'), regular);
});

test('agrega cajas a los chats con la oferta anterior y el pedido canjea ambos descuentos', async t => {
  const engine = new PGlite();
  t.after(() => engine.close());
  await engine.exec(`
    CREATE TABLE organizations (id INTEGER PRIMARY KEY);
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, organization_id INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, direction TEXT, content TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY);
    CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT, organization_id INTEGER);
    INSERT INTO organizations VALUES (1);
    INSERT INTO conversations VALUES (10, 1);
    INSERT INTO orders VALUES (100);
  `);
  await engine.exec(fs.readFileSync(path.join(__dirname, '../src/db/campaign-offers.sql'), 'utf8'));
  const query = (sql, args) => engine.query(sql.replaceAll('clock_timestamp()', "'2026-12-19T13:00:00Z'::timestamptz"), args);
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const [original] = holiday.discountsFor(context);
  const { holiday_format: _format, ...legacyScope } = original.scope;
  await query(`INSERT INTO campaign_offers (organization_id, conversation_id, product_id, offer_price, scope, expires_at, status, sent_at)
    VALUES (1, 10, 51, 0, $1::jsonb, $2, 'sent', $3)`, [JSON.stringify(legacyScope), original.expiresAt, context.now.toISOString()]);
  await holiday.enroll(pool, context);
  await holiday.enroll(pool, context);
  const rows = await store.activeForConversation(pool, 1, 10);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => new Date(row.expires_at).toISOString() === '2027-01-02T03:00:00.000Z'));
  const promotion = offers.toPromotionContextMany(rows, context.now);
  assert.deepEqual(promotion.campaignDiscounts.map(rule => rule.pct).sort(), [10, 20]);
  const products = context.products.map(product => ({ ...product, price: { 51: 10000, 55: 50000, 56: 7000 }[product.id] || 50000 }));
  const inputs = [51, 55, 56].map(id => ({
    product_id: String(id), product_name: products.find(product => product.id === id).title, quantity: id === 56 ? 1 : 2,
  }));
  const quote = require('../src/services/order-pricing').priceItems(inputs, products, promotion);
  assert.deepEqual(quote.items.map(item => item.price), [8000, 45000, 7000]);
  assert.equal(quote.total, 113000);
  await store.redeemGroups(pool, 1, 10, 100, quote.items);
  assert.ok((await store.activeForConversation(pool, 1, 10)).every(row => row.status === 'redeemed'));
});

test('cotiza XL cafés como a Faviola con el precio rebajado y deja fuera las aceitunas', () => {
  const products = [
    { id: '1', title: 'Huevos XL cafés · Bandeja de 30', price: 12990 },
    { id: '2', title: 'Aceitunas moradas · 500 g', price: 5000 },
  ];
  const [discount] = holiday.discountsFor({ ...context, products });
  const promotion = offers.toPromotionContextMany([{ id: 88, status: 'sent', scope: discount.scope, expires_at: discount.expiresAt }], context.now);
  assert.deepEqual(holiday.priceOptions(products, promotion), [{ title: 'Huevos XL cafés · Bandeja de 30', price: 10392 }]);
  const items = offers.applyCampaignDiscounts([
    { product_id: '1', price: 12990, quantity: 1, matched: true },
    { product_id: '2', price: 5000, quantity: 1, matched: true },
  ], promotion.campaignDiscounts);
  assert.equal(items.reduce((total, item) => total + item.price, 0), 15392);
});

test('muestra el menú de WhatsApp por calibre y formato con precios vigentes', () => {
  const products = [
    ['M mixtos', 30, 8990], ['M cafés', 30, 8990],
    ['L cafés', 30, 10990], ['L mixtos', 30, 9990], ['L blancos', 30, 9490],
    ['XL cafés', 20, 9990], ['XL mixtos', 20, 8990], ['XL blancos', 20, 8490],
    ['XL cafés', 30, 12990], ['XL mixtos', 30, 11990], ['XL blancos', 30, 10990],
  ].reverse().map(([label, units, price], index) => ({
    id: String(index + 1), title: `Huevos ${label} · Bandeja de ${units}`, price,
  }));
  const [discount] = holiday.discountsFor({ ...context, products });
  const promotion = offers.toPromotionContextMany([
    { id: 88, status: 'sent', scope: discount.scope, expires_at: discount.expiresAt },
  ], context.now);

  const options = holiday.priceOptions(products, promotion);
  assert.equal(holiday.priceMenu(options), [
    '🎄 *NAVIDAD EN DIEZ RÍOS*', '🎁 *20% DE DESCUENTO*', 'Hasta el 1 de enero inclusive.', '',
    '🥚 *MEDIANOS (M) · 30 huevos*', '🟤 Cafés / Mixtos: *$7.192*', '',
    '🥚 *GRANDES (L) · 30 huevos*', '⚪ Blancos: *$7.592*', '🟠 Mixtos: *$7.992*', '🟤 Cafés: *$8.792*', '',
    '🥚 *EXTRAGRANDES (XL) · 20 huevos*', '⚪ Blancos: *$6.792*', '🟠 Mixtos: *$7.192*', '🟤 Cafés: *$7.992*', '',
    '🥚 *EXTRAGRANDES (XL) · 30 huevos*', '⚪ Blancos: *$8.792*', '🟠 Mixtos: *$9.592*', '🟤 Cafés: *$10.392*', '',
    '¿Cuáles te gustaría llevar? 😊',
  ].join('\n'));
});

test('mantiene separados los colores cuando tienen precios distintos', () => {
  const response = holiday.priceMenu([
    { title: 'Huevos M mixtos · Bandeja de 30', price: 6800 },
    { title: 'Huevos M cafés · Bandeja de 30', price: 7192 },
  ]);
  assert.match(response, /🟠 Mixtos: \*\$6\.800\*/u);
  assert.match(response, /🟤 Cafés: \*\$7\.192\*/u);
});

test('cotiza cajas agrupadas por formato con el precio del cliente', () => {
  const { boxPriceReply } = require('../src/services/egg-box-price-menu');
  const products = [
    { id: '61', title: 'Huevos XL cafés · Caja de 120', price: 50000 },
    { id: '62', title: 'Huevos M cafés · Caja de 180', price: 44000 },
    { id: '63', title: 'Huevos Jumbo cafés · Caja de 120', price: 54000, stock: 0 },
  ];
  const pricing = { specialPrices: { 61: 48000 } };
  const menu = boxPriceReply('Precios de las cajas', products, pricing, pricing, []);
  assert.match(menu, /CAJA DE 120 HUEVOS\*\n• XL cafés: \*\$48\.000\*/u);
  assert.match(menu, /CAJA DE 180 HUEVOS\*\n• M cafés: \*\$44\.000\*/u);
  assert.doesNotMatch(menu, /Jumbo|Navidad|descuento/i);
  const exact = boxPriceReply('¿Cuál es el valor de la caja XL café de 120?', products, pricing, pricing, []);
  assert.match(exact, /¿Cuántas cajas necesitas\? 😊$/u);
  assert.doesNotMatch(exact, /180 HUEVOS/u);
});

test('la cotización mixta solo anuncia la oferta en el producto que corresponde', () => {
  const { boxPriceReply } = require('../src/services/egg-box-price-menu');
  const products = [
    { id: '61', title: 'Huevos XL cafés · Caja de 120', price: 50000 },
    { id: '62', title: 'Huevos XL mixtos · Bandeja de 30', price: 11990 },
    { id: '63', title: 'Huevos M cafés · Bandeja de 30', price: 8990 },
  ];
  const holidayPrices = [
    { title: products[1].title, price: 9592 },
    { title: products[2].title, price: 7192 },
  ];
  const discount = { campaignDiscounts: [{ id: 100, pct: 20, productIds: ['62', '63'] }] };
  const message = 'Cuánto cuesta una caja XL café de 120 y una bandeja XL mixta de 30';
  const quote = boxPriceReply(message, products, discount, {}, holidayPrices);
  const [boxes, trays] = quote.split('🎄');
  assert.match(boxes, /XL cafés: \*\$50\.000\*/u);
  assert.doesNotMatch(boxes, /descuento|ahorras/i);
  assert.match(trays, /20% DE DESCUENTO/u);
  assert.match(trays, /Mixtos: \*\$9\.592\*/u);
  assert.doesNotMatch(trays, /MEDIANOS/u);
  assert.match(trays, /Total de productos: \*\$59\.592\*/u);

  const boxDiscount = { campaignDiscounts: [{ id: 101, pct: 20, productIds: ['61'] }] };
  const special = boxPriceReply('Precios de la caja de 120', products, boxDiscount, {}, []);
  assert.match(special, /\*\$40\.000\* · Ahorras \$10\.000/u);

  const discounts = { campaignDiscounts: [...discount.campaignDiscounts, { id: 102, pct: 10, productIds: ['61'] }] };
  const holidayQuote = boxPriceReply(message, products, discounts, {}, holidayPrices, new Set(['102']));
  assert.match(holidayQuote, /\*\$45\.000\* · 10% navideño · Ahorras \$5\.000/u);
  assert.match(holidayQuote, /Total de productos: \*\$54\.592\*/u);
});
