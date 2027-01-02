const test = require('node:test');
const assert = require('node:assert/strict');
const { load, handler, response, noop } = require('./helpers.cjs');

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
  assert.equal(service.parseFeedbackReply('¡Hola, buenos días! Le doy un 5 😊').score, 5);
  assert.equal(service.parseFeedbackReply('Un 2 de 5').sentiment, 'negative');
  assert.equal(service.parseFeedbackReply('5.000'), null);
  assert.equal(service.parseFeedbackReply('5 lucas'), null);
  assert.equal(service.parseFeedbackReply('Todo bien, ya pagué y envié el comprobante'), null);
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
  const result = await service.handleInboundFeedback(4, 22, '3, la entrega fue lenta');
  assert.equal(result.needsHuman, true);
  assert.equal(params[3], 4);
  assert.equal(params[4], 22);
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
  await handler(router, 'get', '/')({ orgId: 7, query: { limit: '20' } }, res);
  assert.equal(res.code, 200);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.params[0] === 7));
});

test('registra una respuesta a la encuesta antes de consultar cobranza', async () => {
  const calls = [];
  let pending = true;
  const customerFeedback = serviceWith(async (_sql, params) => {
    calls.push('survey');
    assert.equal(params[0], 5);
    assert.equal(params[3], 7);
    assert.equal(params[4], 22);
    if (!pending) return { rows: [] };
    pending = false;
    return { rows: [{ id: 42 }] };
  });
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': {
      getConversationById: async () => ({ pipeline_state: 'done', phone_number: '56900000000' }),
      getLastMessages: async () => { calls.push('normal pipeline'); throw new Error('Normal pipeline reached'); },
    },
    './commercial': { consumeBotTurn: async () => {} },
    './customer-feedback': customerFeedback,
    './payment-collection': { getPendingCharges: async () => { calls.push('collection'); return []; } },
  });

  const survey = await pipeline.processMessage(7, 22, 'Hola buenos día un 5 por supuesto');
  assert.match(survey.response, /muchas gracias/i);
  assert.equal(survey.newState, 'done');
  assert.deepEqual(calls, ['survey']);

  // A qualifying text without a pending survey continues through normal routing.
  await assert.rejects(() => pipeline.processMessage(7, 22, 'Le doy un 5'), /Normal pipeline reached/);
  assert.deepEqual(calls, ['survey', 'survey', 'normal pipeline']);
});

test('si falla el registro de la encuesta, el turno no se deriva a cobranza', async () => {
  const customerFeedback = serviceWith(async () => { throw new Error('DB unavailable'); });
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': {
      getConversationById: async () => ({ pipeline_state: 'done' }),
      getCollectionState: async () => assert.fail('Consultó cobranza'),
    },
    './commercial': { consumeBotTurn: async () => {} },
    './customer-feedback': customerFeedback,
  });
  const result = await pipeline.processMessage(7, 22, 'Un 5');
  assert.equal(result.reason, 'FEEDBACK_WRITE_FAILED');
  assert.equal(result.skipped, true);
});


test('agradece la evaluación de precio aunque mencione huevos y ponga la nota al final', async () => {
  const variants = [
    ['Buenas tardes me gustaron los huevos se ven frescos vajar un poquito el precio pero estan ricos gracias. 5', 5],
    ['4/5, los huevos estaban buenos, podrían bajar un poquito el precio', 4],
    ['Los huevos estaban ricos, pero encontré un poco caro el precio. Nota 4', 4],
    ['Podrían bajar un poquito el precio', null],
    ['Excelente el queso, aunque un poco caro', null],
  ];
  for (const [message, score] of variants) {
    let values;
    const customerFeedback = serviceWith(async (_sql, args) => {
      values = args;
      return { rows: [{ id: 42 }] };
    });
    const pipeline = load('src/services/pipeline.js', {
      '../db/database': {
        getConversationById: async () => ({ pipeline_state: 'done' }),
        getLastMessages: async () => assert.fail('La encuesta llegó al flujo comercial'),
      },
      './commercial': { consumeBotTurn: async () => {} },
      './customer-feedback': customerFeedback,
    });
    const answer = await pipeline.processMessage(7, 22, message);
    assert.equal(values[0], score, message);
    assert.equal(values[2], message);
    assert.match(answer.response, /muchas gracias.*comentario sobre el precio/iu);
    assert.doesNotMatch(answer.response, /promo|descuento|\$/iu);
    assert.equal(answer.newState, 'done');
  }
});

