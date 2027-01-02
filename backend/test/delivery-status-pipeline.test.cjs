const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

class FakeAnthropic {
  constructor() { this.messages = { create: async () => ({ content: [{ text: '{}' }] }) }; }
}

const ordersAgent = load('src/services/agents/orders.js', { '@anthropic-ai/sdk': FakeAnthropic });

function buildPipeline(deliveryDate, status = 'draft', options = {}) {
  const stateUpdates = options.stateUpdates || [];
  const poolQuery = async (sql, params) => {
    options.poolQueries?.push({ sql: String(sql), params });
    options.rawQueries?.push({ sql: String(sql), params });
    if (/UPDATE orders\s+SET delivery_date/iu.test(String(sql))) return { rows: [], rowCount: 1 };
    if (/UPDATE orders\s+SET delivery_note/iu.test(String(sql))) return { rows: [], rowCount: options.deliveryNoteRows ?? 1 };
    return {
      rows: String(sql).includes('SELECT slug') && options.storeSlug
        ? [{ slug: options.storeSlug }]
        : String(sql).includes("COALESCE(r.started_at") && options.todayRoute
          ? [options.todayRoute]
          : String(sql).includes("r.status IN ('sent','in_progress')") && options.activeRoute
            ? [options.activeRoute]
            : [],
      rowCount: 0,
    };
  };
  const db = {
    getConversationById: async () => ({
      id: 71,
      organization_id: 1,
      phone_number: '56911111111',
      contact_name: 'Katherine',
      pipeline_state: options.pipelineState || 'exploring',
      agent_mode: 'ai',
      ...(options.conversation || {}),
    }),
    getLastMessages: async () => options.history || [],
    getSetting: async (_orgId, key) => {
      if (key === 'delivery_info' && options.deliveryEnabled) {
        return JSON.stringify({
          schedule: options.schedule || 'Lunes a Sábado de 15:00 a 21:00',
          zone: options.deliveryZone || '',
          cutoffTime: options.cutoffTime,
        });
      }
      if (key === 'catalog_source' && options.localCatalog) return 'local';
      if (key === 'store_context') return options.storeContext || null;
      if (key === 'store_free_shipping') return options.freeShipping || null;
      if (key === 'payment_info') return options.paymentInfo || null;
      if (key === 'charge_settings' && options.bankDetails) {
        return JSON.stringify({ bankDetails: options.bankDetails });
      }
      return null;
    },
    getContact: async () => ({ name: 'Katherine Andrea Bravo Becerra', contact_type: 'customer', client_type: 'personal' }),
    getPrimaryDataSource: async () => null,
    ...(options.attribution ? { getLatestWhatsappAttribution: async () => options.attribution } : {}),
    getCachedProducts: async () => (options.products || []).map(product => ({ raw_json: JSON.stringify(product) })),
    getProducts: async () => options.products || [],
    getOrderDraft: async () => options.orderDraft || {},
    getActiveOrderForBot: async () => options.activeOrder === false ? null : ({
      id: 88,
      status,
      delivery_date: deliveryDate,
      customer_name: 'Katherine Andrea Bravo Becerra',
      total_price: 45000,
      items: [{ quantity: 1, name: 'Caja 100 Huevos Jumbo' }],
      shipping_address: { address: 'Gobernador Demetrio Reygada 4005', city: 'Coquimbo' },
      ...(options.activeOrder || {}),
    }),
    getRecentDeliveredOrder: async () => options.recentDeliveredOrder || null,
    updateOrder: async (id, values, orgId) => { options.updatedOrder?.({ id, values, orgId }); return { id, ...values }; },
    updatePipelineState: async (_id, state, draft) => stateUpdates.push({ state, draft }),
    beginSalesClosing: options.beginSalesClosing
      ? async () => options.beginSalesClosing
      : undefined,
    clearSameDayHold: options.clearSameDayHold
      ? async (...args) => options.clearSameDayHold(...args)
      : undefined,
    getPool: () => ({
      query: poolQuery,
      connect: async () => ({ query: poolQuery, release() {} }),
    }),
  };

  return load('src/services/pipeline.js', {
    '../db/database': db,
    './commercial': { consumeBotTurn: async () => {}, permitted: async () => !!options.deliveryEnabled },
    ...(options.customerFeedback ? { './customer-feedback': options.customerFeedback } : {}),
    './inbound-message-policy': {
      isLikelyAutomaticReply: () => false,
      isGiftedStockReply: () => false,
      isBareLinkMessage: () => false,
    },
    './shopify-api': { formatProductsForAI: () => '' },
    './order-pricing': require('../src/services/order-pricing'),
    './egg-box-price-menu': require('../src/services/egg-box-price-menu'),
    './order-quote': require('../src/services/order-quote'),
    './promotion-context': options.campaignOffers ? require('../src/services/promotion-context') : {
      fromHistory: () => null,
      restore: () => null,
      promptSection: () => '',
      alignPromotedAvailability: text => text,
      selectedOffer: () => null,
      isBareAffirmative: require('../src/services/promotion-context').isBareAffirmative,
      selectedFreeGift: () => null,
      appliesToDelivery: () => false,
      isFuturePromotionQuestion: require('../src/services/promotion-context').isFuturePromotionQuestion,
    },
    './campaign-offers-store': { activeForConversation: async () => options.campaignOffers || [], redeem: async () => null },
    './campaign-offers': require('../src/services/campaign-offers'),
    './payment-collection': { getPendingCharges: async () => options.pendingCharges || [] },
    './payment-promises': {
      isUndatedTransferPromise: require('../src/services/payment-promises').isUndatedTransferPromise,
      isTemporaryPaymentAccessIssue: message => /bloque[oó].{0,40}(clave|banco)/i.test(message),
      detectPaymentPromise: () => options.paymentPromise || null,
      recordPaymentPromise: async (...args) => { options.promiseRecords?.push(args); },
    },
    './delivery-attempts': {
      recordRouteOutcome: async (...args) => { options.routeOutcomes?.push(args); },
    },
    './scheduled-orders': {
      isFutureOrderIntent: () => false,
      isSoftFutureIntent: () => false,
      extractScheduledOrderData: async () => ({}),
      formatDateEs: value => `fecha ${String(value).slice(0, 10)}`,
    },
    './agents/orchestrator': {
      isSimpleMessage: message => /^hola$/i.test(message),
      checkEscalation: async () => options.escalation || ({ escalate: false, urgency: 'low', reason: '' }),
      classifyIntent: async () => ({ intent: options.intent || 'post_sale', confidence: 1, reason: 'consulta de reparto' }),
    },
    ...(options.salesAgent ? { './agents/sales': options.salesAgent } : {}),
    ...(options.boxAd ? { './diez-rios-box-ad': options.boxAd } : {}),
    './agents/orders': options.ordersAgent || ordersAgent,
  });
}

