const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const { todayISOChile, addDays } = require('../src/services/business-date');

const date = todayISOChile();
const original = [{ name: 'Huevos XL Bandeja', quantity: 1, price: 10800, product_id: 7, line_total: 10800 }];
const products = [{ productId: '7', quantity: 1 }, { productId: '9', quantity: 1 }];
const request = { source: 'bot', id: 42, mode: 'offer', products };

async function fixture(t) {
  const pool = new PGlite();
  t.after(() => pool.close());
  await pool.exec(
    'CREATE TABLE orders (id int, organization_id int, conversation_id int, customer_phone text, status text, ' +
      'items text, total_price text, delivery_date date, delivered_at timestamp, payment_marked_at timestamp, ' +
      'payment_method text, payment_cash_amount numeric, payment_transfer_amount numeric, updated_at timestamp);' +
    'CREATE TABLE shopify_orders (shopify_order_id text, organization_id int, shopify_name text, customer_phone text, ' +
      'crm_status text, financial_status text, fulfillment_status text, items jsonb, total_price numeric, ' +
      'delivery_date date, delivered_at timestamp, payment_marked_at timestamp, payment_method text, payment_cash_amount numeric, ' +
      'payment_transfer_amount numeric, synced_at timestamp, delivery_modified boolean, raw_json jsonb);' +
    'ALTER TABLE orders ADD COLUMN bot_add_on jsonb, ADD COLUMN customer_modified boolean;' +
    'CREATE TABLE products (id int, organization_id int); INSERT INTO products VALUES (7, 3), (9, 3), (11, 3);' +
    'CREATE TABLE payment_proofs (organization_id int, order_id int, status text);' +
    'CREATE TABLE conversations (id int, organization_id int, phone_number text, source_channel text, last_message_at timestamp, pipeline_state text);' +
    'CREATE TABLE contacts (organization_id int, phone text, opt_out boolean);' +
    'CREATE TABLE messages (conversation_id int);' +
    "INSERT INTO conversations VALUES (15, 3, '56912345678', 'whatsapp', NOW(), 'confirmed'), " +
      "(16, 3, '56912345678', 'whatsapp', NOW() + interval '1 day', 'confirmed'), (17, 5, '56912345678', 'whatsapp', NOW(), 'confirmed');" +
    'INSERT INTO messages VALUES (15), (16), (17);' +
    'CREATE TABLE delivery_routes (id int, organization_id int, status text, started_at timestamp, orders jsonb, optimized_route jsonb, load_checklist jsonb);'
  );
  await pool.query("INSERT INTO orders (id, organization_id, conversation_id, customer_phone, status, items, total_price, delivery_date, delivered_at, payment_marked_at, payment_method, payment_cash_amount, payment_transfer_amount, updated_at) VALUES (42, 3, 15, '912345678', 'asignado_ruta', $1, '12800', $2, NULL, NULL, 'transferencia', 0, 12800, NOW())", [JSON.stringify(original), date]);
  await pool.query("INSERT INTO shopify_orders VALUES ('75', 3, '#075', '912345678', 'nuevo', 'pending', 'unfulfilled', $1, 12800, $2, NULL, NULL, NULL, NULL, NULL, NOW(), FALSE, '{}')", [JSON.stringify(original), date]);
  const stops = [{ source: 'bot', id: 42, totalPrice: 12800, items: original }];
  await pool.query("INSERT INTO delivery_routes VALUES (101, 3, 'sent', NULL, $1, $1, '{\"Huevos XL\": true}')", [JSON.stringify(stops)]);

  const catalog = [{ id: 7, title: 'Huevos XL Bandeja', stock: 2, price: 10800, pairPrice: 19000, active: true }, { id: 9, title: 'Manjar', stock: -1, price: 6000, active: true }];
  const delivery = load('src/services/delivery-items.js', { './delivery-notifications': {} });
  const customerCatalog = {
      getOrderProductCatalog: async (_, org, phone) => {
        assert.equal(org, 3);
        assert.equal(phone, '56912345678');
        return catalog;
      },
      phoneVariants: phone => [String(phone).replace(/^9/, '569')],
  };
  const service = load('src/services/order-add-ons.js', {
    './business-date': require('../src/services/business-date'),
    './sales-closing': require('../src/services/sales-closing'),
    './order-product-catalog': customerCatalog,
    './manual-order-pricing': {
      quoteOrder: async (_, org, phone, { items }) => {
        assert.equal(org, 3);
        assert.equal(phone, '56912345678');
        const priced = items.map(({ productId, quantity }) => {
          const product = catalog.find(p => String(p.id) === productId);
          const total = quantity === 2 && product.pairPrice != null ? product.pairPrice : product.price * quantity;
          return { product_id: product.id, productId: product.id, title: product.title, price: total / quantity, quantity, line_total: total };
        });
        return { items: priced, total: priced.reduce((total, line) => total + line.line_total, 0), signature: JSON.stringify(priced) };
      },
    },
    './delivery-items': delivery,
  });
  const client = {
    query: async (...args) => {
      const result = await pool.query(...args);
      return { ...result, rowCount: result.rows.length };
    },
    release() {},
  };
  const db = { getPool: () => ({ ...client, connect: async () => client }), getSetting: async () => null };
  const bot = load('src/services/bot-order-add-ons.js', { './order-add-ons': service, './order-product-catalog': customerCatalog });
  return { pool, db, service, catalog, bot };
}

