const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { handler, load, noop, response } = require('./helpers.cjs');
const zoneService = require('../src/services/order-delivery-zone');

test('matches explicit sectors while leaving ambiguous and unknown addresses unassigned', () => {
  const { resolveOrderDeliveryZone } = zoneService;
  assert.equal(resolveOrderDeliveryZone({ address: 'Pasaje Uno 123, sector Altovalsol, La Serena' }).name, 'Altovalsol');
  assert.equal(resolveOrderDeliveryZone({ sector: 'Peñuelas', city: 'Coquimbo' }).name, 'Peñuelas');
  assert.equal(resolveOrderDeliveryZone({ address: 'Calle Centro 123', city: 'La Serena' }), null);
  assert.equal(resolveOrderDeliveryZone({ sector: 'El Milagro', city: 'Vicuña' }), null);
  assert.equal(resolveOrderDeliveryZone({ address: 'Calle Uno 123, El Milagro, San Joaquín' }), null);
});

test('assigns historical Resel and Shopify orders and persists organization-scoped overrides', async () => {
  const engine = new PGlite();
  const query = async (sql, params) => {
    const result = params?.length ? await engine.query(sql, params) : (await engine.exec(sql)).at(-1);
    return { ...result, rowCount: result.affectedRows ?? result.rows?.length ?? 0 };
  };
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }

  try {
    await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
    await engine.exec(`
      INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'),(2,'B','b');
      INSERT INTO orders(id,organization_id,customer_name,shipping_address,items)
        VALUES(1,1,'Cliente','{"address1":"Casa 3, La Florida","city":"La Serena"}','[]');
      INSERT INTO shopify_orders(id,organization_id,shopify_order_id,raw_json)
        VALUES(1,1,'123','{"shippingAddress":{"address1":"Calle 20","address2":"Tierras Blancas","city":"Coquimbo"}}');
    `);
    const router = load('src/routes/orders.js', {
      '../db/database': { getPool: () => new Pool(), getShopifyOrdersSyncedAt: async () => null },
      '../services/order-delivery-zone': zoneService,
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    });
    const request = async (method, path, body, orgId = 1) => {
      const res = response();
      await handler(router, method, path)({ orgId, body }, res);
      return res;
    };
    const botOrder = async () => (await request('get', '/')).body.data[0];
    const shopifyOrder = async () => (await request('get', '/shopify')).body.orders[0];
    assert.equal((await botOrder()).delivery_zone.name, 'La Florida');
    assert.equal((await shopifyOrder()).delivery_zone.name, 'Tierras Blancas');
    const override = { id: 1, source: 'shopify', zoneId: 'coquimbo:sindempart' };
    assert.equal((await request('patch', '/delivery-zone', override, 2)).code, 404);
    assert.equal((await request('patch', '/delivery-zone', { ...override, zoneId: 'inventada' })).code, 400);
    assert.equal((await request('patch', '/delivery-zone', override)).code, 200);
    assert.equal((await shopifyOrder()).delivery_zone.name, 'Sindempart');
    assert.equal((await botOrder()).delivery_zone.name, 'La Florida');
    assert.equal((await request('patch', '/delivery-zone', { ...override, zoneId: null })).code, 200);
    assert.equal((await shopifyOrder()).delivery_zone.name, 'Tierras Blancas');
  } finally {
    await engine.close();
  }
});
