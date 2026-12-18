const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const { BOT_EXECUTION_SCHEMA, createBotExecution } = require('../src/services/bot-execution');

test('persists execution events for Evolution and Kapso without sending messages', async () => {
  const engine = new PGlite();
  class Pool {
    async query(sql, params) {
      const result = await engine.query(sql, params);
      return { ...result, rowCount: result.affectedRows ?? result.rows.length };
    }
  }
  try {
    await engine.exec(`
      CREATE TABLE organizations (id INTEGER PRIMARY KEY);
      CREATE TABLE conversations (id INTEGER PRIMARY KEY, organization_id INTEGER REFERENCES organizations);
      CREATE TABLE messages (
        id SERIAL PRIMARY KEY, conversation_id INTEGER REFERENCES conversations, whatsapp_message_id TEXT UNIQUE,
        direction TEXT, content TEXT, type TEXT, status TEXT, sent_by TEXT, agent_type TEXT, media_id TEXT,
        ai_provider TEXT, ai_model TEXT, prompt_version TEXT, reply_quote JSONB
      );
      INSERT INTO organizations VALUES (1), (2);
      INSERT INTO conversations VALUES (1, 1), (2, 2);
      ${BOT_EXECUTION_SCHEMA}
      ${BOT_EXECUTION_SCHEMA}
    `);
    const db = load('src/db/database.js', { pg: { Pool } });
    for (const provider of ['evolution', 'kapso']) {
      const inbound = {
        conversationId: 1, whatsappMessageId: provider + '-test', direction: 'inbound',
        content: 'Contenido privado de prueba', sentBy: 'client', botExecution: { organizationId: 1, provider },
      };
      const message = await db.saveMessage(inbound);
      assert.equal(await db.saveMessage(inbound), null);
      const execution = createBotExecution(db, 1, message.id, inbound.whatsappMessageId);
      const wrongOrg = createBotExecution(db, 2, message.id, inbound.whatsappMessageId);
      await wrongOrg.record('unrelated');
      await execution.record('mode_checked', { mode: 'human' });
      await execution.record('skipped', { reason: 'TEAM_HANDLING' });
      const { rows } = await engine.query('SELECT provider, events FROM bot_message_executions WHERE message_id = $1', [message.id]);
      assert.equal(rows[0].provider, provider);
      assert.deepEqual(rows[0].events.map(event => event.stage), ['received', 'mode_checked', 'skipped']);
      assert.ok(!JSON.stringify(rows).includes(inbound.content));
    }
    assert.equal((await engine.query("SELECT COUNT(*)::int AS count FROM messages WHERE direction = 'outbound'")).rows[0].count, 0);
  } finally {
    await engine.close();
  }
});
