const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const { refreshCustomerZones, getCustomerZones, saveCustomerZone } = require('../src/services/customer-zone-directory');

test('persists customer suggestions from current or historical addresses and retains confirmation on refresh', async () => {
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
  const pool = new Pool();
  try {
    await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
    await engine.exec(`
      INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'),(2,'B','b');
      INSERT INTO contacts(id,organization_id,phone,name,contact_type,address1,city)
      VALUES(1,1,'56911111111','Cliente actual','customer','Av. Prueba 15','La Serena'),
            (2,1,'56922222222','Cliente anterior','lead',NULL,NULL),
            (3,1,'56933333333','Cliente sin número de casa','customer','Av. Otra','Coquimbo'),
            (4,1,'56944444444','Solo consultó','lead',NULL,NULL),
            (5,2,'56911111111','Otra tienda','customer','Av. Prueba 15','La Serena');
      INSERT INTO orders(organization_id,customer_phone,shipping_address,items,status,total_price)
      VALUES(1,'922222222','{"address1":"Avenida Prueba 15, Puertas del Mar","city":"La Serena"}','[]','entregado','10000');
    `);
    assert.equal(await refreshCustomerZones(pool, 1), 3);
    const directory = await getCustomerZones(pool, 1, { page: 1 });
    assert.deepEqual(directory.summary, { suggested: 2, confirmed: 0, unassigned: 1 });
    assert.equal(directory.customers.find(row => row.id === 1).zone.name, 'Puertas del Mar');
    assert.equal(directory.customers.find(row => row.id === 2).zone.name, 'Puertas del Mar');
    assert.equal((await getCustomerZones(pool, 1, { page: 1, zone: 'unknown' })).customers[0].id, 3);
    assert.equal(await saveCustomerZone(pool, 2, 1, 'la serena:el milagro'), false);
    assert.equal(await saveCustomerZone(pool, 1, 1, 'la serena:el milagro'), true);
    await engine.exec("UPDATE contacts SET address1 = 'Calle Nueva 20' WHERE id = 1;");
    await refreshCustomerZones(pool, 1);
    const result = await getCustomerZones(pool, 1, { page: 1, state: 'confirmed' });
    assert.equal(result.summary.confirmed, 1);
    assert.equal(result.customers[0].zone.name, 'El Milagro');
    assert.equal((await getCustomerZones(pool, 2, { page: 1 })).summary.unassigned, 1);
  } finally {
    await engine.close();
  }
});
