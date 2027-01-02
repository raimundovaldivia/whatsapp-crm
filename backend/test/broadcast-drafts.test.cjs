const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, handler, response, noop } = require('./helpers.cjs');

test('transactional messages, failures and old temporary declines preserve customers; true opt-outs remain blocked', () => {
  const { drafts } = setup();
  const today = '2026-10-22';
  const recent = '2026-10-21T15:00:00Z';
  assert.equal(drafts.messageSafety([{ direction: 'outbound', content: 'Pedido entregado', created_at: recent }], today).unansweredRecentOutreach, false);
  for (const campaign of [{ result_status: 'failed' }, { result_status: 'accepted', status: 'failed' }]) {
    assert.equal(drafts.messageSafety([], today, [{ ...campaign, created_at: recent }]).unansweredRecentOutreach, false);
  }
  for (const content of ['No gracias, esta semana no necesito huevos.', 'No quiero comprar ahora.']) {
    const old = { direction: 'inbound', content, created_at: '2026-09-01T15:00:00Z' };
    assert.equal(drafts.messageSafety([old], today).explicitDecline, false);
    assert.equal(drafts.messageSafety([old], today).recentDecline, false);
    assert.equal(drafts.messageSafety([{ ...old, created_at: recent }], today).recentDecline, true);
    assert.equal(drafts.messageSafety([{ ...old, created_at: recent }, { direction: 'inbound', content: 'Ahora quiero dos bandejas.', created_at: '2026-10-21T16:00:00Z' }], today).recentDecline, false);
  }
  for (const content of ['No me escriban más.', 'No quiero recibir más mensajes.', 'STOP', 'Darme de baja']) {
    assert.equal(drafts.messageSafety([{ direction: 'inbound', content, created_at: '2026-09-01T15:00:00Z' }], today).explicitDecline, true);
  }
  assert.equal(drafts.messageSafety([], today, [{ result_status: 'unknown', created_at: recent }]).unansweredRecentOutreach, true);
});

test('draft preparation refills six slots without waiting for slow customers and preserves recipient order', async () => {
  const { drafts, database } = setup();
  const phones = Array.from({ length: 12 }, (_, index) => String(56910000100 + index));
  database.getContact = async (_org, phone) => ({ name: 'Persona ' + phones.indexOf(phone) });
  let active = 0;
  let peak = 0;
  let lastStarted;
  const lastCustomerStarted = new Promise(resolve => { lastStarted = resolve; });
  const ai = { messages: { create: async request => {
    const { nombre } = JSON.parse(request.messages[0].content).cliente;
    active++;
    peak = Math.max(peak, active);
    if (nombre === 'Persona 11') lastStarted();
    if (nombre === 'Persona 0') await lastCustomerStarted;
    else await new Promise(resolve => setImmediate(resolve));
    active--;
    return { content: [{ type: 'tool_use', name: 'customer_draft', input: {
      decision: 'draft', message: 'Hola ' + nombre, reason: 'Consulta personalizada.',
    } }] };
  } } };
  const result = await drafts.generateDrafts(7, { phones, instruction: 'Consultar por la próxima compra.' }, ai);
  assert.equal(peak, 6);
  assert.deepEqual(Array.from(result.drafts, draft => draft.phone), phones);
  assert.deepEqual(Array.from(result.drafts, draft => draft.message), phones.map((_, index) => 'Hola Persona ' + index));
});

test('a draft error stops scheduling and waits for in-flight drafts before rejecting', async () => {
  const { drafts, database } = setup();
  const phones = Array.from({ length: 12 }, (_, index) => String(56910000100 + index));
  database.getContact = async (_org, phone) => ({ name: phone });
  let started = 0;
  let finished = 0;
  const ai = { messages: { create: async request => {
    const phone = JSON.parse(request.messages[0].content).cliente.nombre;
    started++;
    if (phone === phones[0]) throw new Error('Generation failed');
    await new Promise(resolve => setImmediate(resolve));
    finished++;
    return { content: [{ type: 'tool_use', name: 'customer_draft', input: {
      decision: 'draft', message: 'Hola', reason: 'Consulta.',
    } }] };
  } } };
  await assert.rejects(drafts.generateDrafts(7, { phones, instruction: 'Consultar por la próxima compra.' }, ai), /Generation failed/);
  assert.equal(started, 6);
  assert.equal(finished, 5);
});

