const test = require('node:test');
const assert = require('node:assert/strict');
const { load, handler, response, noop } = require('./helpers.cjs');

const survey = [{ direction: 'outbound', agent_type: 'customer_feedback' }];

function serviceWith(query) {
  return load('src/services/customer-feedback.js', {
    '../db/database': { getPool: () => ({ query }), getConversationById: async () => null },
    './delivery-notifications': { sendCustomerFeedbackRequest: async () => ({ sent: true }) },
    './outbound-policy': { isCustomerMessagingHour: () => true },
  });
}

test('interpreta notas y comentarios claros sin confundir un pedido nuevo', () => {
  const service = serviceWith(async () => ({ rows: [] }));
  assert.equal(service.parseFeedbackReply('5, todo excelente').score, 5);
  assert.equal(service.parseFeedbackReply('5, todo excelente').sentiment, 'positive');
  assert.equal(service.parseFeedbackReply('2/5, podría mejorar').sentiment, 'negative');
  assert.equal(service.parseFeedbackReply('No quedé conforme').sentiment, 'negative');
  assert.equal(service.parseFeedbackReply('Quiero 2 bandejas'), null);
  assert.equal(service.parseFeedbackReply('2 cajas XL'), null);
  assert.equal(service.parseFeedbackReply('Quiero una bandeja'), null);
  assert.equal(service.parseFeedbackReply('2,5'), null);
  assert.equal(service.parseFeedbackReply('Les doy un 5, los huevos excelentes').score, 5);
  assert.equal(service.parseFeedbackReply('Me llegaron huevos rotos').sentiment, 'negative');
  assert.equal(service.parseFeedbackReply('Los huevos estaban muy buenos').sentiment, 'positive');
});

test('descubre solo la primera compra cruzando pedidos bot y Shopify', async () => {
  let sql = '';
  const service = serviceWith(async statement => { sql = statement; return { rows: [], rowCount: 3 }; });
  assert.equal(await service.discoverFirstPurchaseFeedback(), 3);
  assert.match(sql, /UNION ALL[\s\S]*shopify_orders/);
  assert.match(sql, /ROW_NUMBER\(\)[\s\S]*PARTITION BY[\s\S]*organization_id/);
  assert.match(sql, /purchase_number = 1/);
  assert.match(sql, /INTERVAL '24 hours'/);
  assert.match(sql, /ON CONFLICT \(organization_id, customer_phone\) DO NOTHING/);
});

test('registra la respuesta únicamente en la organización y conversación esperadas', async () => {
  let params;
  const service = serviceWith(async (_sql, values) => {
    params = values;
    return { rows: [{ id: 9, organization_id: 4, conversation_id: 22 }] };
  });
  const result = await service.handleInboundFeedback(4, 22, '3, la entrega fue lenta', null, survey);
  assert.equal(result.needsHuman, true);
  assert.equal(params[3], 4);
  assert.equal(params[4], 22);
});

test('una encuesta activa aclara la evaluación y deja pasar las consultas de compra', async () => {
  let calls = 0;
  const service = serviceWith(async () => { calls++; return { rows: [{ id: 9 }] }; });
  assert.equal((await service.handleInboundFeedback(4, 22, '¿Cuánto está la evaluación?', null, survey)).reason, 'SURVEY_CLARIFICATION');
  assert.equal(await service.handleInboundFeedback(4, 22, '¿Cuánto están los huevos?', null, survey), null);
  assert.equal(await service.handleInboundFeedback(4, 22, '2 cajas XL', null, survey), null);
  assert.equal(await service.handleInboundFeedback(4, 22, '5', null, [...survey, { direction: 'outbound', agent_type: 'sales' }]), null);
  assert.equal((await service.handleInboundFeedback(4, 22, 'Gracias', null, survey)).response, null);
  assert.equal((await service.handleInboundFeedback(4, 22, '¿Qué?', null, [{ direction: 'outbound', agent_type: 'customer_feedback_clarification' }])).reason, 'SURVEY_WAITING');
  assert.equal(calls, 2);
});

