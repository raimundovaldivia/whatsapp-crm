const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('order history returns the proposed delivery date for CRM and Shopify only in the current organization', async () => {
  const engine = new PGlite();
  const pool = {
    async query(sql, params) {
      const result = params?.length ? await engine.query(sql, params) : (await engine.exec(sql)).at(-1);
      return { ...result, rowCount: result.affectedRows ?? result.rows?.length ?? 0 };
    },
  };
  class Pool {
    query(...args) { return pool.query(...args); }
    async connect() { return { query: pool.query, release() {} }; }
    async end() {}
  }
  try {
    await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
    await engine.exec(`
      INSERT INTO organizations (id, name, slug) VALUES (1, 'Test one', 'test-one'), (2, 'Test two', 'test-two');
      INSERT INTO orders (organization_id, customer_phone, items, total_price, status, delivery_date)
        VALUES (1, '56900000123', '[]', '9900', 'nuevo', '2026-12-19'),
               (1, '56900000123', '[]', '9900', 'nuevo', NULL),
               (2, '56900000123', '[]', '9900', 'nuevo', '2026-12-24');
      INSERT INTO shopify_orders (organization_id, shopify_order_id, customer_phone, delivery_date)
        VALUES (1, '101', '56900000123', '2026-12-21');
    `);
    const router = load('src/routes/orders.js', {
      '../db/database': { getPool: () => pool },
      '../services/customer-identity': require('../src/services/customer-identity'),
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    });
    const res = response();
    await handler(router, 'get', '/history/:phone')({ orgId: 1, params: { phone: '56900000123' } }, res);
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.shopifyOrders[0].delivery_date, '2026-12-21');
    const dates = Array.from(res.body.data.botOrders, order => order.delivery_date);
    assert.deepEqual(dates.sort(), ['2026-12-19', null]);
  } finally {
    await engine.close();
  }
});
