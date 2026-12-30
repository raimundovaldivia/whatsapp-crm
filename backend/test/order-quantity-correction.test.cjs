const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

function fixture(options = {}) {
  let savedDraft = null;
  let savedState = null;
  let agentMode = null;
  let escalationChecks = 0;
  let extractionCalls = 0;
  const history = options.history || [{
    direction: 'outbound',
    content: '📦 1x Huevos XL cafés · Bandeja de 30 — $12.990\n💰 Total: $12.990\n¿Todo correcto?',
  }];
  const draft = options.draft || {
    customer_name: 'Denisse', address: 'Avenida La Paz 4325, Las Cias', city: 'La Serena',
    items: [{ product_name: 'Huevos XL cafés · Bandeja de 30', quantity: 1 }],
  };
  const db = {
    getConversationById: async () => ({ id: 91, organization_id: 1, phone_number: '56911111111', contact_name: 'Denisse', pipeline_state: options.state || 'collecting_order', agent_mode: 'ai' }),
    getLastMessages: async () => history,
    getSetting: async (_org, key) => options.settings?.[key] ?? (key === 'catalog_source' ? 'local' : null),
    getContact: async () => options.noAddress ? null : ({ name: 'Denisse', address: 'Avenida La Paz 4325, Las Cias', city: 'La Serena', contact_type: 'lead', client_type: options.clientType || 'personal' }),
    getPrimaryDataSource: async () => null,
    getProducts: async () => options.products || [
      { id: 7, title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: 20, active: true },
      { id: 8, title: 'Queso de cabra 900 g', price: 12000, stock: 20, active: true },
    ],
    getCachedProducts: async () => [],
    getOrderDraft: async () => draft,
    getActiveOrderForBot: async () => null,
    updatePipelineState: async (_id, state, nextDraft) => { savedState = state; if (nextDraft) savedDraft = nextDraft; },
    setAgentMode: async (_id, mode) => { agentMode = mode; },
    setLastEscalation: async () => {},
    getPool: () => ({ query: async () => ({ rows: [], rowCount: 0 }) }),
  };
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': db,
    './commercial': { consumeBotTurn: async () => {}, permitted: async (_org, module) => module === 'delivery' && Boolean(options.delivery) },
    './inbound-message-policy': { isLikelyAutomaticReply: () => false, isGiftedStockReply: () => false, isBareLinkMessage: () => false },
    './shopify-api': { formatProductsForAI: () => '' },
    './agents/orchestrator': {
      checkEscalation: async () => { escalationChecks++; return options.escalation || { escalate: true, urgency: 'medium', reason: 'mensaje breve' }; },
      classifyIntent: async () => ({ intent: options.intent || 'unknown', confidence: 0.9 }),
    },
    './agents/orders': {
      isCancelDuringCollection: () => false,
      extractOrderData: async (...args) => {
        extractionCalls++;
        return options.extractOrderData ? options.extractOrderData(...args) : args[1];
      },
      generateOrderResponse: async (_history, _message, nextDraft) => `📦 ${nextDraft.items[0].quantity}x Huevos XL cafés · Bandeja de 30\n💰 Total: $25.980\n¿Todo correcto?`,
      claimsRegistered: () => false,
      isOrderConfirmed: () => false,
      hasRequiredData: () => !options.noAddress,
      missingFields: () => [],
    },
    './order-pricing': require('../src/services/order-pricing'),
    './order-quote': require('../src/services/order-quote'),
    './promotion-context': require('../src/services/promotion-context'),
    './campaign-offers-store': { activeForConversation: async () => options.campaignOffers || [] },
    './xl-welcome-pricing': {
      context: async () => ({ enabled: false, eligible: false }),
      forStore: context => context,
      prompt: () => '',
      deliveryPriceLine: () => '',
      deliveryPriceReply: () => null,
      applyQuote: quote => quote,
    },
    './scheduled-orders': { isFutureOrderIntent: () => false, isSoftFutureIntent: () => false, extractScheduledOrderData: async () => ({}), formatDateEs: value => value },
  });
  return {
    pipeline,
    state: () => savedState,
    draft: () => savedDraft,
    mode: () => agentMode,
    escalationChecks: () => escalationChecks,
    extractionCalls: () => extractionCalls,
  };
}

test('dos bandejas corrige el resumen, recalcula y no escala a una persona', async () => {
  const f = fixture();
  const result = await f.pipeline.processMessage(1, 91, '2 bandejas!');

  assert.equal(f.escalationChecks(), 0);
  assert.equal(result.switchToHuman, undefined);
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /2x Huevos XL cafés/i);
  assert.equal(f.draft().items[0].quantity, 2);
  assert.equal(f.draft().subtotal, 25980);
  assert.equal(f.draft().total, 25980);
});