test('una transferencia pendiente de un pedido entregado conserva el estado del chat', async () => {
  const promiseRecords = [];
  const pipeline = buildPipeline(null, 'entregado', {
    activeOrder: false,
    pipelineState: 'interested',
    intent: 'wants_to_order',
    promiseRecords,
    pendingCharges: [{
      id: 811, source: 'bot', customer_phone: '56911111111',
      order_label: '#DR-811', total_price: 9900, proofs_pending: 0,
    }],
  });
  const result = await pipeline.processMessage(1, 71, 'Sí... recién llegué a la casa, en un momento le transfiero');
  assert.equal(result.newState, 'interested');
  assert.equal(result.agentType, 'orchestrator');
  assert.match(result.response, /transferencia del pedido #DR-811.*comprobante/u);
  assert.deepEqual(promiseRecords, []);
});

test('guarda la instrucción de conserjería en el pedido activo, incluso si menciona los huevos', async () => {
  const poolQueries = [];
  const pipeline = buildPipeline(null, 'payment_received', { intent: 'modify_order', poolQueries });

  for (const product of ['huesos', 'huevos']) {
    poolQueries.length = 0;
    const message = `Si no estamos que dejen los ${product} en conserjería`;
    const result = await pipeline.processMessage(1, 71, message);
    const note = poolQueries.filter(({ sql }) => /UPDATE orders\s+SET delivery_note/iu.test(sql)).at(-1);
    assert.equal(note.params[0], message);
    assert.equal(note.params[2], 88);
    assert.equal(note.params[3], 1);
    assert.match(result.response, /anotado.*conserjería/iu);
    assert.match(result.adminNotice, /#DR-88/iu);
  }
});

test('deriva al equipo si la instrucción de entrega no se pudo guardar', async () => {
  const pipeline = buildPipeline(null, 'en_camino', { intent: 'modify_order', deliveryNoteRows: 0 });
  const result = await pipeline.processMessage(1, 71, 'Dejen el pedido en conserjería');
  assert.equal(result.switchToHuman, true);
  assert.match(result.escalationReason, /#DR-88.*conserjería/iu);
});

test('responde el costo de despacho con el umbral exacto y ambas comunas', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    deliveryEnabled: true,
    deliveryZone: 'La Serena y Coquimbo',
    freeShipping: '10000',
    storeSlug: 'diez-rios-mrs96z69',
  });

  const result = await pipeline.processMessage(1, 71, '¿El despacho es gratis?');

  assert.match(result.response, /El despacho es gratis automáticamente con al menos una bandeja de huevos/);
  assert.match(result.response, /sin bandejas, despacho gratis desde \$10\.000; bajo ese monto cuesta \$1\.500/);
  assert.equal(result.agentType, 'sales');
  assert.equal(result.newState, 'exploring');
});

test('un pedido agendado para hoy pero fuera de ruta pide confirmación humana con el estado real', async () => {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });
  const pipeline = buildPipeline(today, 'draft');

  const result = await pipeline.processMessage(1, 71, '¿Mi pedido de los huevitos hoy se hará el reparto?');

  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /agendado para hoy/i);
  assert.match(result.response, /todavía figura en preparación/i);
  assert.match(result.response, /aún no aparece en ruta/i);
  assert.match(result.escalationReason, /agendado para hoy/i);
});

test('la fecha real de un pedido futuro se responde aunque logística no esté habilitada', async () => {
  const future = new Date(Date.now() + 4 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });
  const pipeline = buildPipeline(future, 'draft');

  const result = await pipeline.processMessage(1, 71, '¿Cuándo llega mi pedido?');

  assert.equal(result.switchToHuman, false);
  assert.match(result.response, new RegExp(`agendado para el fecha ${future}`, 'i'));
});

test('"cuándo me traen el pedido" consulta el pedido real y no retoma un borrador anterior', async () => {
  const pipeline = buildPipeline(null, 'draft');

  const result = await pipeline.processMessage(1, 71, '¿Cuándo me traen el pedido?');

  assert.equal(result.agentType, 'orchestrator');
  assert.match(result.response, /pedido está en preparación/i);
  assert.doesNotMatch(result.response, /pedido confirmado/i);
});

test('la pregunta exacta de Gloria entra al embudo de estado y no repite la confirmación', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    deliveryEnabled: true,
    schedule: 'Lunes a Sábado de 00:00 a 23:59',
    pipelineState: 'confirmed',
  });

  const result = await pipeline.processMessage(1, 71, 'a qué hora traen mi pedido?');

  assert.equal(result.agentType, 'orchestrator');
  assert.match(result.response, /pedido está en preparación/i);
  assert.match(result.response, /00:00 a 23:59/i);
  assert.doesNotMatch(result.response, /pedido confirmado/i);
  assert.doesNotMatch(result.response, /todo correcto/i);
});

test('por despachar sin ruta informa que todavía no existe hora confirmada', async () => {
  const pipeline = buildPipeline(null, 'por_despachar', {
    deliveryEnabled: true,
    schedule: 'Lunes a Sábado de 00:00 a 23:59',
  });

  const result = await pipeline.processMessage(1, 71, '¿A qué hora llega mi pedido?');

  assert.match(result.response, /listo para despachar/i);
  assert.match(result.response, /todavía no aparece en una ruta/i);
  assert.match(result.response, /no hay una hora de entrega confirmada/i);
  assert.doesNotMatch(result.response, /considerado para el reparto de hoy/i);
});

test('asignado a ruta distingue preparación de salida efectiva', async () => {
  const pipeline = buildPipeline(null, 'asignado_ruta', {
    deliveryEnabled: true,
    schedule: 'Lunes a Sábado de 00:00 a 23:59',
  });

  const result = await pipeline.processMessage(1, 71, '¿Cómo va mi pedido?');

  assert.match(result.response, /asignado a una ruta/i);
  assert.match(result.response, /todavía no figura iniciada/i);
  assert.match(result.response, /no hay una hora exacta confirmada/i);
});

test('no entregado deriva la reprogramación con el estado real', async () => {
  const pipeline = buildPipeline(null, 'no_entregado');

  const result = await pipeline.processMessage(1, 71, '¿Cuándo me traen el pedido?');

  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /último intento de entrega.+no se pudo completar/i);
  assert.match(result.response, /próximo intento/i);
  assert.match(result.escalationReason, /no entregado/i);
});

test('un comprobante de pedido manual cierra también un borrador antiguo ya existente', async () => {
  const stateUpdates = [];
  const pipeline = buildPipeline(null, 'draft', {
    pipelineState: 'collecting_order',
    stateUpdates,
    history: [{ direction: 'outbound', content: '🛒 Pedido #88 generado\n\n• Queso de cabra x1' }],
  });

  const result = await pipeline.processMessage(1, 71, '¿Cuándo me traen el pedido?');

  assert.equal(result.agentType, 'orchestrator');
  assert.match(result.response, /pedido está en preparación/i);
  assert.ok(stateUpdates.some(update => update.state === 'done' && Object.keys(update.draft || {}).length === 0));
});

test('una consulta sobre el reparto usa la ruta real y no cae en una escalación genérica', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    deliveryEnabled: true,
    todayRoute: { id: 19, name: 'Ruta viernes', status: 'completed' },
    escalation: { escalate: true, urgency: 'high', reason: 'posible reclamo' },
  });

  const result = await pipeline.processMessage(1, 71, 'No\n¿Hicieron reparto hoy?');

  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /sí, hoy hubo reparto/i);
  assert.match(result.response, /tu pedido todavía no aparece incluido/i);
  assert.match(result.escalationReason, /Ruta viernes/i);
  assert.doesNotMatch(result.response, /lo siento por la molestia/i);
});