test('100 selected customers keep 80 valid drafts and report 20 real exclusions', async () => {
  const { drafts, database } = setup();
  const day = require('../src/services/business-date').todayISOChile();
  database.getContact = async (_org, phone) => ({ name: 'Cliente', opt_out: phone.endsWith('4') });
  database.getMessagesByCustomerPhone = async () => [
    { direction: 'inbound', content: 'No gracias, esta semana no necesito.', created_at: '2020-01-01T15:00:00Z' },
    { direction: 'outbound', content: 'Tu pedido fue entregado.', created_at: day + 'T15:00:00Z' },
  ];
  database.getPool = () => ({ query: async (sql, params) => {
    assert.equal(params[0], 7);
    if (!sql.includes('broadcast_campaign_recipients')) return { rows: [] };
    assert.match(sql, /r.organization_id = \$1/);
    assert.match(sql, /destination_phone = ANY/);
    const phone = params[1][0];
    return { rows: phone.endsWith('5') ? [{ result_status: 'accepted', created_at: day + 'T15:00:00Z' }] :
      phone.endsWith('6') ? [{ result_status: 'accepted', status: 'failed', created_at: day + 'T15:00:00Z' }] : [] };
  } });
  const ai = { messages: { create: async () => ({ content: [{ type: 'tool_use', name: 'customer_draft', input: {
    decision: 'draft', message: 'Hola, ¿quieres conocer nuestros productos?', reason: 'Consulta de interés.',
  } }] }) } };
  const phones = Array.from({ length: 100 }, (_, i) => String(56910000000 + i));
  const all = [];
  for (let i = 0; i < phones.length; i += 10) {
    const result = await drafts.generateDrafts(7, { instruction: 'Consulta interés en productos disponibles.', phones: phones.slice(i, i + 10) }, ai);
    all.push(...result.drafts);
  }
  assert.equal(all.length, 100);
  assert.equal(all.filter(d => d.decision === 'draft').length, 80);
  assert.equal(all.filter(d => d.reasonCode === 'opt_out').length, 10);
  assert.equal(all.filter(d => d.reasonCode === 'recent_campaign').length, 10);
});

test('campaign lookup executes in SQL and isolates tenant, phone, personal channels and failed deliveries', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const engine = new PGlite();
  const { drafts, calls } = setup();
  try {
    await drafts.generateDrafts(7, { instruction: 'Consulta interés en productos.', phones: ['56911111111'] }, {
      messages: { create: async () => ({ content: [{ type: 'tool_use', name: 'customer_draft', input: {
        decision: 'draft', message: 'Hola, ¿necesitas huevos?', reason: 'Consulta de interés.',
      } }] }) },
    });
    const sql = calls.find(call => call.sql.includes('broadcast_campaign_recipients')).sql;
    await engine.exec(`CREATE TABLE broadcast_campaigns(id INT, organization_id INT, sending_channel_id INT);
      CREATE TABLE whatsapp_channels(id INT, organization_id INT, assigned_user_id INT);
      CREATE TABLE conversations(id INT, organization_id INT);
      CREATE TABLE messages(conversation_id INT, whatsapp_message_id TEXT, status TEXT);
      CREATE TABLE broadcast_campaign_recipients(campaign_id INT, organization_id INT, destination_phone TEXT,
        whatsapp_message_id TEXT, template_name TEXT, result_status TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
      INSERT INTO whatsapp_channels VALUES(1,7,NULL),(2,7,99);
      INSERT INTO conversations VALUES(1,7),(2,8);
      INSERT INTO broadcast_campaigns VALUES(1,7,1),(2,7,2),(3,8,NULL),(4,7,NULL);
      INSERT INTO messages VALUES(1,'failed','failed'),(2,'other-tenant','failed');
      INSERT INTO broadcast_campaign_recipients(campaign_id,organization_id,destination_phone,whatsapp_message_id,result_status)
        VALUES(1,7,'56911111111','accepted','accepted'),(1,7,'56911111111','failed','accepted'),
        (1,7,'56911111111','other-tenant','unknown'),(2,7,'56911111111','personal','accepted'),
        (3,8,'56911111111','other','accepted'),(1,7,'56922222222','other-phone','accepted'),
        (1,7,'56911111111','definite-failure','failed'),(4,7,'56911111111','official','accepted');`);
    const { rows } = await engine.query(sql, [7, ['56911111111'], 7]);
    assert.equal(rows.length, 4);
    assert.equal(rows.filter(row => row.status === 'failed').length, 1);
    assert.equal(rows.find(row => row.result_status === 'unknown').status, null);
  } finally { await engine.close(); }
});

