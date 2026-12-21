const assert = require('node:assert/strict');
const test = require('node:test');
const { releaseCampaignHoldForOrder } = require('../src/services/conversation-mode');

function heldChat(agentMode = 'human') {
  return { id: 22, campaign_manual_hold: true, agent_mode: agentMode };
}

function database({ salesSetting, rowCount = 1 } = {}) {
  const calls = [];
  return {
    calls,
    getSetting: async (organizationId, key) => {
      assert.equal(organizationId, 1);
      assert.equal(key, 'bot_sales_enabled');
      return salesSetting;
    },
    getPool: () => ({
      query: async (sql, params) => {
        calls.push(params);
        assert.match(sql, /organization_id = \$2 AND campaign_manual_hold/u);
        return { rowCount };
      },
    }),
  };
}

test('an explicit new order releases a campaign hold in AI or human mode', async () => {
  for (const mode of ['ai', 'human']) {
    for (const text of ['Hola quisiera hacer un pedido', '¿Puedo pedir para mañana?', 'Quiero dos bandejas XL']) {
      const db = database();
      assert.equal(await releaseCampaignHoldForOrder(1, heldChat(mode), { type: 'text', text }, db), true);
      assert.deepEqual(db.calls, [[22, 1, mode]]);
    }
  }
});

test('greetings, declines, delivery follow-ups and non-text messages leave the hold in place', async () => {
  const db = database();
  const replies = [
    { type: 'text', text: 'Hola, gracias' },
    { type: 'text', text: 'No quiero hacer un pedido' },
    { type: 'text', text: '¿A qué hora llega mi pedido?' },
    { type: 'text', text: 'Quiero cancelar mi pedido' },
    { type: 'image', text: 'Quiero hacer un pedido' },
  ];
  for (const parsed of replies) {
    assert.equal(await releaseCampaignHoldForOrder(1, heldChat(), parsed, db), false);
  }
  assert.deepEqual(db.calls, []);
});

test('respects coordination, disabled sales and a hold that cannot be claimed', async () => {
  const parsed = { type: 'text', text: 'Quisiera hacer un pedido' };
  const db = database({ salesSetting: 'false' });
  assert.equal(await releaseCampaignHoldForOrder(1, heldChat(), parsed, db), false);
  assert.deepEqual(db.calls, []);
  assert.equal(await releaseCampaignHoldForOrder(1, heldChat('coordinating'), parsed, database()), false);
  assert.equal(await releaseCampaignHoldForOrder(1, heldChat(), parsed, database({ rowCount: 0 })), false);
});