test('una solicitud de entrega para hoy toma el pedido sin prometer un cupo de ruta', async () => {
  const pipeline = buildPipeline(null, 'draft', { activeOrder: false });

  const result = await pipeline.processMessage(
    1, 71, '¿Alguna posibilidad de traerme huevos hoy? Olvidé pedirlos ayer', null,
    { now: new Date('2026-10-14T15:49:00.000Z') }
  );

  assert.equal(result.newState, 'collecting_order');
  assert.equal(result.agentType, 'orders');
  assert.match(result.response, /primero te tomo el pedido/i);
  assert.match(result.response, /stock y cupo en la ruta de hoy/i);
  assert.match(result.response, /qué tamaño y cuántos huevos necesitas/i);
  assert.doesNotMatch(result.response, /consulta(rlo)? directamente con el equipo/i);
});

test('a las 12:50 un pedido nuevo ofrece el próximo despacho y no hoy', async () => {
  const pipeline = buildPipeline(null, 'draft', { activeOrder: false });
  const result = await pipeline.processMessage(
    1, 71, '¿Me lo pueden entregar hoy?', null,
    { now: new Date('2026-10-14T15:50:00.000Z') }
  );
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /próximo día de despacho/i);
  assert.doesNotMatch(result.response, /mantendr[ée] la opción de despacho para hoy/i);
});

test('a las 12:55 conserva hoy si el pedido comenzó a las 12:49', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    pipelineState: 'collecting_order',
    orderDraft: { items: [{ product_name: 'Huevos XL', quantity: 2 }], customer_name: 'Katherine' },
    conversation: {
      sales_started_at: '2026-10-14T15:49:00.000Z',
      same_day_hold_until: '2026-10-14T16:00:00.000Z',
    },
  });
  const result = await pipeline.processMessage(
    1, 71, '¿Entregan hoy?', null,
    { now: new Date('2026-10-14T15:55:00.000Z') }
  );
  assert.match(result.response, /mantengo la opción de despacho para hoy/i);
  assert.doesNotMatch(result.response, /hora.+cerró/i);
});

test('a las 13:00 un pedido protegido pide confirmación humana sin rechazar el despacho', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    pipelineState: 'collecting_order',
    orderDraft: { items: [{ product_name: 'Huevos XL', quantity: 2 }], customer_name: 'Katherine' },
    conversation: {
      sales_started_at: '2026-10-14T15:49:00.000Z',
      same_day_hold_until: '2026-10-14T16:00:00.000Z',
    },
  });
  const result = await pipeline.processMessage(
    1, 71, '¿Entregan hoy?', null,
    { now: new Date('2026-10-14T16:00:00.000Z') }
  );
  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /estoy confirmando con el equipo/i);
  assert.doesNotMatch(result.response, /no se podr[aá]|no alcanzará/i);
});

test('un pedido explícitamente para mañana no se cambia a despacho de hoy aunque haya reserva', async () => {
  let draftSeen = null;
  let holdCleared = false;
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    pipelineState: 'collecting_order',
    orderDraft: { items: [{ product_name: 'Huevos XL', quantity: 2 }] },
    products: [{ id: 'xl', title: 'Huevos XL', priceMin: 12990, inventoryQuantity: 10 }],
    beginSalesClosing: {
      sales_started_at: '2026-10-14T15:40:00.000Z',
      same_day_hold_until: '2026-10-14T16:00:00.000Z',
    },
    clearSameDayHold: async () => { holdCleared = true; },
    ordersAgent: {
      isCancelDuringCollection: () => false,
      extractOrderData: async (_history, draft) => ({ ...draft, delivery_date: '2026-10-15' }),
      generateOrderResponse: async (_history, _message, draft) => {
        draftSeen = { ...draft };
        return 'Perfecto. ¿Me indicas tu dirección?';
      },
      claimsRegistered: () => false,
      isOrderConfirmed: () => false,
      hasRequiredData: () => false,
      missingFields: () => ['dirección'],
    },
  });

  const result = await pipeline.processMessage(
    1, 71, 'Lo quiero para mañana', null,
    { now: new Date('2026-10-14T15:40:00.000Z') }
  );

  assert.equal(result.newState, 'collecting_order');
  assert.equal(draftSeen.delivery_date, '2026-10-15');
  assert.equal(draftSeen.delivery_requested_today, undefined);
  assert.equal(draftSeen.pending_same_day_review, undefined);
  assert.equal(holdCleared, true);
});

test('durante un pedido responde primero si reparten mañana y luego retoma los datos faltantes', async () => {
  const stateUpdates = [];
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    pipelineState: 'collecting_order',
    deliveryEnabled: true,
    stateUpdates,
    orderDraft: {
      customer_name: 'Carolina',
      items: [{ product_name: 'Huevos M mixtos – Bandeja 30', quantity: 1 }],
    },
  });

  const result = await pipeline.processMessage(1, 71, '¿Reparten mañana?\n¿Y hasta qué hora?', null, { now: '2026-12-09T15:00:00Z' });

  assert.equal(result.agentType, 'orders');
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /reparto habitual/i);
  assert.match(result.response, /15:00 a 21:00/i);
  assert.match(result.response, /direcci[oó]n/i);
  assert.match(result.response, /ciudad/i);
  assert.doesNotMatch(result.response, /solo me falta/i);
  assert.ok(stateUpdates.at(-1).draft.pending_delivery_date);
});

test('un sí posterior confirma la fecha consultada sin confirmar prematuramente todo el pedido', async () => {
  const stateUpdates = [];
  const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    pipelineState: 'collecting_order',
    deliveryEnabled: true,
    stateUpdates,
    orderDraft: {
      customer_name: 'Carolina',
      items: [{ product_name: 'Huevos M mixtos – Bandeja 30', quantity: 1 }],
      pending_delivery_date: tomorrow,
      pending_delivery_label: 'sábado',
    },
  });

  const result = await pipeline.processMessage(1, 71, 'Sí');

  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, new RegExp(`fecha ${tomorrow}`, 'i'));
  assert.match(result.response, /direcci[oó]n/i);
  assert.match(result.response, /ciudad/i);
  assert.doesNotMatch(result.response, /pedido confirmado/i);
  assert.equal(stateUpdates.at(-1).draft.delivery_date, tomorrow);
  assert.equal(stateUpdates.at(-1).draft.pending_delivery_date, undefined);
});

test('una fecha confirmada después de crear el pedido se persiste sin escalar', async () => {
  const poolQueries = [];
  const routeOutcomes = [];
  const pipeline = buildPipeline(null, 'draft', {
    deliveryEnabled: true,
    schedule: 'Lunes a Sábado de 15:00 a 21:00',
    history: [{ direction: 'outbound', content: 'Pedido #88 confirmado. Total $45.000.' }],
    escalation: { escalate: true, urgency: 'medium', reason: 'mensaje ambiguo' },
    poolQueries,
    routeOutcomes,
  });

  const result = await pipeline.processMessage(1, 71, '¿Ya para el lunes?');

  const update = poolQueries.find(entry => /UPDATE orders/.test(entry.sql) && /delivery_date/.test(entry.sql));
  assert.ok(update);
  assert.match(update.params[0], /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(update.params[3], 1);
  assert.equal(routeOutcomes.length, 1);
  assert.equal(result.switchToHuman, undefined);
  assert.match(result.response, /qued[oó] registrado/i);
});

test('una clave bancaria bloqueada pide fecha de pago sin escalar', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    pendingCharges: [{ source: 'bot', id: '88', order_label: '#88', customer_phone: '56911111111', total_price: 45000 }],
    escalation: { escalate: true, urgency: 'medium', reason: 'problema de pago' },
  });

  const result = await pipeline.processMessage(1, 71, 'Se me bloqueó la clave del banco');

  assert.equal(result.switchToHuman, undefined);
  assert.match(result.response, /qué día podrás hacer la transferencia/i);
});