function setup(serviceOverrides = {}) {
  const calls = [];
  const database = {
    normalizePhone: phone => String(phone).replace(/\D/g, ''),
    getSetting: async org => { assert.equal(org, 7); return 'Aceitunas verdes 500 g $3.700'; },
    getOrgById: async org => { assert.equal(org, 7); return { name: 'Negocio de prueba' }; },
    getProducts: async () => [
      { id: 10, title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: 20 },
      { id: 11, title: 'Aceitunas verdes · 500 g', price: 3700, stock: 12 },
      { id: 12, title: 'Queso fresco · 700 g', price: 10000, stock: 5 },
      { id: 13, title: 'Queso de cabra fresco', price: 7000, stock: 0 },
    ],
    getContact: async (org, phone) => { assert.equal(org, 7); return phone === '56999999999' ? null : { name: 'Ana', client_type: phone === '56922222222' ? 'empresa' : 'natural', opt_out: phone === '56933333333' }; },
    getPool: () => ({ query: async (sql, params) => {
      assert.match(sql, /organization_id = \$1/);
      assert.equal(params[0], 7);
      calls.push({ sql, params });
      return { rows: sql.includes('shopify_orders') ? [{ date: '2026-10-06T12:00:00Z', items: [{ title: 'JUMBO20', quantity: 1 }], status: 'PAID' }] : [] };
    } }),
    getMessagesByCustomerPhone: async (org, phone, limit, excludePersonal) => {
      assert.equal(org, 7); assert.equal(limit, 80); assert.equal(excludePersonal, true);
      return [{ direction: 'inbound', content: 'Gracias', created_at: '2026-10-06T12:00:00Z' }];
    },
  };
  const drafts = load('src/services/broadcast-drafts.js', {
    '../db/database': database,
    './ai-provider': { modelFor: tier => { assert.equal(tier, 'smart'); return 'configured-smart-model'; } },
    './customer-identity': { resolveCustomerPhones: async (_pool, org, phone) => { assert.equal(org, 7); return [phone]; } },
    ...serviceOverrides,
  });
  return { drafts, database, calls };
}

test('individual drafting uses scoped history and never queues or sends; unknown, business and opt-out contacts are excluded', async () => {
  const { drafts, calls } = setup();
  let generations = 0;
  const anthropic = { messages: { create: async request => {
    generations++;
    assert.equal(request.model, 'configured-smart-model');
    const payload = JSON.parse(request.messages[0].content);
    assert.equal(payload.cliente.compras.intervaloMedianoDias, null);
    assert.equal(payload.cliente.compras.pedidos[0].productos[0].cantidad, 1);
    assert.equal(payload.cliente.conversacionReciente[0].texto, 'Gracias');
    assert.equal(payload.cliente.phone, undefined);
    assert.match(request.system, /Nunca envías ni autorizas/);
    return { content: [{ type: 'tool_use', name: 'customer_draft', input: {
      decision: 'draft', message: 'Ana, ¿cómo te resultó tu bandeja? También tenemos aceitunas verdes.', reason: 'Una compra; consultar experiencia, sin asumir frecuencia.',
    } }] };
  } } };
  const result = await drafts.generateDrafts(7, { phones: ['56911111111', '56922222222', '56933333333', '56999999999'], instruction: 'Consulta reposición e incluye aceitunas.', audienceType: 'natural' }, anthropic);
  assert.equal(generations, 1);
  assert.equal(result.requiresApproval, true);
  assert.equal(result.drafts.filter(d => d.decision === 'skip').length, 3);
  assert.equal(result.drafts[0].message.includes('aceitunas'), true);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => /^SELECT/.test(call.sql)));
});

test('invalid inputs and malformed draft fields fail validation', () => {
  const { drafts } = setup();
  for (const body of [null, { instruction: 'ok', phones: [] }, { instruction: 'Oferta de mañana', phones: ['56911111111', '+56911111111'] },
    { instruction: 'Oferta de mañana', phones: ['phone; SELECT'] }, { instruction: 'Oferta de mañana', phones: Array(13).fill('56911111111') }]) {
    assert.throws(() => drafts.validateRequest(body));
  }
  for (const raw of [{ decision: 'draft', reason: 'bien', message: '{{nombre}}' }, { decision: 'send', reason: 'bien', message: 'Hola' },
    { decision: 'draft', reason: 'bien', message: '' }, { decision: 'draft', reason: 'bien', message: 'x'.repeat(1201) }]) {
    assert.throws(() => drafts.validateDraft(raw, {}));
  }
});

