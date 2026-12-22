const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('solo se leen las líneas de la parada autorizada y 6413 nunca envía desde la app', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE delivery_routes (id int, organization_id int, status text, orders jsonb,
      stop_statuses jsonb, driver_user_id int, started_at timestamptz, completed_at timestamptz);
    CREATE TABLE conversations (id int, organization_id int, phone_number text,
      source_channel text, whatsapp_channel_id int);
    CREATE TABLE whatsapp_channels (id int, organization_id int, assigned_user_id int);
    CREATE TABLE messages (id int, conversation_id int, content text, direction text, created_at timestamp);
    INSERT INTO whatsapp_channels VALUES (5, 10, NULL), (6, 10, 7), (7, 10, 8), (8, 11, 7);
    INSERT INTO delivery_routes VALUES
      (1, 10, 'in_progress', '[{"source":"bot","id":1,"phone":"56911111111"}]', '{}', 7, NOW(), NULL),
      (2, 10, 'in_progress', '[{"source":"bot","id":2,"phone":"56911111111"}]', '{}', 7, NOW()-INTERVAL '1 hour', NULL),
      (3, 10, 'in_progress', '[{"source":"bot","id":3,"phone":"56911111111"}]', '{}', 8, NOW(), NULL),
      (4, 10, 'completed', '[{"source":"bot","id":4,"phone":"56922222222"},{"source":"bot","id":5,"phone":"56933333333"}]',
        '{"bot_4":"not_delivered","bot_5":"entregado"}', 7, NOW()-INTERVAL '1 day', NOW()),
      (5, 10, 'sent', '[{"source":"bot","id":6,"phone":"56944444444"}]', '{}', 7, NULL, NULL);
    INSERT INTO conversations VALUES (1, 10, '+56 9 1111 1111', 'whatsapp', 5),
      (2, 10, '56911111111', 'whatsapp', 6), (3, 11, '56911111111', 'whatsapp', 5),
      (4, 10, '56911111111', 'instagram', 5),
      (5, 10, '56911111111', 'whatsapp', 7), (6, 10, '56922222222', 'whatsapp', 6),
      (7, 10, '56933333333', 'whatsapp', 6), (8, 10, '56944444444', 'whatsapp', 6);
    INSERT INTO messages VALUES
      (101, 1, 'Mensaje de cliente en 6413', 'inbound', NOW()),
      (102, 2, 'Mensaje de cliente al conductor', 'inbound', NOW()-INTERVAL '1 min'),
      (103, 2, 'Respuesta del conductor', 'outbound', NOW()),
      (104, 3, 'Otra tienda', 'inbound', NOW()),
      (105, 4, 'Instagram', 'inbound', NOW()),
      (106, 5, 'Otro conductor', 'inbound', NOW()),
      (107, 6, 'Entrega por resolver', 'inbound', NOW()),
      (108, 7, 'Entrega completada', 'inbound', NOW()),
      (109, 8, 'Ruta sin iniciar', 'inbound', NOW());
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
    assert.equal(res.body.data.conversationId, id);
    assert.equal(res.body.data.inboundId, line === 'primary' ? 101 : 102);
  }
  const inbox = response();
  await handler(router, 'get', '/chats')({ orgId: 10, userId: 7, role: 'repartidor' }, inbox);
  assert.equal(inbox.code, 200, JSON.stringify(inbox.body));
  assert.deepEqual(inbox.body.chats.map(chat => [chat.conversationId, chat.stopKey, chat.line, chat.inboundId]), [
    [1, 'bot_1', 'primary', 101],
    [2, 'bot_1', 'dispatcher', 102],
    [6, 'bot_4', 'dispatcher', 107],
  ]);
  assert.equal(inbox.body.chats[1].preview, 'Respuesta del conductor');

  const other = response();
  await handler(router, 'get', '/chats')({ orgId: 10, userId: 8, role: 'repartidor' }, other);
  assert.deepEqual(other.body.chats.map(chat => [chat.conversationId, chat.stopKey]), [[1, 'bot_3'], [5, 'bot_3']]);

  const otherOrg = response();
  await handler(router, 'get', '/chats')({ orgId: 11, userId: 7, role: 'repartidor' }, otherOrg);
  assert.equal(otherOrg.code, 200);
  assert.equal(otherOrg.body.chats.length, 0);

  assert.equal((await chat('get', 'primary', 8)).code, 404);
  assert.equal((await chat('get', 'primary', 7, '/routes/:id/stops/chat', 11)).code, 404);
  assert.equal((await chat('get', 'other')).code, 400);
  assert.equal((await chat('post', 'primary')).code, 403);
  assert.equal((await chat('post', 'primary', 7, '/routes/:id/stops/chat/media')).code, 403);
});
