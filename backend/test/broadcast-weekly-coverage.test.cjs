const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { weeklyBroadcastCoverage, weeklyCampaignLeadPhones } = require('../src/services/broadcast-weekly-coverage');

test('weekly coverage compares unique CRM phones to actual sends and active queues in Chile', async () => {
  const pool = new PGlite();
  try {
    await pool.exec(`
      CREATE TABLE contacts (organization_id int, phone text, contact_type text, opt_out boolean);
      CREATE TABLE broadcast_campaigns (id int, organization_id int, test_mode boolean, status text);
      CREATE TABLE broadcast_campaign_recipients (campaign_id int, organization_id int, destination_phone text,
        original_phone text, result_status text, provider_status text, whatsapp_message_id text, created_at timestamptz);
      CREATE TABLE broadcast_jobs (campaign_id int, organization_id int, item jsonb, state text, claimed_at timestamptz);
      CREATE TABLE campaign_journeys (id int, organization_id int, status text);
      CREATE TABLE campaign_journey_enrollments (journey_id int, organization_id int, phone text, status text);
      CREATE TABLE messages (whatsapp_message_id text, status text);

      INSERT INTO contacts VALUES
        (1,'+56 9 1111 0001','lead',false),(1,'911110001','customer',false),
        (1,'911110002','lead',false),(1,'911110003','lead',false),(1,'911110004','customer',false),
        (1,'911110005','lead',false),(1,'911110006','lead',false),(1,'911110007','lead',false),
        (1,'911110008','lead',false),(1,'911110009','customer',true),(1,'911110010','lead',false),
        (1,'911110011','lead',false),(1,'911110012','lead',false),(1,'911110014','lead',true),
        (1,'sin telefono','lead',false),
        (2,'911110013','lead',false);
      INSERT INTO broadcast_campaigns VALUES
        (1,1,false,'completed'),(2,1,false,'processing'),(3,1,false,'interrupted'),
        (4,1,true,'processing'),(5,2,false,'processing');
      INSERT INTO broadcast_campaign_recipients VALUES
        (1,1,'56911110001',null,'accepted',null,'week','2026-12-14T03:00:00Z'),
        (1,1,'911110003',null,'accepted',null,'last-week','2026-12-14T02:59:59Z'),
        (1,1,'911110004',null,'failed',null,null,'2026-12-15T12:00:00Z'),
        (1,1,'911110005',null,'accepted',null,'later-failed','2026-12-15T12:00:00Z'),
        (1,1,'911110006',null,'skipped',null,null,'2026-12-15T12:00:00Z'),
        (4,1,'911110007',null,'accepted',null,'test','2026-12-15T12:00:00Z'),
        (1,1,'911110010',null,'unknown',null,null,'2026-12-15T12:00:00Z'),
        (1,1,'911110012',null,'accepted','failed',null,'2026-12-15T12:00:00Z'),
        (5,2,'911110009',null,'accepted',null,'other-org','2026-12-15T12:00:00Z');
      INSERT INTO messages VALUES ('later-failed','failed');
      INSERT INTO broadcast_jobs VALUES
        (2,1,'{"phone":"0056911110002"}','pending',null),
        (2,1,'{"phone":"56911110001"}','processing',null),
        (3,1,'{"phone":"56911110008"}','pending',null),
        (3,1,'{"phone":"56911110011"}','unknown','2026-12-15T12:00:00Z'),
        (4,1,'{"phone":"56911110007"}','pending',null);
      INSERT INTO campaign_journeys VALUES (1,1,'active'),(2,1,'paused');
      INSERT INTO campaign_journey_enrollments VALUES (1,1,'911110006','active'),(2,1,'911110008','active');
    `);
    const asOf = new Date('2026-12-16T01:00:00Z');
    const report = await weeklyBroadcastCoverage(pool, 1, asOf);
    assert.equal(report.weekStart, '2026-12-14');
    assert.equal(report.covered, 3);
    assert.equal(report.uncertain, 2);
    assert.deepEqual(report.contacts.map(({ phone }) => phone), [
      '56911110003', '56911110004', '56911110005', '56911110007', '56911110008', '56911110009', '56911110012', '56911110014',
    ]);
    assert.deepEqual(report.contacts.find(({ phone }) => phone === '56911110009'),
      { phone: '56911110009', type: 'customer', optOut: true });
    assert.deepEqual(await weeklyBroadcastCoverage(pool, 3, asOf),
      { weekStart: '2026-12-14', contacts: [], covered: 0, uncertain: 0 });
    const sunday = await weeklyBroadcastCoverage(pool, 1, new Date('2026-12-14T02:59:59Z'));
    assert.equal(sunday.weekStart, '2026-12-07');
    assert.ok(sunday.contacts.some(({ phone, type }) => phone === '56911110004' && type === 'customer'));
    assert.ok(!sunday.contacts.some(({ phone }) => phone === '56911110003'));
    assert.deepEqual(await weeklyCampaignLeadPhones(pool, 1, asOf), [
      '56911110003', '56911110005', '56911110007', '56911110008', '56911110012',
    ]);
    await pool.exec(`INSERT INTO broadcast_jobs VALUES (2,1,'{"phone":"56911110008"}','pending',null)`);
    assert.deepEqual(await weeklyCampaignLeadPhones(pool, 1, asOf), [
      '56911110003', '56911110005', '56911110007', '56911110012',
    ]);
  } finally {
    await pool.close();
  }
});
