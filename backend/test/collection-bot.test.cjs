const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

function fixture() {
  const prompts = [];
  const promises = [];
  const bot = load('src/services/collection-bot.js', {
    './ai-provider': {
      provider: 'mock',
      modelFor: () => 'mock-model',
      responseText: value => value,
      client: { messages: { create: async input => {
        prompts.push(input);
        return 'Podemos revisar tu pago por este WhatsApp.';
      } } },
    },
    './payment-options': { buildPaymentOptionsMessage: async () => 'Datos revisados de la tienda' },
    './payment-promises': {
      detectPaymentPromise: text => /viernes/.test(text) ? { label: 'viernes' } : null,
      recordPaymentPromise: async (...args) => { promises.push(args); },
    },
  });
  return { bot, prompts, promises };
}

test('el bot de cobranza toma los saldos del sistema y conserva la revisión del comprobante', async () => {
  const { bot, prompts, promises } = fixture();
  const orders = [{ order_label: '#DR-123', total_price: 10000 }];
  const result = await bot.reply(7, '¿Cuál es el monto y a qué cuenta transfiero?', { status: 'in_collection', orders });
  assert.equal(result.agentType, 'cobranza');
  assert.match(result.response, /#DR-123 · \$10\.000/);
  assert.match(result.response, /Datos revisados de la tienda/);
  assert.doesNotMatch(JSON.stringify(prompts[0]), /#DR-123|Datos revisados de la tienda/);
  await bot.reply(7, 'Puedo pagar el viernes, ¿puedo pedir?', { status: 'proof_under_review', orders });
  assert.match(prompts[1].system, /No vuelvas a pedir el comprobante/);
  assert.match(prompts[1].system, /puede hacer un pedido aunque tenga un pago pendiente o un comprobante en revisión/);
  assert.equal(promises.length, 0);
});

test('un compromiso ambiguo de pago no modifica todos los pedidos del cliente', async () => {
  const { bot, prompts, promises } = fixture();
  const orders = [{ id: 1, total_price: 10000 }, { id: 2, total_price: 15000 }];
  await bot.reply(7, 'Puedo pagar el viernes', { status: 'in_collection', orders });
  assert.match(prompts[0].system, /a qué pedido corresponde su compromiso/);
  assert.equal(promises.length, 0);
});
