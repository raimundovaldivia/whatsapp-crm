const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { activeOrderPhones } = require('../src/services/broadcast-active-orders');

test('finds only active order phones for the store, in both audience and send-time lookups', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE conversations (id int, organization_id int, phone_number text);
      CREATE TABLE orders (organization_id int, customer_phone text, conversation_id int, status text, delivered_at timestamp);
      CREATE TABLE shopify_orders (organization_id int, customer_phone text, delivered_at timestamp, crm_status text,
        financial_status text, raw_json jsonb, fulfillment_status text, shopify_created_at timestamp, delivery_date date,
        dispatch_count int, last_attempt_at timestamp, last_attempt_status text, delivery_note text);
      CREATE TABLE scheduled_orders (organization_id int, phone text, status text, desired_date date);
      INSERT INTO conversations VALUES (1, 1, '9 1111 1111'), (2, 2, '56922222222');
      INSERT INTO orders VALUES
        (1, NULL, 1, 'confirmed', NULL), (1, '+56 9 1111 1111', NULL, 'en_camino', NULL),
        (1, NULL, 2, 'confirmed', NULL), (2, '56922222222', NULL, 'confirmed', NULL),
        (1, '56933333333', NULL, 'cancelled', NULL),
        (1, '56944444444', NULL, 'confirmed', NOW());
      INSERT INTO shopify_orders (organization_id, customer_phone, crm_status, financial_status, raw_json, fulfillment_status, shopify_created_at)
        VALUES (1, '+56 9 5555 5555', NULL, 'PAID', '{}', NULL, NOW()),
               (1, '56966666666', NULL, 'PAID', '{}', 'FULFILLED', NOW()),
               (1, '56977777777', 'confirmed', 'REFUNDED', '{}', NULL, NOW()),
               (1, '56988888888', NULL, 'PAID', '{}', NULL, NOW() - INTERVAL '100 days'),
               (1, '56999999999', 'confirmed', 'PAID', '{"cancelledAt":"2026-12-09"}', NULL, NOW());
      INSERT INTO scheduled_orders VALUES
        (1, '9 1234 5678', 'pending', CURRENT_DATE + 2),
        (1, '9 8765 4321', 'pending', CURRENT_DATE - 2),
        (1, '9 1234 5000', 'cancelled', CURRENT_DATE + 2);
    `);
    assert.deepEqual((await activeOrderPhones(db, 1)).sort(), ['56911111111', '56912345678', '56955555555']);
    assert.deepEqual(await activeOrderPhones(db, 1, '56911111111'), ['56911111111']);
    assert.deepEqual(await activeOrderPhones(db, 1, '56922222222'), []);
    await db.exec("UPDATE orders SET delivered_at = NOW() WHERE organization_id = 1");
    assert.deepEqual(await activeOrderPhones(db, 1, '56911111111'), []);
  } finally {
    await db.close();
  }
});