test('invalid AI responses omit only their recipients and leave valid drafts ready for review', async () => {
  const { drafts, database } = setup();
  const phones = Array.from({ length: 12 }, (_, index) => String(56910000100 + index));
  database.getContact = async (_org, phone) => ({ name: phone });
  const valid = { decision: 'draft', message: 'Hola, ¿quieres pedir huevos?', reason: 'Consulta de recompra.' };
  const toolResponse = input => ({ content: [{ type: 'tool_use', name: 'customer_draft', input }] });
  const invalidResponses = [
    [{ content: [{ type: 'text', text: 'Hola' }] }, 'ai_missing_draft'],
    [{ ...toolResponse(valid), stop_reason: 'max_tokens' }, 'ai_truncated_draft'],
    [toolResponse({ ...valid, decision: 'send' }), 'ai_invalid_decision'],
    [toolResponse({ ...valid, reason: ' ' }), 'ai_missing_reason'],
    [toolResponse({ ...valid, message: 'Hola {{nombre}}' }), 'ai_invalid_message'],
  ];
  const ai = { messages: { create: async request => {
    const { nombre } = JSON.parse(request.messages[0].content).cliente;
    return invalidResponses[phones.indexOf(nombre)]?.[0] ?? toolResponse(valid);
  } } };
  const request = { instruction: 'Consultar por la próxima compra.', phones };
  const result = await drafts.generateDrafts(7, request, ai);
  assert.equal(result.requiresApproval, true);
  assert.deepEqual(Array.from(result.drafts, draft => draft.phone), phones);
  invalidResponses.forEach(([, reasonCode], index) => {
    const draft = result.drafts[index];
    assert.equal(draft.decision, 'skip');
    assert.equal(draft.reasonCode, reasonCode);
    assert.ok(draft.reason);
    assert.equal(draft.message, undefined);
  });
  for (const draft of result.drafts.slice(invalidResponses.length)) {
    assert.equal(draft.decision, 'draft');
    assert.equal(draft.message, valid.message);
  }
  const single = await drafts.generateDrafts(7, { ...request, phones: [phones[0]] }, ai);
  assert.equal(single.drafts[0].reasonCode, 'ai_missing_draft');
});

test('campaign offers are validated before drafting and attached to each eligible chat', async () => {
  const { drafts, database } = setup();
  database.getProducts = async () => [{ id: 14, title: 'Caja Jumbo 100', price: 30000, unit_cost: 18000, min_margin_pct: 10 }];
  const offer = { product_id: '14', offer_price: 27500, expires_at: '2099-12-08T15:00', scope: { cap_units: 2 } };
  const body = { instruction: 'Presenta las ofertas configuradas.', phones: ['56911111111', '56911111112'], campaignOffers: [offer] };
  let calls = 0;
  const ai = { messages: { create: async request => {
    calls++;
    assert.deepEqual(JSON.parse(request.messages[0].content).ofertasConfiguradas, [{
      producto: 'Caja Jumbo 100', precioPorUnidad: 27500, venceHoraChile: '2099-12-08T15:00', topePorCliente: 2,
    }]);
    return { content: [{ type: 'tool_use', name: 'customer_draft', input: {
      decision: 'draft', reason: 'Oferta configurada', message: '¿Te interesa la caja Jumbo de 100 por $27.500?',
      offers: [{ product_id: '14', offer_price: 1 }],
    } }] };
  } } };
  await assert.rejects(drafts.generateDrafts(7, { ...body, campaignOffers: [{ ...offer, offer_price: 1 }] }, ai), /margen/);
  await assert.rejects(drafts.generateDrafts(7, { ...body, campaignOffers: [offer, offer] }, ai), /una por producto/);
  assert.equal(calls, 0);
  const result = await drafts.generateDrafts(7, body, ai);
  assert.equal(calls, 2);
  result.drafts.forEach((draft, index) => {
    assert.equal(draft.offers.length, 1);
    assert.equal(draft.offers[0].ok, true);
    assert.equal(draft.offers[0].fields.offer_price, 27500);
    assert.equal(draft.offers[0].fields.recipients.join(','), body.phones[index]);
  });
});

test('la campaña usa existencias vigentes aunque la instrucción mencione queso de cabra retirado', async () => {
  const { drafts } = setup();
  const ai = { messages: { create: async request => {
    const payload = JSON.parse(request.messages[0].content);
    assert.match(request.system, /única fuente de disponibilidad actual/);
    assert.ok(payload.catalogoProductos.some(product => product.title.includes('Queso fresco')));
    assert.ok(!payload.catalogoProductos.some(product => product.title.includes('de cabra')));
    return { content: [{ type: 'tool_use', name: 'customer_draft', input: {
      decision: 'draft', reason: 'Año Nuevo', message: 'Tenemos huevitos de campo, aceitunas y queso de cabra.',
    } }] };
  } } };
  const result = await drafts.generateDrafts(7, { phones: ['56911111111'],
    instruction: 'Ofrece huevos, aceitunas y queso de cabra.' }, ai);
  assert.equal(result.drafts[0].decision, 'skip');
  assert.equal(result.drafts[0].reasonCode, 'catalog_unavailable');
});

