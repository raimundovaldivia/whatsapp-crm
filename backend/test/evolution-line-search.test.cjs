const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('la búsqueda limita los resultados a la línea Evolution antes de aplicar el límite', async t => {
  const pool = new PGlite();
  t.after(() => pool.close());
  await pool.exec(`
    CREATE TABLE whatsapp_configs (organization_id int, provider text, display_phone_number text, twilio_phone_number text);
    CREATE TABLE whatsapp_channels (id int, organization_id int, provider text, phone_number text);
    CREATE TABLE conversations (
      id int, organization_id int, contact_name text, phone_number text, source_channel text,
      whatsapp_channel_id int, agent_mode text, pipeline_state text, unread_count int, last_message_at timestamp
    );
    CREATE TABLE messages (conversation_id int, content text, direction text, created_at timestamp);
    INSERT INTO whatsapp_configs VALUES (1, 'meta', '+56 9 1111 2222', NULL);
    INSERT INTO whatsapp_channels VALUES
      (1, 1, 'evolution', '+56 9 3333 4444'),
      (2, 1, 'evolution', '+56 9 1111 2222'),
      (3, 1, 'evolution', '911112222'),
      (4, 2, 'evolution', '+56 9 1111 2222'),
      (5, 1, 'evolution', NULL);
    INSERT INTO conversations (id, organization_id, phone_number, source_channel, whatsapp_channel_id)
      SELECT id, 1, '56955556666', 'whatsapp', 1 FROM generate_series(1, 26) AS id;
    INSERT INTO conversations (id, organization_id, phone_number, source_channel, whatsapp_channel_id) VALUES
      (27, 1, '56955556666', 'whatsapp', 2),
      (28, 1, '56955556666', 'whatsapp', 3),
      (29, 2, '56955556666', 'whatsapp', 4),
      (30, 1, '56955556666', 'whatsapp', 5),
      (31, 1, '56955556666', 'whatsapp', NULL),
      (32, 1, '56955556666', 'whatsapp', 4),
      (33, 1, '56955556666', 'instagram', 2),
      (34, 1, '56955556666', 'whatsapp', 2);
    INSERT INTO messages SELECT id, 'Pedido de huevos', 'inbound', '2026-12-08 15:00' FROM conversations;
    UPDATE messages SET created_at = '2026-12-07 15:00' WHERE conversation_id = 28;
    UPDATE messages SET direction = 'outbound' WHERE conversation_id = 34;
  `);

  const database = load('src/db/database.js', { pg: { Pool: class { constructor() { return pool; } } } });
  const router = load('src/routes/conversations.js', {
    '../db/database': database,
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    './whatsapp-history-import': express.Router(),
  });
  const route = handler(router, 'get', '/search-messages');
  async function search(query) {
    const res = response();
    await route({ orgId: 1, query: { q: 'huevos', ...query } }, res);
    return res;
  }

  const all = await search();
  assert.equal(all.code, 200);
  assert.equal(all.body.data.length, 25);

  const scoped = await search({ evolutionPhone: '56911112222' });
  assert.equal(scoped.code, 200);
  assert.deepEqual(scoped.body.data.map(row => row.id), [27, 28, 34]);

  const dated = await search({ evolutionPhone: '56911112222', from: '2026-12-08', to: '2026-12-08' });
  assert.equal(dated.code, 200);
  assert.deepEqual(dated.body.data.map(row => row.id), [27]);

  for (const invalid of ['abc', ['56911112222'], '']) {
    const rejected = await search({ evolutionPhone: invalid });
    assert.equal(rejected.code, 400);
  }
});
