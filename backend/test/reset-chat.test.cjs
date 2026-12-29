const assert = require('node:assert/strict');
const test = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

async function fixture(t) {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE conversations (
      id INT PRIMARY KEY, organization_id INT NOT NULL, pipeline_state TEXT,
      order_draft TEXT DEFAULT '{}', agent_mode TEXT, last_message TEXT,
      last_message_at TIMESTAMP, unread_count INT, last_escalation_trigger TEXT,
      last_escalation_reason TEXT, last_escalation_at TIMESTAMP, updated_at TIMESTAMP
    );
    CREATE TABLE messages (
      id INT PRIMARY KEY, conversation_id INT NOT NULL REFERENCES conversations(id)
    );
    CREATE TABLE campaign_offers (
      id INT PRIMARY KEY, message_id INT REFERENCES messages(id), status TEXT
    );
    INSERT INTO conversations (id, organization_id, pipeline_state, agent_mode, last_message, unread_count)
      VALUES (1, 10, 'confirming', 'human', 'Pedido pendiente', 1),
             (2, 20, 'exploring', 'ai', 'Otro chat', 1);
    INSERT INTO messages VALUES (11, 1), (12, 1), (21, 2);
    INSERT INTO campaign_offers VALUES (1, 11, 'sent'), (2, 21, 'redeemed');
  `);

  async function query(sql, values) {
    const result = await pg.query(sql, values);
    return { ...result, rowCount: result.rows.length || result.affectedRows };
  }
  const pool = { connect: async () => ({ query, release() {} }), query };
  const router = load('src/routes/conversations.js', {
    '../db/database': {
      getPool: () => pool,
      getUserById: async () => ({ email: 'raivaldiviabou@gmail.com' }),
      getConversationById: async (id, orgId) =>
        (await query('SELECT * FROM conversations WHERE id = $1 AND organization_id = $2', [id, orgId])).rows[0],
    },
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    './whatsapp-history-import': noop,
  });

  return {
    pg,
    async reset(orgId = 10) {
      const res = response();
      await handler(router, 'delete', '/1/messages')({ params: { id: '1' }, orgId, userId: 1 }, res);
      return res;
    },
  };
}

test('resetting a chat detaches its campaign offers and preserves other chats', async t => {
  const { pg, reset } = await fixture(t);
  assert.equal((await reset(20)).code, 404);

  const res = await reset();
  assert.equal(res.code, 200);
  assert.equal(res.body.deleted, 2);
  assert.deepEqual((await pg.query('SELECT id FROM messages ORDER BY id')).rows, [{ id: 21 }]);
  assert.deepEqual((await pg.query('SELECT * FROM campaign_offers ORDER BY id')).rows, [
    { id: 1, message_id: null, status: 'sent' },
    { id: 2, message_id: 21, status: 'redeemed' },
  ]);
  assert.deepEqual((await pg.query(`
    SELECT pipeline_state, agent_mode, last_message, unread_count FROM conversations WHERE id = 1
  `)).rows[0], {
    pipeline_state: 'exploring', agent_mode: 'ai', last_message: null, unread_count: 0,
  });
  assert.equal((await reset()).body.deleted, 0);
});

test('a failed reset restores both messages and offer links', async t => {
  const { pg, reset } = await fixture(t);
  await pg.exec("ALTER TABLE conversations ADD CHECK (id <> 1 OR agent_mode = 'human')");

  assert.equal((await reset()).code, 500);
  assert.deepEqual((await pg.query('SELECT id FROM messages WHERE conversation_id = 1 ORDER BY id')).rows,
    [{ id: 11 }, { id: 12 }]);
  assert.equal((await pg.query('SELECT message_id FROM campaign_offers WHERE id = 1')).rows[0].message_id, 11);
});