test('una promesa de pago se guarda y suspende nuevos cobros hasta la fecha', async () => {
  const promiseRecords = [];
  const pipeline = buildPipeline(null, 'draft', {
    pendingCharges: [{ source: 'bot', id: '88', order_label: '#88', customer_phone: '56911111111', total_price: 45000 }],
    paymentPromise: { date: '2026-10-19', label: 'lunes, 19 de octubre' },
    promiseRecords,
    escalation: { escalate: true, urgency: 'medium', reason: 'mensaje ambiguo' },
  });

  const result = await pipeline.processMessage(1, 71, 'El lunes deposito');

  assert.equal(promiseRecords.length, 1);
  assert.equal(promiseRecords[0][0], 1);
  assert.equal(result.switchToHuman, undefined);
  assert.match(result.response, /no te enviaremos otro cobro antes/i);
});

test('una abreviación pregunta por el pedido activo sin caer en escalación genérica', async () => {
  const future = new Date(Date.now() + 86400000).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });
  const pipeline = buildPipeline(future, 'draft', {
    escalation: { escalate: true, urgency: 'medium', reason: 'mensaje ambiguo' },
  });

  const result = await pipeline.processMessage(1, 71, 'Q ise');

  assert.equal(result.switchToHuman, undefined);
  assert.equal(result.agentType, 'orchestrator');
  assert.match(result.response, /pedido #DR-88/i);
  assert.match(result.response, /Caja 100 Huevos Jumbo/i);
  assert.match(result.response, new RegExp(`registrado para el fecha ${future}`, 'i'));
  assert.doesNotMatch(result.response, /equipo/i);
});

test('si el cliente aclara que el pedido futuro era para hoy se pide revisar el cambio con contexto', async () => {
  const future = new Date(Date.now() + 86400000).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });
  const pipeline = buildPipeline(future, 'draft', {
    escalation: { escalate: true, urgency: 'medium', reason: 'mensaje ambiguo' },
  });

  const result = await pipeline.processMessage(1, 71, 'Era para hoy\nSupue');

  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /necesitabas el pedido para hoy/i);
  assert.match(result.response, new RegExp(`registrado para el fecha ${future}`, 'i'));
  assert.match(result.response, /confirmar el cupo/i);
  assert.match(result.escalationReason, /pedido #DR-88/i);
  assert.match(result.escalationReason, /cambio de fecha/i);
  assert.doesNotMatch(result.response, /Esto lo tiene que ver alguien/i);
});

test('un cliente con pedido confirmado recibe los datos de transferencia aunque escriba la consulta en dos mensajes', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    pipelineState: 'confirmed',
    paymentInfo: 'Agrícola Valdivia Spa\nBanco Santander\nCuenta Corriente 123456',
    escalation: { escalate: true, urgency: 'medium', reason: 'mensaje ambiguo' },
  });

  const result = await pipeline.processMessage(1, 71, 'Te deposito\nMandan link o. Como es');

  assert.equal(result.agentType, 'orchestrator');
  assert.match(result.response, /puedes pagar por transferencia/i);
  assert.match(result.response, /no necesitas un link/i);
  assert.match(result.response, /Banco Santander/);
  assert.match(result.response, /env[ií]ame el comprobante/i);
  assert.equal(result.switchToHuman, undefined);
});

test('si el pedido tiene link de pago responde con ese link y no con datos genéricos', async () => {
  const pipeline = buildPipeline(null, 'sent', {
    pipelineState: 'awaiting_payment',
    paymentInfo: 'Banco Santander\nCuenta 123',
    activeOrder: { invoice_url: 'https://pago.example/pedido-88' },
  });

  const result = await pipeline.processMessage(1, 71, '¿Me mandan un link de pago?');

  assert.match(result.response, /https:\/\/pago\.example\/pedido-88/);
  assert.doesNotMatch(result.response, /Banco Santander/);
});

test('los datos de cobranza respaldan la respuesta si payment_info está vacío', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    pipelineState: 'confirmed',
    bankDetails: 'Agrícola Valdivia Spa\nCuenta Corriente 987654',
  });

  const result = await pipeline.processMessage(1, 71, 'Prefiero pagar por transferencia');

  assert.match(result.response, /Cuenta Corriente 987654/);
  assert.match(result.response, /comprobante/i);
});

test('un pedido por despachar todavía acepta cambios de productos', async () => {
  const stateUpdates = [];
  const pipeline = buildPipeline(null, 'por_despachar', {
    intent: 'modify_order',
    stateUpdates,
    products: [{ id: 'p1', title: 'Queso maduro', priceMin: 12000, inventoryQuantity: 10 }],
    ordersAgent: {
      isCancelDuringCollection: () => false,
      extractOrderData: async (_history, draft) => ({ ...draft, items: [{ product_name: 'Queso maduro', quantity: 1 }] }),
      generateOrderResponse: async () => 'Cambié el producto a queso maduro. ¿Confirmas?',
      claimsRegistered: () => false,
      isOrderConfirmed: () => false,
      hasRequiredData: () => false,
      missingFields: () => [],
    },
  });

  const result = await pipeline.processMessage(1, 71, 'Cambia los huevos por un queso maduro');

  assert.equal(result.switchToHuman, undefined);
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /Cambi[eé] el producto/i);
  assert.equal(stateUpdates.at(-1).draft.editing_order_id, 88);
  assert.equal(stateUpdates.at(-1).draft.items[0].name, 'Queso maduro');
});

test('una orden explícita de no enviar cancela el pedido aunque el supervisor quiera escalar', async () => {
  let updatedOrder = null;
  const stateUpdates = [];
  const pipeline = buildPipeline('2026-10-15', 'draft', {
    stateUpdates,
    escalation: { escalate: true, urgency: 'high', reason: 'posible molestia' },
    intent: 'post_sale',
    updatedOrder: update => { updatedOrder = update; },
  });

  const result = await pipeline.processMessage(1, 71, 'No me envíe la compra, dejó nulo');

  assert.equal(updatedOrder.id, 88);
  assert.equal(updatedOrder.orgId, 1);
  assert.equal(updatedOrder.values.status, 'cancelled');
  assert.equal(Number.isNaN(Date.parse(updatedOrder.values.updated_at)), false);
  assert.equal(stateUpdates.at(-1).state, 'exploring');
  assert.equal(result.newState, 'exploring');
  assert.equal(result.switchToHuman, undefined);
  assert.match(result.response, /cancelé tu pedido/i);
  assert.doesNotMatch(result.response, /equipo|molestia/i);
});

test('una cancelación no modifica automáticamente un pedido que ya salió a reparto', async () => {
  let updatedOrder = null;
  const pipeline = buildPipeline('2026-10-15', 'en_camino', {
    escalation: { escalate: true, urgency: 'high', reason: 'posible molestia' },
    intent: 'post_sale',
    updatedOrder: update => { updatedOrder = update; },
  });

  const result = await pipeline.processMessage(1, 71, 'No me envíe el pedido');

  assert.equal(updatedOrder, null);
  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /ya salió a reparto/i);
  assert.match(result.escalationReason, /pedido #DR-88/i);
});


