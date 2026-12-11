const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

test('el borrador ancla una fecha relativa al momento del mensaje y marca datos incompletos', async () => {
  const { prepareFromChat } = load('src/services/manual-order-chat.js', {
    './ai-provider': {
      client: { messages: { create: async () => JSON.stringify({
        items: [{ productId: '4', quantity: 2 }, { productId: '99', label: 'XL', quantity: null }],
        address: 'Los Aromos 100', dateMessageId: '3',
      }) } }, modelFor: () => 'fast', responseText: value => value,
    },
  });
  const messages = [{ id: 3, direction: 'inbound', content: 'Quiero dos para mañana', created_at: '2026-12-12T01:00:00Z' }];
  const catalog = [{ id: 4, title: 'Bandeja L' }];
  const draft = await prepareFromChat(messages, catalog, '2026-12-12');
  assert.equal(draft.deliveryDate, '2026-12-12');
  assert.equal(draft.addressUncertain, true);
  assert.equal(draft.items[0].quantity, 2);
  assert.equal(draft.items[1].productId, null);
  assert.equal(draft.items[1].quantity, null);
  const lateDraft = await prepareFromChat(messages, catalog, '2026-12-13');
  assert.equal(lateDraft.deliveryDate, null);
  assert.equal(lateDraft.dateUncertain, true);
});
