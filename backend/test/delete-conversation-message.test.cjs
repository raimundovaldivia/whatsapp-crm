const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

async function fixture(t) {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE conversations (
      id INT PRIMARY KEY, organization_id INT, whatsapp_channel_id INT, phone_number TEXT,
      last_message TEXT, agent_mode TEXT DEFAULT 'human'
    );
    CREATE TABLE messages (
      id INT PRIMARY KEY, conversation_id INT, type TEXT, content TEXT, media_id TEXT,
      reactions JSONB NOT NULL DEFAULT '{}', reply_quote JSONB, delivery_error JSONB,
      outbound_queue JSONB, direction TEXT DEFAULT 'outbound', status TEXT DEFAULT 'sent',
      whatsapp_message_id TEXT, created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE message_media_blobs (organization_id INT, message_id INT);
    INSERT INTO conversations VALUES
      (1, 10, 15, '56911111111', 'Foto', 'human'),
      (2, 20, 21, '56922222222', 'Otro chat', 'ai');
    INSERT INTO messages (id, conversation_id, type, content, media_id, whatsapp_message_id)
      VALUES (1, 1, 'text', 'Hola', NULL, 'wa-1'), (2, 1, 'image', 'Foto', 'media-2', 'wa-2'),
             (3, 2, 'text', 'Otro chat', NULL, 'wa-3');
    INSERT INTO message_media_blobs VALUES (10, 2);
  `);
  const pool = { connect: async () => ({
    query: async (sql, values) => {
      const result = await pg.query(sql, values);
      return { ...result, rowCount: result.affectedRows };
    },
    release() {},
  }) };
  const db = {
    getPool: () => pool,
    getConversationById: async (id, orgId) =>
      (await pg.query('SELECT * FROM conversations WHERE id = $1 AND organization_id = $2', [id, orgId])).rows[0],
    getWhatsappChannel: async (orgId, id) => ({ id, provider: orgId === 10 && id === 15 ? 'evolution' : 'kapso' }),
  };
  const providerCalls = [];
  const events = [];
  const router = load('src/routes/conversations.js', {
    '../db/database': db,
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    './whatsapp-history-import': noop,
    '../utils/address-details': {},
    '../services/evolution-whatsapp': {
      async deleteMessageForEveryone(message, phone, channel) {
        providerCalls.push([message.whatsapp_message_id, phone, channel.id]);
        if (message.id === 1) throw new Error('Evolution unavailable');
      },
    },
  });
  router.setSocketIO({ to: room => ({ emit: (event, data) => events.push({ room, event, data }) }) });

  return {
    pg, providerCalls, events,
    async remove(id, scope, orgId = 10, conversationId = 1) {
      const res = response();
      await handler(router, 'delete', `/${conversationId}/messages/${id}`)({
        params: { id: String(conversationId), messageId: String(id) }, query: { scope }, orgId,
      }, res);
      return res;
    },
  };
}

test('deleting in Resel only scrubs the selected message and updates the inbox preview', async t => {
  const { pg, remove, providerCalls, events } = await fixture(t);
  const result = await remove(2, 'resel');
  assert.equal(result.code, 200);
  assert.equal(result.body.data.message.type, 'deleted');
  assert.equal(result.body.data.message.media_id, null);
  assert.equal(providerCalls.length, 0);
  assert.equal(events[0].room, 'org_10');
  assert.equal(events[0].event, 'message_deleted_10');
  assert.equal(events[0].data.previousPreview, 'Foto');
  assert.equal((await pg.query('SELECT * FROM message_media_blobs')).rows.length, 0);
  const { rows } = await pg.query('SELECT last_message, agent_mode FROM conversations WHERE id = 1');
  assert.deepEqual(rows[0], { last_message: 'Mensaje eliminado', agent_mode: 'human' });
  assert.equal((await pg.query('SELECT content FROM messages WHERE id = 1')).rows[0].content, 'Hola');
});

test('rejects cross-tenant, queued, expired and unsupported requests without calling WhatsApp', async t => {
  const { pg, remove, providerCalls } = await fixture(t);
  assert.equal((await remove(3, 'resel')).code, 404);
  assert.equal((await remove(2, 'resel', 20)).code, 404);
  assert.equal((await remove(3, 'everyone', 20, 2)).code, 409);
  await pg.exec(`UPDATE messages SET outbound_queue = '{"state":"processing"}' WHERE id = 2;
                 UPDATE messages SET created_at = NOW() - INTERVAL '3 days' WHERE id = 1`);
  assert.equal((await remove(2, 'resel')).code, 409);
  assert.equal((await remove(1, 'everyone')).code, 409);
  assert.equal(providerCalls.length, 0);
});

test('an unconfirmed Evolution request leaves the message intact and successful requests use the original channel', async t => {
  const { pg, remove, providerCalls, events } = await fixture(t);
  assert.equal((await remove(1, 'everyone')).code, 502);
  assert.equal((await pg.query('SELECT content FROM messages WHERE id = 1')).rows[0].content, 'Hola');
  assert.equal(events.length, 0);
  assert.equal((await remove(2, 'everyone')).code, 200);
  assert.equal((await remove(2, 'everyone')).code, 409);
  assert.deepEqual(providerCalls, [
    ['wa-1', '56911111111', 15], ['wa-2', '56911111111', 15],
  ]);
});
