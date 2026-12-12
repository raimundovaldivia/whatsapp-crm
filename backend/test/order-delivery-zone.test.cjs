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

test('reuses only unambiguous manual zones for the same building and commune', () => {
  const { buildVerifiedAddressZones, orderDeliveryLocation } = zoneService;
  const verified = {
    source: 'shopify', delivery_zone_override: 'coquimbo:sindempart',
    shipping_city: 'Coquimbo', shipping_address1: 'Av. Las Rosas 123', shipping_address2: 'Depto 5',
  };
  const address = (address1, city = 'Coquimbo') => ({ shipping_address: { address1, city, address2: 'Depto 12' } });
  const index = buildVerifiedAddressZones([verified]);
  assert.equal(orderDeliveryLocation(address('Avenida Las Rosas #123'), 'bot', index).zone.name, 'Sindempart');
  assert.equal(orderDeliveryLocation(address('Avenida Las Rosas 125'), 'bot', index).zone, null);
  assert.equal(orderDeliveryLocation(address('Avenida Las Rosas 123', 'La Serena'), 'bot', index).zone, null);
  assert.equal(orderDeliveryLocation(address('Avenida Las Rosas 123', ''), 'bot', index).zone, null);
  assert.equal(orderDeliveryLocation(address('Avenida Las Rosas 123, Peñuelas'), 'bot', index).zone.name, 'Peñuelas');
  const conflicting = buildVerifiedAddressZones([verified, { ...verified, delivery_zone_override: 'coquimbo:penuelas' }]);
  assert.equal(orderDeliveryLocation(address('Avenida Las Rosas 123'), 'bot', conflicting).zone, null);
  const canceled = buildVerifiedAddressZones([{ ...verified, financial_status: 'REFUNDED' }]);
  assert.equal(orderDeliveryLocation(address('Avenida Las Rosas 123'), 'bot', canceled).zone, null);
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
        VALUES(1,1,'Cliente','{"address1":"Casa 3, La Florida","city":"La Serena"}','[]'),
              (2,1,'Cliente nuevo','{"address1":"Calle Los Copihues 20","city":"Coquimbo"}','[]'),
              (3,2,'Cliente otra tienda','{"address1":"Calle Los Copihues 20","city":"Coquimbo"}','[]'),
              (4,1,'Entrega histórica','{"address1":"Avenida Prueba 15, Puertas del Mar","city":"La Serena"}','[]'),
              (5,1,'Misma dirección','{"address1":"Av. Prueba 15","city":"La Serena"}','[]');
      UPDATE orders SET status = 'entregado' WHERE id = 4;
      INSERT INTO shopify_orders(id,organization_id,shopify_order_id,raw_json)
        VALUES(1,1,'123','{"shippingAddress":{"address1":"Calle Los Copihues 20","address2":"Tierras Blancas","city":"Coquimbo"}}');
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
    const botOrder = async () => (await request('get', '/')).body.data.find(row => row.id === 1);
    const shopifyOrder = async () => (await request('get', '/shopify')).body.orders[0];
    assert.equal((await botOrder()).delivery_zone.name, 'La Florida');
    const orderWithSuggestion = async () => (await request('get', '/')).body.data.find(row => row.id === 5);
    assert.equal((await orderWithSuggestion()).delivery_zone.name, 'Puertas del Mar');
    assert.equal((await orderWithSuggestion()).delivery_zone_state, 'suggested');
    const { rows: savedRows } = await engine.query('SELECT delivery_zone_suggestion FROM orders WHERE id = 5');
    assert.equal(savedRows[0].delivery_zone_suggestion.zoneId, 'la serena:puertas del mar');
    await engine.exec("UPDATE orders SET status = 'cancelled' WHERE id = 4;");
    assert.equal((await orderWithSuggestion()).delivery_zone.name, 'Puertas del Mar');
    await engine.exec(`UPDATE orders SET shipping_address = '{"address1":"Av. Prueba 75","city":"La Serena"}' WHERE id = 5;`);
    assert.equal((await orderWithSuggestion()).delivery_zone_state, 'unassigned');
    assert.equal((await shopifyOrder()).delivery_zone.name, 'Tierras Blancas');
    const override = { id: 1, source: 'shopify', zoneId: 'coquimbo:sindempart' };
    assert.equal((await request('patch', '/delivery-zone', override, 2)).code, 404);
    assert.equal((await request('patch', '/delivery-zone', { ...override, zoneId: 'inventada' })).code, 400);
    assert.equal((await request('patch', '/delivery-zone', override)).code, 200);
    assert.equal((await shopifyOrder()).delivery_zone.name, 'Sindempart');
    assert.equal((await shopifyOrder()).delivery_zone_state, 'confirmed');
    assert.equal((await request('get', '/')).body.data.find(row => row.id === 2).delivery_zone.name, 'Sindempart');
    assert.equal((await request('get', '/', undefined, 2)).body.data[0].delivery_zone, null);
    assert.equal((await botOrder()).delivery_zone.name, 'La Florida');
    assert.equal((await request('patch', '/delivery-zone', { ...override, zoneId: null })).code, 200);
    assert.equal((await shopifyOrder()).delivery_zone.name, 'Tierras Blancas');
  } finally {
    await engine.close();
  }
});
