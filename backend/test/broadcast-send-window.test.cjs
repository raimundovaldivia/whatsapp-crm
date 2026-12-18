const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { sendWindow, sendWindowLabel, checkSendWindow } = require('../src/services/broadcast-send-window');

test('Evolution enforces 08:00–21:00 and accepts narrower windows', () => {
  assert.deepEqual(sendWindow({}), { start: 480, end: 1260 });
  assert.deepEqual(sendWindow({ EVOLUTION_SEND_HOUR_START: '0', EVOLUTION_SEND_HOUR_END: '24' }), { start: 480, end: 1260 });
  assert.deepEqual(sendWindow({ EVOLUTION_SEND_HOUR_END: '22.5' }), { start: 480, end: 1260 });
  assert.deepEqual(sendWindow({ EVOLUTION_SEND_HOUR_START: '9', EVOLUTION_SEND_HOUR_END: '20.5' }), { start: 540, end: 1230 });
  assert.equal(sendWindowLabel(), '08:00–21:00');
  for (const end of ['bad', '-1', '25', '8']) assert.throws(() => sendWindow({ EVOLUTION_SEND_HOUR_END: end }));
});

test('Santiago summer/winter: pause at 21:00, keep pending, resume at 08:00', async () => {
  const engine = new PGlite();
  try {
    for (const [date, offset] of [['2026-01-15', '-03:00'], ['2026-07-15', '-04:00']]) {
      for (const [time, allowed, retry] of [['07:59:59', false, 1], ['08:00:00', true, 0],
        ['20:59:59', true, 0], ['21:00:00', false, 39600], ['23:00:00', false, 32400]]) {
        const instant = date + 'T' + time + offset;
        const pool = { query: (sql, params) => engine.query(sql.replaceAll('NOW()', '$3::timestamptz'), [...params, instant]) };
        const result = await checkSendWindow(pool);
        assert.equal(result.allowed, allowed, instant);
        assert.equal(result.retryAfterSeconds, retry, instant);
      }
    }
  } finally { await engine.close(); }
});

test('worker leaves Evolution pending overnight and resumes without touching another provider', async () => {
  const engine = new PGlite();
  try {
    await engine.exec(`CREATE TABLE broadcast_campaigns(id INT PRIMARY KEY, status TEXT, server_managed BOOLEAN, sending_provider TEXT, scheduled_for TIMESTAMPTZ, completed_at TIMESTAMPTZ, pacing_settings JSONB);
      CREATE TABLE broadcast_jobs(id INT PRIMARY KEY, campaign_id INT, state TEXT, available_at TIMESTAMPTZ, claimed_at TIMESTAMPTZ, result JSONB, position INT);
      INSERT INTO broadcast_campaigns VALUES(1,'processing',true,'evolution',NULL,NULL,'{"generationMode":"instruction"}'),
        (2,'processing',true,'kapso',NULL,NULL,NULL),(3,'processing',true,'evolution',NULL,NULL,NULL),
        (4,'processing',true,'evolution',NULL,NULL,'{"generationMode":"instruction"}');
      INSERT INTO broadcast_jobs VALUES(1,1,'pending','2026-01-14Z',NULL,NULL,1),(2,2,'pending','2026-01-14Z',NULL,NULL,1),(3,3,'pending','2026-01-14Z',NULL,NULL,1),
        (4,4,'pending','2026-01-14Z',NULL,NULL,1);`);
    let instant = '2026-01-15T21:00:00-03:00';
    const pool = { query: (sql, params = []) => engine.query(sql.replaceAll('NOW()', `$${params.length + 1}::timestamptz`), sql.includes('NOW()') ? [...params, instant] : params) };
    const sent = [];
    const { createWorker } = require('../src/services/broadcast-worker');
    const worker = createWorker(async job => { sent.push(job.id); return { status: 200, body: { results: [{ success: true }] } }; }, pool);
    instant = '2026-01-15T20:59:59-03:00';
    await worker.tick();
    assert.deepEqual(sent, [1]);
    assert.equal((await engine.query('SELECT state FROM broadcast_jobs WHERE id=4')).rows[0].state, 'pending');
    instant = '2026-01-15T21:00:00-03:00';
    await worker.tick();
    assert.deepEqual(sent, [1,2]);
    assert.equal((await engine.query('SELECT status FROM broadcast_campaigns WHERE id=3')).rows[0].status, 'interrupted');
    assert.equal((await engine.query('SELECT state FROM broadcast_jobs WHERE id=3')).rows[0].state, 'pending');
    assert.equal((await engine.query('SELECT state FROM broadcast_jobs WHERE id=4')).rows[0].state, 'pending');
    instant = '2026-01-16T07:59:59-03:00'; await worker.tick(); assert.deepEqual(sent, [1,2]);
    instant = '2026-01-16T08:00:00-03:00'; await worker.tick(); assert.deepEqual(sent, [1,2,4]);
    await worker.tick(); assert.deepEqual(sent, [1,2,4]);
  } finally { await engine.close(); }
});

test('a direct send that crosses 21:00 releases its claim and never calls Evolution', async () => {
  const { load, handler, response, noop } = require('./helpers.cjs');
  let released = 0;
  let sent = 0;
  const retry = 39600;
  const router = load('src/routes/reengagement.js', {
    '@anthropic-ai/sdk': class Anthropic {},
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': { getPool: () => ({}), normalizePhone: phone => phone, getContact: async () => null },
    '../services/commercial': { permitted: async () => true },
    '../services/broadcast-evolution-claims': {
      reserveEvolutionRecipient: async () => 'claim',
      releaseEvolutionRecipient: async (_pool, orgId, phone, claim) => {
        assert.equal(orgId, 1);
        assert.equal(phone, '56912345678');
        assert.equal(claim, 'claim');
        released++;
      },
    },
    '../services/broadcast-sender': {
      resolveSender: async () => ({ provider: 'evolution' }),
      claimDirectSlot: async () => ({ allowed: true, nextSendDelaySeconds: 15 }),
    },
    '../services/broadcast-send-window': {
      checkSendWindow: async () => ({ allowed: false, outsideSendWindow: true, retryAfterSeconds: retry }),
    },
    '../services/evolution-whatsapp': { sendTextMessage: async () => { sent++; } },
  });
  const send = handler(router.router || router, 'post', '/send-bulk');
  const res = response();
  await send({ orgId: 1, body: {
    sendingProvider: 'evolution', sendingChannelId: 3,
    items: [{ phone: '56912345678', message: 'Hola', force: true }],
  } }, res);
  assert.equal(res.code, 429, JSON.stringify(res.body));
  assert.equal(res.body.outsideSendWindow, true);
  assert.equal(res.body.retryAfterSeconds, retry);
  assert.equal(released, 1);
  assert.equal(sent, 0);
});