test('mixed campaigns attach only the offers for each customer type', async () => {
  const { drafts, database } = setup();
  database.getProducts = async () => [
    { id: 14, title: 'Caja familiar', price: 3000, unit_cost: 1000, min_margin_pct: 10 },
    { id: 15, title: 'Caja empresa', price: 3000, is_business: true, unit_cost: 1000, min_margin_pct: 10 },
  ];
  const phones = ['56911111111', '56922222222'];
  const campaignOffers = ['14', '15'].map(product_id => ({
    product_id, offer_price: 2000, expires_at: '2099-12-08', scope: 'all_units',
  }));
  const ai = { messages: { create: async request => {
    const context = JSON.parse(request.messages[0].content);
    const business = context.cliente.tipo === 'empresa';
    const title = business ? 'Caja empresa' : 'Caja familiar';
    assert.deepEqual(context.ofertasConfiguradas.map(offer => offer.producto), [title]);
    assert.deepEqual(context.catalogoProductos.map(product => product.title), [title]);
    return { content: [{ type: 'tool_use', name: 'customer_draft', input: {
      decision: 'draft', reason: 'Oferta configurada', message: `¿Te interesa la ${title} por $2.000?`, offers: [],
    } }] };
  } } };
  const body = { instruction: 'Presenta las ofertas configuradas.', phones, campaignOffers };
  const mixed = await drafts.generateDrafts(7, body, ai);
  assert.deepEqual(Array.from(mixed.drafts, draft => draft.offers[0].fields.product_id), ['14', '15']);
  const business = await drafts.generateDrafts(7, { ...body, campaignOffers: [campaignOffers[1]] }, ai);
  assert.equal(business.drafts[0].reasonCode, 'offer_audience');
  assert.equal(business.drafts[1].offers[0].fields.product_id, '15');
});

test('purchase cycle uses distinct Chile business dates and excludes cancelled orders', () => {
  const { drafts } = setup();
  const result = drafts.purchaseSummary([
    { date: '2026-10-19T01:00:00Z', status: 'PAID', items: [] }, // Chile: October 18
    { date: '2026-10-18T15:00:00Z', status: 'PAID', items: [] },
    { date: '2026-10-08T15:00:00Z', status: 'PAID', items: [] },
    { date: '2026-10-20T15:00:00Z', status: 'CANCELLED', items: [] },
  ], '2026-10-19');
  assert.equal(result.fechasDistintas, 2);
  assert.equal(result.ultimaCompra, '2026-10-18');
  assert.equal(result.intervaloMedianoDias, 10);
  assert.equal(result.diasDesdeCompra, 1);
});

test('old unanswered campaigns do not exclude a re-engagement draft, while a recent contact or explicit decline does', () => {
  const { drafts } = setup();
  const oldOutbound = drafts.messageSafety([], '2026-10-22', [{ result_status: 'accepted', created_at: '2026-10-03T15:00:00Z' }]);
  assert.equal(oldOutbound.unansweredRecentOutreach, false);
  assert.equal(oldOutbound.explicitDecline, false);

  const recentOutbound = drafts.messageSafety([], '2026-10-22', [{ result_status: 'accepted', created_at: '2026-10-21T15:00:00Z' }]);
  assert.equal(recentOutbound.unansweredRecentOutreach, true);

  const answeredOutreach = drafts.messageSafety([
    { direction: 'outbound', content: 'Oferta anterior', created_at: '2026-10-20T15:00:00Z' },
    { direction: 'outbound', content: 'Oferta reciente', created_at: '2026-10-21T15:00:00Z' },
    { direction: 'inbound', content: 'Hola, lo reviso', created_at: '2026-10-21T16:00:00Z' },
  ], '2026-10-22', [{ result_status: 'accepted', created_at: '2026-10-21T15:00:00Z' }]);
  assert.equal(answeredOutreach.unansweredRecentOutreach, false);

  const decline = drafts.messageSafety([{ direction: 'inbound', content: 'No gracias, no me escriban más.', created_at: '2026-09-01T15:00:00Z' }], '2026-10-22');
  assert.equal(decline.explicitDecline, true);
});

test('store campaign pause can protect only the same Chile business day', () => {
  const { drafts } = setup();
  const sameDay = [{ result_status: 'accepted', created_at: '2026-10-22T15:00:00Z' }];
  const previousDay = [{ result_status: 'accepted', created_at: '2026-10-21T15:00:00Z' }];
  assert.equal(drafts.messageSafety([], '2026-10-22', sameDay, 1).unansweredRecentOutreach, true);
  assert.equal(drafts.messageSafety([], '2026-10-22', previousDay, 1).unansweredRecentOutreach, false);
  assert.equal(drafts.messageSafety([], '2026-10-22', previousDay).unansweredRecentOutreach, true);
});

