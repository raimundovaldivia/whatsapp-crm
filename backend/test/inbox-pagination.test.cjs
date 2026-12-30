const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');

test('inbox pages keep all histories of a customer together and use a stable cursor', async t => {
  const engine = new PGlite();
  t.after(() => engine.close());
  class Pool {
    async query(sql, parameters) {
      const result = parameters?.length ? await engine.query(sql, parameters) : (await engine.exec(sql)).at(-1);
      return { ...result, rowCount: result.rows?.length ?? result.affectedRows ?? 0 };
    }
    async connect() { return { query: this.query.bind(this), release() {} }; }
    async end() {}
  }
  const pg = { Pool };
  await load('src/db/setup.js', { pg }).setupDatabase();
  await engine.exec(`
    INSERT INTO organizations(id, name, slug) VALUES (1, 'QA A', 'qa-a'), (2, 'QA B', 'qa-b');
    INSERT INTO conversations(id, organization_id, phone_number, last_message, last_message_at, is_pinned, pinned_at)
    VALUES
      (11, 1, '999980558', 'Primera línea', '2026-12-29 17:00:00', true, '2026-12-29 18:00:00Z'),
      (12, 1, '+56999980558', 'Segunda línea', '2026-12-30 18:00:00', false, NULL),
      (21, 1, '56999980559', 'Otro cliente', '2026-12-30 18:00:00', false, NULL),
      (31, 1, '56999980560', NULL, '2026-12-30 18:00:00', false, NULL),
      (41, 1, '56999980561', NULL, '2026-12-30 19:00:00', false, NULL),
      (51, 2, '56999980558', 'Otra tienda', '2026-12-30 20:00:00', false, NULL);
    INSERT INTO messages(conversation_id, direction, type, content)
    VALUES (31, 'inbound', 'image', '');
  `);
  const db = load('src/db/database.js', { pg });

  const first = await db.getInboxPage(1, { limit: 1 });
  assert.deepEqual(Array.from(first.data, row => row.id), [11, 12]);
  assert.ok(first.nextCursor);
  const second = await db.getInboxPage(1, { limit: 1, before: first.nextCursor.split('|') });
  assert.deepEqual(Array.from(second.data, row => row.id), [31]);
  const third = await db.getInboxPage(1, { limit: 1, before: second.nextCursor.split('|') });
  assert.deepEqual(Array.from(third.data, row => row.id), [21]);
  assert.equal(third.nextCursor, null);

  const unpaged = await db.getAllConversations(1);
  assert.equal(unpaged.some(row => row.id === 41), true);
  const otherStore = await db.getInboxPage(2, { limit: 40 });
  assert.deepEqual(Array.from(otherStore.data, row => row.id), [51]);
});
