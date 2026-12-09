const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const migration = fs.readFileSync(path.join(__dirname, '../src/db/egg-boxes-120.sql'), 'utf8');

async function database(prices = { XL: 24500, Jumbo: 32500 }) {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE organizations(id INT PRIMARY KEY, slug TEXT);
    INSERT INTO organizations VALUES(1, 'diez-rios-mrs96z69'), (2, 'other');
    CREATE TABLE settings(organization_id INT, key TEXT, value TEXT, UNIQUE(organization_id, key));
    CREATE TABLE products(
      id SERIAL PRIMARY KEY, organization_id INT, title TEXT, description TEXT,
      price NUMERIC, compare_price NUMERIC, sku TEXT, stock INT, image_url TEXT,
      active BOOLEAN, position INT, category TEXT, is_business BOOLEAN,
      bulk_price NUMERIC, bulk_min_qty INT, unit_cost INT, min_margin_pct NUMERIC,
      deprecated_at TIMESTAMPTZ, replacement_product_id INT, egg_size TEXT,
      egg_color TEXT, pack_units INT, catalog_version TEXT, updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE product_catalog_archive(
      product_id INT PRIMARY KEY, organization_id INT, snapshot JSONB,
      archived_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE contact_price_overrides(
      organization_id INT, phone TEXT, product_id TEXT, product_title TEXT,
      custom_price NUMERIC, UNIQUE(organization_id, phone, product_id)
    );
    CREATE TABLE campaign_offers(
      id INT PRIMARY KEY, organization_id INT, product_id TEXT,
      offer_price INT, status TEXT
    );
    CREATE TABLE orders(id INT PRIMARY KEY, items JSONB, status TEXT);
  `);
  await db.query(`INSERT INTO products
    (id,organization_id,title,description,price,compare_price,sku,stock,active,position,category,is_business,bulk_price,bulk_min_qty,unit_cost,min_margin_pct,egg_size,pack_units,catalog_version)
    VALUES
    (10,1,'CAJA XL DE 100','Formato anterior', $1, NULL, 'CUSTOM-XL-100', 6, TRUE, 139, 'Huevos', FALSE, NULL, NULL, 18000, 35, 'XL', 100, 'manual'),
    (11,1,'Huevos Jumbo · Caja de 100','Formato anterior', $2, 35000, 'DR-EGG-BOX-JUMBO-100', 12, TRUE, 141, 'Huevos', FALSE, 30000, 2, 24000, 35, 'Jumbo', 100, 'eggs-v2-boxes'),
    (12,1,'Caja historica XL de 100','Ya archivada',40000,NULL,'LEGACY',2,FALSE,1,'Huevos',FALSE,NULL,NULL,NULL,NULL,'XL',100,'legacy'),
    (13,2,'Caja Jumbo de 100 ajena','Otra tienda',30000,NULL,'OTHER',9,TRUE,1,'Huevos',FALSE,NULL,NULL,NULL,NULL,'Jumbo',100,'legacy')`,
    [prices.XL, prices.Jumbo]);
  await db.exec(`
    INSERT INTO contact_price_overrides VALUES(1,'56912345678','10','CAJA XL DE 100',20000);
    INSERT INTO campaign_offers VALUES
      (1,1,'10',24500,'sent'),
      (2,1,'11',32500,'sent'),
      (3,1,'11',32500,'redeemed');
    INSERT INTO orders VALUES(1,'[{"product_id":10,"name":"CAJA XL DE 100","quantity":1,"price":24500}]','draft');
  `);
  return db;
}

test('migrates both 100-egg boxes to 120 proportionally and preserves old orders', async () => {
  const db = await database();
  try {
    const before = (await db.query('SELECT * FROM orders ORDER BY id')).rows;
    await db.exec(migration);
    const created = (await db.query("SELECT * FROM products WHERE catalog_version='eggs-v3-boxes-120' ORDER BY position")).rows;
    assert.deepEqual(created.map(p => [p.title, p.price, p.stock, p.pack_units]), [
      ['Huevos XL · Caja de 120', '29400', 5, 120],
      ['Huevos Jumbo · Caja de 120', '39000', 10, 120],
    ]);
    assert.equal(created.find(p => p.egg_size === 'Jumbo').compare_price, '42000');
    assert.equal(created.find(p => p.egg_size === 'Jumbo').bulk_price, '36000');
    assert.equal(created.find(p => p.egg_size === 'Jumbo').unit_cost, 28800);

    const old = (await db.query('SELECT id,active,deprecated_at,replacement_product_id,price FROM products WHERE id IN (10,11) ORDER BY id')).rows;
    assert.ok(old.every(product => product.active === false && product.deprecated_at && product.replacement_product_id));
    assert.deepEqual(old.map(product => product.price), ['24500', '32500']);
    assert.deepEqual((await db.query('SELECT * FROM orders ORDER BY id')).rows, before);
    assert.equal((await db.query('SELECT count(*)::int n FROM product_catalog_archive')).rows[0].n, 2);

    const override = (await db.query("SELECT product_title,custom_price FROM contact_price_overrides WHERE product_title='Huevos XL · Caja de 120'")).rows[0];
    assert.deepEqual(override, { product_title: 'Huevos XL · Caja de 120', custom_price: '24000' });
    const offers = (await db.query('SELECT id,product_id,offer_price,status FROM campaign_offers ORDER BY id')).rows;
    assert.equal(offers[0].offer_price, 29400);
    assert.equal(offers[1].offer_price, 39000);
    assert.notEqual(offers[0].product_id, '10');
    assert.notEqual(offers[1].product_id, '11');
    assert.deepEqual(offers[2], { id: 3, product_id: '11', offer_price: 32500, status: 'redeemed' });

    await db.exec(migration);
    assert.equal((await db.query("SELECT count(*)::int n FROM products WHERE pack_units=120")).rows[0].n, 2);
    assert.equal((await db.query("SELECT active FROM products WHERE organization_id=2")).rows[0].active, true);
  } finally {
    await db.close();
  }
});

test('uses verified current catalog prices instead of stale bot references', async () => {
  const db = await database({ XL: 32550, Jumbo: 37000 });
  try {
    await db.exec(migration);
    const rows = (await db.query("SELECT egg_size,price FROM products WHERE pack_units=120 ORDER BY egg_size")).rows;
    assert.deepEqual(rows.map(row => [row.egg_size, row.price]), [['Jumbo', '44400'], ['XL', '39060']]);
  } finally {
    await db.close();
  }
});
