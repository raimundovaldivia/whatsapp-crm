const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareDatabase } = require('../src/services/database-startup');

test('explicit existing-database deployment never calls schema or business-data setup', async () => {
  await prepareDatabase(() => { throw new Error('Database mutation forbidden'); }, { SKIP_DATABASE_SETUP: '1' });
});

test('normal startup still initializes the database and propagates setup failures', async () => {
  let initialized = false;
  await prepareDatabase(async () => { initialized = true; }, {});
  assert.equal(initialized, true);
  await assert.rejects(prepareDatabase(async () => { throw new Error('Database unavailable'); }, {}), /Database unavailable/);
});

test('the cash collection migration restores a missing table and preserves unassigned collections on restart', async t => {
  const { PGlite } = require('@electric-sql/pglite');
  const { ensureDeliveryCashCollections } = require('../src/db/setup');
  const { load, handler, response, noop } = require('./helpers.cjs');
  const engine = new PGlite();
  t.after(() => engine.close());
  await engine.exec(`
    CREATE TABLE organizations (id INT PRIMARY KEY);
    CREATE TABLE delivery_routes (id INT PRIMARY KEY, organization_id INT, status TEXT);
    CREATE TABLE orders (id INT PRIMARY KEY, organization_id INT, status TEXT, payment_method TEXT, total_price INT);
    CREATE TABLE order_installments (organization_id INT, source TEXT, order_id TEXT, amount INT);
    CREATE TABLE payment_proofs (organization_id INT, order_id INT, order_ids INT[], status TEXT, verification_method TEXT);
    CREATE TABLE bank_movements (organization_id INT, status TEXT, matched_orders JSONB);
    INSERT INTO organizations VALUES (1), (2);
    INSERT INTO orders VALUES (41,1,'entregado','transferencia',9000), (42,2,'entregado','transferencia',6000);
  `);
  const pool = {
    query: (sql, params) => params ? engine.query(sql, params) : engine.exec(sql),
  };
  const router = load('src/routes/delivery-cash-collections.js', {
    '../db/database': { getPool: () => pool },
    '../middleware/auth': { requireRole: () => noop },
  });
  const pending = handler(router, 'get', '/pending');
  const before = response();
  await pending({ orgId: 1 }, before);
  assert.equal(before.code, 500);

  await ensureDeliveryCashCollections(pool);
  await engine.exec(`
    INSERT INTO delivery_cash_collections
      (id, organization_id, source, order_id, order_label, customer_name, destination, scheduled_balance)
    VALUES
      ('00000000-0000-0000-0000-000000000001', 1, 'bot', '41', 'DR-41', 'Prueba', 'Dirección de prueba', 9000),
      ('00000000-0000-0000-0000-000000000002', 2, 'bot', '42', 'DR-42', 'Prueba', 'Dirección de prueba', 6000);
  `);
  await ensureDeliveryCashCollections(pool);
  const after = response();
  await pending({ orgId: 1 }, after);
  assert.equal(after.code, 200, JSON.stringify(after.body));
  assert.equal(after.body.collections.length, 1);
  assert.equal(after.body.collections[0].order_id, '41');
  assert.equal(after.body.collections[0].route_id, null);
});

test('existing production databases can read both order lists after an upgrade and a restart', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const { load, handler, response, noop } = require('./helpers.cjs');
  const engine = new PGlite();
  const query = (sql, params) => params?.length ? engine.query(sql, params) : engine.exec(sql).then(results => results.at(-1));
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  try {
    const { setupDatabase, ensureDispatchAddressColumns } = load('src/db/setup.js', { pg: { Pool } });
    await setupDatabase();
    await engine.exec(`
      ALTER TABLE contacts DROP COLUMN address_description;
      ALTER TABLE shopify_orders DROP COLUMN shipping_address2, DROP COLUMN shipping_address_description;
      INSERT INTO organizations (id, name, slug) VALUES (1, 'Test', 'test');
      INSERT INTO contacts (organization_id, phone, address2) VALUES (1, '56911111111', 'Casa B');
      INSERT INTO orders (organization_id, customer_name, customer_phone, items) VALUES (1, 'Prueba', '56911111111', '[]');
      INSERT INTO shopify_orders (organization_id, shopify_order_id, customer_name, items)
      VALUES (1, '42', 'Prueba', '[]');
    `);
    const pool = new Pool();
    const orders = load('src/routes/orders.js', {
      '../db/database': load('src/db/database.js', { pg: { Pool } }),
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    });
    async function list(path) {
      const res = response();
      await handler(orders, 'get', path)({ orgId: 1, query: {} }, res);
      return res;
    }
    for (const path of ['/', '/shopify']) {
      const res = await list(path);
      assert.equal(res.code, 500);
      assert.match(res.body.error, /column .*address_description.* does not exist/);
    }
    const start = () => prepareDatabase(() => assert.fail('Must skip full setup'), { SKIP_DATABASE_SETUP: '1' },
      () => ensureDispatchAddressColumns(pool));
    await start();
    await engine.exec("UPDATE shopify_orders SET shipping_address2 = 'Depto. 2'");
    await start();
    for (const path of ['/', '/shopify']) {
      const res = await list(path);
      assert.equal(res.code, 200, JSON.stringify(res.body));
      assert.equal((res.body.data || res.body.orders).length, 1);
    }
    assert.equal((await query('SELECT address2 FROM contacts')).rows[0].address2, 'Casa B');
    assert.equal((await query('SELECT shipping_address2 FROM shopify_orders')).rows[0].shipping_address2, 'Depto. 2');
  } finally {
    await engine.close();
  }
});

