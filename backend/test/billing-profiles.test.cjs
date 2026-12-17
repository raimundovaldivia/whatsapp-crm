const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { listBillingProfiles, saveBillingProfile, billingSnapshot } = require('../src/services/billing-profiles');

test('billing profiles have one default per customer and preserve order snapshots', async () => {
  const db = new PGlite();
  const pool = { query: (...args) => db.query(...args), connect: async () => ({ query: (...args) => db.query(...args), release() {} }) };
  const setup = fs.readFileSync(path.join(__dirname, '../src/db/setup.js'), 'utf8');
  const migration = setup.match(/CREATE TABLE IF NOT EXISTS contact_billing_profiles[\s\S]*?ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_snapshot JSONB;/)[0];
  try {
    await db.exec('CREATE TABLE organizations (id INTEGER PRIMARY KEY); INSERT INTO organizations VALUES (1), (2); CREATE TABLE orders (id SERIAL PRIMARY KEY);');
    await db.exec(migration);
    await db.exec(`
      CREATE TABLE contacts (organization_id INTEGER, phone TEXT, client_type TEXT, updated_at TIMESTAMP);
      INSERT INTO contacts VALUES (1, '56912345678', 'empresa', NOW()), (1, '56987654321', 'personal', NOW());
    `);
    const phone = '56912345678';
    const base = { rut: '76.123.456-0', legal_name: 'Almacén Elqui', business_activity: 'Abarrotes', address: 'Lauca 100', city: 'Coquimbo' };
    const first = await saveBillingProfile(pool, 1, '+56 9 1234 5678', base);
    const other = await saveBillingProfile(pool, 1, phone, { ...base, legal_name: 'Almacén Centro', is_default: true });
    assert.deepEqual((await listBillingProfiles(pool, 1, '912345678')).map(p => [p.id, p.is_default]), [[other.id, true], [first.id, false]]);
    const snapshot = await billingSnapshot(pool, 1, phone, first.id);
    await db.query('INSERT INTO orders (billing_snapshot) VALUES ($1)', [snapshot]);
    await saveBillingProfile(pool, 1, phone, { ...base, address: 'Lauca 200' }, first.id);
    assert.equal((await db.query("SELECT billing_snapshot->>'address' AS address FROM orders")).rows[0].address, 'Lauca 100');
    assert.equal((await billingSnapshot(pool, 1, phone, first.id)).address, 'Lauca 200');
    await assert.rejects(billingSnapshot(pool, 2, phone, first.id), { status: 404 });
    await assert.rejects(billingSnapshot(pool, 1, '56987654321', first.id), { status: 404 });
    await assert.rejects(saveBillingProfile(pool, 1, phone, { ...base, is_default: true }, 999), { status: 404 });
    assert.equal((await listBillingProfiles(pool, 1, phone))[0].id, other.id);
    await assert.rejects(saveBillingProfile(pool, 1, phone, { ...base, rut: '76.123.456-1' }), { status: 400 });
    assert.equal(await billingSnapshot(pool, 1, null, null), null);
    await assert.rejects(saveBillingProfile(pool, 1, '56987654321', base), { status: 403 });
    await db.exec("UPDATE contacts SET client_type = 'personal' WHERE phone = '56912345678'");
    assert.deepEqual(await listBillingProfiles(pool, 1, phone), []);
    await assert.rejects(billingSnapshot(pool, 1, phone, first.id), { status: 403 });
    assert.equal((await db.query("SELECT billing_snapshot->>'address' AS address FROM orders")).rows[0].address, 'Lauca 100');
  } finally {
    await db.close();
  }
});
