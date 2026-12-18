const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const exclusion = require('../src/services/broadcast-campaign-exclusion');
const { load, handler, response, noop } = require('./helpers.cjs');

test('campaign exclusions count accepted recipients once and respect store, campaign, tests and failures', async () => {
  const pool = new PGlite();
  try {
    await pool.exec(`
      CREATE TABLE broadcast_campaigns (id bigint PRIMARY KEY, organization_id int, test_mode boolean);
      CREATE TABLE broadcast_campaign_recipients (
        campaign_id bigint, organization_id int, destination_phone text, original_phone text,
        result_status text, provider_status text, whatsapp_message_id text
      );
      CREATE TABLE messages (whatsapp_message_id text PRIMARY KEY, status text);
      INSERT INTO broadcast_campaigns VALUES (1,1,false),(2,1,false),(3,2,false),(4,1,true);
      INSERT INTO broadcast_campaign_recipients VALUES
        (1,1,'+56 9 1111 1111',NULL,'accepted',NULL,'m1'),
        (1,1,'911111111:3@s.whatsapp.net',NULL,'accepted','read','m2'),
        (1,1,'','009', 'accepted',NULL,'m3'),
        (1,1,'', '0056922222222','accepted','delivered','m4'),
        (1,1,'56933333333',NULL,'accepted','failed','m5'),
        (1,1,'56944444444',NULL,'accepted',NULL,'m6'),
        (1,1,'56955555555',NULL,'unknown',NULL,NULL),
        (1,1,'56966666666',NULL,'skipped',NULL,NULL),
        (1,1,'56977777777',NULL,'failed',NULL,NULL),
        (1,2,'56988888888',NULL,'accepted',NULL,'m7'),
        (2,1,'56999999999',NULL,'accepted',NULL,'m8'),
        (4,1,'56911111111',NULL,'accepted',NULL,'m9');
      INSERT INTO messages VALUES ('m6','failed');
    `);
    assert.deepEqual([...await exclusion.previousCampaignRecipients(pool, 1, 1)], ['56911111111', '56922222222']);
    assert.deepEqual([...await exclusion.previousCampaignRecipients(pool, 1, 1, ['9 2222 2222', '56944444444'])], ['56922222222']);
    for (const campaign of [3, 4, 500]) assert.equal(await exclusion.previousCampaignRecipients(pool, 1, campaign), null);
    assert.equal(await exclusion.previousCampaignRecipients(pool, 2, 1), null);
    for (const invalid of ['1 OR 1=1', '1.5', '01', -2, true, []]) assert.equal(exclusion.campaignExclusionId(invalid), null);
  } finally {
    await pool.close();
  }
});

test('a recipient newly accepted by the excluded campaign is audited and skipped before the provider call', async () => {
  const campaign = { id: 5, organization_id: 1, status: 'processing', sending_provider: 'kapso',
    pacing_settings: { excludedCampaignId: 1, includeActiveOrders: true } };
  const audited = [];
  const sent = [];
  const router = load('src/routes/reengagement.js', {
    '@anthropic-ai/sdk': class Anthropic {},
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': {
      getPool: () => ({
        query: async (sql, params) => {
          if (sql.includes('SELECT * FROM broadcast_campaigns')) return { rows: [campaign] };
          if (sql.includes('INSERT INTO broadcast_campaign_recipients')) audited.push(params);
          return { rows: [] };
        },
      }),
      normalizePhone: exclusion.normalizeCampaignPhone,
      getContact: async () => null,
    },
    '../services/broadcast-campaign-exclusion': {
      ...exclusion,
      previousCampaignRecipients: async (_pool, org, id, phones) => {
        assert.equal(org, 1);
        assert.equal(id, 1);
        assert.equal(phones[0], '56911111111');
        return new Set(['56911111111']);
      },
    },
    '../services/commercial': { permitted: async () => true },
    '../services/broadcast-sender': { resolveSender: async () => ({ provider: 'kapso' }) },
    '../services/kapso-whatsapp': { sendTemplate: async phone => { sent.push(phone); } },
  });
  const res = response();
  await handler(router.router || router, 'post', '/send-bulk')({ orgId: 1, body: {
    campaignId: 5, items: [{ phone: '+56 9 1111 1111', templateName: 'promo', force: true }],
  } }, res);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.results[0].skipped, true);
  assert.equal(audited[0][8], 'skipped');
  assert.equal(sent.length, 0);
});

test('starting a filtered campaign audits omitted recipients and only queues eligible numbers', async () => {
  const engine = new PGlite();
  try {
    await engine.exec(`
      CREATE TABLE broadcast_campaigns (id bigint PRIMARY KEY, organization_id int, test_mode boolean,
        sending_provider text, status text, server_managed boolean, total_count int, template_name text,
        pacing_settings jsonb, completed_at timestamptz);
      CREATE TABLE broadcast_campaign_recipients (campaign_id bigint, organization_id int,
        destination_phone text, original_phone text, contact_name text, template_name text,
        result_status text, provider_status text, whatsapp_message_id text, error_message text);
      CREATE TABLE messages (whatsapp_message_id text PRIMARY KEY, status text);
      CREATE TABLE broadcast_jobs (campaign_id bigint, organization_id int, position int, item jsonb, state text, result jsonb);
      INSERT INTO broadcast_campaigns VALUES
        (1,1,false,'kapso','completed',true,1,'base',NULL,NOW()),
        (2,1,false,'kapso','processing',false,2,'promo','{"excludedCampaignId":1}',NULL);
      INSERT INTO broadcast_campaign_recipients (campaign_id, organization_id, destination_phone, result_status)
        VALUES (1,1,'+56 9 1111 1111','accepted');
    `);
    const query = (...args) => engine.query(...args);
    const pool = { query, connect: async () => ({ query, release() {} }) };
    const router = load('src/routes/reengagement.js', {
      '@anthropic-ai/sdk': class Anthropic {},
      '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
      '../db/database': { getPool: () => pool, normalizePhone: exclusion.normalizeCampaignPhone },
      '../services/broadcast-campaign-exclusion': exclusion,
      '../services/broadcast-resume': { reserveCampaignPhones: async () => new Set() },
      '../services/broadcast-sender': { resolveSender: async () => ({ provider: 'kapso' }) },
    });
    const start = handler(router.router || router, 'post', '/campaigns/2/start');
    const req = { orgId: 1, params: { id: '2' }, body: { items: ['56911111111','56922222222'].map(phone => ({
      phone, templateName: 'promo', previewText: 'Hola',
    })) } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = response();
      await start(req, res);
      assert.equal(res.code, 200, JSON.stringify(res.body));
      assert.equal(res.body.enqueued, 1);
      assert.equal(res.body.excludedPrevious, 1);
    }
    const jobs = await engine.query("SELECT item->>'phone' AS phone, state FROM broadcast_jobs ORDER BY position");
    assert.deepEqual(jobs.rows, [{ phone: '56911111111', state: 'done' }, { phone: '56922222222', state: 'pending' }]);
    const audit = await engine.query('SELECT result_status, error_message FROM broadcast_campaign_recipients WHERE campaign_id=2');
    assert.deepEqual(audit.rows, [{ result_status: 'skipped', error_message: exclusion.PREVIOUS_CAMPAIGN_REASON }]);
  } finally {
    await engine.close();
  }
});
