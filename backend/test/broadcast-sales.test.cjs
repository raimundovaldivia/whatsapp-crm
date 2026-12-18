const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { getBroadcastSales } = require('../src/services/broadcast-sales');

test('credits a redeemed order once and assigns later CRM orders to the last qualifying send', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      SET TIME ZONE 'America/Santiago';
      CREATE TABLE broadcast_campaigns (id bigint, organization_id int, test_mode boolean);
      CREATE TABLE broadcast_campaign_recipients (
        id bigint, campaign_id bigint, organization_id int, destination_phone text,
        original_phone text, whatsapp_message_id text, result_status text, created_at timestamptz
      );
      CREATE TABLE conversations (id int, organization_id int);
      CREATE TABLE messages (id int, whatsapp_message_id text, conversation_id int, direction text, status text, created_at timestamp);
      CREATE TABLE orders (id int, organization_id int, conversation_id int, customer_phone text, status text, total_price text, created_at timestamp);
      CREATE TABLE campaign_offers (message_id int, organization_id int, redeemed_order_id int, redeemed_at timestamptz, status text);

      INSERT INTO broadcast_campaigns VALUES (1,1,false), (2,1,false), (3,1,true), (4,2,false), (5,1,false), (6,1,false);
      INSERT INTO conversations VALUES (11,1), (12,1), (13,1), (20,2);
      INSERT INTO messages VALUES
        (10,'first',11,'outbound','delivered','2026-12-10 10:00'),
        (20,'second',12,'outbound','sent','2026-12-10 11:00'),
        (30,'test',12,'outbound','delivered','2026-12-10 12:00'),
        (40,'other-org',20,'outbound','delivered','2026-12-10 12:00'),
        (50,'failed',12,'outbound','failed','2026-12-10 12:00');
      INSERT INTO broadcast_campaign_recipients VALUES
        (1,1,1,'+56 9 1111 1111',null,'first','accepted','2026-12-10 10:00Z'),
        (2,1,1,'+56 9 1111 1111',null,'first','accepted','2026-12-10 10:00Z'),
        (3,2,1,'911111111',null,'second','accepted','2026-12-10 11:00Z'),
        (4,3,1,'911111111',null,'test','accepted','2026-12-10 12:00Z'),
        (5,4,2,'911111111',null,'other-org','accepted','2026-12-10 12:00Z'),
        (6,5,1,'911111111',null,'failed','accepted','2026-12-10 12:00Z'),
        (7,6,1,'911111111',null,null,'unknown','2026-12-10 12:00Z'),
        (8,1,1,'922222222',null,null,'accepted','2026-12-10 10:00Z');
      INSERT INTO orders VALUES
        (1,1,11,null,'paid','$18.000','2026-12-10 13:00'),
        (2,1,13,'+56 9 1111 1111','nuevo','16000.00','2026-12-10 13:00'),
        (3,1,12,null,'paid','9000','2026-12-12 11:00'),
        (4,1,12,'911111111','cancelled','10000','2026-12-10 13:01'),
        (5,1,12,'911111111','draft','10000','2026-12-10 13:01'),
        (6,1,12,'911111111','paid','10000','2026-12-12 11:00:01'),
        (7,1,11,'911111111','paid','10000','2026-12-10 09:59'),
        (8,2,20,'911111111','paid','99999','2026-12-10 13:00'),
        (9,1,11,'911111111','nuevo','7000','2026-12-10 10:30');
      INSERT INTO campaign_offers VALUES
        (10,1,1,'2026-12-10 13:00Z','redeemed'),
        (10,1,1,'2026-12-10 13:00Z','redeemed'),
        (10,1,4,'2026-12-10 13:01Z','redeemed'),
        (20,2,9,'2026-12-10 10:31Z','redeemed');
    `);

    const results = await getBroadcastSales(db, 1, [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([...results.keys()].sort(), ['1', '2']);
    assert.deepEqual(results.get('1'), {
      campaign_id: 1, contacted: 2, direct_orders: 1, completed_direct_orders: 1, direct_buyers: 1,
      direct_amount: '18000', later_orders: 1, later_amount: '7000',
    });
    const second = results.get('2');
    assert.equal(second.direct_orders, 0);
    assert.equal(second.later_orders, 2);
    assert.equal(Number(second.later_amount), 25000);
    assert.deepEqual((await getBroadcastSales(db, 1, [1])).get('1'), results.get('1'));
    assert.deepEqual((await getBroadcastSales(db, 1, [2])).get('2'), second);
    assert.equal((await getBroadcastSales(db, 2, [4])).get('4').later_orders, 1);
    assert.equal((await getBroadcastSales(db, 1, [])).size, 0);
  } finally {
    await db.close();
  }
});