for (const message of ['Porfi no venga tarde', 'Porfavor no llegan tan tarde', 'No lleguen tarde por favor']) {
  test(`preferencia de Gerlinde con borrador antiguo: ${message}`, async () => {
    const queries = [];
    const pipeline = buildPipeline(null, 'draft', {
      pipelineState: 'collecting_order', poolQueries: queries,
      orderDraft: { items: [{ product_name: 'Huevos XL mixtos', quantity: 1 }] },
      escalation: { escalate: true, urgency: 'low', reason: 'no debe escalar' },
    });
    const result = await pipeline.processMessage(1, 71, message);
    assert.match(result.response, /preferencia para la entrega/i);
    assert.equal(result.orderCreated, undefined);
    assert.ok(queries.some(q => /UPDATE orders/.test(q.sql) && q.params[0] === message && q.params[2] === 88 && q.params[3] === 1));
    assert.ok(!queries.some(q => /INSERT INTO orders/.test(q.sql)));
  });
}

test('primera compra orgánica recibe el precio y el despacho en el mismo turno', async () => {
  const calls = [];
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false, deliveryEnabled: true, freeShipping: '10000',
    deliveryZone: 'La Serena y Coquimbo', storeSlug: 'diez-rios-mrs96z69',
    intent: 'delivery_inquiry',
    salesAgent: { generateSalesResponse: async (...args) => { calls.push(args); return 'La bandeja XL de prueba vale $7.000.'; } },
  });
  const result = await pipeline.processMessage(1, 71, '¿Cuánto vale la bandeja XL y el despacho es gratis?');
  assert.match(result.response, /bandeja XL de prueba/);
  assert.match(result.response, /\$10\.000/);
  assert.equal(calls.length, 1);
  assert.match(calls[0][3], /Primera compra, desde cualquier canal/);
  assert.ok(!result.switchToHuman);
});

test('un saludo con precio no pierde la consulta aunque el clasificador indique saludo', async () => {
  const salesAgent = {
    generateGreeting: () => 'Solo saludo',
    generateSalesResponse: async () => 'La bandeja XL de prueba vale $7.000.',
    isReadyToOrder: () => false,
  };
  const options = { activeOrder: false, intent: 'greeting', salesAgent };
  const hello = await buildPipeline(null, 'draft', options).processMessage(1, 71, 'Hola');
  assert.equal(hello.response, 'Solo saludo');
  const quote = await buildPipeline(null, 'draft', options).processMessage(1, 71, 'Hola, ¿cuánto vale la bandeja XL?');
  assert.match(quote.response, /bandeja XL/);
});

test('una respuesta a la campaña conserva el estado y responde los gramos del XL', async () => {
  const question = '¿Los XL, cuánto gramos son?';
  const stateUpdates = [];
  const pipeline = buildPipeline(null, 'draft', {
    storeSlug: 'diez-rios-mrs96z69',
    pipelineState: 'template_sent',
    activeOrder: false,
    stateUpdates,
    history: [
      { direction: 'outbound', content: 'Bandeja de 30 XL a $8.400 hasta el sábado.' },
    ],
  });
  const result = await pipeline.processMessage(1, 71, question);
  assert.equal(result.response, 'Por huevo con cáscara: XL (Extra grande): 61–68 g.');
  assert.equal(result.newState, 'template_sent');
  assert.deepEqual(stateUpdates, []);
});

test('el resumen de campaña suma los calibres pedidos al precio enviado aunque el cliente venga del anuncio', async () => {
  const products = [
    { id: 51, title: 'Huevos M blancos Bandeja de 30', price: 7900, inventoryQuantity: 30 },
    { id: 52, title: 'Huevos XL blancos Bandeja de 30', price: 10900, inventoryQuantity: 30 },
  ];
  const shipping = { city: 'La Serena y Coquimbo', fee: 1500, free_from_units: 2 };
  const expires_at = new Date(Date.now() + 86_400_000).toISOString();
  const campaignOffers = [
    { id: 1, product_id: '51', offer_price: 5500 },
    { id: 2, product_id: '52', offer_price: 8400 },
  ].map(offer => ({ ...offer, message_id: 10, status: 'sent', expires_at,
    product_title: products.find(p => String(p.id) === offer.product_id).title, scope: { shipping } }));
  const ad = require('../src/services/diez-rios-box-ad');
  const options = {
    activeOrder: false, pipelineState: 'collecting_order', intent: 'wants_to_order',
    storeSlug: 'diez-rios-mrs96z69', attribution: { ad_id: ad.PREVIOUS_AD_ID },
    boxAd: { ...ad, resolve: async () => ({
      fresh: true, messageId: 9, products, specialPrices: { '51': 6900, '52': 9900 },
      offers: [],
    }), directPriceReply: () => 'Precio del anuncio' },
    products, campaignOffers, deliveryEnabled: true, deliveryZone: shipping.city,
    ordersAgent: { ...ordersAgent, extractOrderData: async (_history, draft) => draft },
    orderDraft: {
      customer_name: 'Katherine Bravo', address: 'Avenida del Mar 123', city: 'Coquimbo',
      items: [{ product_name: products[0].title, quantity: 2 }, { product_name: products[1].title, quantity: 1 }],
    },
  };
  const review = await buildPipeline(null, 'draft', options).processMessage(1, 71, 'Dos M y una XL por favor');
  assert.match(review.response, /2x Huevos M blancos Bandeja de 30 \u2014 \$11\.000/);
  assert.match(review.response, /1x Huevos XL blancos Bandeja de 30 \u2014 \$8\.400/);
  assert.match(review.response, /Despacho: Gratis/);
  assert.match(review.response, /Total: \$19\.400/);

  const partial = await buildPipeline(null, 'draft', {
    ...options,
    orderDraft: { items: [{ product_name: products[1].title, quantity: 1 }] },
  }).processMessage(1, 71, 'Una XL por favor');
  assert.match(partial.response, /Subtotal de productos: \$8\.400/);
  assert.match(partial.response, /despacho cuando tenga la comuna/);
});

test('el bot toma un combo de campaña, guarda las variedades y cotiza el adicional', async () => {
  const products = [
    [51, 'Huevos XL blancos · Bandeja de 30', 8000],
    [52, 'Huevos XL cafés · Bandeja de 30', 8300],
    [61, 'Aceitunas verdes 250 g', 4700],
    [62, 'Aceitunas negras 250 g', 4800],
    [71, 'Queso fresco de cabra', 6200],
    [72, 'Queso madurado de cabra', 7200],
  ].map(([id, title, price]) => ({ id, title, price, active: true, stock: 12 }));
  const stateUpdates = [];
  const options = {
    activeOrder: false, deliveryEnabled: true, products, stateUpdates, intent: 'order', pipelineState: 'template_sent',
    campaignOffers: [{
      id: 91, product_id: '51', offer_price: 15301, status: 'sent', expires_at: '2030-01-02',
      scope: { combo_name: 'Combo de campo', combo_groups: [
        { label: 'Huevos XL', quantity: 1, product_ids: ['51', '52'] },
        { label: 'Aceitunas', quantity: 1, product_ids: ['61', '62'] },
        { label: 'Queso', quantity: 1, product_ids: ['71', '72'] },
      ] },
    }],
  };
  const run = message => buildPipeline(null, 'draft', {
    ...options, orderDraft: stateUpdates.at(-1)?.draft, pipelineState: stateUpdates.at(-1)?.state || options.pipelineState,
  }).processMessage(1, 71, message);
  const first = await run('Quiero el combo con huevos cafés y aceitunas verdes');
  assert.match(first.response, /qué opción prefieres para Queso/i);
  assert.deepEqual(stateUpdates.at(-1).draft.campaign_combo.choices, { 0: '52', 1: '61' });
  const second = await run('2');
  assert.match(second.response, /Queso madurado/);
  assert.match(second.response, /\$15\.301/);
  assert.equal(stateUpdates.at(-1).draft.campaign_combo.complete, true);
  const draft = stateUpdates.at(-1).draft;
  await buildPipeline(null, 'draft', {
    ...options, pipelineState: 'collecting_order',
    orderDraft: { ...draft, items: [...draft.items, { product_name: 'Queso madurado de cabra', quantity: 1 }] },
  }).processMessage(1, 71, '¿Cuál es el total?');
  const quote = stateUpdates.at(-1).draft;
  assert.equal(quote.subtotal, 22501);
  assert.equal(quote.items.filter(line => line.campaign_combo_group != null).length, 3);
  assert.equal(quote.items.find(line => line.campaign_combo_group == null).price, 7200);
});