test('una cantidad escrita como 3o se aclara antes de llamar a IA o alterar el pedido', async () => {
  const f = fixture();
  const result = await f.pipeline.processMessage(1, 91, 'necesito 3o L café');

  assert.equal(f.escalationChecks(), 0);
  assert.equal(f.extractionCalls(), 0);
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /30 unidades/i);
  assert.match(result.response, /3 bandejas\/cajas/i);
  assert.equal(f.draft().items.length, 1);
});

test('un sí aislado no agrega un producto que apareció solo en un mensaje saliente', async () => {
  const original = {
    customer_name: 'Denisse', address: 'Avenida La Paz 4325, Las Cias', city: 'La Serena',
    items: [{ product_name: 'Huevos XL cafés · Bandeja de 30', quantity: 1 }],
  };
  const f = fixture({
    draft: original,
    escalation: { escalate: false, urgency: 'low', reason: null },
    history: [
      { direction: 'outbound', content: '📦 1x Huevos XL cafés · Bandeja de 30. ¿Todo correcto?' },
      { direction: 'outbound', content: 'Queso de cabra 900 g — $12.000' },
    ],
    extractOrderData: async () => ({
      ...original,
      items: [...original.items, { product_name: 'Queso de cabra 900 g', quantity: 1 }],
    }),
  });
  const result = await f.pipeline.processMessage(1, 91, 'Sí');

  assert.equal(f.extractionCalls(), 1);
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /evitar agregar algo que no pediste/i);
  assert.doesNotMatch(result.response, /queso de cabra/i);
  assert.deepEqual(f.draft().items, original.items);
});

test('una consulta por pallet se deriva sin mostrar precios empresa ni llamar clasificadores', async () => {
  const f = fixture({ state: 'interested' });
  const result = await f.pipeline.processMessage(1, 91, 'Quisiera ver precios por pallet');

  assert.equal(f.escalationChecks(), 0);
  assert.equal(f.mode(), 'coordinating');
  assert.equal(f.state(), 'interested');
  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /paso tu cotización mayorista al equipo/i);
  assert.doesNotMatch(result.response, /\$\s*\d/);
  assert.match(result.adminNotice, /Consulta mayorista/i);
});

test('el bot cotiza el despacho de la campaña junto con las bandejas', async () => {
  const campaignOffers = [{
    id: 45, product_id: '7', product_title: 'Huevos XL cafés · Bandeja de 30', offer_price: 8400,
    status: 'sent', expires_at: '2099-01-01', message_id: 101,
    scope: { min_units: 1, shipping: { city: 'La Serena', fee: 1500, free_from_units: 2 } },
  }];
  const single = fixture({ campaignOffers, escalation: { escalate: false } });
  await single.pipeline.processMessage(1, 91, 'Déjame una bandeja XL café');
  assert.equal(single.draft().delivery_fee, 1500);
  assert.equal(single.draft().total, 9900);

  const pair = fixture({ campaignOffers });
  await pair.pipeline.processMessage(1, 91, '2 bandejas!');
  assert.equal(pair.draft().delivery_fee, 0);
  assert.equal(pair.draft().total, 16800);
});

test('el pedido y la consulta de La Herradura reciben una sola cotización con cobertura', async () => {
  const product = { id: 12, title: 'Huevos L blancos · Bandeja de 30', price: 9490, stock: 20, active: true };
  const order = '3 bandejas de 30 huevos blancos grandes';
  const question = '¿Tienen envío a La Herradura?';
  const f = fixture({
    products: [product],
    delivery: true,
    noAddress: true,
    intent: 'wants_to_order',
    escalation: { escalate: false },
    settings: { delivery_info: JSON.stringify({ zone: 'La Serena y Coquimbo' }) },
    history: [{ direction: 'inbound', content: order }, { direction: 'inbound', content: question }],
    draft: { items: [{ product_name: product.title, quantity: 3 }] },
    campaignOffers: [{
      id: 46, product_id: String(product.id), product_title: product.title, offer_price: 7592,
      status: 'sent', expires_at: '2099-01-01', message_id: 101, scope: { min_units: 1 },
    }],
  });
  const response = await f.pipeline.processMessage(1, 91, order + '\n' + question);
  assert.equal(f.draft().items[0].quantity, 3);
  assert.match(response.response, /22\.776/u);
  assert.match(response.response, /cobertura en Coquimbo/u);
  assert.equal(response.orderCreated, undefined);
  assert.equal(response.promptVersion, undefined);
});
