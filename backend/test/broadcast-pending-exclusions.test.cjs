const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { excludeRecentCampaigns, regeneratePendingMessages } = require('../src/services/broadcast-pending-edit');

test('editing omits recent commercial recipients once and leaves older, failed and transactional sends eligible', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE broadcast_campaigns (
        id INT PRIMARY KEY, organization_id INT, test_mode BOOLEAN DEFAULT FALSE, status TEXT,
        server_managed BOOLEAN, sending_provider TEXT, pacing_settings JSONB, sending_channel_id INT,
        template_name TEXT, scheduled_for TIMESTAMPTZ
      );
      CREATE TABLE broadcast_jobs (id BIGINT PRIMARY KEY, campaign_id INT, organization_id INT,
        position INT, item JSONB, state TEXT, result JSONB);
      CREATE TABLE whatsapp_channels (id INT, organization_id INT, assigned_user_id INT);
      CREATE TABLE broadcast_campaign_recipients (
        campaign_id INT, organization_id INT, destination_phone TEXT, original_phone TEXT, contact_name TEXT,
        result_status TEXT, error_message TEXT, template_name TEXT, error_detail JSONB, created_at TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO broadcast_campaigns (id, organization_id, test_mode, status, server_managed, sending_provider, pacing_settings, sending_channel_id) VALUES
        (1,1,FALSE,'interrupted',TRUE,'evolution','{"generationMode":"instruction"}',1),
        (2,1,FALSE,'completed',TRUE,'evolution','{}',2),
        (3,2,FALSE,'completed',TRUE,'evolution','{}',3);
      INSERT INTO broadcast_jobs (id,campaign_id,organization_id,position,item,state)
      SELECT n,1,1,n,jsonb_build_object('phone', '5691111111' || n, 'message', 'Oferta reservada'),
        CASE WHEN n = 6 THEN 'done' ELSE 'pending' END FROM generate_series(1,7) n;
      INSERT INTO broadcast_campaign_recipients
        (campaign_id,organization_id,destination_phone,result_status,template_name,created_at)
      VALUES
        (2,1,'56911111111','accepted',NULL,((DATE_TRUNC('day', NOW() AT TIME ZONE 'America/Santiago')
          - INTERVAL '1 day') AT TIME ZONE 'America/Santiago')),
        (2,1,'56911111112','accepted',NULL,((DATE_TRUNC('day', NOW() AT TIME ZONE 'America/Santiago')
          - INTERVAL '1 day') AT TIME ZONE 'America/Santiago') - INTERVAL '1 second'),
        (2,1,'56911111113','failed',NULL,NOW()),
        (2,1,'56911111114','accepted','cobranza_amable',NOW()),
        (3,2,'56911111115','accepted',NULL,NOW()),
        (1,1,'56911111116','accepted',NULL,NOW());
    `);
    const pool = { query: (...args) => db.query(...args),
      connect: async () => ({ query: (...args) => db.query(...args), release() {} }) };
    const prepared = await excludeRecentCampaigns(pool, 1, 1);
    assert.equal(prepared.excluded, 1);
    assert.deepEqual(prepared.messages.map(job => job.id), ['2', '3', '4', '5', '7']);
    assert.equal((await excludeRecentCampaigns(pool, 1, 1)).excluded, 0);

    // A linked number or a newly sent campaign can still be detected during generation.
    const last = prepared.messages.at(-1);
    const drafts = await regeneratePendingMessages({ pool, orgId: 1, campaignId: 1,
      instruction: 'Regenera el mensaje de oferta para los pendientes.',
      targets: [{ id: last.id, version: last.version }],
      generate: async () => ({ drafts: [{ phone: last.phone, decision: 'skip',
        reasonCode: 'recent_campaign', reason: 'Ya recibió una campaña comercial.' }] }),
    });
    assert.deepEqual(drafts, [{ id: '7', decision: 'excluded', reason: 'Ya recibió una campaña comercial.' }]);
    const { rows } = await db.query(`SELECT destination_phone, result_status
      FROM broadcast_campaign_recipients WHERE campaign_id = 1 ORDER BY destination_phone`);
    assert.deepEqual(rows.map(r => [r.destination_phone, r.result_status]),
      [['56911111111', 'skipped'], ['56911111116', 'accepted'], ['56911111117', 'skipped']]);
    assert.equal((await db.query('SELECT status FROM broadcast_campaigns WHERE id = 1')).rows[0].status, 'interrupted');
  } finally { await db.close(); }
});

