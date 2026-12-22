const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('quitar un pedido libera solo ese pedido y actualiza la carga de la ruta', async () => {
  const engine = new PGlite();
  let failRouteUpdate = false;
  const query = async (sql, params) => {
    if (failRouteUpdate && /SET orders =/.test(sql)) throw new Error('Fallo de escritura simulado');
    const result = await engine.query(sql, params);
    return { ...result, rowCount: result.rows.length };
  };
  const customer = { phone: '56911111111', address: 'Calle 123', city: 'La Serena' };
  const orders = [
    { source: 'bot', id: 1254, ...customer },
    { source: 'shopify', id: '802', ...customer },
    { source: 'bot', id: 1255 },
  ];
  try {
    await engine.exec(`
      CREATE TABLE orders (id integer, organization_id integer, status text, delivered_at timestamptz, updated_at timestamptz);
      CREATE TABLE shopify_orders (shopify_order_id text, organization_id integer, crm_status text, delivered_at timestamptz);
      CREATE TABLE delivery_routes (
        id integer, organization_id integer, status text, orders jsonb, optimized_route jsonb, stop_statuses jsonb,
        load_checklist jsonb, maps_url text, total_distance text, total_duration text
      );
      INSERT INTO orders (id, organization_id, status) VALUES (1254, 1, 'asignado_ruta'), (1255, 1, 'asignado_ruta');
      INSERT INTO shopify_orders VALUES ('802', 1, 'asignado_ruta', NULL);
    `);
    await engine.query(
      `INSERT INTO delivery_routes VALUES (1, 1, 'sent', $1::jsonb, $2::jsonb, '{}', '{"Huevos":true}', 'mapa', '10 km', '15 min')`,
      [JSON.stringify(orders), JSON.stringify(orders.map((order, index) => ({ ...order, stopNumber: index === 2 ? 2 : 1 })))],
    );
    const router = load('src/routes/delivery.js', {
      '../db/database': { getPool: () => ({ connect: async () => ({ query, release() {} }) }) },
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    });
    async function remove(stopKey = 'bot_1254', orgId = 1, fromCard = false) {
      const res = response();
      const path = fromCard ? '/orders/:stopKey/route' : '/routes/:id/orders/:stopKey';
      const params = fromCard ? { stopKey } : { id: '1', stopKey };
      await handler(router, 'delete', path)({ orgId, role: 'owner', params }, res);
      return res;
    }
    async function route() {
      return (await engine.query('SELECT * FROM delivery_routes')).rows[0];
    }
    async function statuses() {
      return (await engine.query('SELECT status FROM orders ORDER BY id')).rows.map(order => order.status);
    }
    assert.equal((await remove('bot_1254', 2, true)).code, 404);
    await engine.exec("INSERT INTO delivery_routes SELECT 2, organization_id, status, orders, optimized_route, stop_statuses, load_checklist, maps_url, total_distance, total_duration FROM delivery_routes WHERE id = 1");
    assert.equal((await remove('bot_1254', 1, true)).code, 409);
    await engine.exec('DELETE FROM delivery_routes WHERE id = 2');
    await engine.exec("UPDATE delivery_routes SET status = 'in_progress'");
    assert.equal((await remove()).code, 409);
    assert.equal((await remove('bot_1254', 1, true)).code, 404);
    await engine.exec("UPDATE delivery_routes SET status = 'sent', stop_statuses = '{\"bot_1254\":\"entregado\"}'");
    assert.equal((await remove()).code, 409);
    await engine.exec("UPDATE delivery_routes SET stop_statuses = '{}'");

    failRouteUpdate = true;
    assert.equal((await remove()).code, 500);
    assert.deepEqual(await statuses(), ['asignado_ruta', 'asignado_ruta']);
    assert.deepEqual((await route()).orders, orders);
    failRouteUpdate = false;

    const result = await remove();
    assert.equal(result.code, 200, JSON.stringify(result.body));
    const updated = await route();
    assert.deepEqual(updated.orders, orders.slice(1));
    assert.deepEqual(updated.optimized_route.map(stop => [stop.id, stop.stopNumber]), [['802', 1], [1255, 2]]);
    assert.deepEqual(updated.load_checklist, {});
    assert.equal(updated.maps_url, null);
    assert.equal(updated.total_distance, null);
    assert.equal(updated.total_duration, null);
    assert.deepEqual(await statuses(), ['por_despachar', 'asignado_ruta']);
    assert.equal((await remove()).code, 404);
    assert.equal((await remove('shopify_802', 1, true)).code, 200);
    assert.equal((await engine.query('SELECT crm_status FROM shopify_orders')).rows[0].crm_status, 'por_despachar');
    assert.equal((await remove('bot_1255')).code, 409);
    assert.deepEqual(await statuses(), ['por_despachar', 'asignado_ruta']);
  } finally {
    await engine.close();
  }
});
