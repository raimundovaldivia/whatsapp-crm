const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { handler, load, noop, response } = require('./helpers.cjs');
const { buildCustomerStatistics, getCustomerStatistics } = require('../src/services/customer-statistics');

test('deduplicates mirrored orders, reports historical customers, and excludes canceled or open orders from the appropriate metrics', () => {
  const first = { id: 1, source: 'bot', date: '2026-11-15', phone: '912345678', status: 'entregado', total_price: 10000 };
  const bot = { ...first, id: 2, date: '2026-12-05', shopify_order_id: '200', delivery_zone_override: 'la serena:altovalsol' };
  const mirror = { ...bot, id: 22, source: 'shopify', shopify_order_id: 'gid://shopify/Order/200', delivery_zone_override: null, total_price: 12000,
    items: [{ name: 'Caja 120 huevos XL', quantity: 1 }], shipping_city: 'Coquimbo' };
  const newCustomer = { ...first, id: 3, date: '2026-12-20', phone: '987654321', shipping_address: { address: 'Calle Uno 4, Altovalsol' } };
  const canceled = { ...bot, id: 4, shopify_order_id: null, status: 'cancelled' };
  const open = { ...first, id: 5, date: '2026-12-21', status: 'por_despachar' };
  const filters = {
    orders: [first, bot, mirror, newCustomer, canceled, open], contacts: [],
    routeAttempts: [{ stop_key: 'bot_2', route_ids: [1, 2] }, { stop_key: 'shopify_gid://shopify/Order/200', route_ids: [2] }],
    today: '2026-12-24', from: '2026-12-01', to: '2026-12-24',
  };
  const report = buildCustomerStatistics({ ...filters, zone: 'la serena:altovalsol' });
  assert.equal(report.totals.revenue, 22000);
  assert.equal(report.totals.orders, 2);
  assert.equal(report.totals.newCustomers, 1);
  assert.equal(report.totals.returningCustomers, 1);
  assert.equal(report.demographics.unknown, 2);
  assert.equal(report.totals.multipleAttempts, 1);
  assert.match(report.products[0].name, /XL/);
  assert.equal(buildCustomerStatistics(filters).dueCount, 0);
  const withDue = buildCustomerStatistics({ ...filters, orders: filters.orders.filter(order => order !== open) });
  assert.equal(withDue.dueCount, 1);
  assert.equal(withDue.due[0].nextPurchase, '2026-12-25');
  const orders = filters.orders.filter(order => order !== open);
  assert.equal(buildCustomerStatistics({ ...filters, orders, favoriteQuery: 'caja XL' }).dueCount, 1);
  assert.equal(buildCustomerStatistics({ ...filters, orders, favoriteQuery: 'caja L' }).dueCount, 0);
});

test('loads sales, attempts and contact types from the integrated schema for one organization', async () => {
  const engine = new PGlite();
  const query = async (sql, params) => params?.length ? engine.query(sql, params) : (await engine.exec(sql)).at(-1);
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  try {
    await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
    await engine.exec(`
      INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'),(2,'B','b');
      INSERT INTO contacts(organization_id,phone,name,client_type) VALUES(1,'56912345678','Cliente','empresa');
      INSERT INTO contacts(organization_id,phone,name,client_type) VALUES(1,'56987654321','Cliente particular','personal');
      INSERT INTO orders(organization_id,customer_phone,shipping_address,items,status,total_price,created_at)
      VALUES(1,'912345678','{"address1":"Calle Uno, El Milagro","city":"La Serena"}','[]','entregado','10000', NOW() - INTERVAL '1 day'),
            (2,'912345678','{"city":"La Serena"}','[]','entregado','99999', NOW() - INTERVAL '1 day'),
            (1,'987654321','{"city":"La Serena"}','[]','entregado','20000', NOW() - INTERVAL '1 day');
    `);
    const report = await getCustomerStatistics(new Pool(), 1, { days: 30, clientType: 'empresa' });
    assert.equal(report.totals.orders, 1);
    assert.equal(report.totals.revenue, 10000);
    assert.equal(report.zones[0].zone, 'El Milagro');
    assert.equal(report.zones[0].suggestedZoneOrders, 1);
    const { rows: suggested } = await engine.query("SELECT delivery_zone_suggestion FROM orders WHERE organization_id = 1 AND customer_phone = '912345678'");
    assert.equal(suggested[0].delivery_zone_suggestion.zoneId, 'la serena:el milagro');
    await engine.exec("UPDATE orders SET delivery_zone_override = 'la serena:la florida' WHERE organization_id = 1 AND customer_phone = '912345678';");
    const confirmedReport = await getCustomerStatistics(new Pool(), 1, { days: 30, clientType: 'empresa' });
    assert.equal(confirmedReport.zones[0].zone, 'La Florida');
    assert.equal(confirmedReport.zones[0].suggestedZoneOrders, 0);
    assert.equal(confirmedReport.totals.orders, 1);
    const router = load('src/routes/clientes.js', {
      '../db/database': { getPool: () => new Pool() },
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    });
    const saveGender = handler(router, 'patch', '/reported-gender/2');
    const otherCompany = response();
    await saveGender({ orgId: 2, params: { id: '2' }, body: { gender: 'woman' } }, otherCompany);
    assert.equal(otherCompany.code, 404);
    const sameCompany = response();
    await saveGender({ orgId: 1, params: { id: '2' }, body: { gender: 'woman' } }, sameCompany);
    assert.equal(sameCompany.code, 200);
    assert.equal((await getCustomerStatistics(new Pool(), 1, { days: 30 })).demographics.woman, 1);
  } finally {
    await engine.close();
  }
});