test('preserva consultas y cantidades nuevas mientras la encuesta está pendiente', () => {
  const service = serviceWith(async () => ({ rows: [] }));
  for (const message of ['5 bandejas de huevos', 'Quiero 3 bandejas XL', '¿Cuánto cuestan los huevos?',
    '¿Me da el precio por favor?', '5, ¿tienen aceitunas?', '5 lucas', '5.000', '5, ya pagué']) {
    assert.equal(service.parseFeedbackReply(message), null, message);
  }
  assert.equal(service.parseFeedbackReply('2, los huevos llegaron mal y el precio era alto').sentiment, 'negative');
});

test('lee las variantes de nota sin convertir importes ni cantidades en calificaciones', () => {
  const service = serviceWith(async () => ({ rows: [] }));
  for (const [message, score] of [
    ['Nota: 4. Los huevos frescos, pero estaban caros.', 4],
    ['Los huevos súper ricos pero un poquito caros 4', 4],
    ['me gustaron pero estaban un pokito caros 5', 5],
    ['Les doy un cinco, los huevos estaban ricos pero caros.', 5],
    ['Gracias, les pongo un cuatro', 4],
    ['⭐⭐⭐⭐⭐', 5], ['⭐️⭐️⭐️', 3],
    ['El precio me pareció excesivo', null],
    ['El precio de los huevos es alto', null],
    ['El joven fue muy amable', null],
    ['Podrían mejorar el precio', null],
    ['Muy caros, costaron 5.000', null],
  ]) {
    assert.equal(service.parseFeedbackReply(message)?.score, score, message);
  }
  for (const message of ['5.000', '5 lucas', '5 unidades', '5 de las XL', '3 para mañana', 'Quiero 5', '¿Me das el precio?']) {
    assert.equal(service.parseFeedbackReply(message), null, message);
  }
});