test('existing databases can store delivery pins without running full setup', async t => {
  const { PGlite } = require('@electric-sql/pglite');
  const { ensureDispatchAddressColumns } = require('../src/db/setup');
  const engine = new PGlite();
  t.after(() => engine.close());

  const tables = ['contacts', 'shopify_orders', 'orders', 'order_returns'];
  for (const table of tables) {
    await engine.exec(`CREATE TABLE ${table} (id INT PRIMARY KEY); INSERT INTO ${table} VALUES (1);`);
  }

  const start = () => prepareDatabase(() => assert.fail('Must skip full setup'), { SKIP_DATABASE_SETUP: '1' },
    () => ensureDispatchAddressColumns(engine));
  const readPin = async table => (await engine.query(`SELECT manual_delivery_point FROM ${table} WHERE id = 1`)).rows[0].manual_delivery_point;
  const pin = { lat: -29.907, lng: -71.246 };

  await assert.rejects(() => readPin('orders'), /column "manual_delivery_point" does not exist/);
  await start();

  for (const table of tables) {
    assert.equal(await readPin(table), null);
    await engine.query(`UPDATE ${table} SET manual_delivery_point = $1::jsonb WHERE id = 1`, [JSON.stringify(pin)]);
  }

  await start();
  for (const table of tables) assert.deepEqual(await readPin(table), pin);
});

test('the repurchase column can be added to an existing database without running full setup', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const { load } = require('./helpers.cjs');
  const engine = new PGlite();
  try {
    const { ensureRepurchaseIntervalColumn } = load('src/db/setup.js', { pg: {} });
    await engine.exec("CREATE TABLE contacts (id integer PRIMARY KEY); INSERT INTO contacts VALUES (1)");
    const upgrade = () => ensureRepurchaseIntervalColumn({ query: sql => engine.exec(sql) });
    const read = () => engine.query('SELECT repurchase_interval_days FROM contacts WHERE id = 1');
    await assert.rejects(read, /column .*repurchase_interval_days.* does not exist/);
    await upgrade();
    assert.equal((await read()).rows[0].repurchase_interval_days, null);
    await engine.exec('UPDATE contacts SET repurchase_interval_days = 14 WHERE id = 1');
    await upgrade();
    assert.equal((await read()).rows[0].repurchase_interval_days, 14);
    await assert.rejects(() => engine.exec('UPDATE contacts SET repurchase_interval_days = 181'), /check constraint/);
  } finally {
    await engine.close();
  }
});

test('existing databases can reserve Evolution recipients after startup without full setup', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const { load } = require('./helpers.cjs');
  const { reserveEvolutionRecipient } = require('../src/services/broadcast-evolution-claims');
  const engine = new PGlite();
  try {
    const { ensureBroadcastEvolutionClaims } = load('src/db/setup.js', { pg: {} });
    await engine.exec(`
      CREATE TABLE organizations (id INT PRIMARY KEY);
      CREATE TABLE conversations (id INT, organization_id INT, phone_number TEXT);
      CREATE TABLE broadcast_campaigns (id INT, organization_id INT, sending_provider TEXT);
      CREATE TABLE broadcast_campaign_recipients (
        campaign_id INT, organization_id INT, destination_phone TEXT, result_status TEXT, created_at TIMESTAMPTZ
      );
      CREATE TABLE campaign_offers (
        conversation_id INT, organization_id INT, product_id TEXT, offer_price INT, scope JSONB,
        sent_at TIMESTAMPTZ, expires_at TIMESTAMPTZ
      );
      INSERT INTO organizations VALUES (1);
    `);
    const start = () => prepareDatabase(() => assert.fail('Must skip full setup'), { SKIP_DATABASE_SETUP: '1' },
      () => ensureBroadcastEvolutionClaims({ query: sql => engine.exec(sql) }));
    const reserve = () => reserveEvolutionRecipient(engine, 1, '56911111111', []);
    await assert.rejects(reserve, /relation "broadcast_evolution_claims" does not exist/);
    await start();
    assert.ok(await reserve());
    await start();
    assert.equal(await reserve(), null);
  } finally {
    await engine.close();
  }
});

test('existing production databases can read payment accounts after creating the credits table', async t => {
  const { PGlite } = require('@electric-sql/pglite');
  const { load } = require('./helpers.cjs');
  const engine = new PGlite();
  t.after(() => engine.close());
  const query = (sql, params) => params?.length ? engine.query(sql, params) : engine.exec(sql).then(results => results.at(-1));
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }

  const { setupDatabase, ensurePaymentAccountCredits } = load('src/db/setup.js', { pg: { Pool } });
  await setupDatabase();
  await engine.exec(`
    DROP TABLE payment_account_credits;
    INSERT INTO organizations(id,name,slug) VALUES (1,'Tienda','tienda');
    INSERT INTO orders(id,organization_id,customer_name,customer_phone,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES (21,1,'Cliente','56912345678','[]',14900,'entregado','transferencia','2026-12-08','2026-12-09');
  `);
  const pool = new Pool();
  const { getAccounts } = load('src/services/payment-accounts.js', {
    '../db/database': load('src/db/database.js', { pg: { Pool } }),
  });
  const readAccounts = () => getAccounts(1, '2026-12');
  await assert.rejects(readAccounts, /relation "payment_account_credits" does not exist/);

  const start = () => prepareDatabase(() => assert.fail('Must skip full setup'), { SKIP_DATABASE_SETUP: '1' },
    () => ensurePaymentAccountCredits(pool));
  await start();
  assert.equal((await readAccounts()).summary.receivable, 14900);
  await engine.exec(`
    INSERT INTO payment_account_credits (proof_id,organization_id,order_id,customer_phone,amount,created_at)
      VALUES (1,1,21,'56912345678',100,'2026-12-09T12:00:00Z');
  `);
  await start();
  assert.equal((await readAccounts()).accounts[0].credit_balance, 100);
});
