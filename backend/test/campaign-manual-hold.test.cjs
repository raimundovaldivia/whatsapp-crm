const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const { getInboundConversation } = require('../src/services/conversation-mode');

test('una pausa residual no bloquea a Diva y el control humano concurrente se respeta', async () => {
  const engine = new PGlite();
  class Pool {
    query(...args) { return engine.query(...args); }
  }
  try {
    await engine.exec(`
      CREATE TABLE conversations (
        id int PRIMARY KEY, organization_id int, agent_mode text, campaign_manual_hold boolean
      );
      INSERT INTO conversations VALUES (12, 7, 'ai', true), (13, 7, 'human', true),
        (14, 7, 'coordinating', true), (15, 8, 'ai', true), (16, 7, 'ai', true);
    `);
    const { clearStaleCampaignHold } = load('src/db/database.js', { pg: { Pool } });
    const database = {
      clearStaleCampaignHold,
      async getConversationById(id, orgId) {
        const result = await engine.query('SELECT * FROM conversations WHERE id = $1 AND organization_id = $2', [id, orgId]);
        return result.rows[0];
      },
    };

    const roxana = await getInboundConversation(12, 7, database);
    assert.equal(roxana.agent_mode, 'ai');
    assert.equal(roxana.campaign_manual_hold, false);
    assert.equal((await getInboundConversation(12, 7, database)).campaign_manual_hold, false);

    await clearStaleCampaignHold(13, 7);
    assert.equal((await getInboundConversation(13, 7, database)).campaign_manual_hold, true);
    assert.equal((await getInboundConversation(14, 7, database)).campaign_manual_hold, true);
    await clearStaleCampaignHold(15, 7);
    assert.equal(await getInboundConversation(15, 7, database), undefined);
    assert.equal((await database.getConversationById(15, 8)).campaign_manual_hold, true);

    const concurrent = await getInboundConversation(16, 7, {
      ...database,
      async clearStaleCampaignHold(id, orgId) {
        await engine.query("UPDATE conversations SET agent_mode = 'human' WHERE id = $1 AND organization_id = $2", [id, orgId]);
        await clearStaleCampaignHold(id, orgId);
      },
    });
    assert.equal(concurrent.agent_mode, 'human');
    assert.equal(concurrent.campaign_manual_hold, true);
  } finally {
    await engine.close();
  }
});