test('fusiona atómicamente nota y comentario en ambos órdenes con una ventana fija de cinco minutos', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const engine = new PGlite();
  const pool = { query: (sql, values) => engine.query(sql, values) };
  const service = serviceWith(pool.query);
  try {
    await engine.exec(`
      CREATE TABLE customer_feedback_requests (
        id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, organization_id INT, conversation_id INT,
        status TEXT, sent_at TIMESTAMPTZ, replied_at TIMESTAMPTZ, updated_at TIMESTAMPTZ,
        score SMALLINT CHECK (score BETWEEN 1 AND 5), sentiment TEXT CHECK (sentiment IN ('positive', 'negative')), feedback_text TEXT
      );
      CREATE TABLE messages (conversation_id INT, direction TEXT, created_at TIMESTAMPTZ, content TEXT);
      INSERT INTO customer_feedback_requests(organization_id, conversation_id, status, sent_at)
        SELECT 7, generate_series(20, 30), 'sent', NOW();
      INSERT INTO customer_feedback_requests(organization_id, conversation_id, status, sent_at)
        VALUES (8, 20, 'sent', NOW());
    `);
    const read = async (id, org = 7) => (await engine.query(
      'SELECT * FROM customer_feedback_requests WHERE organization_id=$1 AND conversation_id=$2', [org, id])).rows[0];

    const priceComment = 'Me gustaron los huevos, pero podrían bajar el precio';
    const scoreFirst = await service.handleInboundFeedback(7, 20, '5');
    await engine.query('INSERT INTO messages VALUES ($1, $2, NOW(), $3)', [20, 'outbound', scoreFirst.response]);
    const scoreAndComment = await service.handleInboundFeedback(7, 20, priceComment);
    assert.match(scoreAndComment.response, /comentario sobre el precio/iu);
    assert.doesNotMatch(scoreAndComment.response, /promo|\$/iu);
    assert.equal((await read(20)).feedback_text, '5\n' + priceComment);
    assert.equal((await read(20)).score, 5);
    assert.equal((await read(20)).replied_at.getTime(), scoreFirst.request.replied_at.getTime());
    assert.equal((await read(20, 8)).status, 'sent');
    const retry = await service.handleInboundFeedback(7, 20, '5\n' + priceComment);
    assert.equal(retry.response, null);
    assert.equal((await read(20)).feedback_text, '5\n' + priceComment);

    const commentFirst = await service.handleInboundFeedback(7, 21, 'Podrían mejorar el precio');
    await engine.query('INSERT INTO messages VALUES ($1, $2, NOW(), $3)', [21, 'outbound', commentFirst.response]);
    await service.handleInboundFeedback(7, 21, '4');
    assert.equal((await read(21)).score, 4);
    assert.equal((await read(21)).feedback_text, 'Podrían mejorar el precio\n4');

    const mixed = await service.handleInboundFeedback(7, 22, 'Les doy un 5, ¿cuánto cuesta la bandeja XL ahora?');
    assert.equal(mixed.remainingMessage, '¿cuánto cuesta la bandeja XL ahora?');
    assert.equal((await read(22)).feedback_text, 'Les doy un 5');
    assert.equal((await read(22)).score, 5);

    const order = await service.handleInboundFeedback(7, 23, 'Excelente, 5. Para mañana quiero dos bandejas L mixtas.');
    assert.equal(order.remainingMessage, 'Para mañana quiero dos bandejas L mixtas.');
    assert.equal((await read(23)).score, 5);

    await service.handleInboundFeedback(7, 24, priceComment);
    await engine.exec("UPDATE customer_feedback_requests SET replied_at=NOW()-INTERVAL '6 minutes' WHERE organization_id=7 AND conversation_id=24");
    assert.equal(await service.handleInboundFeedback(7, 24, '5'), null);
    assert.equal((await read(24)).score, null);

    await service.handleInboundFeedback(7, 25, priceComment);
    await engine.query('INSERT INTO messages VALUES ($1, $2, NOW(), $3)', [25, 'outbound', '¿Cuántas bandejas te gustaría llevar?']);
    assert.equal(await service.handleInboundFeedback(7, 25, '3'), null);
    assert.equal((await read(25)).score, null);

    const mergedInput = await service.handleInboundFeedback(7, 26,
      'Los huevos ricos, pero muy caros\n5\n¿Cuánto sale la bandeja L?');
    assert.equal(mergedInput.remainingMessage, '¿Cuánto sale la bandeja L?');
    assert.equal((await read(26)).score, 5);
    assert.match(mergedInput.response, /comentario sobre el precio/iu);

    const reverse = await service.handleInboundFeedback(7, 27, '¿Cuánto cuesta la XL? Les doy un 5, me gustaron mucho.');
    assert.match(reverse.remainingMessage, /cuánto cuesta la XL/iu);
    assert.equal((await read(27)).score, 5);

    const interleaved = await service.handleInboundFeedback(7, 28,
      'Les doy un 5\n¿Cuánto sale la bandeja L?\nPodrían bajar el precio');
    assert.match(interleaved.remainingMessage, /cuánto sale la bandeja L/iu);
    assert.doesNotMatch(interleaved.remainingMessage, /bajar el precio/iu);
    assert.equal((await read(28)).score, 5);
    assert.equal((await read(28)).feedback_text, 'Les doy un 5\nPodrían bajar el precio');

    const bad = await service.handleInboundFeedback(7, 29, '2');
    assert.equal(bad.needsHuman, true);
    const coordinating = { id: 29, agent_mode: 'coordinating',
      last_escalation_reason: 'Feedback negativo de primera compra (2/5)' };
    await service.recordFeedbackAfterHandoff(7, { ...coordinating, last_escalation_reason: 'Otro caso' }, 'Llegaron tarde');
    assert.equal((await read(29)).feedback_text, '2');
    await service.recordFeedbackAfterHandoff(7, coordinating, 'Llegaron tarde');
    assert.equal((await read(29)).feedback_text, '2\nLlegaron tarde');
    assert.equal((await read(29)).score, 2);
    await service.recordFeedbackAfterHandoff(7, { ...coordinating, id: 30 }, 'Llegaron tarde');
    assert.equal((await read(30)).status, 'sent');

  } finally { await engine.close(); }
});

test('Evolution completa una encuesta derivada mientras el equipo conserva el control', async () => {
  const conversation = { id: 22, agent_mode: 'coordinating', pipeline_state: 'done',
    last_escalation_reason: 'Feedback negativo de primera compra (2/5)', last_escalation_at: new Date() };
  const calls = [];
  const service = load('src/services/inbound-text.js', {
    '../db/database': {
      upsertConversation: async () => conversation,
      saveMessage: async () => ({ id: 11 }),
      updateConversationLastMessage: async () => {},
      getConversationById: async () => conversation,
      getLastMessages: async () => [],
    },
    './bot-execution': { createBotExecution: () => ({ run: fn => fn(), record: async (_state, data) => calls.push(data?.reason) }) },
    './marketing-opt-out': { recordMarketingOptOut: async () => false },
    './conversation-mode': { ...require('../src/services/conversation-mode'), resumeDivaOnInbound: async () => false },
    './customer-feedback': { recordFeedbackAfterHandoff: async (...args) => {
      assert.deepEqual(args, [7, conversation, 'Llegaron tarde']);
      calls.push('survey');
    } },
    './pipeline': { processMessage: async () => assert.fail('Diva no debe responder durante la atención del equipo') },
  });
  await service.processInboundText({
    org: { id: 7 }, whatsappConfig: { provider: 'evolution' },
    parsed: { from: '56900000000', messageId: 'mock-11', text: 'Llegaron tarde' },
  });
  assert.deepEqual(calls.filter(Boolean), ['survey', 'TEAM_HANDLING']);
});