test('el horario configurado manda sobre el contexto antiguo del sábado y aplica el corte inclusivo', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    deliveryEnabled: true,
    deliveryZone: 'La Serena y Coquimbo',
    cutoffTime: '15:00',
    storeContext: 'Repartimos de lunes a viernes. Los sábados no entregamos.',
    intent: 'delivery_inquiry',
    salesAgent: { generateSalesResponse: async () => assert.fail('El horario de hoy se resuelve por configuración') },
  });

  for (const time of ['14:31:00Z', '18:00:59Z']) {
    const result = await pipeline.processMessage(1, 71, '¿Entregan hoy?', null, { now: new Date(`2026-12-12T${time}`) });
    assert.match(result.response, /despacho hoy en La Serena y Coquimbo hasta las 15:00 inclusive/);
    assert.match(result.response, /sujeto a cobertura y cupo/);
  }

  const late = await pipeline.processMessage(1, 71, '¿Entregan hoy?', null, { now: new Date('2026-12-12T18:01:00Z') });
  assert.match(late.response, /Ya cerraron los pedidos/);
  const sunday = await pipeline.processMessage(1, 71, '¿Entregan hoy?', null, { now: new Date('2026-12-13T14:31:00Z') });
  assert.match(sunday.response, /Hoy no hay reparto/);
});

test('corrige un cierre de despacho inventado por la IA antes de responder', async () => {
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    deliveryEnabled: true,
    deliveryZone: 'La Serena y Coquimbo',
    cutoffTime: '15:00',
    intent: 'delivery_inquiry',
    salesAgent: {
      isReadyToOrder: () => false,
      generateSalesResponse: async (_history, _message, _products, prompt) => {
        assert.match(prompt, /^## Regla prioritaria de despacho/);
        return prompt.includes('Todavía se puede iniciar')
          ? 'El despacho ya cerró. Estás fuera del rango de horario.'
          : 'Tenemos despacho hoy.';
      },
    },
  });

  const result = await pipeline.processMessage(1, 71, '¿Alcanzo para el despacho?', null, { now: new Date('2026-12-12T14:38:00Z') });
  assert.match(result.response, /despacho hoy en La Serena y Coquimbo hasta las 15:00 inclusive/);
  const late = await pipeline.processMessage(1, 71, '¿Alcanzo para el despacho?', null, { now: new Date('2026-12-12T18:01:00Z') });
  assert.match(late.response, /Ya cerraron los pedidos/);
});

test('cotiza aceitunas vigentes y descarta queso retirado en una consulta después de la entrega', async () => {
  const stateUpdates = [];
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false,
    pipelineState: 'done',
    history: [{ direction: 'outbound', content: 'Tenemos queso fresco de 700 g a $10.000.' }],
    products: [
      { id: '41', title: 'Aceitunas negras 500 g', priceMin: 4500, inventoryQuantity: 8 },
      { id: '42', title: 'Aceitunas zajadas 500 g', priceMin: 4000, inventoryQuantity: 0 },
      { id: '43', title: 'Queso fresco 700 g', priceMin: 10000, active: false },
    ],
    stateUpdates,
    salesAgent: { generateSalesResponse: async () => assert.fail('La cotización debe salir del catálogo') },
  });
  const result = await pipeline.processMessage(1, 71,
    'Gracias ustedes, el joven me dijo que tienen aceitunas y quesos me da el precio por favor 🙏');
  assert.match(result.response, /no tenemos queso disponible/iu);
  assert.match(result.response, /Aceitunas negras 500 g: \$4\.500/iu);
  assert.doesNotMatch(result.response, /700 g|10\.000|zajadas/iu);
  assert.equal(result.newState, 'done');
  assert.deepEqual(stateUpdates, []);
});

test('las consultas de queso sin stock conservan el pedido activo y el queso activo sigue cotizable', async () => {
  for (const [stock, expected] of [[0, /no tenemos queso de cabra disponible/iu], [8, /\$7\.500/u]]) {
    const stateUpdates = [];
    const pipeline = buildPipeline(null, 'por_despachar', {
      pipelineState: 'confirmed',
      products: [{ id: '43', title: 'Queso de cabra', priceMin: 7500, inventoryQuantity: stock }],
      stateUpdates,
      updatedOrder: () => assert.fail('Una consulta no modifica el pedido'),
    });
    const result = await pipeline.processMessage(1, 71, '¿Cuánto cuesta el queso de cabra?');
    assert.match(result.response, expected);
    assert.match(result.response, /#DR-88/);
    assert.equal(result.newState, 'confirmed');
    assert.deepEqual(stateUpdates, []);
  }
});

test('registra la encuesta y responde una cotización en el mismo turno con el texto de compra aislado', async () => {
  const calls = [];
  const priceComment = 'Los huevos ricos, aunque caros';
  const purchaseQuestion = '¿Cuánto cuesta la bandeja XL ahora?';
  const customerFeedback = load('src/services/customer-feedback.js', {
    '../db/database': { getPool: () => ({ query: async (_sql, args) => {
      calls.push('survey');
      assert.deepEqual(Array.from(args.slice(0, 5)), [5, 'positive', priceComment + '\n5', 1, 71]);
      return { rows: [{ id: 42, score: 5, new_text: args[2] }] };
    } }) },
  });
  const history = [
    { direction: 'outbound', content: '¿Qué nota le das a tu primera compra, del 1 al 5?' },
    { direction: 'inbound', content: priceComment },
    { direction: 'inbound', content: '5' },
    { direction: 'inbound', content: purchaseQuestion },
  ];
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false, pipelineState: 'done', customerFeedback, history, intent: 'exploring',
    salesAgent: {
      isReadyToOrder: () => false,
      async generateSalesResponse(recent, text) {
        calls.push('sales');
        assert.equal(text, purchaseQuestion);
        assert.deepEqual(Array.from(recent, entry => entry.content), [history[0].content, purchaseQuestion]);
        return 'La bandeja XL de prueba cuesta $10.392.';
      },
    },
  });
  const result = await pipeline.processMessage(1, 71, [priceComment, '5', purchaseQuestion].join('\n'));
  assert.deepEqual(calls, ['survey', 'sales']);
  assert.match(result.response, /comentario sobre el precio[\s\S]*bandeja XL de prueba cuesta \$10\.392/iu);
  assert.equal(result.skipped, false);
});