test('prepara una oferta en el chat asociado al pedido y respeta la baja comercial', async t => {
  const { pool, db, service } = await fixture(t);
  const offer = await service.preview(db, 3, request);
  assert.equal(offer.conversationId, 15);
  assert.match(offer.message, /#DR-42/);
  assert.match(offer.message, /Manjar — \$6\.000/);
  assert.equal(offer.total, 29600);
  const current = await pool.query('SELECT items FROM orders WHERE id = 42');
  assert.deepEqual(JSON.parse(current.rows[0].items), original);
  await pool.exec("INSERT INTO contacts VALUES (3, '+56 9 1234 5678', TRUE)");
  await assert.rejects(service.preview(db, 3, request), /dejar de recibir ofertas/);
});

test('suma los extras a la carga y preserva el total original y sus líneas', async t => {
  const { pool, db, service } = await fixture(t);
  const input = { ...request, mode: 'add' };
  const preview = await service.preview(db, 3, input);
  const result = await service.apply(db, 3, { ...input, signature: preview.signature });
  assert.deepEqual(JSON.parse(result.after.items)[0], original[0]);
  assert.equal(JSON.parse(result.after.items).length, 3);
  assert.equal(Number(result.after.total_price), 29600);
  assert.equal(Number(result.after.payment_transfer_amount), 29600);
  assert.equal(result.syncedRoutes, 1);
  const { rows: [route] } = await pool.query('SELECT * FROM delivery_routes WHERE id = 101');
  assert.equal(route.orders[0].totalPrice, 29600);
  assert.equal(route.optimized_route[0].items.length, 3);
  assert.deepEqual(route.load_checklist, {});
  await assert.rejects(service.apply(db, 3, { ...input, signature: preview.signature }), /cambiaron/);
});

test('guarda los extras de Shopify y protege pedidos pagados, iniciados o sin stock', async t => {
  const { pool, db, service, catalog } = await fixture(t);
  const input = { ...request, source: 'shopify', id: '75', mode: 'add' };
  const quote = await service.preview(db, 3, input);
  catalog[0].stock = 0;
  await assert.rejects(service.apply(db, 3, { ...input, signature: quote.signature }), /stock suficiente/);
  catalog[0].stock = 2;
  const result = await service.apply(db, 3, { ...input, signature: quote.signature });
  assert.equal(result.after.delivery_modified, true);
  assert.equal(result.after.items.length, 3);

  await pool.exec("UPDATE shopify_orders SET financial_status = 'paid'; UPDATE orders SET status = 'en_camino';");
  await assert.rejects(service.preview(db, 3, input), /pago registrado/);
  await assert.rejects(service.preview(db, 3, request), /antes del despacho/);
  await assert.rejects(service.preview(db, 5, request), /no encontrado/);
});

const whatsapp = { id: 15, source_channel: 'whatsapp', agent_mode: 'ai', pipeline_state: 'done' };
const historyOf = quote => [{ direction: 'outbound', prompt_version: quote.promptVersion, sent_by: 'ai' }];

async function future(pool) {
  await pool.query('UPDATE orders SET delivery_date = $1', [addDays(date, 1)]);
}

test('el bot omite los extras sin stock y verifica las bandejas ya encargadas', async t => {
  const { pool, db, catalog, bot } = await fixture(t);
  await future(pool);
  catalog[0].stock = 1;
  assert.equal(await bot.offer(db, 3, whatsapp, 42, { now: new Date() }), null);
  catalog[0].stock = 2;
  const offer = await bot.offer(db, 3, whatsapp, 42, { now: new Date() });
  assert.match(offer.response, /promoción de 2 bandejas.*\$8\.200/);
  assert.equal(await bot.offer(db, 3, whatsapp, 42, { now: new Date() }), null);
  catalog[0].stock = 1;
  const reply = await bot.reply(db, 3, whatsapp, 'Sí, agrégalo', historyOf(offer), new Date());
  assert.match(reply.response, /no tengo stock/);
  const { rows: [order] } = await pool.query('SELECT * FROM orders WHERE id = 42');
  assert.deepEqual(JSON.parse(order.items), original);
});

test('el bot cotiza una alternativa y pide confirmar de nuevo si cambia el precio', async t => {
  const { pool, db, catalog, bot } = await fixture(t);
  await future(pool);
  catalog.push({ id: 11, title: 'Queso de cabra', stock: 2, price: 7000, active: true });
  const offer = await bot.offer(db, 3, whatsapp, 42, { now: new Date() });
  const alternative = await bot.reply(db, 3, whatsapp, '¿Tienes queso?', historyOf(offer), new Date());
  assert.match(alternative.response, /Queso de cabra por \$7\.000/);
  assert.match(alternative.response, /nuevo total sería \$19\.800/);
  catalog.at(-1).price = 7100;
  const newPrice = await bot.reply(db, 3, whatsapp, 'Sí, agrégalo', historyOf(alternative), new Date());
  assert.match(newPrice.response, /precio del extra cambió/);
  assert.match(newPrice.response, /\$7\.100/);
  const old = await bot.reply(db, 3, whatsapp, 'Sí', historyOf(alternative), new Date());
  assert.equal(old.orderUpdated, undefined);
  const confirmed = await bot.reply(db, 3, whatsapp, 'Sí, agrégalo', historyOf(newPrice), new Date());
  assert.equal(confirmed.orderUpdated.orderId, 42);
  assert.match(confirmed.response, /\$19\.900/);
  const repeated = await bot.reply(db, 3, whatsapp, 'Sí', historyOf(newPrice), new Date());
  assert.equal(repeated.skipped, true);
  const { rows: [order] } = await pool.query('SELECT * FROM orders WHERE id = 42');
  assert.equal(order.customer_modified, true);
  assert.equal(order.bot_add_on.status, 'fulfilled');
  assert.equal(JSON.parse(order.items).length, 2);
});

test('una pregunta de despacho continúa el flujo habitual y los extras cierran a la hora configurada', async t => {
  const { pool, db, bot } = await fixture(t);
  const beforeCutoff = new Date('2026-11-30T14:50:00Z');
  const afterCutoff = new Date('2026-11-30T16:01:00Z');
  await pool.query('UPDATE orders SET delivery_date = $1', ['2026-11-30']);
  db.getSetting = async (_, key) => key === 'delivery_info' ? JSON.stringify({ cutoffTime: '13:00' }) : null;
  const offer = await bot.offer(db, 3, whatsapp, 42, { now: beforeCutoff, cutoffTime: '13:00' });
  const reply = await bot.reply(db, 3, whatsapp, 'Sí', historyOf(offer), afterCutoff);
  assert.match(reply.response, /ya no está disponible/);
  await pool.query('UPDATE orders SET bot_add_on = NULL');
  const fresh = await bot.offer(db, 3, whatsapp, 42, { now: beforeCutoff, cutoffTime: '13:00' });
  assert.equal(await bot.reply(db, 3, whatsapp, '¿A qué hora llega el despacho?', historyOf(fresh), beforeCutoff), null);
  const unrelatedYes = await bot.reply(db, 3, whatsapp, 'Sí', historyOf(fresh), beforeCutoff);
  assert.equal(unrelatedYes.skipped, true);
});

test('la segunda bandeja cobra la diferencia de la promoción y conserva el precio de la primera', async t => {
  const { pool, db, bot, catalog } = await fixture(t);
  await future(pool);
  delete catalog[0].pairPrice;
  assert.equal(await bot.offer(db, 3, whatsapp, 42, { now: new Date() }), null);
  catalog[0].pairPrice = 19000;
  const offer = await bot.offer(db, 3, whatsapp, 42, { now: new Date() });
  assert.match(offer.response, /\$8\.200/);
  const confirmed = await bot.reply(db, 3, whatsapp, 'Sí, agrégalo', historyOf(offer), new Date());
  assert.match(confirmed.response, /\$21\.000/);
  const { rows: [order] } = await pool.query('SELECT items, total_price FROM orders WHERE id = 42');
  const [first, second] = JSON.parse(order.items);
  assert.equal(first.price + second.price, 19000);
  assert.equal(Number(order.total_price), 21000);
});

test('desde dos bandejas, incluso de formatos distintos, solo ofrece aceitunas o queso con stock', async t => {
  const { pool, db, bot, catalog } = await fixture(t);
  await future(pool);
  const anotherTray = { name: 'Huevos L Bandeja', product_id: 12, quantity: 1, price: 8500 };
  await pool.query('UPDATE orders SET items = $1', [JSON.stringify([...original, anotherTray])]);
  catalog[0].stock = 10;
  catalog.push({ id: 11, title: 'Aceitunas verdes', stock: 0, price: 5000, active: true },
    { id: 13, title: 'Queso de cabra', stock: 2, price: 7000, active: true });
  const cheese = await bot.offer(db, 3, whatsapp, 42, { now: new Date() });
  assert.match(cheese.response, /Queso de cabra por \$7\.000/);
  await pool.exec('UPDATE orders SET bot_add_on = NULL');
  catalog.at(-2).stock = 1;
  const olives = await bot.offer(db, 3, whatsapp, 42, { now: new Date() });
  assert.match(olives.response, /Aceitunas verdes por \$5\.000/);
  await pool.exec('UPDATE orders SET bot_add_on = NULL');
  catalog.at(-1).stock = 0;
  catalog.at(-2).stock = 0;
  assert.equal(await bot.offer(db, 3, whatsapp, 42, { now: new Date() }), null);
});

test('una bandeja con stock solo se ofrece y se agrega mientras esté activa', async t => {
  const { pool, db, bot, catalog } = await fixture(t);
  await future(pool);
  catalog[0].active = false;
  assert.equal(await bot.offer(db, 3, whatsapp, 42, { now: new Date() }), null);
  catalog[0].active = true;
  const offer = await bot.offer(db, 3, whatsapp, 42, { now: new Date() });
  catalog[0].active = false;
  const refused = await bot.reply(db, 3, whatsapp, 'Sí, agrégalo', historyOf(offer), new Date());
  assert.match(refused.response, /extra dejó de estar disponible/);
  const { rows: [order] } = await pool.query('SELECT items, bot_add_on FROM orders WHERE id = 42');
  assert.deepEqual(JSON.parse(order.items), original);
  assert.equal(order.bot_add_on.status, 'closed');
});
