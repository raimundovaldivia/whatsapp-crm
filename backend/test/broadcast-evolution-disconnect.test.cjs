const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const { resumeCampaign } = require('../src/services/broadcast-resume');
const {
  DISCONNECTED_CODE, DISCONNECTED_MESSAGE, reconcileDisconnectedJobs, stopDisconnectedJob,
} = require('../src/services/broadcast-evolution-disconnect');

async function fixture(run) {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE broadcast_campaigns (
        id BIGINT PRIMARY KEY, organization_id INT, server_managed BOOLEAN DEFAULT TRUE,
        status TEXT DEFAULT 'interrupted', sending_provider TEXT DEFAULT 'evolution',
        sending_channel_id INT DEFAULT 12, pacing_settings JSONB DEFAULT '{"generationMode":"instruction"}',
        test_mode BOOLEAN DEFAULT FALSE, template_name TEXT DEFAULT 'Primera compra',
        completed_at TIMESTAMPTZ, scheduled_for TIMESTAMPTZ
      );
      CREATE TABLE broadcast_jobs (
        id BIGSERIAL PRIMARY KEY, campaign_id BIGINT, organization_id INT, position INT,
        item JSONB, state TEXT DEFAULT 'pending', result JSONB,
        claimed_at TIMESTAMPTZ, available_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE broadcast_campaign_recipients (
        campaign_id BIGINT, organization_id INT, destination_phone TEXT, original_phone TEXT,
        contact_name TEXT, result_status TEXT, error_code TEXT, error_message TEXT, error_detail JSONB
      );
      INSERT INTO broadcast_campaigns(id, organization_id) VALUES (1, 1), (2, 1), (3, 2);
    `);
    await run(db);
  } finally {
    await db.close();
  }
}

test('reconciles only the historical pre-send rejection and resumes the original 277 jobs', () => fixture(async db => {
  await db.query(`INSERT INTO broadcast_jobs(campaign_id, organization_id, position, item, state, result)
    VALUES (1,1,1,'{"phone":"111","contactName":"Cecilia"}','unknown',jsonb_build_object('error',$1::text)),
      (2,1,1,'{"phone":"222"}','unknown','{"error":"Evolution no confirmó el mensaje"}'),
      (2,1,2,'{"phone":"333"}','unknown',jsonb_build_object('error',$1::text)),
      (3,2,1,'{"phone":"444"}','unknown',jsonb_build_object('error',$1::text))`, [DISCONNECTED_MESSAGE]);
  await db.exec(`INSERT INTO broadcast_campaign_recipients(campaign_id,organization_id,destination_phone,result_status)
      VALUES (2,1,'333','accepted');
    INSERT INTO broadcast_jobs(campaign_id, organization_id, position, item)
    SELECT 1, 1, n, jsonb_build_object('phone', n::text) FROM generate_series(2,278) n;`);

  await reconcileDisconnectedJobs(db, 1);
  await reconcileDisconnectedJobs(db, 1);

  const audit = await db.query('SELECT result_status, error_code FROM broadcast_campaign_recipients WHERE campaign_id = 1');
  assert.deepEqual(audit.rows, [{ result_status: 'failed', error_code: DISCONNECTED_CODE }]);
  const stillUnknown = await db.query("SELECT item->>'phone' AS phone FROM broadcast_jobs WHERE state='unknown' ORDER BY id");
  assert.deepEqual(stillUnknown.rows.map(row => row.phone), ['222', '333', '444']);

  const senderCalls = [];
  const pool = { connect: async () => ({ query: db.query.bind(db), release() {} }) };
  const options = { pool, orgId: 1, resolveSender: async (...args) => senderCalls.push(args) };
  const { savePendingMessages } = load('src/services/broadcast-pending-edit.js', { './campaign-offers': {} });
  const { rows: [campaign] } = await db.query('SELECT md5(pacing_settings::text) AS version FROM broadcast_campaigns WHERE id=1');
  await savePendingMessages({
    ...options, campaignId: 1, userId: 1, edits: [], settings: { version: campaign.version, channelId: 13 },
  });
  const result = await resumeCampaign({ ...options, campaignId: 1 });
  assert.equal(result.pending, 277);
  assert.deepEqual(senderCalls, [[1, 'evolution', 13], [1, 'evolution', 13]]);
  await assert.rejects(resumeCampaign({ ...options, campaignId: 2 }), /por confirmar/);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM broadcast_jobs WHERE campaign_id=1 AND state='done'")).rows[0].count, 1);
}));

test('a new disconnection stops the campaign and preserves the next pending job', () => fixture(async db => {
  await db.exec(`UPDATE broadcast_campaigns SET status='processing' WHERE id=1;
    INSERT INTO broadcast_jobs(campaign_id, organization_id, position, item)
    VALUES (1,1,1,'{"phone":"111"}'), (1,1,2,'{"phone":"222"}');`);
  const { createWorker } = load('src/services/broadcast-worker.js', {
    './broadcast-send-window': { sendWindow: () => ({start: 0, end: 1440}) },
    './broadcast-evolution-disconnect': { stopDisconnectedJob },
  });
  const attempts = [];
  const worker = createWorker(async job => {
    attempts.push(job.item.phone);
    return { status: 409, body: { senderDisconnected: true, error: DISCONNECTED_MESSAGE } };
  }, db);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(attempts, ['111']);
  assert.deepEqual((await db.query('SELECT state FROM broadcast_jobs ORDER BY position')).rows.map(row => row.state), ['done', 'pending']);
  assert.equal((await db.query('SELECT status FROM broadcast_campaigns WHERE id=1')).rows[0].status, 'interrupted');
  assert.deepEqual((await db.query('SELECT result_status, error_code FROM broadcast_campaign_recipients')).rows,
    [{ result_status: 'failed', error_code: DISCONNECTED_CODE }]);
}));

test('only the disconnected sender check returns the definitive pre-send error code', async () => {
  let connection = { state: 'disconnected' };
  const { resolveSender } = load('src/services/broadcast-sender.js', {
    './evolution-connection': { refreshChannel: async () => connection },
  });
  await assert.rejects(resolveSender(1, 'evolution', 13), { code: DISCONNECTED_CODE, status: 409 });
  connection = { state: 'connected', warning: 'No se pudo verificar la conexión' };
  await assert.rejects(resolveSender(1, 'evolution', 13), error =>
    error.status === 503 && error.code !== DISCONNECTED_CODE);
  connection = { state: 'connected', channel: { id: 13 } };
  assert.equal((await resolveSender(1, 'evolution', 13)).id, 13);
});