test('store settings validate and isolate the campaign pause', async () => {
  const saved = [];
  const router = load('src/routes/store-settings.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': {
      getSetting: async () => null,
      setSetting: async (orgId, key, value) => saved.push({ orgId, key, value }),
    },
  });
  let res = response();
  await handler(router, 'put', '/')({ orgId: 7, body: { campaign_recent_outreach_days: '0' } }, res);
  assert.equal(res.code, 400);
  assert.equal(saved.length, 0);
  res = response();
  await handler(router, 'put', '/')({ orgId: 7, body: { campaign_recent_outreach_days: '1' } }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(saved, [{ orgId: 7, key: 'campaign_recent_outreach_days', value: '1' }]);
});

test('approval binds exact message, recipient and order; generation cannot authorize', async () => {
  const { drafts } = setup();
  const items = [{ phone: '56911111111', message: 'Hola Ana, ¿necesitas huevos?' }];
  const approval = { confirmed: true, fingerprint: drafts.fingerprint(items) };
  assert.doesNotThrow(() => drafts.validateApproval(items, approval));
  assert.throws(() => drafts.validateApproval(items, { ...approval, confirmed: false }));
  assert.throws(() => drafts.validateApproval([{ ...items[0], message: 'Otro precio' }], approval));
  assert.throws(() => drafts.validateApproval([{ ...items[0], phone: '56922222222' }], approval));
  const ui = await import('../../frontend/src/utils/broadcast-drafts.mjs');
  const entries = items.map(item => ({ item }));
  assert.equal(await ui.reviewFingerprint(entries), approval.fingerprint);
  assert.equal(ui.canApproveDrafts({ entries }, new Set()), false);
  assert.equal(ui.canApproveDrafts({ entries }, new Set([0])), true);
  const edited = ui.editReviewedEntry({ entries }, 0, 'Texto corregido');
  assert.notEqual(await ui.reviewFingerprint(edited.entries), approval.fingerprint);
  assert.equal(edited.entries[0].item.message, edited.entries[0].previewText);
});

test('generate route preserves role guard and returns drafts without starting a campaign', async () => {
  const { drafts } = setup();
  let generated = 0;
  let checked = 0;
  const router = load('src/routes/reengagement.js', {
    '@anthropic-ai/sdk': class {},
    '../middleware/auth': { requireAuth: noop, requireRole: (...roles) => { assert.deepEqual(roles, ['owner', 'admin', 'supervisor']); checked++; return noop; } },
    '../services/commercial': { assertModule: async (org, module) => { assert.equal(org, 7); assert.equal(module, 'marketing'); } },
    '../services/broadcast-drafts': { ...drafts, generateDrafts: async (org) => { assert.equal(org, 7); generated++; return { drafts: [], requiresApproval: true }; } },
  });
  let res = response();
  await handler(router, 'post', '/generate')({ orgId: 7, body: { phones: ['bad'], instruction: 'Oferta de mañana' } }, res);
  assert.equal(res.code, 400); assert.equal(generated, 0);
  res = response();
  await handler(router, 'post', '/generate')({ orgId: 7, body: { phones: ['56911111111'], instruction: 'Oferta de mañana' } }, res);
  assert.equal(res.code, 200); assert.equal(generated, 1); assert.equal(checked, 1);
  assert.equal(res.body.requiresApproval, true);
});

