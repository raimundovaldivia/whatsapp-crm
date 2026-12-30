const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareReply, scopedPool } = require('../src/db/reply-transaction');
const coverage = require('../src/services/delivery-coverage');

for (const parts of [
  ['¿Tienen envío a La Herradura?'],
  ['¿Tienen envío a La Herradura?', 'Mejor dos'],
  ['Mejor dos', '¿Llegan hasta La Herradura?'],
]) {
  test(`regenera con los mensajes pendientes en orden (${parts.join(' / ')})`, async () => {
    const inbound = ['3 bandejas de 30 huevos blancos grandes'];
    const effects = [];
    let staged = [];
    let resume;
    let signalStarted;
    const started = new Promise(resolve => { signalStarted = resolve; });
    const blocked = new Promise(resolve => { resume = resolve; });
    const client = {
      async query(sql, params) {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') staged = [];
        else if (sql === 'COMMIT') effects.push(...staged);
        else if (sql === 'DRAFT') staged.push(params[0]);
        return { command: sql };
      },
      release() {},
    };
    const rawPool = { connect: async () => client };
    const database = scopedPool(rawPool);
    const outputs = [];
    const start = () => {
      const snapshot = inbound.slice();
      return prepareReply(rawPool, async () => {
        await database.query('DRAFT', [snapshot]);
        signalStarted();
        await blocked;
        return () => outputs.push(snapshot);
      }, async () => snapshot.length === inbound.length);
    };
    const obsolete = start();
    await started;
    inbound.push(...parts);
    resume();

    assert.deepEqual(await obsolete, { superseded: true });
    assert.deepEqual(effects, []);
    assert.deepEqual(outputs, []);
    const current = await start();
    current.deliver();
    assert.deepEqual(outputs, [inbound]);
    assert.deepEqual(effects, [inbound]);
  });
}

test('La Herradura se reconoce como Coquimbo según la cobertura configurada', () => {
  const orderAndQuestion = '3 bandejas de 30 huevos blancos grandes\n¿Tienen envío a La Herradura?';
  assert.match(coverage.checkoutCoverageReply(orderAndQuestion, 'La Serena y Coquimbo'), /cobertura en Coquimbo/u);
  assert.match(coverage.checkoutCoverageReply(orderAndQuestion, 'La Serena'), /indicas la comuna/u);
  assert.equal(coverage.checkoutCoverageReply('Mejor dos', 'La Serena y Coquimbo'), null);
});

test('el worker de Evolution incorpora el mensaje nuevo y entrega solo el turno vigente', async () => {
  const { load } = require('./helpers.cjs');
  const messages = new Map();
  const generated = [];
  const deliveries = [];
  const stagedOrders = [];
  let completed = [];

  function job(id, text) {
    return {
      id, provider: 'evolution', headers: {}, params: {},
      payload: { event: 'messages.upsert', data: { key: {}, message: { conversation: text } } },
    };
  }
  const first = job(1, '3 bandejas de 30 huevos blancos grandes');
  const next = job(2, '¿Tienen envío a La Herradura?');
  const pending = [first];
  const query = async (sql, params) => {
    if (sql.includes('RETURNING id') && sql.includes('webhook_streams')) return { rows: [{ id: 8 }] };
    if (sql.includes("SET status='processing'")) return { rows: pending.splice(0) };
    if (sql.includes('SELECT provider,payload,headers')) return { rows: pending.slice() };
    if (sql.includes("SET status='completed'")) completed = params[0];
    if (sql.includes("SET status='needs_review'") && params) assert.fail(params[1]);
    return { rows: [], command: sql };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const inbox = load('src/services/webhook-inbox.js', {
    'node:crypto': require('node:crypto'),
    'node:async_hooks': require('node:async_hooks'),
    '../db/database': {
      getPool: () => pool,
      prepareReply: (prepare, accept) => prepareReply(pool, prepare, accept),
    },
  });
  inbox.durableWebhook('evolution', async ({ body }) => {
    const text = body.data.message.conversation;
    const id = text === first.payload.data.message.conversation ? 1 : 2;
    messages.set(id, text);
    await inbox.defer('chat', async messageIds => {
      generated.push(Array.from(messageIds, messageId => messages.get(messageId)));
      if (messageIds.length === 1) {
        await Promise.resolve();
        pending.push(next);
        return () => { stagedOrders.push('obsolete'); deliveries.push('resumen duplicado'); };
      }
      const reply = coverage.checkoutCoverageReply(generated.at(-1).join('\n'), 'La Serena y Coquimbo');
      return () => deliveries.push(reply);
    }, () => {}, id);
  });
  await inbox.processNext();
  assert.deepEqual(generated, [
    ['3 bandejas de 30 huevos blancos grandes'],
    ['3 bandejas de 30 huevos blancos grandes', '¿Tienen envío a La Herradura?'],
  ]);
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0], /cobertura en Coquimbo/u);
  assert.deepEqual(stagedOrders, []);
  assert.deepEqual(Array.from(completed), [1, 2]);
});

test('PostgreSQL revierte un pedido simulado y conserva las transacciones internas en un turno vigente', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const engine = new PGlite();
  const client = {
    async query(sql, params) {
      return { ...await engine.query(sql, params), command: sql };
    },
    release() {},
  };
  const pool = { connect: async () => client };
  const database = scopedPool(pool);
  try {
    await engine.exec('CREATE TABLE simulated_orders (quantity INTEGER PRIMARY KEY);');
    const prepare = quantity => async () => {
      const nested = await database.connect();
      await nested.query('BEGIN');
      await nested.query('INSERT INTO simulated_orders VALUES ($1)', [quantity]);
      await assert.rejects(nested.query('INSERT INTO simulated_orders VALUES ($1)', [quantity]));
      await nested.query('COMMIT');
      nested.release();
      return () => quantity;
    };
    assert.deepEqual(await prepareReply(pool, prepare(3), async () => false), { superseded: true });
    assert.deepEqual((await engine.query('SELECT quantity FROM simulated_orders')).rows, []);
    const current = await prepareReply(pool, prepare(2), async () => true);
    assert.equal(current.deliver(), 2);
    assert.deepEqual((await engine.query('SELECT quantity FROM simulated_orders')).rows, [{ quantity: 2 }]);
  } finally {
    await engine.close();
  }
});