const anaTray = {
  items: [{ product_name: 'Huevos XL · Bandeja de 30', quantity: 1 }],
  _egg_color_pending: 'XL-30',
  city: 'Coquimbo',
  delivery_date: '2027-01-02',
};
const anaCatalog = [
  { id: 'xl-c', sku: 'DR-EGG-V2-XL-30-CAFE', title: 'Huevos XL cafés · Bandeja de 30', priceMin: 9900, inventoryQuantity: 5 },
  { id: 'xl-m', sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', priceMin: 9900, inventoryQuantity: 5 },
  { id: 'goat', title: 'Queso fresco de cabra pasteurizado', priceMin: 8000, inventoryQuantity: 5 },
  { id: 'olives', title: 'Aceitunas moradas 500 g', priceMin: 5000, inventoryQuantity: 5 },
];

test('Ana María: responde por el queso y retoma el color de la misma bandeja; verifica el atraso del pedido anterior', async () => {
  const options = { orderDraft: anaTray, pipelineState: 'collecting_order',
    products: anaCatalog, stateUpdates: [], activeOrder: false };
  const sales = buildPipeline(null, 'draft', options);
  const reply = await sales.processMessage(1, 71, 'Disculpe que tipo de queso de cabra tiene?',
    null, { now: new Date('2027-01-02T12:28:00Z') });
  assert.match(reply.response, /Queso fresco de cabra pasteurizado.*la bandeja de 30 huevos XL.*prefieres/iu);
  assert.equal(reply.newState, 'collecting_order');
  assert.equal(reply.orderCreated, undefined);
  assert.deepEqual(options.stateUpdates, []);
  const delivery = buildPipeline('2026-12-23', 'en_camino', {
    activeOrder: { id: 1274, delivery_note: 'Preferencia: a las 19:30' },
    activeRoute: { status: 'in_progress', stop_statuses: {} }, deliveryEnabled: true,
    history: [{ direction: 'outbound', content: 'Anoté tu preferencia para la entrega a las 19:30.' }],
    stateUpdates: options.stateUpdates,
  });
  const delay = await delivery.processMessage(1, 71, 'Disculpa, hubo algun problema?\nPorque aun no llegan',
    null, { now: new Date('2026-12-23T23:16:00Z') });
  assert.match(delay.response, /#DR-1274.*ruta iniciada.*Repartos/iu);
  assert.doesNotMatch(delay.response, /19:30|todo en orden/iu);
  assert.equal(delay.switchToHuman, true);
  assert.deepEqual(options.stateUpdates, []);

  const resumed = await sales.processMessage(1, 71, 'Café por favor', null,
    { now: new Date('2027-01-02T12:29:00Z') });
  assert.equal(resumed.orderCreated, undefined);
  const draft = options.stateUpdates.at(-1)?.draft;
  assert.equal(draft?.items?.length, 1);
  assert.equal(String(draft.items[0].product_id), 'xl-c');
  assert.equal(draft.items[0].quantity, 1);
});

const anaVariants = [
  ['queso sin stock', '¿Tienen queso de cabra?', { products: anaCatalog.map(p => p.id === 'goat' ? { ...p, inventoryQuantity: 0 } : p) },
    /no tenemos queso de cabra disponible.*la bandeja de 30/iu],
  ['precio de aceitunas', '¿Cuánto cuestan las aceitunas moradas?', {}, /Aceitunas moradas 500 g: \$5\.000.*la bandeja de 30/iu],
  ['dos consultas juntas', '¿Tienen aceitunas y queso de cabra?', {}, /Queso fresco de cabra.*Aceitunas moradas.*la bandeja de 30/iu],
  ['dos bandejas en lugar de una', '¿Hay queso de cabra?', { orderDraft: { ...anaTray, items: [{ ...anaTray.items[0], quantity: 2 }] } },
    /queso fresco.*las 2 bandejas de 30/iu],
  ['pedido en revisión', '¿Qué tipo de queso venden?', { orderDraft: { ...anaTray, _egg_color_pending: null, _reviewed_order: 'reviewed' } },
    /queso fresco[\s\S]*confirmo el pedido/iu],
  ['ruta asignada sin iniciar', 'Sigo esperando el pedido', { activeOrder: { id: 88 }, activeRoute: { status: 'sent' }, status: 'asignado_ruta' },
    /#DR-88.*sin iniciar.*Repartos/u],
  ['en camino sin ruta verificable', 'Todavía no ha llegado', { activeOrder: { id: 88 }, status: 'en_camino' },
    /#DR-88.*figura en camino.*no encuentro una ruta activa/iu],
  ['parada fallida en ruta iniciada', 'Mi pedido se atrasó, aún no llega', { activeOrder: { id: 88 },
    activeRoute: { status: 'in_progress', stop_statuses: { bot_88: 'not_delivered' } }, status: 'en_camino' },
    /#DR-88.*intento de entrega que no se completó/iu],
  ['entregado en Resel pero la clienta no lo recibió', 'No me ha llegado el pedido #DR-90',
    { recentDeliveredOrder: { id: 90, status: 'entregado' } },
    /#DR-90.*figura como entregado.*Repartos/iu],
  ['referencia no verificable con otro pedido activo', 'Aún no llega el #DR-999', { activeOrder: { id: 88 }, status: 'en_camino' },
    /no pude verificar.*Repartos/iu],
];
for (const [name, message, override, expected] of anaVariants) {
  test('Ana María / ' + name, async () => {
    const stateUpdates = [];
    const delivery = Boolean(override.activeOrder || override.recentDeliveredOrder);
    const result = await buildPipeline('2027-01-02', override.status, {
      products: anaCatalog, orderDraft: anaTray, pipelineState: 'collecting_order',
      activeOrder: false, stateUpdates, deliveryEnabled: delivery,
      updatedOrder: () => assert.fail('La consulta no modifica un pedido'),
      ...override,
    }).processMessage(1, 71, message, null, { now: new Date('2027-01-02T23:16:00Z') });
    assert.match(result.response, expected);
    assert.equal(result.newState, 'collecting_order');
    assert.equal(Boolean(result.switchToHuman), delivery);
    assert.equal(result.orderCreated, undefined);
    assert.deepEqual(stateUpdates, []);
  });
}


for (const message of [
  'Café por favor, ¿qué tipo de queso de cabra tienen?',
  '¿Qué tipo de queso de cabra tienen? Café por favor',
  'Café por favor\n¿Qué tipo de queso de cabra tienen?',
]) test('Diva conserva el color y responde la consulta en el mismo turno: ' + message.replace(/\n/g, ' / '), async () => {
  const stateUpdates = [];
  const pipeline = buildPipeline(null, 'draft', {
    activeOrder: false, pipelineState: 'collecting_order', orderDraft: anaTray,
    products: anaCatalog, stateUpdates, history: [{ direction: 'inbound', content: message }],
  });
  const result = await pipeline.processMessage(1, 71, message, null, { now: new Date('2027-01-02T12:29:00Z') });
  assert.match(result.response, /Queso fresco de cabra pasteurizado/iu);
  assert.doesNotMatch(result.response, /¿prefieres mixtas/iu);
  assert.equal(result.orderCreated, undefined);
  const selected = stateUpdates.at(-1)?.draft;
  assert.equal(selected?.items?.length, 1);
  assert.equal(selected.items[0].product_id, 'xl-c');
  assert.equal(selected.items[0].quantity, 1);
});

for (const message of [
  'Quedaron de pasar a las siete y nada',
  'No ha pasado nadie todavía',
  'Llevo rato esperando al repartidor',
]) test('Diva verifica la ruta ante un atraso coloquial: ' + message, async () => {
  const stateUpdates = [], poolQueries = [];
  const pipeline = buildPipeline('2027-01-02', 'en_camino', {
    activeRoute: { status: 'in_progress' }, deliveryEnabled: true, stateUpdates, poolQueries,
  });
  const result = await pipeline.processMessage(1, 71, message, null, { now: new Date('2027-01-02T23:16:00Z') });
  assert.match(result.response, /#DR-88.*ruta iniciada.*Repartos/u);
  assert.equal(result.switchToHuman, true);
  assert.equal(result.orderCreated, undefined);
  assert.ok(poolQueries.every(({ sql }) => !/^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(sql)));
  assert.deepEqual(stateUpdates, []);
});


const sprintCases = [
  { name: 'cantidad y color en mensajes seguidos', input: 'Mejor dos bandejas\nCafé por favor', quantity: 2, product: 'xl-c' },
  { name: 'color, luego cantidad y consulta', input: 'Café por favor\nMejor dos bandejas\n¿Qué tipo de queso de cabra tienen?', quantity: 2, product: 'xl-c', reply: /queso fresco/iu },
  { name: 'consulta intercalada entre cantidad y color', input: 'Mejor dos bandejas\n¿Qué queso de cabra tienen?\nCafé por favor', quantity: 2, product: 'xl-c', reply: /queso fresco/iu },
  { name: 'pregunta entre dos mensajes separados con borrador persistido', inputs: ['Café por favor', '¿Cuánto cuestan las aceitunas moradas?', 'Mejor dos bandejas'], quantity: 2, product: 'xl-c', reply: /aceitunas moradas.*5\.000/iu, replyAt: 1 },
  { name: 'la última corrección de cantidad prevalece', input: 'Mejor tres bandejas\nNo, mejor dos bandejas\nCafé por favor', quantity: 2, product: 'xl-c' },
  { name: 'reducir a solo una bandeja', input: 'Solo una bandeja', quantity: 1, product: 'xl-c', initial: { ...anaTray, _egg_color_pending: null, items: [{ product_name: anaCatalog[0].title, product_id: 'xl-c', quantity: 2 }] } },
  { name: 'cantidad con consultas de precio y color pendiente', input: 'Mejor dos bandejas\n¿Cuánto cuesta el queso de cabra?', quantity: 2, reply: /\$8\.000[\s\S]*2 bandejas/iu },
];

for (const scenario of sprintCases) test('Lote de diez / ' + scenario.name, async () => {
  let draft = scenario.initial || anaTray;
  const history = [];
  let response;
  for (const [index, message] of (scenario.inputs || [scenario.input]).entries()) {
    const stateUpdates = [];
    history.push(...message.split('\n').map(content => ({ direction: 'inbound', content })));
    const pipeline = buildPipeline(null, 'draft', {
      activeOrder: false, pipelineState: 'collecting_order', orderDraft: draft,
      products: anaCatalog, stateUpdates, history,
      updatedOrder: () => assert.fail('No debe modificar un pedido registrado'),
    });
    const result = await pipeline.processMessage(1, 71, message, null, { now: new Date('2027-01-02T12:29:00Z') });
    assert.equal(result.orderCreated, undefined);
    assert.equal(result.newState, 'collecting_order');
    if (index === (scenario.replyAt ?? 0)) response = result.response;
    draft = stateUpdates.at(-1)?.draft || draft;
    history.push({ direction: 'outbound', content: result.response });
  }
  assert.equal(draft.items.length, 1);
  assert.equal(draft.items[0].quantity, scenario.quantity);
  if (scenario.product) assert.equal(draft.items[0].product_id, scenario.product);
  if (scenario.reply) assert.match(response, scenario.reply);
});

for (const [name, input, expected, mustOmit, route] of [
  ['atraso en dos mensajes, después de una fórmula de cortesía', 'No hay problema con el color.\nSigo esperando el reparto, todavía no llegan.', /#DR-88.*ruta iniciada.*Repartos/iu, /todo en orden/iu, { status: 'in_progress' }],
  ['atraso sobre otro número escrito como «pedido 999»', 'Todavía no llega el pedido 999, ¿qué pasó?', /no pude verificar.*Repartos/iu, /#DR-88/u, { status: 'in_progress' }],
  ['ruta iniciada con parada reprogramada', 'Hola\n¿Hay algún atraso con mi pedido? No ha pasado nadie todavía.', /#DR-88.*reprogramad.*Repartos/iu, /figura en una ruta iniciada/iu, { status: 'in_progress', stop_statuses: { bot_88: 'postponed' } }],
]) test('Lote de diez / ' + name, async () => {
  const stateUpdates = [], poolQueries = [];
  const pipeline = buildPipeline('2027-01-02', 'en_camino', {
    activeRoute: route, deliveryEnabled: true, stateUpdates, poolQueries,
  });
  const result = await pipeline.processMessage(1, 71, input, null, { now: new Date('2027-01-02T23:16:00Z') });
  assert.match(result.response, expected);
  assert.doesNotMatch(result.response, mustOmit);
  assert.equal(result.switchToHuman, true);
  assert.equal(result.orderCreated, undefined);
  assert.deepEqual(stateUpdates, []);
  assert.ok(poolQueries.every(({ sql }) => !/^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(sql)));
});

test('cotiza el queso de cabra de la ficha vigente junto con las aceitunas, sin editar pedidos', async () => {
  const stateUpdates = [];
  const pipeline = buildPipeline(null, 'entregado', {
    localCatalog: true, activeOrder: false, pipelineState: 'interested', stateUpdates,
    products: [
      { id: 68, title: 'Queso fresco · pieza de 700 g', price: 10000, stock: 4, active: true },
      { id: 18, title: 'Aceitunas Verdes 500 g', price: 3700, stock: 8, active: true },
    ],
  });
  const reply = await pipeline.processMessage(1, 71, 'Aceituna y queso de cabra qué valor?');
  assert.match(reply.response, /queso de cabra fresco · pieza de 700 g: \$10\.000/i);
  assert.match(reply.response, /aceitunas verdes 500 g: \$3\.700/i);
  assert.deepEqual(stateUpdates, []);
});

test('contesta el aviso de reposición según stock y conserva el estado del chat', async () => {
  for (const stock of [3, 0]) {
    const stateUpdates = [];
    const pipeline = buildPipeline(null, 'entregado', {
      localCatalog: true, activeOrder: false, pipelineState: 'interested', stateUpdates,
      products: [{ id: 68, title: 'Queso fresco · pieza de 700 g', price: 10000, stock, active: true }],
    });
    const reply = await pipeline.processMessage(1, 71, 'Avísame cuando tengan queso para q no vengan solo por aceitunas');
    assert.match(reply.response, stock ? /disponible.*\$10\.000/i : /le paso tu consulta al equipo/i);
    assert.equal(Boolean(reply.switchToHuman), stock === 0);
    assert.deepEqual(stateUpdates, []);
  }
});