test('instruction campaigns reject unapproved or changed texts, isolate tenants and enqueue only the authorized snapshot', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const engine = new PGlite();
  const { drafts } = setup();
  try {
    await engine.exec(`CREATE TABLE broadcast_campaigns (id BIGINT PRIMARY KEY, organization_id INT, total_count INT,
      sending_provider TEXT, sending_channel_id INT, server_managed BOOLEAN DEFAULT FALSE, status TEXT DEFAULT 'processing',
      pacing_settings JSONB, completed_at TIMESTAMPTZ, test_mode BOOLEAN DEFAULT FALSE);
      CREATE TABLE broadcast_jobs (id SERIAL, campaign_id BIGINT, organization_id INT, position INT, item JSONB,
        state TEXT DEFAULT 'pending', result JSONB);
      CREATE TABLE broadcast_campaign_recipients(campaign_id BIGINT, organization_id INT, destination_phone TEXT,
        original_phone TEXT, contact_name TEXT, template_name TEXT, result_status TEXT, error_message TEXT);
      INSERT INTO broadcast_campaigns(id,organization_id,total_count,sending_provider,sending_channel_id,pacing_settings)
      VALUES(1,7,1,'evolution',3,'{"generationMode":"instruction"}');`);
    const pool = { query: (...args) => engine.query(...args), connect: async () => ({ query: (...args) => engine.query(...args), release() {} }) };
    const router = load('src/routes/reengagement.js', {
      '@anthropic-ai/sdk': class {}, '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
      '../db/database': { getPool: () => pool, normalizePhone: phone => phone },
      '../services/broadcast-sender': { resolveSender: async () => ({}) },
      '../services/broadcast-drafts': drafts,
    });
    const start = handler(router, 'post', '/campaigns/1/start');
    const items = [{ phone: '56911111111', message: 'Ana, ¿te sirven los huevos mañana?', contactName: 'Ana' }];
    const req = { orgId: 7, userId: 2, params: { id: 1 }, body: { items } };
    let res = response(); await start(req, res); assert.equal(res.code, 409);
    res = response(); await start({ ...req, orgId: 8 }, res); assert.equal(res.code, 404);
    const approval = { confirmed: true, fingerprint: drafts.fingerprint(items) };
    res = response(); await start({ ...req, body: { items: [{ ...items[0], message: 'Texto cambiado' }], approval } }, res);
    assert.equal(res.code, 409);
    res = response(); await handler(router, 'post', '/send-bulk')({ ...req, body: { items, campaignId: 1 } }, res);
    assert.equal(res.code, 409);
    assert.equal((await engine.query('SELECT * FROM broadcast_jobs')).rows.length, 0);
    res = response(); await start({ ...req, body: { items, approval } }, res); assert.equal(res.code, 200, JSON.stringify(res.body));
    res = response(); await start({ ...req, body: { items, approval } }, res); assert.equal(res.code, 200);
    const jobs = (await engine.query('SELECT * FROM broadcast_jobs')).rows;
    assert.equal(jobs.length, 1); assert.equal(jobs[0].item.message, items[0].message);
    const campaign = (await engine.query('SELECT * FROM broadcast_campaigns')).rows[0];
    assert.equal(campaign.pacing_settings.approval.approvedBy, 2);
    assert.equal(campaign.pacing_settings.approval.fingerprint, approval.fingerprint);
    res = response(); await handler(router, 'post', '/campaigns/1/stop')(req, res);
    assert.equal(res.body.campaign.status, 'interrupted');

    await engine.exec(`INSERT INTO broadcast_campaigns
      (id, organization_id, total_count, sending_provider, sending_channel_id, pacing_settings, server_managed, status, test_mode)
      VALUES
        (2,7,2,'evolution',4,'{"generationMode":"instruction"}',FALSE,'processing',FALSE),
        (3,7,1,'evolution',3,'{"generationMode":"instruction"}',FALSE,'processing',FALSE),
        (4,8,1,'evolution',3,'{"generationMode":"instruction"}',TRUE,'processing',FALSE),
        (5,7,1,'kapso',NULL,'{}',TRUE,'processing',FALSE),
        (6,7,1,'evolution',3,'{"generationMode":"instruction"}',TRUE,'processing',TRUE);
      INSERT INTO broadcast_jobs (campaign_id, organization_id, position, item, state) VALUES
        (4,8,1,'{"phone":"56922222222"}','pending'),
        (5,7,1,'{"phone":"56933333333"}','processing'),
        (6,7,1,'{"phone":"56922222222"}','pending');`);
    const launch = async (id, batch) => {
      const result = response();
      await handler(router, 'post', `/campaigns/${id}/start`)({ ...req, params: { id }, body: {
        items: batch, approval: { confirmed: true, fingerprint: drafts.fingerprint(batch) },
      } }, result);
      assert.equal(result.code, 200, JSON.stringify(result.body));
      return result.body;
    };
    const otherOrgTest = { phone: '56922222222', message: 'Oferta nueva' };
    const mixed = await launch(2, [...items, otherOrgTest]);
    assert.deepEqual([mixed.enqueued, mixed.excludedQueued], [2, 0]);
    assert.equal(mixed.campaign.status, 'processing');
    const allBusy = await launch(3, [{ phone: '56933333333', message: 'Segunda oferta' }]);
    assert.deepEqual([allBusy.enqueued, allBusy.excludedQueued], [0, 1]);
    assert.equal(allBusy.campaign.status, 'completed');
    assert.deepEqual([(await launch(3, [])).excludedQueued, (await launch(2, [])).enqueued], [1, 2]);
    const { rows: queuedJobs } = await engine.query(`SELECT campaign_id::int, position, state, result
      FROM broadcast_jobs WHERE campaign_id IN (2, 3) ORDER BY campaign_id, position`);
    assert.deepEqual(queuedJobs.map(job => [job.campaign_id, job.position, job.state, job.result?.skipped || false]),
      [[2, 1, 'pending', false], [2, 2, 'pending', false], [3, 1, 'done', true]]);
    const { rows: audit } = await engine.query(`SELECT destination_phone, result_status
      FROM broadcast_campaign_recipients ORDER BY destination_phone`);
    assert.deepEqual(audit, [{ destination_phone: '56933333333', result_status: 'skipped' }]);
  } finally { await engine.close(); }
});

