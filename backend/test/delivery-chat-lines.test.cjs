const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('solo se leen las líneas de la parada autorizada y 6413 nunca envía desde la app', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE delivery_routes (id int, organization_id int, status text, orders jsonb,
      stop_statuses jsonb, driver_user_id int, completed_at timestamptz);
    CREATE TABLE conversations (id int, organization_id int, phone_number text,
      source_channel text, whatsapp_channel_id int);
    INSERT INTO delivery_routes VALUES (1, 10, 'in_progress',
      '[{"source":"bot","id":1,"phone":"56911111111"}]', '{}', 7, NULL);
    INSERT INTO conversations VALUES (1, 10, '+56 9 1111 1111', 'whatsapp', 5),
      (2, 10, '56911111111', 'whatsapp', 6), (3, 11, '56911111111', 'whatsapp', 5),
      (4, 10, '56911111111', 'instagram', 5);
  `);
  const router = load('src/routes/delivery.js', {
    '../db/database': {
      getPool: () => db,
      normalizePhone: value => value.replace(/\D/g, ''),
      listWhatsappChannels: async () => [{ id: 5, phone_number: '56912346413' }],
      getWhatsappConfig: async () => null,
      getConversationById: async (id, orgId) => (await db.query(
        'SELECT id FROM conversations WHERE id = $1 AND organization_id = $2', [id, orgId])).rows[0],
      getMessagesByConversation: async id => [{ id }],
    },
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../services/driver-whatsapp': {
      route: async (_orgId, stop) => stop.driver_user_id === 7
        ? { personal: true, available: true, conversation: { id: 2 } } : null,
    },
    '../services/whatsapp-provider': {
      sendTextMessage: () => assert.fail('No debe enviar desde 6413'),
    },
  });

  async function chat(method, line, userId = 7, path = '/routes/:id/stops/chat', orgId = 10) {
    const res = response();
    const fields = { stopKey: 'bot_1', line };
    await handler(router, method, path)({
      orgId, userId, role: 'repartidor', params: { id: 1 }, query: fields, body: { ...fields, text: 'Prueba' },
    }, res);
    return res;
  }

  for (const [line, id, available] of [['primary', 1, false], ['dispatcher', 2, true]]) {
    const res = await chat('get', line);
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.messages, [{ id }]);
    assert.equal(res.body.data.window.available, available);
    assert.equal(res.body.data.window.line, line);
  }
  assert.equal((await chat('get', 'primary', 8)).code, 404);
  assert.equal((await chat('get', 'primary', 7, '/routes/:id/stops/chat', 11)).code, 404);
  assert.equal((await chat('get', 'other')).code, 400);
  assert.equal((await chat('post', 'primary')).code, 403);
  assert.equal((await chat('post', 'primary', 7, '/routes/:id/stops/chat/media')).code, 403);
});
