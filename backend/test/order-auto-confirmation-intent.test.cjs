const test = require('node:test');
const assert = require('node:assert/strict');
const { canOfferAutoConfirmation } = require('../src/services/order-checkout');

const now = new Date('2027-01-02T12:36:00Z');
const inbound = content => ({ direction: 'inbound', content, created_at: '2027-01-02T12:29:00Z' });
const completedDraft = { delivery_date: '2027-01-02' };
const realRequest = 'Buen día\nPor favor 1 bandeja 30 huevos XL, gracias';
const followUp = { direction: 'outbound', content: 'Ya tengo los datos. ¿Confirmas que está todo correcto?' };

test('Angélica puede recibir el resumen con confirmación a los cinco minutos', () => {
  assert.equal(canOfferAutoConfirmation(completedDraft, 'Huevos café, confirmo',
    [inbound(realRequest), followUp], now), true);
});

for (const [name, prior, last, expected, draft = completedDraft] of [
  ['saludo y pedido en la misma línea', [], 'Hola! Por favor 2 bandejas de 30 huevos XL, gracias.', true],
  ['pedido con verbo y agradecimiento', [], 'Buenas tardes, quiero 2 bandejas XL, muchas gracias', true],
  ['formato sin la palabra huevos', [], 'Buenas, una bandeja de 30 mixtos por favor', true],
  ['selección posterior a una pregunta de precio', ['¿Cuánto salen los XL?'], 'Porfa 1 bandeja de 30 huevos XL para hoy', true],
  ['consulta de precio posterior a la selección', [realRequest], '¿Cuánto cuesta con despacho?', false],
  ['cotización redactada como pedido', [], 'Hola, precio para 1 bandeja XL, gracias', false],
  ['pedido condicional', [], 'Quiero 1 bandeja XL si llega antes de las 12', false],
  ['solicitud de no despachar', [realRequest], 'Todavía no despachen', false],
  ['edición de un pedido existente', [], 'Por favor 1 bandeja de 30 huevos XL', false, { ...completedDraft, editing_order_id: 12 }],
  ['entrega de hoy requiere revisión', [], 'Quiero 1 bandeja XL', false, { ...completedDraft, pending_same_day_review: true }],
]) {
  test(name, () => assert.equal(canOfferAutoConfirmation(draft, last, prior.map(inbound), now), expected));
}

test('el recordatorio comercial respeta el resumen y el temporizador', async () => {
  const { load } = require('./helpers.cjs');
  const summary = 'Revisa el resumen antes de crear tu pedido: ¿Todo correcto?';
  const histories = {
    1: [{ direction: 'outbound', content: '¿Qué color prefieres?' }],
    2: [{ direction: 'outbound', content: summary, prompt_version: 'order-review-auto-confirm-5min' }],
    3: [{ direction: 'outbound', content: summary }],
  };
  const claimed = [];
  const messages = [];
  const candidates = [1, 2, 3].map(id => ({
    id, organization_id: 7, phone_number: String(id), contact_name: 'Cliente de prueba',
    order_draft: JSON.stringify({ items: [{ quantity: 1 }], address: 'Calle de prueba', city: 'La Serena' }),
  }));
  const worker = load('src/services/follow-up.js', {
    './ai-provider': {},
    '../db/database': {
      getHotClosingCandidates: async () => candidates,
      getLastMessages: async id => histories[id],
      getContact: async () => null,
      getWhatsappConfig: async () => ({ provider: 'evolution' }),
      claimHotClosingFollowUp: async (_org, id) => { claimed.push(id); return {}; },
      saveMessage: async () => {},
      updateConversationLastMessage: async () => {},
    },
    './commercial': { permitted: async () => true },
    './whatsapp-provider': {
      sendTextMessage: async (_phone, message) => { messages.push(message); return {}; },
      messageId: () => 'test',
    },
    './delivery-notifications': {},
    './personal-offers': {},
    './sales-closing': require('../src/services/sales-closing'),
    './payment-promises': { isAwaitingCustomerTransfer: () => false },
  });
  const result = await worker.runHotClosingFollowUp(null, now);
  assert.equal(result.sent, 1);
  assert.equal(result.skipped, 2);
  assert.deepEqual(claimed, [3]);
  assert.match(messages[0], /pedido tal como aparece en el resumen/i);
});
