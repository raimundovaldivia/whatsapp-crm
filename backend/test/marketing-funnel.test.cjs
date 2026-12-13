const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { getMarketingFunnel } = require('../src/services/marketing-funnel');

test('counts unique inbound leads, verified deliveries and current chat stages by organization', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    SET TIME ZONE 'Pacific/Auckland';
    CREATE TABLE contacts (id serial PRIMARY KEY, organization_id int, phone text, client_type text, updated_at timestamp);
    INSERT INTO contacts (organization_id, phone, client_type, updated_at) VALUES
      (1, '912345671', 'empresa', '2026-10-01'),
      (1, '+56 9 1234 5671', 'personal', '2026-11-01'),
      (2, '912345671', 'empresa', '2026-12-01'),
      (1, '912345675', 'empresa', NULL);
    CREATE TABLE conversations (
      id int PRIMARY KEY, organization_id int, phone_number text, source_channel text DEFAULT 'whatsapp',
      pipeline_state text DEFAULT 'exploring', order_draft text DEFAULT '{}', contact_name text DEFAULT 'Cliente',
      attribution_source_type text, attribution_ad_id text, attribution_first_seen_at timestamptz
    );
    CREATE TABLE messages (id serial PRIMARY KEY, conversation_id int, direction text, created_at timestamp);
    CREATE TABLE orders (
      id serial PRIMARY KEY, organization_id int, conversation_id int, customer_phone text,
      status text, created_at timestamp, delivered_at timestamp, shopify_order_id text, total_price text
    );
    CREATE TABLE shopify_orders (
      organization_id int, shopify_order_id text, customer_phone text, crm_status text,
      financial_status text, shopify_created_at timestamp, delivered_at timestamp, total_price numeric
    );
    CREATE TABLE whatsapp_attributions (
      organization_id int, conversation_id int, message_id int, source_type text,
      ad_id text, ctwa_clid text, first_seen_at timestamptz
    );
    INSERT INTO conversations (id, organization_id, phone_number, source_channel, pipeline_state, order_draft) VALUES
      (1, 1, '912345671', 'whatsapp', 'interested', '{}'),
      (2, 1, '+56 9 1234 5671', 'whatsapp', 'done', '{}'),
      (3, 1, '912345672', 'whatsapp', 'awaiting_payment', '{}'),
      (4, 1, NULL, 'instagram', 'collecting_order', '{"items":[{}],"address":"Calle 4","city":"La Serena"}'),
      (5, 1, '912345673', 'whatsapp', 'done', '{}'),
      (6, 1, '912345674', 'whatsapp', 'exploring', '{}'),
      (7, 2, '912345672', 'whatsapp', 'done', '{}'),
      (8, 1, '912345675', 'whatsapp', 'done', '{}'),
      (9, 1, NULL, 'facebook', 'exploring', '{}'),
      (10, 1, '912345676', 'whatsapp', 'done', '{}'),
      (11, 1, '912345677', 'whatsapp', 'collecting_order', '{"items":[{}],"address":"Calle 1","city":"La Serena"}');
    INSERT INTO messages (conversation_id, direction, created_at) VALUES
      (1, 'inbound', '2026-12-02 03:05'), (2, 'inbound', '2026-12-03 14:00'),
      (3, 'inbound', '2026-12-02 02:59'), (3, 'inbound', '2026-12-04 14:00'),
      (4, 'inbound', '2026-12-02 15:00'), (5, 'inbound', '2026-12-02 16:00'),
      (6, 'outbound', '2026-12-02 16:00'), (7, 'inbound', '2026-12-02 16:00'),
      (8, 'inbound', '2026-12-03 16:00'), (9, 'inbound', '2026-12-03 17:00'),
      (10, 'inbound', '2026-12-03 18:00'), (11, 'inbound', '2026-12-03 19:00');
    INSERT INTO orders (organization_id, conversation_id, customer_phone, status, created_at, delivered_at, shopify_order_id) VALUES
      (1, 2, NULL, 'entregado', '2026-12-03 15:00', '2026-12-04 14:00', NULL),
      (1, 3, NULL, 'paid', '2026-12-04 15:00', NULL, NULL),
      (1, 5, NULL, 'entregado', '2026-11-20', '2026-11-21', NULL),
      (1, 5, NULL, 'entregado', '2026-12-02 18:00', '2026-12-03 16:00', NULL),
      (2, 7, NULL, 'entregado', '2026-12-02 18:00', '2026-12-03 16:00', NULL),
      (1, 8, NULL, 'entregado', '2026-12-02 18:00', '2026-12-02 20:00', '123'),
      (1, 10, NULL, 'cancelled', '2026-12-03 19:00', '2026-12-04 17:00', NULL),
      (1, 11, NULL, 'por_despachar', '2026-12-03 20:00', NULL, NULL);
    INSERT INTO shopify_orders VALUES
      (1, '123', '56912345675', 'entregado', 'PENDING', '2026-12-02', '2026-12-04 10:00', 10000),
      (2, '456', '56912345672', 'entregado', 'PENDING', '2026-12-02', '2026-12-04 10:00', 35000),
      (1, '789', '56912345671', 'entregado', 'PENDING', '2026-12-03 15:00', NULL, 27000);
    UPDATE orders SET shopify_order_id = '789', total_price = '30000' WHERE organization_id = 1 AND conversation_id = 2;
    UPDATE orders SET total_price = '40000' WHERE organization_id = 2 AND conversation_id = 7;
    INSERT INTO orders (organization_id, conversation_id, status, created_at, delivered_at, total_price)
      VALUES (1, 2, 'entregado', '2026-12-04 15:00', '2026-12-04 16:00', '50000');
    ALTER TABLE orders ADD COLUMN items text;
    ALTER TABLE shopify_orders ADD COLUMN items text;
    UPDATE shopify_orders SET items = '[{"name":"Caja XL de 100","quantity":1}]' WHERE shopify_order_id = '789';
    UPDATE orders SET items = '[{"name":"Huevos L bandeja de 30","quantity":2}]' WHERE conversation_id = 2;
    UPDATE orders SET items = '[{"title":"Huevos XL","quantity":2}]' WHERE conversation_id = 8;
    INSERT INTO whatsapp_attributions VALUES
      (1, 1, 1, 'ad', 'abc', NULL, '2026-12-02 03:05+00'),
      (1, 3, 4, 'ad', 'abc', NULL, '2026-12-04 14:00+00');
  `);

  const pool = { query: (sql, params) => db.query(sql.replaceAll('NOW()', "TIMESTAMPTZ '2026-12-04 20:00+00'"), params) };
  const report = await getMarketingFunnel(pool, 1, 3);
  const cut = await getMarketingFunnel(pool, 1, { from: '2026-12-02', to: '2026-12-03' });
  assert.equal(cut.end, '2026-12-03');
  assert.equal(cut.acquisition.ads.converted, 0);
  assert.equal(cut.eggs.history.personal.all.customers, 0);
  assert.equal(report.eggs.recent.personal.all.units, 160);
  assert.deepEqual(report.eggs.recent.personal.recovery, { count: 1, days: 0 });
  const day = await getMarketingFunnel(pool, 1, { from: '2026-12-04', to: '2026-12-04' });
  assert.equal(day.eggs.recent.personal.all.customers, 0);
  assert.equal(day.recent.personal.customers, 1);
  assert.equal(day.eggs.history.personal.all.units, 160);
  assert.deepEqual(report.eggs.history.all.all, { customers: 2, orders: 3, revenue: 87000, units: 160, missing: 1 });
  assert.equal(report.eggs.history.empresa.once.missing, 1);
  assert.equal(report.eggs.history.all.complete.customers, 1);
  assert.equal(report.eggs.ads.personal.repeat.units, 160);
  assert.deepEqual((await getMarketingFunnel(pool, 1, 1)).eggs.history, report.eggs.history);
  await db.exec("UPDATE orders SET items = '[{\"name\":\"Queso\",\"quantity\":1}]' WHERE total_price = '50000'");
  assert.equal((await getMarketingFunnel(pool, 1, 3)).eggs.history.personal.all.customers, 0);
  assert.deepEqual(report.summary, {
    contacts: 8, leads: 6, newLeads: 5, ordered: 3, converted: 1, existingCustomers: 2, repeatBuyers: 1,
  });
  assert.deepEqual([report.start, report.end], ['2026-12-02', '2026-12-04']);
  assert.deepEqual(Object.fromEntries(report.stages.filter(stage => stage.count).map(stage => [stage.key, stage.count])), {
    exploring: 1, pending_confirmation: 1, confirmed: 1, awaiting_payment: 1, done: 1, delivered: 1,
  });
  assert.equal(report.channels.find(channel => channel.key === 'instagram').leads, 1);
  assert.equal(report.sources.find(source => source.key === 'meta_ad').converted, 1);
  const { segments, ...totals } = report.lifetime;
  assert.deepEqual(segments.personal.ads, totals.ads);
  assert.deepEqual(segments.personal.history, totals.ads);
  assert.deepEqual(segments.empresa.history, { customers: 1, revenue: 10000, deliveries: 1, missing: 0 });
  assert.equal(segments.empresa.ads.customers, 0);
  assert.deepEqual(segments.unknown.history, { customers: 1, revenue: 0, deliveries: 2, missing: 2 });
  assert.deepEqual(totals, {
    history: { customers: 3, revenue: 87000, deliveries: 5, missing: 2 },
    ads: { customers: 1, revenue: 77000, deliveries: 2, missing: 0 },
  });
  assert.deepEqual((await getMarketingFunnel(pool, 1, 1)).lifetime.history, report.lifetime.history);
  assert.deepEqual(report.acquisition, {
    all: { leads: 5, converted: 1, ordersWithAmount: 1, revenue: 27000 },
    ads: { leads: 1, converted: 1, ordersWithAmount: 1, revenue: 27000 },
  });
  assert.equal(report.daily.find(day => day.date === '2026-12-02').converted, 1);
  assert.equal(report.daily.find(day => day.date === '2026-12-04').converted, 0);
  assert.equal((await getMarketingFunnel(pool, 2, 3)).summary.converted, 1);
  assert.equal((await getMarketingFunnel(pool, 3, 3)).summary.contacts, 0);

  await db.exec(`
    INSERT INTO conversations (id, organization_id, phone_number) VALUES
      (12, 1, '912345678'), (13, 1, '912345679');
    INSERT INTO messages (conversation_id, direction, created_at) VALUES
      (12, 'inbound', '2026-11-29 02:59:59'), (13, 'inbound', '2026-11-29 03:00:00');
    INSERT INTO whatsapp_attributions VALUES (1, 13, NULL, 'ad', 'abc', NULL, '2026-11-29 03:00+00');
  `);
  const week = await getMarketingFunnel(pool, 1, 'week');
  assert.deepEqual([week.start, week.end, week.daily.length], ['2026-11-29', '2026-12-04', 6]);
  assert.equal(week.daily[0].leads, 1);
  assert.equal(week.acquisition.ads.leads, 2);
  const partlySaturdayInChile = { query: (sql, params) => db.query(sql.replaceAll('NOW()', "TIMESTAMPTZ '2026-11-29 02:59:59+00'"), params) };
  const saturday = await getMarketingFunnel(partlySaturdayInChile, 1, 'week');
  assert.deepEqual([saturday.start, saturday.end], ['2026-11-22', '2026-11-28']);

  await db.exec("UPDATE shopify_orders SET total_price = NULL WHERE shopify_order_id = '789'; UPDATE orders SET total_price = 'sin monto' WHERE shopify_order_id = '789'");
  assert.deepEqual((await getMarketingFunnel(pool, 1, 3)).acquisition.ads, {
    leads: 1, converted: 1, ordersWithAmount: 0, revenue: 0,
  });

  await db.exec(`UPDATE shopify_orders SET total_price = 20000 WHERE shopify_order_id = '789';
    UPDATE orders SET items = '[{"name":"Bandeja de 30 huevos","quantity":2}]' WHERE total_price = '50000'`);
  assert.deepEqual((await getMarketingFunnel(pool, 1, 3)).eggs.history.personal.recovery, { count: 1, days: 1 });
  await db.exec("UPDATE shopify_orders SET total_price = NULL WHERE shopify_order_id = '789'");
  const databasePath = require.resolve('../src/db/database');
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  const users = {
    1: { id: 1, role: 'owner', organization_id: 1 },
    2: { id: 2, role: 'agent', organization_id: 1 },
  };
  require.cache[databasePath] = { exports: { getPool: () => pool, getUserById: id => users[id] } };
  const { generateToken } = require('../src/middleware/auth');
  const app = require('express')();
  app.use('/api/dashboard', require('../src/routes/dashboard'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/dashboard/marketing-funnel`;
  const headers = user => ({ Authorization: `Bearer ${generateToken(user)}` });
  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(base, { headers: headers(users[2]) })).status, 403);
  assert.equal((await fetch(`${base}?days=1&days=2`, { headers: headers(users[1]) })).status, 400);
  assert.equal((await fetch(`${base}?period=week&days=7`, { headers: headers(users[1]) })).status, 400);
  for (const query of ['from=2025-02-29&to=2025-03-01','from=2025-01-01&to=2025-04-01','from=2025-01-01','from=2025-02-02&to=2025-01-01']) {
    assert.equal((await fetch(base + '?' + query, { headers: headers(users[1]) })).status, 400);
  }
  const custom = await fetch(base + '?from=2025-01-01&to=2025-01-07', { headers: headers(users[1]) });
  assert.equal((await custom.json()).data.daily.length, 7);
  const weekResponse = await fetch(`${base}?period=week`, { headers: headers(users[1]) });
  assert.equal(weekResponse.status, 200);
  assert.equal((await weekResponse.json()).data.start, '2026-11-29');
  const response = await fetch(`${base}?days=3&organizationId=2`, { headers: headers(users[1]) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await response.json()).data.summary, report.summary);
});