test('drafts are checked against the operator price table and get the NO opt-out', () => {
  const { reviewDraftAgainstInstruction } = load('src/services/broadcast-drafts.js', {
    '@anthropic-ai/sdk': class {},
  });
  const instruction = 'Totales: XL 30 cafés: 1 $12.990, 2 $23.800, 3 $32.500. Jumbo 20 cafés: 1 $10.990, 2 $20.100, 3 $27.500. Una pregunta al final y la oferta de NO.';
  const base = { decision: 'draft', reason: 'ok', phone: '569', name: 'A' };
  const wrong = reviewDraftAgainstInstruction({ ...base, message: 'Hola, las 2 bandejas de XL cafés de 30 te quedan en $25.000 (ahorras $4.980). ¿Repetimos?' }, instruction);
  assert.equal(wrong.warnings.length, 2);
  assert.match(wrong.reason, /\$23\.800/);
  assert.match(wrong.reason, /\$2\.180/);
  assert.match(wrong.message, /responde NO\.$/);
  const right = reviewDraftAgainstInstruction({ ...base, message: 'Hola, 3 bandejas Jumbo cafés de 20 te quedan en $27.500 (ahorras $5.470). ¿Te preparo 3? Si no quieres más mensajes, responde NO.' }, instruction);
  assert.equal(right.warnings.length, 0);
  assert.equal(right.reason, 'ok');
  assert.equal(reviewDraftAgainstInstruction({ ...base, decision: 'skip' }, instruction).decision, 'skip');
});

test('only explicit requests to stop messaging are permanent exclusions', () => {
  const { drafts } = setup();
  for (const content of ['No gracias', 'Por ahora no', 'Te aviso cuando se acaben']) {
    const safety = drafts.messageSafety([{ direction: 'inbound', content, created_at: '2026-10-21T15:00:00Z' }], '2026-10-22');
    assert.equal(safety.explicitDecline, false, content);
  }
  const optOut = drafts.messageSafety([{ direction: 'inbound', content: 'No quiero más mensajes', created_at: '2026-10-21T15:00:00Z' }], '2026-10-22');
  assert.equal(optOut.explicitDecline, true);
});

test('repurchase uses AI only for eligible recipients and binds the delivery used in the draft', async () => {
  const phone = '56911111111';
  const blocked = '56922222222';
  const deliveryAt = '2026-10-01T15:00:00.000Z';
  const { drafts } = setup({ './egg-repurchase': { readForStore: async (_pool, orgId, options) => {
    assert.equal(orgId, 7);
    assert.equal(options.refresh, true);
    return { dashboard: { queue: [
      { phone, name: 'Ana', lastDelivery: '2026-10-01', product: 'Huevos XL, bandeja de 30', deliveryAt },
      { phone: blocked, holdReason: 'order' },
    ] } };
  } } });
  let calls = 0;
  const ai = { messages: { create: async request => {
    calls++;
    const context = JSON.parse(request.messages[0].content).cliente;
    assert.equal(context.ultimaEntregaDeHuevos.productos, 'Huevos XL, bandeja de 30');
    return { content: [{ type: 'tool_use', name: 'customer_draft', input: {
      decision: 'draft', message: 'Hola Ana, ¿te gustaría volver a pedir huevos XL?', reason: 'Consulta de recompra.',
    } }] };
  } } };
  const request = { phones: [phone, blocked], contextSource: 'repurchase_ai', instruction: 'Consultar por una nueva compra.' };
  const result = await drafts.generateDrafts(7, request, ai);
  assert.equal(calls, 1);
  assert.equal(result.drafts[0].repurchaseDeliveryAt, deliveryAt);
  assert.equal(result.drafts[1].reasonCode, 'repurchase_unavailable');
  await assert.rejects(drafts.generateDrafts(7, request, { messages: { create: async () => { throw Error('AI unavailable'); } } }), /AI unavailable/);
});