test('una respuesta repetida se silencia y una encuesta vencida no intercepta ventas', async () => {
  let calls = 0;
  const service = serviceWith(async sql => {
    calls++;
    return { rows: /status = 'replied' AND sent_at/.test(sql) ? [{ id: 9 }] : [] };
  });
  assert.equal((await service.handleInboundFeedback(4, 22, '5', null, survey)).reason, 'SURVEY_ALREADY_REPLIED');
  assert.equal(await service.handleInboundFeedback(4, 22, '5', null, [{ ...survey[0], created_at: '2020-01-01' }]), null);
  assert.equal(calls, 2);
});

test('agrega el comentario posterior sin sobrescribir la nota y deriva un reclamo', async () => {
  const history = [{ direction: 'outbound', agent_type: 'customer_feedback_ack' }];
  const service = serviceWith(async (sql, params) => {
    assert.match(sql, /SET feedback_text/);
    assert.doesNotMatch(sql, /SET[^]*score =/);
    assert.equal(params.join('|'), 'Los huevos llegaron rotos|negative|4|22');
    return { rows: [{ id: 9 }] };
  });
  const result = await service.handleInboundFeedback(4, 22, 'Los huevos llegaron rotos', null, history);
  assert.equal(result.needsHuman, true);
  assert.equal((await service.handleInboundFeedback(4, 22, 'Gracias', null, history)).response, null);
});

test('la encuesta se registra y deriva antes de activar ventas', async () => {
  let escalation;
  const feedback = serviceWith(async () => ({ rows: [{ id: 9 }] }));
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': {
      getConversationById: async () => ({ id: 22, source_channel: 'whatsapp', pipeline_state: 'delivered' }),
      getLastMessages: async () => survey,
      setAgentMode: async (id, mode) => assert.deepEqual([id, mode], [22, 'coordinating']),
      setLastEscalation: async (_id, _message, reason) => { escalation = reason; },
    },
    './customer-feedback': feedback,
    './commercial': { consumeBotTurn: async () => {}, permitted: async () => assert.fail('La encuesta no debe activar ventas') },
  });
  const result = await pipeline.processMessage(4, 22, '2/5, los huevos llegaron rotos');
  assert.equal(result.reason, 'SURVEY_RECORDED');
  assert.equal(result.switchToHuman, true);
  assert.match(escalation, /2\/5.*huevos llegaron rotos/);
});

test('excluye bajas y postventa activa antes de enviar', async () => {
  const optedOut = serviceWith(async () => ({ rows: [{ agent_mode: 'ai', pipeline_state: 'done', opted_out: true }] }));
  assert.equal((await optedOut.requestEligibility({ query: async () => ({ rows: [{ agent_mode: 'ai', pipeline_state: 'done', opted_out: true }] }) }, {
    conversation_id: 1, organization_id: 2, customer_phone: '912345678',
  })).reason, 'OPTED_OUT');

  const activePostSale = serviceWith(async () => ({ rows: [] }));
  assert.equal((await activePostSale.requestEligibility({ query: async () => ({ rows: [{ agent_mode: 'coordinating', pipeline_state: 'done', opted_out: false }] }) }, {
    conversation_id: 1, organization_id: 2, customer_phone: '912345678',
  })).reason, 'ACTIVE_POST_SALE');
});

test('el reporte de feedback queda aislado por organización', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => {
    calls.push({ sql, params });
    return /COUNT\(\*\)/.test(sql)
      ? { rows: [{ responses: 1, awaiting: 0, positive: 1, negative: 0, average_score: '5.00' }] }
      : { rows: [{ id: 1, feedback_text: 'Excelente' }] };
  } };
  const router = load('src/routes/customer-feedback.js', {
    '../db/database': { getPool: () => pool },
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
  });
  const res = response();
  await handler(router, 'get', '/')({ orgId: 7, query: { limit: '20', start: '2026-11-29', end: '2026-12-04' } }, res);
  assert.equal(res.code, 200);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.params[0] === 7
    && call.params[1] === '2026-11-29' && call.params[2] === '2026-12-04'
    && call.sql.includes('America/Santiago')));
  const invalid = response();
  await handler(router, 'get', '/')({ orgId: 7, query: { start: '2026-02-30', end: '2026-03-01' } }, invalid);
  assert.equal(invalid.code, 400);
  assert.equal(calls.length, 2);
});
