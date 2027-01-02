const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');
const policy = require('../src/services/order-input-policy');
const agent = load('src/services/agents/orders.js', { '../ai-provider': {} });
const draft = () => ({
  customer_name: 'Cliente de prueba', address: 'Calle de prueba 123', city: 'La Serena',
  delivery_date: '2099-01-01',
  items: [{ product_name: 'Huevos XL cafés · Bandeja de 30', quantity: 1 }],
});

const categoryCatalog = [
  { id: 71, title: 'Huevos M cafés · Bandeja de 30', price: 8990, stock: 20 },
  { id: 72, title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: 20 },
  { id: 73, title: 'Huevos XL mixtos · Bandeja de 30', price: 11990, stock: 20 },
  { id: 74, title: 'Huevos M cafés · Caja de 180', price: 29990, stock: 3 },
  { id: 75, title: 'Queso fresco · pieza de 700 g', price: 10000, stock: 10 },
  { id: 76, title: 'Queso de cabra fresco pasteurizado · pieza de 900 g', price: 7000, stock: 0, active: false },
  { id: 77, title: 'Aceitunas negras · 500 g', price: 4500, stock: 10 },
];
const basketWithOlives = [{ product_name: categoryCatalog[6].title, quantity: 2 }];

for (const scenario of [
  { name: 'Marcela responde al saludo de campaña', turns: ['Si necesitamos huevos'], replies: [/formato.+bandeja.+caja/i], extractLegacy: true },
  { name: 'huevos en varios turnos', turns: ['Huevos', 'Bandeja', 'M', '2'], replies: [/formato/i, /calibre.+M.+XL/i, /M cafés.+Cuántas/i, /17\.980/], selected: [[categoryCatalog[0].title, 2]] },
  { name: 'huevos con formato y cantidad ya indicados', turns: ['Quiero 2 bandejas de huevos', 'XL', 'Mixtas'], replies: [/calibre/i, /color.+cafés.+mixtos/i, /23\.980/], selected: [[categoryCatalog[2].title, 2]] },
  { name: 'huevos con color sin calibre', turns: ['Necesito huevos cafés', 'Caja', '1'], replies: [/formato/i, /Caja de 180.+Cuántas/i, /29\.990/], selected: [[categoryCatalog[3].title, 1]] },
  { name: 'huevos de una sola variante', products: [categoryCatalog[0]], turns: ['Necesito huevitos', 'Una'], replies: [/M cafés.+Cuántas/i, /8\.990/], selected: [[categoryCatalog[0].title, 1]] },
  { name: 'queso fresco actual', turns: ['Quiero queso', 'Dos piezas'], replies: [/Queso fresco.+Cuántas/i, /20\.000/], selected: [[categoryCatalog[4].title, 2]] },
  { name: 'pedido conjunto con aceitunas', basket: basketWithOlives, turns: ['Agrega queso', 'Una pieza'], replies: [/Queso fresco.+Cuántas/i, /19\.000/], selected: [[categoryCatalog[6].title, 2], [categoryCatalog[4].title, 1]] },
  { name: 'queso de cabra retirado sin sustituir automáticamente', basket: basketWithOlives, turns: ['Quiero queso de cabra'], replies: [/queso de cabra (?:no está disponible|disponible).+Queso fresco/i], selected: [[categoryCatalog[6].title, 2]] },
  { name: 'dos quesos activos piden solo variedad', products: [...categoryCatalog, { id: 78, title: 'Queso mantecoso · pieza de 500 g', price: 8000, stock: 3 }], turns: ['Quiero 2 quesos', 'Mantecoso'], replies: [/tipo.+fresco.+mantecoso/i, /16\.000/], selected: [['Queso mantecoso · pieza de 500 g', 2]] },
  { name: 'consulta de pago intercalada conserva selección y pedido', basket: basketWithOlives, turns: ['Agrega queso', '¿Puedo pagar por transferencia?', '1'], replies: [/Queso fresco.+Cuántas/i, /transferencia/i, /19\.000/], selected: [[categoryCatalog[6].title, 2], [categoryCatalog[4].title, 1]] },
  { name: 'confirmación genérica con queso aún por definir', basket: basketWithOlives, turns: ['Agrega queso', 'Sí, confirmo'], replies: [/Queso fresco.+Cuántas/i, /producto que falta/i], selected: [[categoryCatalog[6].title, 2]] },
]) {
  test('catálogo en el chat: ' + scenario.name, async () => {
    const sentCampaign = { direction: 'outbound', content: '¡Feliz Año Nuevo! ¿Reservas huevitos de campo, aceitunas o queso de cabra?' };
    const history = [sentCampaign];
    const options = { state: scenario.basket ? 'collecting_order' : 'interested', trackState: true, history,
      products: scenario.products || categoryCatalog,
      draft: { ...draft(), items: scenario.basket || [] },
      ...(scenario.extractLegacy && { extract: previous => ({ ...previous, items: [{ name: 'Huevos de campo', quantity: 1 }] }) }) };
    const { pipeline, calls, currentDraft } = fixture(options);
    for (const [index, message] of scenario.turns.entries()) {
      history.push({ direction: 'inbound', content: message });
      const result = await pipeline.processMessage(7, 91, message, null, { now: '2027-01-02T12:30:00Z' });
      assert.match(result.response, scenario.replies[index]);
      assert.doesNotMatch(result.response, /pedido confirmado/i);
      history.push({ direction: 'outbound', content: result.response });
    }
    assert.equal(calls.orders.length, 0);
    assert.equal(calls.claims, 0);
    const saved = currentDraft();
    assert.equal(saved.address, options.draft.address);
    if (scenario.selected) assert.deepEqual(saved.items.map(item => [item.product_name, item.quantity]), scenario.selected);
  });
}

for (const channel of ['instagram', 'facebook', 'whatsapp']) {
  test(`${channel}: confirmar y reiterar indicaciones revisadas crea una sola orden sin derivar`, async () => {
    const history = [];
    const notes = 'PRUEBA INTERNA, NO PREPARAR, NO COBRAR NI DESPACHAR. Pago en efectivo al recibir.';
    const f = fixture({ channel, history, draft: { ...draft(), customer_phone: '56911111111', notes },
      extract: (previous, count) => count === 1 ? previous : { ...previous, notes: '', customer_name: 'Nombre antiguo' } });
    const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
    history.push({ direction: 'outbound', content: review.response });
    const result = await f.pipeline.processMessage(7, 91, 'Sí, todo correcto. Confirmo este pedido de prueba. No preparar, cobrar ni despachar.');
    assert.equal(f.calls.orders.length, 1);
    assert.equal(f.calls.extractions, 1);
    assert.ok(f.calls.orders[0].note.includes(notes));
    assert.equal(f.calls.orders[0].customerName, 'Cliente de prueba');
    assert.equal(result.switchToHuman, undefined);
    assert.equal(result.newState, 'confirmed');
    assert.match(result.response, /DR-812/);
  });
}

test('Instagram retoma la bandeja citada, pide cantidad y conserva el precio al confirmar', async () => {
  const title = 'Huevos XL cafés · Bandeja de 30';
  const quote = { created_at: '2026-11-10T15:38:00Z', direction: 'outbound', content: 'Hoy estamos despachando.\nBandejas XL 30 UNIDADES $7.000' };
  const history = [{ direction: 'inbound', whatsapp_message_id: 'social:instagram:reply', content: 'Te dejo ubicación?' }];
  const pool = { query: async sql => ({ rows: sql.includes('AS reply_id') ? [{ ...quote, reply_id: 'reply', parent_id: 'promo', thread_id: 12 }] : [] }) };
  const options = { channel: 'instagram', state: 'exploring', draft: {}, history, pool, webPricing: true,
    extract: previous => ({ ...previous, ...draft(), customer_phone: '56911111111', items: [{ product_name: title, quantity: 2 }] }) };
  const f = fixture(options);
  const turn = text => f.pipeline.processMessage(7, 91, text, null, { now: '2026-11-10T20:20:00Z' });
  const ask = await turn(history[0].content);
  assert.match(ask.response, /Cuántas bandejas XL de 30.+7\.000/);
  assert.equal(f.calls.extractions, 0);
  const answer = 'Dos bandejas. Mi dirección es Calle de prueba 123, La Serena.';
  history.push({ direction: 'outbound', content: ask.response }, { direction: 'inbound', content: answer });
  options.state = 'interested';
  const review = await turn(answer);
  assert.match(review.response, /14\.000/);
  assert.equal(f.calls.orders.length, 0);
  history.push({ direction: 'outbound', content: review.response }, { direction: 'inbound', content: 'Sí, todo correcto' });
  options.state = 'collecting_order';
  await turn(history.at(-1).content);
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].items[0].price, 7000);
  assert.equal(f.calls.orders[0].items[0].quantity, 2);
});

test('reiterar indicaciones conserva revisión enviada, precio, stock y bloqueo de duplicados', async () => {
  for (const scenario of ['reviewNotSent', 'priceChanged', 'outOfStock', 'duplicate', 'failSave']) {
    const history = [];
    const products = [{ id: 7, title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: 20 }];
    const f = fixture({ history, products, duplicate: scenario === 'duplicate', failSave: scenario === 'failSave',
      draft: { ...draft(), notes: 'No tocar el timbre.' } });
    const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
    if (scenario !== 'reviewNotSent') history.push({ direction: 'outbound', content: review.response });
    if (scenario === 'priceChanged') products[0].price = 14990;
    if (scenario === 'outOfStock') products[0].stock = 0;
    const result = await f.pipeline.processMessage(7, 91, 'Confirmo el pedido. No tocar el timbre.');
    assert.equal(f.calls.orders.length, 0, scenario);
    assert.doesNotMatch(result.response || '', /¡Pedido confirmado!/, scenario);
  }
});

test('una indicación nueva junto a la confirmación se revisa antes de crear el pedido', async () => {
  const history = [];
  const f = fixture({ history, draft: { ...draft(), notes: 'No tocar el timbre.' },
    extract: (previous, count) => count === 1 ? previous : { ...previous, notes: 'Llamar antes de llegar.' } });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const result = await f.pipeline.processMessage(7, 91, 'Confirmo el pedido. Llamar antes de llegar.');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.extractions, 2);
  assert.match(result.response, /Llamar antes de llegar/);
  assert.equal(result.switchToHuman, undefined);
});

test('Ok . aprueba un resumen vigente aunque el cliente compre más adelante una cantidad adicional', async () => {
  const history = [{ direction: 'inbound', content: 'Quiero 2 porfavor más adelante compro más' }];
  const { pipeline, calls } = fixture({ history });
  const review = await pipeline.processMessage(7, 91, 'Calle de prueba 123, La Serena');
  history.push({ direction: 'outbound', content: review.response }, { direction: 'inbound', content: 'Ok .' });
  const result = await pipeline.processMessage(7, 91, 'Ok .');
  assert.equal(calls.orders.length, 1);
  assert.equal(calls.extractions, 1);
  assert.equal(result.orderCreated.orderId, 812);
  assert.ok(!calls.states.some(([, state]) => state === 'future_interest'));
});

for (const { label, message, previous, quantity } of [
  {
    label: 'pedido en un mensaje con dirección',
    message: 'Necesito huevos para la casa\n1 bandeja mixta L\nCalle de prueba 123 Milagro 2',
    previous: [], quantity: 1,
  },
  {
    label: 'selección de calibre, color y dirección en turnos separados',
    message: 'Calle de prueba 123, La Serena',
    previous: ['Que precio sale la bandeja de 30 huebo', '2 de 30 grandes L $7992', 'Mixtos'],
    quantity: 2,
  },
]) {
  test(`confirmación de un pedido sin fecha: ${label}`, async () => {
    const history = previous.map(content => ({ direction: 'inbound', content, created_at: '2026-12-29T13:46:00Z' }));
    const product = 'Huevos L mixtos · Bandeja de 30';
    const current = { ...draft(), delivery_date: undefined, items: [{ product_name: product, quantity }] };
    const options = { history, draft: current, webPricing: true, products: [{ id: 7, title: product, price: 7992, stock: 20, active: true }] };
    const { pipeline, calls } = fixture(options);
    const review = await pipeline.processMessage(7, 91, message, null, { now: '2026-12-29T13:48:00Z' });
    assert.equal(calls.orders.length, 0);
    assert.doesNotMatch(review.response, /Fecha solicitada/);
    assert.match(review.response, /Si no respondes en 5 minutos/);
    assert.equal(review.promptVersion, 'order-review-auto-confirm-5min');
    history.push({ id: 151, direction: 'outbound', content: review.response });
    const autoConfirmReview = { messageId: 151, version: review.promptVersion, draft: JSON.stringify(calls.states.at(-1)[2]) };
    const result = await pipeline.processMessage(7, 91, 'Confirmo el pedido', null,
      { now: '2026-12-29T13:53:00Z', autoConfirmReview });
    assert.equal(calls.orders.length, 1);
    assert.equal(calls.orders[0].items[0].quantity, quantity);
    assert.equal(calls.claimOptions.autoConfirmReview.messageId, 151);
    assert.equal(result.orderCreated.orderId, 812);
  });
}

for (const message of ['Si confirmar', 'Sí, confirmar', 'Sí, por favor confirma mi pedido',
  'Sí, confírmalo por favor', 'Dale, confirma el pedido', 'Ok confirmar pedido', 'Sí confirmar, gracias',
  'Todo bien', 'Todo ok', 'Esta correcto', 'Sí correcto', 'Si correcto\nGracias',
  'Si es correcto', 'Sí, es correcto.', 'Sí es correcto\nGracias', 'Bu\nBueno', 'Bu\r\nBueno, gracias',
  'Sí, necesito me lo envíen\nPor favor', 'Está todo correcto', 'Dale perfecto']) {
  test(`confirmación habitual cierra el resumen enviado sin reinterpretarlo: ${message}`, async () => {
    const history = [];
    const f = fixture({ history, extract: (previous, count) => count === 1 ? previous : {
      ...previous, items: [{ ...previous.items[0], quantity: 3 }],
    } });
    const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
    history.push({ direction: 'outbound', content: review.response });
    const result = await f.pipeline.processMessage(7, 91, message);
    assert.equal(f.calls.orders.length, 1);
    assert.equal(f.calls.extractions, 1);
    assert.equal(f.calls.orders[0].items[0].quantity, 1);
    assert.equal(f.calls.orders[0].organizationId, 7);
    assert.match(result.response, /DR-812/);
  });
}

for (const [initial, size, approved, quantity] of [
  ['Necesito huevos para la casa\n1 bandeja mixta\nCalle de prueba 4182 Milagro 2', 'L', 'Si confirmar', 1],
  ['Quiero una bandeja mixta de 30', 'Tamaño XL', 'Sí, confírmalo', 1],
  ['Dos bandejas de 30 cafés', 'Medianos', 'Ok confirmar pedido', 2],
  ['1 bandeja mixta', 'XL', 'Confirmo el pedido', 1],
]) test(`pregunta el calibre antes del resumen y del plazo: ${size}, ${quantity} bandejas`, async () => {
  const now = '2026-12-29T23:32:00Z';
  const history = [];
  const products = [
    { id: 7, sku: 'DR-EGG-V2-L-30-MIXTO', title: 'Huevos L mixtos · Bandeja de 30', price: 7992, stock: 20 },
    { id: 8, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', price: 9592, stock: 20 },
    { id: 9, sku: 'DR-EGG-V2-M-30-CAFE', title: 'Huevos M cafés · Bandeja de 30', price: 7192, stock: 20 },
    { id: 10, sku: 'DR-EGG-V2-L-30-CAFE', title: 'Huevos L cafés · Bandeja de 30', price: 8792, stock: 20 },
    { id: 11, sku: 'DR-EGG-V2-XL-20-MIXTO', title: 'Huevos XL mixtos · Bandeja de 20', price: 7192, stock: 20 },
  ];
  const f = fixture({ history, webPricing: true, state: 'interested', trackState: true, draft: {}, products,
    extract: () => ({ ...draft(), delivery_date: undefined, items: [{ product_name: products[0].title, quantity }] }),
  });
  const turn = async content => {
    history.push({ direction: 'inbound', content, created_at: now });
    const result = await f.pipeline.processMessage(7, 91, content, null, { now });
    history.push({ direction: 'outbound', content: result.response, created_at: now });
    return result;
  };
  const clarification = await turn(initial);
  assert.match(clarification.response, /Que tamaño|Qué tamaño/i);
  assert.equal(clarification.promptVersion, undefined);
  assert.doesNotMatch(clarification.response, /Todo correcto|5 minutos/i);
  assert.equal(f.calls.states.at(-1)[2].items.length, 0);
  const earlyApproval = await turn('Sí confirmar');
  assert.match(earlyApproval.response, /qué tamaño/i);
  assert.equal(earlyApproval.promptVersion, undefined);
  assert.equal(f.calls.orders.length, 0);
  let review = await turn(size);
  if (initial === '1 bandeja mixta') {
    assert.match(review.response, /20 o la de 30/);
    assert.equal(review.promptVersion, undefined);
    review = await turn('30');
  }
  assert.match(review.response, /¿Todo correcto\?/);
  assert.equal(review.promptVersion, 'order-review-auto-confirm-5min');
  assert.equal(f.calls.orders.length, 0);
  const confirmed = await turn(approved);
  assert.equal(confirmed.orderCreated.orderId, 812);
  assert.equal(f.calls.orders[0].items[0].quantity, quantity);
  assert.equal(f.calls.orders.length, 1);
});

test('las nuevas afirmaciones no aceptan condiciones, preguntas ni cambios', () => {
  for (const message of ['¿Sí confirmar?', 'Sí confirmar si llega mañana',
    'Sí confirmar pero agrega otra bandeja', 'No confirmar', 'Sí confirmar el teléfono',
    'Sí confirmar. Cancela el pedido', 'Todo bien pero cambia a dos', 'Todo ok pero cambia a dos', '¿Todo ok?', 'Está correcto?', 'Si correcto pero no lo envíes',
    'Sí necesito que lo envíen mañana', 'Si esta dirección', 'Si necesito que llegue hoy',
    'Todo bien si llega mañana', 'Gracias', 'Por favor',
    '¿Sí es correcto?', 'Sí es correcto pero cambia la dirección',
    '¿Sí confirmar?', 'Sí confirmar si llega mañana', 'Sí confirmar pero agrega otra bandeja',
    'No confirmar', 'Sí confirmar el teléfono', 'Sí confirmar. Cancela el pedido',
    'Sí es correcto si llega mañana', 'Sí es correcto, agrega otra bandeja',
    'No, no es correcto', 'Sí es correcto el teléfono', 'Bu', 'Bu Bueno',
    'No\nBu\nBueno', 'Bu?\nBueno', 'Bu\n¿Bueno?', 'Bu\nBueno si llega mañana',
    'Bu\nBueno\ncambia la cantidad', 'Bu\nDale', 'Bueno\nBu']) {
    assert.equal(agent.isOrderConfirmed('ORDEN_CONFIRMADA', message, draft()), false, message);
  }
});

for (const message of ['Me han enviado 6 veces el mismo mensaje', 'Respondo y me vuelven a enviar lo mismo']) {
  test(`reclamo por repetición conserva borrador y deriva sin otro resumen: ${message}`, async () => {
    const f = fixture();
    const result = await f.pipeline.processMessage(7, 91, message);
    assert.equal(f.calls.orders.length, 0);
    assert.equal(f.calls.extractions, 0);
    assert.equal(result.switchToHuman, true);
    assert.doesNotMatch(result.response, /Revisa el resumen|¿Todo correcto/);
  });
}

test('pregunta de pago se responde sin repetir y permite una sola confirmación posterior', async () => {
  const history = [];
  const f = fixture({ history, settings: { payment_info: 'Banco de prueba: cuenta ficticia' },
    extract: (previous, count) => count === 1 ? previous : { ...previous, address: 'Otra calle 456' } });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const reply = await f.pipeline.processMessage(7, 91, 'Puedo transferir?');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.extractions, 1);
  assert.match(reply.response, /transferencia/i);
  assert.doesNotMatch(reply.response, /Revisa el resumen|📦/);
  history.push({ direction: 'outbound', content: reply.response });
  const result = await f.pipeline.processMessage(7, 91, 'Todo bien');
  assert.equal(f.calls.orders.length, 1);
  assert.match(result.response, /DR-812/);
});

test('un fragmento solo pide aclaración y su corrección posterior cierra el mismo pedido', async () => {
  const history = [];
  const f = fixture({ history, extract: (previous, count) => {
    assert.equal(count, 1, 'el fragmento y la aprobación conservan los datos revisados');
    return previous;
  } });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const reminder = await f.pipeline.processMessage(7, 91, 'Bu');
  assert.match(reminder.response, /¿Confirmas el pedido/);
  assert.equal(reminder.switchToHuman, undefined);
  assert.equal(f.calls.claims, 0);
  history.push({ direction: 'outbound', content: reminder.response });
  const confirmation = await f.pipeline.processMessage(7, 91, 'Bueno');
  assert.equal(confirmation.newState, 'confirmed');
  assert.equal(f.calls.orders.length, 1);
});

test('acepta una aprobación explícita del pedido después de un agradecimiento', async () => {
  const history = [];
  const f = fixture({ history });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const reminder = await f.pipeline.processMessage(7, 91, 'Muchas gracias.');
  assert.equal(f.calls.orders.length, 0);
  assert.match(reminder.response, /¿Confirmas el pedido/);
  history.push({ direction: 'outbound', content: reminder.response });

  const extractions = f.calls.extractions;
  const confirmation = await f.pipeline.processMessage(7, 91, 'El pedido realizado está bien, nada que cambiar.');
  assert.equal(f.calls.extractions, extractions);
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].items[0].quantity, 1);
  assert.equal(confirmation.switchToHuman, undefined);
  assert.equal(confirmation.newState, 'confirmed');
  assert.match(confirmation.response, /DR-812/);
});

test('una respuesta ambigua no repite el resumen ni crea una orden; insistir deriva', async () => {
  const history = [];
  const f = fixture({ history });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const reminder = await f.pipeline.processMessage(7, 91, 'Mmm no sé');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(reminder.switchToHuman, undefined);
  assert.match(reminder.response, /¿Confirmas el pedido/);
  assert.doesNotMatch(reminder.response, /Revisa el resumen|📦/);
  history.push({ direction: 'outbound', content: reminder.response });
  const result = await f.pipeline.processMessage(7, 91, 'No entiendo');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.switchToHuman, true);
  assert.doesNotMatch(result.response, /Revisa el resumen|📦/);
});

test('una consulta de queso conserva el resumen hasta recibir el OK del pedido', async () => {
  const history = [];
  const f = fixture({ history });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const question = 'Si, consulta tienen quesos?';
  history.push({ direction: 'inbound', content: question });
  const pending = await f.pipeline.processMessage(7, 91, question);
  assert.match(pending.response, /no tenemos quesos disponibles/i);
  assert.equal(pending.promptVersion, undefined);
  assert.equal(pending.switchToHuman, undefined);
  assert.equal(f.calls.orders.length, 0);
  history.push({ direction: 'outbound', content: pending.response });

  const confirmation = await f.pipeline.processMessage(7, 91, 'Ok con el pedido');
  assert.equal(confirmation.orderCreated.orderId, 812);
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.extractions, 1);
});

test('acepta el OK explícito con una consulta aparte y rechaza cambios o condiciones', () => {
  for (const message of ['Esta ok el pedido', 'Ok con el pedido, ¿tienen queso de cabra?']) {
    assert.equal(agent.isOrderConfirmed('', message, draft()), true, message);
  }
  for (const message of ['Sí, ¿tienen queso de cabra?', 'Ok si tienen queso de cabra',
    'Ok con el pedido si tienen queso', 'Ok con el pedido, agrega un queso', '¿Está ok el pedido?']) {
    assert.equal(agent.isOrderConfirmed('', message, draft()), false, message);
  }
});

test('acepta confirmaciones completas sin limitar la longitud', () => {
  for (const message of ['Siiii , por supuesto los espero', 'Si por supuesto, acá estoy',
    'Sí, todo correcto, muchas gracias', 'Dale, por favor, los espero', '👍🏽', 'ok', 'correcto', 'Sí, confirmo el pedido', 'Confirmo el resumen',
    'Sí, todo correcto. Confirmo el pedido de prueba.']) {
    assert.equal(agent.isOrderConfirmed('¿Todo correcto?', message, draft()), true, message);
    assert.equal(agent.isOrderConfirmed('¿Todo correcto?', message, { items: [] }), false, message);
  }
});

test('una pregunta, condición, negativa o modificación no confirma por un prefijo', () => {
  for (const message of ['si cambio la dirección', 'simplemente estoy consultando', '¿Sí?',
    'Sí, pero cambia a dos bandejas', 'Ok, no lo envíes', 'Si llegan mañana confirmo',
    'No confirmo', 'Sí, los espero pero no hoy', 'Listo, cancelen el pedido', 'por supuesto que no', 'No hice la transferencia', '¿Ya pagué?', 'Ya pagué pero cancela',
    'Sí, confirmo el pedido de prueba pero cambia a dos', 'Confirmo el pedido de prueba si llega mañana']) {
    assert.equal(agent.isOrderConfirmed('¿Todo correcto?', message, draft()), false, message);
  }
});

test('las confirmaciones largas tampoco permiten inventar productos nuevos', () => {
  const previous = draft();
  const next = { ...previous, items: [...previous.items, { product_name: 'Queso de cabra', quantity: 1 }] };
  assert.equal(policy.unexpectedItemsFromBareAffirmative('Siiii , por supuesto los espero', previous, next).length, 1);
});

test('Instagram: OFERTA recorre palabra, cantidad, variedad, resumen y confirmación a precio de campaña', async () => {
  const products = [
    { id: 46, sku: 'DR-EGG-V2-XL-30-BLANCO', title: 'Huevos XL blancos · Bandeja de 30', price: 13000, stock: 20 },
    { id: 47, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', price: 12000, stock: 20 },
    { id: 80, sku: 'DR-QUESO-FRESCO-700', title: 'Queso fresco · pieza de 700 g', price: 10000, stock: 20 },
  ];
  const history = [];
  const options = { channel: 'instagram', products, history, webPricing: true, state: 'exploring', draft: {},
    extract: previous => ({ ...previous, customer_name: 'Cliente de prueba', address: 'Calle 123', city: 'La Serena',
      customer_phone: '56911111111', delivery_date: '2099-01-01' }) };
  const f = fixture(options);
  async function turn(content) {
    history.push({ direction: 'inbound', content });
    const result = await f.pipeline.processMessage(7, 91, content);
    history.push({ direction: 'outbound', content: result.response });
    options.state = result.newState;
    return result.response;
  }
  const welcome = await turn(' ¡óFeRtA! 🥚 ');
  assert.match(welcome, /8\.000/);
  assert.match(welcome, /700 g a \$10\.000/);
  assert.equal(f.calls.extractions, 0);
  assert.match(await turn('dos bandejas'), /Para 2.*variedad/);
  assert.equal(f.calls.extractions, 0);
  assert.match(await turn('mixtos'), /16\.000/);
  assert.equal(f.calls.orders.length, 0);
  await turn('sí, todo correcto');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].items[0].price, 8000);
  assert.equal(f.calls.orders[0].items[0].quantity, 2);
  assert.equal(String(f.calls.orders[0].items[0].product_id), '47');
});

test('dos ofertas editables: el último disparador gana y no elimina productos del pedido mixto', async () => {
  const products = [{ id: 1, title: 'Bandeja XL de 30', stock: 5, price: 13000 },
    { id: 2, title: 'Queso fresco 700 g', stock: 5, price: 12000 }];
  const rules = [{ keyword: 'OFERTA', enabled: true, items: [{ key: '1', price: 8000 }, { key: '2', price: 10000 }] },
    { keyword: 'FINDE', enabled: true, items: [{ key: '1', price: 7000 }, { key: '2', price: 9000 }] }];
  const options = { channel: 'instagram', products, history: [], state: 'exploring', draft: {},
    settings: { instagram_keyword_offers: JSON.stringify(rules) },
    extract: previous => ({ ...previous, ...draft(), customer_phone: '56911111111',
      items: products.map(p => ({ product_name: p.title, quantity: p.id === 1 ? 2 : 1 })) }) };
  const f = fixture(options);
  async function turn(content) {
    options.history.push({ direction: 'inbound', content });
    const result = await f.pipeline.processMessage(7, 91, content);
    options.history.push({ direction: 'outbound', content: result.response });
    options.state = result.newState;
    return result.response;
  }
  assert.match(await turn('OFERTA'), /8\.000/);
  assert.match(await turn('Finde'), /7\.000/);
  assert.match(await turn('Quiero dos bandejas y un queso'), /23\.000/);
  await turn('sí, todo correcto');
  assert.equal(f.calls.orders[0].items.length, 2);
  assert.equal(f.calls.orders[0].totalPrice, 23000);
});

test('OFERTA no se activa por negación, otro canal, pausas o por pertenecer a otra tienda', async () => {
  const products = [{ id: 47, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', stock: 4, price: 13000 }];
  for (const [channel, webPricing, message, settings] of [
    ['instagram', true, 'No quiero la oferta', {}], ['facebook', true, 'OFERTA', {}],
    ['instagram', false, 'OFERTA', {}], ['instagram', true, 'OFERTA', { instagram_keyword_offers: '[]' }],
    ['instagram', true, 'OFERTA', { promotions_enabled: 'false' }],
  ]) {
    const f = fixture({ channel, webPricing, history: [{ direction: 'inbound', content: message }], state: 'exploring', draft: {}, products, settings });
    const r = await f.pipeline.processMessage(7, 91, message);
    assert.doesNotMatch(r.response || '', /8\.000/);
    assert.ok(!f.calls.states.some(([, , d]) => d?.promotion?.templateName === 'oferta_por_palabra_instagram'));
  }
});

function fixture(options = {}) {
  const calls = { orders: [], states: [], claims: 0, extractions: 0, optOuts: [] };
  let current = options.draft || draft();
  const db = {
    getConversationById: async () => ({ id: 91, organization_id: 7, whatsapp_channel_id: options.whatsappChannelId ?? (options.boxAd ? 4 : null), phone_number: options.channel ? null : '56911111111', source_channel: options.channel || 'whatsapp', pipeline_state: (options.trackState && calls.states.at(-1)?.[1]) || options.state || 'collecting_order', agent_mode: 'ai', order_draft: JSON.stringify(current) }),
    getLatestWhatsappAttribution: async () => options.boxAd,
    getWhatsappChannel: async () => ({ phone_number: '56942876413' }),
    getLastMessages: async () => options.history || [{ direction: 'outbound', content: '📦 1x Huevos XL cafés · Bandeja de 30 — $12.990\n💰 Total: $12.990\n¿Todo correcto?' }],
    getSetting: async (_org, key) => options.settings?.[key] ?? (key === 'catalog_source' ? 'local' : null),
    getContact: async () => null,
    getPrimaryDataSource: async () => null,
    getProducts: async () => options.products || [{ id: 7, title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: 20, active: true }],
    getCachedProducts: async () => [],
    getOrderDraft: async () => current,
    getActiveOrderForBot: async () => typeof options.activeOrder === 'function' ? options.activeOrder() : (options.activeOrder || null),
    updatePipelineState: async (...args) => { calls.states.push(args); if (args[2] !== undefined) current = args[2]; },
    setContactOptOut: async (...args) => calls.optOuts.push(args),
    setAgentMode: async () => {},
    getPool: () => options.pool || ({ query: async () => ({ rows: [], rowCount: 0 }) }),
    claimOrderCreation: async (_id, claimOptions) => { calls.claimOptions = claimOptions; calls.claims++; return !options.duplicate; },
    createOrder: async value => {
      if (options.failSave) throw new Error('Simulated database failure');
      calls.orders.push(value); return { id: 812 };
    },
    updateOrder: async () => {},
    upsertContact: async () => {},
    promoteToCustomer: async () => {},
  };
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': db,
    './commercial': { consumeBotTurn: async () => { if (options.botUnavailable) throw new Error('Bot unavailable'); }, permitted: async () => !!options.deliveryEnabled },
    './inbound-message-policy': { ...require('../src/services/inbound-message-policy'), isLikelyAutomaticReply: () => false, isGiftedStockReply: () => false, isBareLinkMessage: () => false },
    './shopify-api': { formatProductsForAI: () => '' },
    './agents/orchestrator': { checkEscalation: async () => ({ escalate: false }), classifyIntent: async () => ({ intent: 'wants_to_order', confidence: 1 }) },
    './agents/orders': {
      ...agent,
      extractOrderData: async (_history, previous) => {
        calls.extractions++;
        return options.extract ? options.extract(previous, calls.extractions) : previous;
      },
      generateOrderResponse: async () => options.response || '¿Todo correcto?',
    },
    ...(options.campaignOffers && { './campaign-offers-store': {
      ...require('../src/services/campaign-offers-store'),
      activeForConversation: async () => options.campaignOffers,
    } }),
    './order-pricing': require('../src/services/order-pricing'),
    './egg-box-price-menu': require('../src/services/egg-box-price-menu'),
    './order-quote': require('../src/services/order-quote'),
    './promotion-context': require('../src/services/promotion-context'),
    './tray-menu-offer': require('../src/services/tray-menu-offer'),
    './holiday-whatsapp-offer': { ...require('../src/services/holiday-whatsapp-offer'), enroll: async () => {} },
    './xl-welcome-pricing': options.webPricing
      ? { ...require('../src/services/xl-welcome-pricing'), context: async () => require('../src/services/xl-welcome-pricing').forStore({ enabled: true, overrides: options.overrides }) }
      : { context: async () => ({ enabled: false, eligible: false }), forStore: value => value, prompt: () => '', applyQuote: value => value },
    './scheduled-orders': { isFutureOrderIntent: () => false, isSoftFutureIntent: () => false, extractScheduledOrderData: async () => ({}), formatDateEs: value => value },
  });
  return { pipeline, calls, currentDraft: () => current };
}

test('SALIR registra la baja y borra el borrador antes del turno de IA', async () => {
  const { pipeline, calls } = fixture({ botUnavailable: true });
  const result = await pipeline.processMessage(7, 91, '¡Salir!\nGracias');
  assert.equal(result.reason, 'MARKETING_OPT_OUT');
  assert.equal(result.response, null);
  assert.deepEqual(calls.optOuts, [[7, '56911111111', true]]);
  assert.equal(calls.states[0][1], 'opted_out');
  assert.equal(Object.keys(calls.states[0][2]).length, 0);
  assert.equal(calls.extractions, 0);
  assert.equal(calls.claims, 0);
});

test('el rechazo claro descarta el borrador, incluso con pedidos existentes', async () => {
  for (const message of ['no necesito huevos porque están muy caros', 'NO QUIERO HUEVOS NI HACER PEDIDO..', 'No gracias\nSaludos']) {
    const { pipeline, calls } = fixture({ activeOrder: { id: 812 } });
    const result = await pipeline.processMessage(7, 91, message);
    assert.equal(result.reason, 'PURCHASE_DECLINED');
    assert.equal(calls.states[0][1], 'exploring');
    assert.equal(Object.keys(calls.states[0][2]).length, 0);
    assert.equal(calls.optOuts.length, 0);
    assert.equal(calls.extractions, 0);
    assert.equal(calls.claims, 0);
  }
});

test('el anuncio ofrece despacho hoy hasta las 15:00 inclusive y después indica el próximo reparto en Chile', async () => {
  const {AD_ID} = require('../src/services/diez-rios-box-ad');
  const schedule='El 16-10-2026 el corte fue a las 15:30. Horario habitual: pedidos hasta las 15:00 inclusive; después se programan para el siguiente día de reparto. Repartos de lunes a sábado, de 15:00 a 21:00.';
  for (const [now, cutoffTime, expected] of [
    ['2026-11-07T18:00:59Z',undefined,/Tenemos despacho hoy.*La Serena y Coquimbo.*entre las 15:00 y las 21:00.*hasta las 15:00/],
    ['2026-11-07T18:01:00Z',undefined,/próximo reparto habitual.*lunes.*9 de noviembre/],
    ['2026-11-08T13:00:00Z',undefined,/próximo reparto habitual.*lunes.*9 de noviembre/],
    ['2026-11-09T17:01:00Z','14:00',/próximo reparto habitual.*martes.*10 de noviembre/],
  ]) {
    const f=fixture({state:'exploring',draft:{},webPricing:true,history:[{id:1,direction:'inbound',content:'Hola'}],
      boxAd:{ad_id:AD_ID,message_id:1,provider:'evolution',first_seen_at:'2026-11-07T20:00:00Z'},
      settings:{delivery_info:JSON.stringify({zone:'La Serena y Coquimbo',schedule,cutoffTime})},
      products:[{id:42,sku:'DR-EGG-BOX-XL-180',title:'Huevos XL · Caja de 180',price:55000,stock:20,active:true}]});
    const result=await f.pipeline.processMessage(7,91,'Hola',null,{now});
    assert.match(result.response.split('\n')[0],expected);
    assert.match(result.response,/45\.000/);
  }
});

test('WhatsApp del anuncio: la bienvenida, el resumen y la orden guardada respetan precio y cantidad', async () => {
  const id = require('../src/services/diez-rios-box-ad').AD_ID;
  for (const [sku,title,price,promo,quantity] of [
    ['DR-EGG-BOX-XL-180','Huevos XL · Caja de 180',55000,45000,2],
    ['DR-EGG-BOX-JUMBO-120','Huevos Jumbo · Caja de 120',44400,39000,1],
  ]) {
    const history = [{id:1,direction:'inbound',content:'Hola'}];
    const options = {history,webPricing:true,state:'exploring',draft:{},
      boxAd:{ad_id:id,message_id:1,provider:'evolution',first_seen_at:'2026-11-07T20:00:00Z'},
      products:[{id:42,sku,title,price,stock:20,active:true}],
      extract:previous=>({...previous,...draft(),items:[{product_name:title,quantity,price,locked_quote:true}]})};
    const f=fixture(options);
    const greeting=await f.pipeline.processMessage(7,91,'Hola');
    assert.ok(greeting.response.includes(promo.toLocaleString('es-CL')));
    history.push({direction:'outbound',content:greeting.response},{id:2,direction:'inbound',content:'Quiero pedir'});
    options.state='collecting_order';
    const review=await f.pipeline.processMessage(7,91,'Quiero pedir');
    assert.ok(review.response.includes((promo*quantity).toLocaleString('es-CL')),review.response);
    history.push({direction:'outbound',content:review.response},{id:3,direction:'inbound',content:'Sí, todo correcto'});
    await f.pipeline.processMessage(7,91,'Sí, todo correcto');
    assert.equal(f.calls.orders.length,1);
    assert.equal(f.calls.orders[0].items[0].price,promo);
    assert.equal(f.calls.orders[0].items[0].quantity,quantity);
  }
});

test('caja anterior: dos clientes reciben su precio y la orden espera la aprobación del resumen', async () => {
  for (const [grade, listPrice, customerPrice] of [['XL', 39060, 29400], ['Jumbo', 44400, 39000]]) {
    const title = `Huevos ${grade} · Caja de 120`;
    const products = [{ id: 42, sku: `DR-EGG-BOX-${grade.toUpperCase()}-120`, title, price: listPrice, stock: 10 }];
    const history = [];
    const options = { history, products, webPricing: true, state: 'exploring', draft: { ...draft(), items: [] },
      overrides: [{ product_id: '42', product_title: title, custom_price: customerPrice }] };
    const f = fixture(options);
    const turn = async content => {
      history.push({ direction: 'inbound', content });
      const result = await f.pipeline.processMessage(7, 91, content);
      history.push({ direction: 'outbound', content: result.response });
      options.state = result.newState;
      return result.response;
    };
    const offer = await turn(`Quiero la caja de 100 ${grade}`);
    assert.match(offer, /espacio libre/);
    assert.ok(offer.includes(title) && offer.includes(customerPrice.toLocaleString('es-CL')), offer);
    assert.equal(f.calls.orders.length, 0);
    const review = await turn('Sí');
    assert.ok(review.includes(title) && review.includes(customerPrice.toLocaleString('es-CL')), review);
    assert.match(review, /¿Todo correcto\?/);
    assert.equal(f.calls.orders.length, 0);
    await turn('Sí, todo correcto');
    assert.equal(f.calls.orders.length, 1);
    assert.equal(f.calls.orders[0].items[0].price, customerPrice);
    assert.equal(f.calls.orders[0].items[0].name, title);
  }
});

test('recompra por WhatsApp guarda el total por bandeja mixta aunque el cliente vuelva directamente', async () => {
  const title = 'Huevos Jumbo mixtos · Bandeja de 20';
  const history = [{id:2, direction:'inbound', content:'Quiero seis bandejas Jumbo mixtas de 20 huevos'}];
  const pool = {query: async sql => ({rows: sql.includes('FROM box_ad_customers') ? [{entry_message_id:'19'}] : []})};
  const f = fixture({history, pool, webPricing:true, whatsappChannelId:4, state:'collecting_order', draft:{},
    products:[{id:42,sku:'DR-EGG-V2-JUMBO-20-MIXTO',title,price:9990,stock:100,active:true}],
    extract:previous=>({...previous,...draft(),items:[{product_name:title,quantity:6,price:9990,locked_quote:true}]})});
  const review = await f.pipeline.processMessage(7,91,history[0].content);
  assert.match(review.response,/32\.400/);
  history.push({direction:'outbound',content:review.response},{id:3,direction:'inbound',content:'Sí, todo correcto'});
  await f.pipeline.processMessage(7,91,history.at(-1).content);
  assert.equal(f.calls.orders.length,1);
  assert.equal(f.calls.orders[0].items[0].price,5400);
  assert.equal(f.calls.orders[0].items[0].quantity,6);
});

for (const scenario of ['orgánico nuevo', 'anuncio', 'recompra orgánica']) {
  test(`dos cajas en el mismo WhatsApp: ${scenario}`, async () => {
    const viaAd = scenario === 'anuncio';
    const products = [
      {id:41, sku:'DR-EGG-BOX-XL-180', title:'Huevos XL · Caja de 180', price:55000, stock:10},
      {id:42, sku:'DR-EGG-BOX-JUMBO-120', title:'Huevos Jumbo · Caja de 120', price:44400, stock:10},
    ];
    const message = 'Vi la promo. Quiero una caja XL de 180 y una Jumbo de 120.';
    const contextInfo = viaAd ? {externalAdReply:{sourceId:'120251921295630010'}} : {};
    const referral = require('../src/services/whatsapp-attribution').fromEvolution({
      extendedTextMessage: {text:message, contextInfo},
    });
    const history = [{id:1, direction:'inbound', content:message}];
    const itemSelection = products.map(p => ({product_name:p.title, quantity:1}));
    const pool = {query: async sql => ({
      rows: scenario === 'recompra orgánica' && sql.includes('FROM box_ad_customers') ? [{entry_message_id:'19'}] : [],
    })};
    const options = {history, products, pool, webPricing:true, whatsappChannelId:4, state:'exploring', draft:{},
      boxAd:referral && {ad_id:referral.adId, message_id:1, provider:'evolution', first_seen_at:'2026-11-07T20:00:00Z'},
      extract:previous => ({...previous, ...draft(), items:itemSelection})};
    const f = fixture(options);
    const expected = scenario === 'orgánico nuevo' ? [55000,44400] : [45000,39000];
    const total = expected[0] + expected[1];
    const first = await f.pipeline.processMessage(7,91,message);
    if (viaAd) {
      for (const price of expected) assert.ok(first.response.includes(price.toLocaleString('es-CL')),first.response);
    } else if (scenario === 'orgánico nuevo') {
      assert.doesNotMatch(first.response, /45\.000|27\.000|primera compra:/);
    }
    history.push({direction:'outbound',content:first.response});
    options.state='collecting_order';
    let review = first;
    if (!first.response.includes(total.toLocaleString('es-CL'))) {
      history.push({id:2,direction:'inbound',content:'Una de cada una, por favor.'});
      review = await f.pipeline.processMessage(7,91,history.at(-1).content);
      history.push({direction:'outbound',content:review.response});
    }
    const responses = [first.response, review.response].join('\n');
    for (const amount of [...expected,total]) assert.ok(responses.includes(amount.toLocaleString('es-CL')),responses);
    history.push({id:3,direction:'inbound',content:'Sí, todo correcto'});
    const confirmation = await f.pipeline.processMessage(7,91,history.at(-1).content);
    assert.equal(f.calls.orders.length,1,confirmation.response);
    for (const [index,p] of products.entries()) {
      const item = f.calls.orders[0].items.find(i => String(i.product_id) === String(p.id));
      assert.equal(item.price,expected[index]);
      assert.equal(item.quantity,1);
    }
  });
}

for (const channel of ['facebook', 'instagram', 'whatsapp']) {
  test(`${channel}: el nombre actual gana al historial desde la primera compra y confirma una sola vez`, async () => {
    const history = [{ direction: 'outbound', content: 'Pedido anterior confirmado para Cliente anterior' }];
    const options = { channel, state: 'confirmed', history,
      draft: { ...draft(), customer_name: 'Cliente anterior', customer_phone: '56911111111' },
      extract: previous => ({ ...previous, ...draft(), customer_phone: '56911111111', customer_name: 'Cliente anterior' }),
    };
    const f = fixture(options);
    const review = await f.pipeline.processMessage(7, 91,
      'Hola, quiero comprar 1 bandeja de 30 huevos XL cafés. Es una prueba interna a nombre de PRUEBA NOMBRE INSTAGRAM, sin cobro ni despacho.');
    assert.match(review.response, /PRUEBA NOMBRE INSTAGRAM/);
    assert.doesNotMatch(review.response, /Cliente anterior/);
    assert.equal(f.calls.orders.length, 0);
    history.push({ direction: 'outbound', content: review.response });
    options.state = 'collecting_order';
    const confirmation = await f.pipeline.processMessage(7, 91, 'Sí, todo correcto. Confirmo el pedido de prueba.');
    assert.equal(f.calls.orders.length, 1);
    assert.equal(f.calls.orders[0].customerName, 'PRUEBA NOMBRE INSTAGRAM');
    assert.equal(f.calls.orders[0].organizationId, 7);
    assert.equal(f.calls.orders[0].conversationId, 91);
    assert.equal(f.calls.extractions, 1);
    assert.match(confirmation.response, /PRUEBA NOMBRE INSTAGRAM/);
    assert.equal(confirmation.newState, 'confirmed');
  });

  test(`${channel}: la compra inicial con una nota de reparto conserva los productos y continúa sin repetirla`, async () => {
    const history = [];
    const options = { channel, state: 'exploring', deliveryEnabled: true, webPricing: true, draft: {}, history,
      response: '¿Me indicas tu nombre, dirección y teléfono?',
      extract: previous => ({ ...previous, items: draft().items, notes: 'PRUEBA INTERNA, NO COBRAR NI DESPACHAR' }),
    };
    const f = fixture(options);
    const first = await f.pipeline.processMessage(7, 91, 'Hola, quiero comprar 1 bandeja de 30 huevos XL cafés. Es una prueba interna, sin cobro ni despacho.');
    assert.equal(first.agentType, 'orders');
    assert.equal(first.newState, 'collecting_order');
    assert.equal(f.calls.extractions, 1);
    assert.equal(f.calls.orders.length, 0);
    assert.doesNotMatch(first.response, /despacho es gratis/);
    assert.equal(f.calls.states.at(-1)[2].items[0].quantity, 1);
    history.push({ direction: 'outbound', content: first.response });
    options.state = 'collecting_order';
    options.extract = previous => ({ ...previous, customer_name: 'Prueba', address: 'Plaza de prueba s/n, La Serena', city: 'La Serena', customer_phone: '56911111111' });
    const review = await f.pipeline.processMessage(7, 91, 'Nombre Prueba. Dirección Plaza de prueba s/n, La Serena. Teléfono 56911111111. Sin cobro ni despacho.');
    assert.match(review.response, /antes de crear tu pedido/);
    assert.equal(f.calls.orders.length, 0);
    assert.equal((review.response.match(/La Serena/g) || []).length, 1);
    history.push({ direction: 'outbound', content: review.response });
    const confirmation = await f.pipeline.processMessage(7, 91, 'Sí, todo correcto. Confirmo el pedido de prueba.');
    assert.equal(confirmation.newState, 'confirmed');
    assert.equal(f.calls.orders.length, 1);
    assert.equal(f.calls.orders[0].organizationId, 7);
    assert.match(confirmation.response, /DR-812/);
  });
}

test('una consulta de tarifa junto a una compra no descarta el pedido; sola conserva el borrador', async () => {
  const f = fixture({ state: 'exploring', draft: {}, history: [], deliveryEnabled: true, webPricing: true,
    extract: previous => ({ ...previous, items: draft().items }), response: '¿Me indicas tu nombre?',
  });
  const result = await f.pipeline.processMessage(7, 91, 'Quiero 1 bandeja XL cafés de 30. ¿El despacho es gratis?');
  assert.equal(result.agentType, 'orders');
  assert.equal(result.newState, 'collecting_order');
  assert.equal(f.calls.extractions, 1);
  assert.equal(f.calls.orders.length, 0);

  const existing = { ...draft(), notes: 'Entregar en conserjería' };
  const inquiry = fixture({ draft: existing, deliveryEnabled: true, webPricing: true });
  const answer = await inquiry.pipeline.processMessage(7, 91, '¿Cuánto cuesta el envío?');
  assert.match(answer.response, /despacho es gratis/);
  assert.equal(answer.newState, 'collecting_order');
  assert.deepEqual(inquiry.calls.states.at(-1)[2], existing);
  assert.equal(inquiry.calls.extractions, 0);
  assert.equal(inquiry.calls.orders.length, 0);
});

test('aportar la dirección no restaura el nombre anterior extraído del historial', async () => {
  const history = [];
  const f = fixture({ channel: 'instagram', history,
    draft: { ...draft(), address: '', customer_name: 'Cliente Nuevo', customer_phone: '56911111111' },
    extract: previous => ({ ...previous, address: 'Calle Nueva 456', customer_name: 'Cliente anterior' }),
  });
  const review = await f.pipeline.processMessage(7, 91, 'Mi dirección es Calle Nueva 456, La Serena. Pago en efectivo.');
  assert.match(review.response, /Cliente Nuevo/);
  assert.doesNotMatch(review.response, /Cliente anterior/);
  assert.equal(f.calls.orders.length, 0);
  history.push({ direction: 'outbound', content: review.response });
  await f.pipeline.processMessage(7, 91, 'Sí, todo correcto. Confirmo el pedido de prueba.');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].customerName, 'Cliente Nuevo');
});

for (const message of ['Siiii , por supuesto los espero', 'Si por supuesto, acá estoy']) {
  test(`el pipeline guarda la orden antes de confirmar: ${message}`, async () => {
    const f = fixture();
    const result = await f.pipeline.processMessage(7, 91, message);
    assert.equal(f.calls.orders.length, 1);
    assert.equal(f.calls.orders[0].organizationId, 7);
    assert.equal(f.calls.orders[0].conversationId, 91);
    assert.equal(f.calls.orders[0].totalPrice, 12990);
    assert.equal(result.orderCreated.orderId, 812);
    assert.equal(result.newState, 'confirmed');
    assert.match(result.response, /pedido confirmado/i);
  });
}

test('una frase del bot no crea una orden sin la confirmación del cliente', async () => {
  const f = fixture({ history: [], response: 'Te confirmo el pedido: te llegan mañana.' });
  const result = await f.pipeline.processMessage(7, 91, 'Bandeja café');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /antes de crear tu pedido/i);
  assert.doesNotMatch(result.response, /te confirmo el pedido|te llegan/i);
});

test('sin instrucciones de transferencia no inventa medios de pago ni repite el resumen', async () => {
  const f = fixture();
  const result = await f.pipeline.processMessage(7, 91, 'Puedo transferir?');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.switchToHuman, undefined);
  assert.match(result.response, /Todavía no puedo confirmarte.*¿Confirmas el pedido/);
  assert.doesNotMatch(result.response, /Revisa el resumen|puedes pagar por transferencia/i);
});

test('insistir en la consulta de pago deriva en vez de repetir la aclaración', async () => {
  const history = [];
  const f = fixture({ history, settings: { charge_settings: JSON.stringify({ bankDetails: 'Cuenta ficticia' }) } });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const payment = await f.pipeline.processMessage(7, 91, 'Puedo transferir?');
  history.push({ direction: 'outbound', content: payment.response });
  const result = await f.pipeline.processMessage(7, 91, 'Puedo transferir?');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.switchToHuman, true);
  assert.notEqual(result.response, payment.response);
});

test('pago con una corrección sigue extrayendo y exige revisar el cambio', async () => {
  const history = [];
  const f = fixture({ history, settings: { payment_info: 'Cuenta ficticia' },
    extract: (previous, count) => count === 1 ? previous : { ...previous, address: 'Otra calle 456' } });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const result = await f.pipeline.processMessage(7, 91, 'Puedo transferir? Cambia la dirección a Otra calle 456');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.extractions, 2);
  assert.match(result.response, /Otra calle 456/);
  assert.match(result.response, /Revisa el resumen/);
});

test('otra aprobación después del cierre no duplica el pedido', async () => {
  const options = {};
  const f = fixture(options);
  await f.pipeline.processMessage(7, 91, 'Bu\nBueno');
  options.activeOrder = active();
  await f.pipeline.processMessage(7, 91, 'Sí correcto');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.claims, 1);
});

test('las nuevas afirmaciones conservan el bloqueo atómico y el fallo de persistencia', async () => {
  const duplicate = fixture({ duplicate: true });
  const blocked = await duplicate.pipeline.processMessage(7, 91, 'Esta correcto');
  assert.equal(duplicate.calls.orders.length, 0);
  assert.equal(blocked.duplicate, true);
  const failed = fixture({ failSave: true });
  const result = await failed.pipeline.processMessage(7, 91, 'Todo bien');
  assert.equal(failed.calls.orders.length, 0);
  assert.equal(result.switchToHuman, true);
  assert.doesNotMatch(result.response, /pedido confirmado/i);
});

test('si guardar falla no se confirma ni se promete entrega', async () => {
  const f = fixture({ failSave: true });
  const result = await f.pipeline.processMessage(7, 91, 'Si por supuesto, acá estoy');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.orderCreated, undefined);
  assert.equal(result.switchToHuman, true);
  assert.match(result.response, /problema técnico al registrar/i);
  assert.doesNotMatch(result.response, /pedido confirmado|te llegan|en camino/i);
});

test('se conserva el bloqueo de duplicados al reconocer una confirmación larga', async () => {
  const f = fixture({ duplicate: true });
  const result = await f.pipeline.processMessage(7, 91, 'Siiii , por supuesto los espero');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.duplicate, true);
  assert.equal(result.response, null);
});

test('un producto ambiguo sigue requiriendo aclaración antes de guardar', async () => {
  const f = fixture({ history: [], draft: { ...draft(), items: [{ product_name: 'Producto inexistente', quantity: 1 }] } });
  const result = await f.pipeline.processMessage(7, 91, 'Siiii , por supuesto los espero');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.newState, 'collecting_order');
  assert.match(result.response, /confirmar un producto/i);
});


const active = () => ({ id: 450, status: 'draft', customer_name: 'Cliente de prueba',
  created_at: new Date(Date.now() - 5 * 3600000).toISOString(),
  items: [{ name: 'Huevos XL cafés · Bandeja de 30', quantity: 1, price: 12990 }],
  total_price: 12990, shipping_address: { address: 'Calle de prueba 123', city: 'La Serena' } });

test('la señal ORDEN_CONFIRMADA nunca autoriza una consulta ni una preferencia de entrega', () => {
  for (const message of ['Porfi no venga tarde', 'Son de gallinas libres?', '¿Cuándo llega?', 'No confirmo']) {
    assert.equal(agent.isOrderConfirmed('ORDEN_CONFIRMADA', message, draft()), false, message);
  }
});

test('un borrador antiguo no crea otro pedido ante un sí sin intención de otra compra', async () => {
  const f = fixture({ activeOrder: active(), response: 'ORDEN_CONFIRMADA' });
  const result = await f.pipeline.processMessage(7, 91, 'Sí');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.claims, 0);
  assert.match(result.response, /pedido.*DR-450.*registrado/i);
});

test('permite otro pedido explícito, conserva autorización entre turnos y lo confirma con el cliente', async () => {
  const f = fixture({ activeOrder: active() });
  const review = await f.pipeline.processMessage(7, 91, 'Quiero hacer otro pedido aparte igual');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(review.newState, 'collecting_order');
  const result = await f.pipeline.processMessage(7, 91, 'Sí, todo correcto');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(result.orderCreated.orderId, 812);
  assert.equal(f.calls.claimOptions.orgId, 7);
  assert.equal(f.calls.claimOptions.additionalOrderId, 450);
});

test('vuelve a comprobar pedidos antes de guardar si otro proceso registró uno durante el turno', async () => {
  let reads = 0;
  const f = fixture({ activeOrder: () => ++reads < 3 ? null : active() });
  const result = await f.pipeline.processMessage(7, 91, 'Sí, todo correcto');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.claims, 0);
  assert.match(result.response, /evitar duplicarlo/i);
});

test('un resumen antiguo no habilita productos retirados del catálogo', async () => {
  const f = fixture({ products: [], response: 'ORDEN_CONFIRMADA' });
  const result = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
  assert.equal(f.calls.orders.length, 0);
  assert.match(result.response, /catálogo actual/);
  assert.doesNotMatch(result.response, /Déjame verificar/);
});

test('no confirma una compra antes de mostrar su resumen y luego sí permite cerrarla', async () => {
  const history = [];
  const f = fixture({ history });
  const first = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
  assert.equal(f.calls.orders.length, 0);
  assert.match(first.response, /antes de crear/);
  history.push({ direction: 'outbound', content: first.response });
  const second = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
  assert.equal(f.calls.orders.length, 1);
  assert.match(second.response, /DR-812/);
});

test('precio cambiado y stock insuficiente nunca cierran contra un resumen anterior', async () => {
  for (const product of [{ price: 14990, stock: 20 }, { price: 12990, stock: 0 }, { price: 0, stock: 20 }]) {
    const f = fixture({ products: [{ id: 7, title: 'Huevos XL cafés · Bandeja de 30', ...product }] });
    const result = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
    assert.equal(f.calls.orders.length, 0);
    assert.ok(result.response);
    assert.notEqual(result.newState, 'confirmed');
  }
});

test('ventas pausadas impiden crear pedidos aunque el bot siga atendiendo', async () => {
  const f = fixture({ settings: { bot_sales_enabled: 'false' } });
  const result = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
  assert.equal(f.calls.orders.length, 0);
  assert.match(result.response, /pendientes de habilitación/);
});

test('el interruptor global también detiene las llamadas directas al pipeline', async () => {
  const f = fixture({ settings: { ai_enabled_global: 'false' } });
  const result = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(result.reason, 'AI_DISABLED');
});

test('la comuna o una zona de cobertura no sustituyen la dirección de entrega', () => {
  for (const address of ['La Serena', 'La Serena urbana', 'Radio urbano La Serena', 'pendiente', '  ']) {
    const value = { ...draft(), address };
    assert.equal(agent.hasRequiredData(value), false, address);
    assert.ok(agent.missingFields(value).includes('dirección'));
  }
  assert.equal(agent.hasRequiredData({ ...draft(), address: 'Parcela 12, sector Altovalsol' }), true);
});

test('se conserva el stock sin límite que admite el catálogo, sin confundirlo con agotado', async () => {
  const f = fixture({ products: [{ id: 7, title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: -1 }] });
  const result = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(result.newState, 'confirmed');
});

for (const channel of ['instagram', 'facebook']) {
  test(`${channel}: una sola confirmación conserva el resumen y guarda la ciudad una vez`, async () => {
    const history = [];
    const f = fixture({ channel, history, draft: {
      ...draft(), address: 'Plaza de Armas s/n, La Serena, La Serena',
      requires_customer_phone: true, customer_phone: '56911111111',
      notes: 'PRUEBA INTERNA, NO COBRAR NI DESPACHAR',
    }, extract: (previous, count) => count === 1 ? previous : {
      ...previous, address: 'Dirección inventada 999', notes: 'Otra nota',
      items: [{ ...previous.items[0], quantity: 2 }],
    } });
    const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
    assert.equal(f.calls.orders.length, 0);
    assert.equal((review.response.match(/La Serena/g) || []).length, 1);
    history.push({ direction: 'outbound', content: review.response });
    const confirmed = await f.pipeline.processMessage(7, 91, 'Sí, todo correcto. Confirmo el pedido de prueba.');
    assert.equal(f.calls.orders.length, 1);
    assert.equal(f.calls.extractions, 1, 'confirmar no reinterpreta el resumen revisado');
    assert.equal(f.calls.orders[0].shippingAddress.address, 'Plaza de Armas s/n');
    assert.equal(f.calls.orders[0].shippingAddress.city, 'La Serena');
    assert.equal(f.calls.orders[0].items[0].quantity, 1);
    assert.equal((confirmed.response.match(/La Serena/g) || []).length, 1);
    assert.match(confirmed.response, /DR-812/);
  });
}

test('una modificación junto al sí requiere revisar la nueva dirección antes de guardar', async () => {
  const history = [];
  const f = fixture({ history, extract: (previous, count) => count === 1 ? previous : {
    ...previous, address: 'Otra calle 456, La Serena',
  } });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const changed = await f.pipeline.processMessage(7, 91, 'Sí, pero cambia la dirección a Otra calle 456');
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.extractions, 2);
  assert.match(changed.response, /Otra calle 456, La Serena/);
  assert.match(changed.response, /todavía no está creado/);
});

test('confirmar un resumen guardado sigue comprobando el precio y el stock vigentes', async () => {
  for (const change of [{ price: 14990 }, { stock: 0 }]) {
    const history = [];
    const products = [{ id: 7, title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: 20 }];
    const f = fixture({ history, products });
    const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
    history.push({ direction: 'outbound', content: review.response });
    Object.assign(products[0], change);
    const result = await f.pipeline.processMessage(7, 91, 'Sí, confirmo el pedido');
    assert.equal(f.calls.orders.length, 0);
    assert.notEqual(result.newState, 'confirmed');
  }
});

test('WhatsApp conserva Mixta al acordar la entrega y crea un pedido con Todo ok', async () => {
  const products = [
    { id: 41, sku: 'DR-EGG-V2-L-30-MIXTO', title: 'Huevos L mixtos · Bandeja de 30', price: 8000, stock: 10 },
    { id: 42, sku: 'DR-EGG-V2-L-30-CAFE', title: 'Huevos L cafés · Bandeja de 30', price: 8000, stock: 10 },
  ];
  const initial = { ...draft(), delivery_date: null, items: [{ product_name: 'Bandeja de 30 huevos L', quantity: 1 }] };
  const history = [
    { direction: 'outbound', content: 'La bandeja L de 30 huevos quedó en $8.000. ¿Cuántas bandejas te preparo?' },
    { direction: 'inbound', content: 'Mixta' },
    { direction: 'outbound', content: 'Perfecto, 1 bandeja L mixta de 30 huevos a $8.000. ¿Te la pido para hoy?' },
    { direction: 'inbound', content: 'Solo una, vivo sólo 😁' },
    { direction: 'outbound', content: 'Con una andas bien. Te queda en $8.000. ¿Te la pido para hoy?' },
  ];
  const f = fixture({ history, products, draft: initial });
  const now = '2026-12-19T12:53:00Z';
  const review = await f.pipeline.processMessage(7, 91, 'Ok para hoy', null, { now });
  assert.match(review.response, /1x Huevos L mixtos/);
  assert.match(review.response, /Fecha solicitada: 2026-12-19/);
  assert.match(review.response, /¿Todo correcto\?/);
  assert.equal(f.calls.orders.length, 0);
  history.push({ direction: 'outbound', content: review.response });

  await f.pipeline.processMessage(7, 91, 'Todo ok', null, { now });
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].items[0].name, products[0].title);
  assert.equal(f.calls.orders[0].items[0].quantity, 1);
  assert.equal(f.calls.orders[0].totalPrice, 8000);
});

test('WhatsApp conserva Cafés al recibir la dirección y registra el pedido con Todo ok', async () => {
  const products = [
    { id: 41, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', price: 9592, stock: 10 },
    { id: 42, sku: 'DR-EGG-V2-XL-30-CAFE', title: 'Huevos XL cafés · Bandeja de 30', price: 10392, stock: 10 },
  ];
  const address = 'Avenida de prueba 1048';
  const history = [
    { direction: 'outbound', content: '¿De qué color quieres la bandeja de 30 huevos XL?' },
    { direction: 'inbound', content: 'Cafes' },
    { direction: 'outbound', content: 'Perfecto. Es 1 bandeja de 30 huevos XL cafés a $10.392. ¿A cuál de tus direcciones te la enviamos?' },
    { direction: 'inbound', content: address },
  ];
  const initial = { ...draft(), address: null, items: [{ product_name: 'Bandeja de 30 huevos XL', quantity: 1 }] };
  const f = fixture({ history, products, draft: initial, extract: previous => ({ ...previous, address }) });

  const review = await f.pipeline.processMessage(7, 91, address);
  assert.match(review.response, /1x Huevos XL cafés/);
  assert.match(review.response, /¿Todo correcto\?/);
  assert.equal(f.calls.orders.length, 0);
  history.push({ direction: 'outbound', content: review.response });

  const confirmation = await f.pipeline.processMessage(7, 91, 'Todo ok');
  assert.equal(confirmation.newState, 'confirmed');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].items[0].name, products[1].title);
  assert.equal(f.calls.orders[0].totalPrice, 10392);
});

test('el color de una cotización anterior no pasa a otro formato ni a una sesión posterior', () => {
  const { chooseColors } = require('../src/services/egg-order-color');
  const products = [
    { id: 41, sku: 'DR-EGG-V2-L-30-MIXTO', title: 'Huevos L mixtos · Bandeja de 30' },
    { id: 42, sku: 'DR-EGG-V2-L-30-CAFE', title: 'Huevos L cafés · Bandeja de 30' },
  ];
  for (const [createdAt, quote] of [
    ['2026-12-18T12:52:00Z', 'Perfecto, 1 bandeja L mixta de 30 huevos.'],
    ['2026-12-19T12:52:00Z', 'Perfecto, 1 bandeja XL mixta de 30 huevos.'],
    ['2026-12-19T12:52:00Z', 'Perfecto, 1 bandeja L café de 30 huevos.'],
  ]) {
    const pending = { items: [{ product_name: 'Bandeja de 30 huevos L', quantity: 1 }] };
    const history = [
      { direction: 'inbound', content: 'Mixta', created_at: createdAt },
      { direction: 'outbound', content: quote },
    ];
    assert.match(chooseColors({ products, previous: {}, draft: pending, message: 'Ok para hoy',
      history, deliveryFollowup: true, now: '2026-12-19T12:53:00Z' }), /¿prefieres/);
    assert.equal(pending._egg_color_choices, undefined);
  }
});

test('WhatsApp confirma color antes del resumen en L, XL, M y Jumbo y recalcula una de cada', async () => {
  for (const [grade, units, answer, expected] of [
    ['L', 30, 'una de cada', ['MIXTO', 'CAFE']],
    ['XL', 30, 'café', ['CAFE']],
    ['M', 30, 'sí', ['MIXTO']],
    ['JUMBO', 20, 'me da lo mismo', ['MIXTO']],
  ]) {
    const products = (grade === 'M' ? ['MIXTO'] : ['MIXTO', 'CAFE']).map((color, index) => ({
      id: 41 + index, sku: `DR-EGG-V2-${grade}-${units}-${color}`, active: true, stock: 10,
      title: `Huevos ${grade === 'JUMBO' ? 'Jumbo' : grade} ${color === 'CAFE' ? 'cafés' : 'mixtos'} · Bandeja de ${units}`, price: 9990,
    }));
    const initial = { ...draft(), items: [{ product_name: products[0].title, quantity: 2 }] };
    const history = [];
    const options = { history, products, draft: initial, webPricing: true, whatsappChannelId: 4,
      pool: { query: async sql => ({ rows: sql.includes('FROM box_ad_customers') ? [{ entry_message_id: '19' }] : [] }) } };
    const f = fixture(options);
    async function turn(message) {
      history.push({ direction: 'inbound', content: message });
      const result = await f.pipeline.processMessage(7, 91, message);
      history.push({ direction: 'outbound', content: result.response });
      return result.response;
    }
    const question = await turn('Anótame dos bandejas');
    assert.match(question, /mixtas \(café y blancos\)/, grade);
    assert.equal(f.calls.orders.length, 0);
    if (grade !== 'M') {
      assert.match(question, /solo café/);
      assert.match(await turn('Sí'), /solo café/);
      assert.equal(f.calls.orders.length, 0);
    }
    const review = await turn(answer);
    assert.match(review, /¿Todo correcto\?/);
    if (grade === 'L') assert.match(review, /18\.000/);
    assert.equal(f.calls.orders.length, 0);
    await turn('Sí, todo correcto');
    assert.equal(f.calls.orders.length, 1);
    const ordered = f.calls.orders[0].items;
    assert.deepEqual(ordered.map(line => products.find(product => product.title === line.name).sku.split('-').at(-1)), expected);
    assert.equal(ordered.reduce((sum, line) => sum + line.quantity, 0), 2);
  }
});

test('un sí al seguimiento de despacho de un pedido con datos completos no registra el pedido', async () => {
  const prompt = '¿Quieres que revise si todavía alcanzamos a llevarte las dos bandejas hoy?';
  const history = [{ direction: 'outbound', sent_by: 'ai', agent_type: 'ad_quote_follow_up',
    prompt_version: 'ad_quote_follow_up:v1:delivery', content: prompt }];
  const f = fixture({ history, draft: draft() });
  const result = await f.pipeline.processMessage(7, 91, 'Sí, revisa');
  assert.match(result.response, /sector o comuna/);
  assert.equal(f.calls.extractions, 0);
  assert.equal(f.calls.orders.length, 0);
});

test('un sí al recordatorio del resumen vigente sí registra el pedido', async () => {
  const { REVIEW_REMINDER } = require('../src/services/order-checkout');
  const history = [];
  const f = fixture({ history, draft: draft() });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  assert.match(review.response, /¿Todo correcto\?/);
  history.push({ direction: 'outbound', sent_by: 'ai', content: review.response },
    { direction: 'outbound', sent_by: 'ai', agent_type: 'ad_quote_follow_up',
      prompt_version: 'ad_quote_follow_up:v1:confirmation', content: REVIEW_REMINDER });
  const result = await f.pipeline.processMessage(7, 91, 'Sí');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(result.newState, 'confirmed');
});

test('Diva responde la duda de precio y registra una sola vez al recibir «sip»', async () => {
  const history = [];
  const product = { id: 41, sku: 'DR-EGG-V2-XL-30-BLANCO',
    title: 'Huevos XL blancos · Bandeja de 30', price: 10990, stock: 15 };
  const previous = { ...draft(), items: [{ product_name: product.title, product_id: product.id, quantity: 2 }] };
  const f = fixture({ history, products: [product], draft: previous });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  assert.match(review.response, /XL blancos/);
  assert.match(review.response, /¿Todo correcto\?/);
  history.push({ direction: 'outbound', content: review.response });
  const price = await f.pipeline.processMessage(7, 91, 'El preci varía si son 2');
  assert.match(price.response, /10\.990/);
  assert.match(price.response, /21\.980/);
  history.push({ direction: 'outbound', content: price.response });
  assert.equal(f.calls.orders.length, 0);
  const accepted = await f.pipeline.processMessage(7, 91, 'sip');
  assert.match(accepted.response, /DR-812/);
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].items[0].quantity, 2);
});

test('solicitar retiro conserva el borrador y deriva sin crear un despacho', async () => {
  const initial = { ...draft(), address: 'Parcela del cliente, Las Rojas', items: [
    { product_name: 'Huevos XL blancos · Bandeja de 30', quantity: 2 },
  ] };
  const f = fixture({ draft: initial, history: [] });
  const pickup = await f.pipeline.processMessage(7, 91, 'Para ir a buscarlos');
  assert.equal(pickup.switchToHuman, true);
  assert.match(pickup.response, /punto y horario de retiro/);
  assert.doesNotMatch(pickup.response, /Las Rojas|Despacho: Gratis/);
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.extractions, 0);
  const saved = f.calls.states.at(-1)[2];
  assert.equal(saved.fulfillment_mode, 'pickup');
  assert.deepEqual(saved.items, initial.items);
});

test('Diva cotiza y guarda Jumbo de 120 y queso con el mejor descuento vigente por producto', async () => {
  const jumbo = 'Huevos Jumbo · Caja de 120';
  const cheese = 'Queso fresco · 700 g';
  const history = [];
  const offer = (id, pct, productIds, expires_at = '2099-01-03') => ({
    id, status: 'sent', sent_at: `2026-12-17T19:0${id}:00Z`, expires_at,
    scope: productIds ? { discount_target: 'products', discount_pct: pct, product_ids: productIds }
      : { discount_target: 'order', discount_pct: pct },
  });
  const f = fixture({
    history,
    products: [
      { id: 42, title: jumbo, price: 44400, stock: 10, active: true },
      { id: 43, title: cheese, price: 10000, stock: 10, active: true },
    ],
    draft: { ...draft(), items: [{ product_name: jumbo, quantity: 1 }, { product_name: cheese, quantity: 1 }] },
    campaignOffers: [offer(1, 30, ['42']), offer(2, 20), offer(3, 15, ['42']), offer(4, 60, null, '2026-12-17')],
  });
  const turn = message => f.pipeline.processMessage(7, 91, message, null, { now: '2026-12-18T15:00:00Z' });
  const review = await turn('Estos son mis datos');
  assert.match(review.response, /Jumbo.*31\.080/);
  assert.match(review.response, /Queso.*8\.000/);
  assert.match(review.response, /Total: \$39\.080/);
  assert.equal(f.calls.orders.length, 0);
  history.push({ direction: 'outbound', content: review.response });
  const confirmation = await turn('Sí, todo correcto');
  assert.match(confirmation.response, /Total: \$39\.080/);
  assert.equal(f.calls.orders.length, 1);
  const [order] = f.calls.orders;
  assert.equal(order.totalPrice, 39080);
  assert.deepEqual(order.items.map(({ price, campaign_group_id }) => [price, campaign_group_id]), [
    [31080, 1], [8000, 2],
  ]);
});

test('un teléfono nuevo conserva las dos Jumbo cafés de 30 y permite confirmar', async () => {
  const coffeeTitle = 'Huevos Jumbo cafés · Bandeja de 30';
  const history = [
    { direction: 'inbound', content: 'Hola, para hoy quiero huevos Jumbo cafés' },
    { direction: 'inbound', content: 'Sería posible 2 bandejas de 30?' },
  ];
  const phoneMessage = 'Y telefono de contacto es 911111112';
  const original = { ...draft(), items: [{ product_name: coffeeTitle, quantity: 2 }] };
  const f = fixture({
    history, draft: original,
    products: ['blancos', 'mixtos', 'cafés'].map((color, i) => ({
      id: i + 50, sku: 'JUMBO30-' + i, title: 'Huevos Jumbo ' + color + ' · Bandeja de 30',
      price: 15990, stock: 20, active: true,
    })),
    settings: { catalog_quantity_prices: JSON.stringify({ 'JUMBO30-2': { totals: [15990, 28911] } }) },
    extract: async (previous, count) => {
      if (count === 1) return previous;
      class Anthropic {
        constructor() {
          this.messages = { create: async () => ({ content: [{ text: JSON.stringify({
            customer_phone: '911111112',
            items: [{ product_name: 'Huevos Jumbo Bandeja de 30', quantity: 2 }],
          }) }] }) };
        }
      }
      const extractor = load('src/services/agents/orders.js', { '@anthropic-ai/sdk': Anthropic });
      return extractor.extractOrderData(history, previous);
    },
  });
  const review = await f.pipeline.processMessage(7, 91, history.at(-1).content);
  assert.match(review.response, /28\.911/);
  history.push({ direction: 'outbound', content: review.response }, { direction: 'inbound', content: phoneMessage });
  const withPhone = await f.pipeline.processMessage(7, 91, phoneMessage);
  assert.doesNotMatch(withPhone.response || '', /¿cu[aá]l prefieres|falta.*color/i);
  const updated = f.calls.states.at(-1)[2];
  assert.equal(updated.customer_phone, '56911111112');
  assert.equal(updated.items[0].name, coffeeTitle, withPhone.response);
  assert.equal(String(updated.items[0].product_id), '52');
  assert.equal(updated.total, 28911);
  assert.equal(f.calls.orders.length, 0);

  history.push({ direction: 'outbound', content: withPhone.response }, { direction: 'inbound', content: 'Sí gracias' });
  await f.pipeline.processMessage(7, 91, 'Sí gracias');
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.orders[0].items[0].quantity, 2);
  assert.equal(String(f.calls.orders[0].items[0].product_id), '52');
  assert.equal(f.calls.orders[0].totalPrice, 28911);
});

test('WhatsApp conserva el menú de dos Jumbo al corregir a mixtas y reconoce Confirmado antes de guardar', async () => {
  const checkout = require('../src/services/order-checkout');
  const pricing = require('../src/services/order-pricing');
  const now = '2026-12-18T14:26:29Z';
  const products = [
    { id: 71, sku: 'DR-EGG-V2-JUMBO-20-CAFE', title: 'Huevos Jumbo cafés · Bandeja de 20', price: 9900, stock: 20 },
    { id: 72, sku: 'DR-EGG-V2-JUMBO-20-MIXTO', title: 'Huevos Jumbo mixtos · Bandeja de 20', price: 9900, stock: 20 },
  ];
  const initial = { ...draft(), delivery_date: '2026-12-19',
    items: [{ product_name: products[0].title, product_id: 71, quantity: 2 }], _egg_color_choices: { 'JUMBO-20': ['CAFE'] } };
  const priorPrice = pricing.priceItems(initial.items, products, { specialPrices: { 71: { quantities: { 2: 19337 } } } });
  initial._reviewed_order = checkout.signature(initial, priorPrice);
  const history = [
    { direction: 'outbound', sent_by: 'ai', created_at: '2026-12-14T22:18:00Z', content: [
      'Te cuento estas dos alternativas, las dos a $16.500 en total:',
      '1) Combo queso y Jumbo: 1 queso fresco de 700 g + 1 bandeja Jumbo de 20 (blancos, cafés o mixtos, como quieras).',
      '2) Combo dos bandejas Jumbo: 2 bandejas Jumbo de 20 huevos, cada una en blancos, cafés o mixtos.',
      'Ambos con despacho gratis en La Serena y Coquimbo, y la promo vale hasta el domingo 20 de diciembre a las 23:59.',
    ].join('\n') },
    { direction: 'outbound', content: checkout.reviewReply(initial, priorPrice) },
  ];
  // El candado simulado deja observar la confirmación sin invocar createOrder.
  const options = { history, products, draft: initial, state: 'future_interest', duplicate: true };
  const { pipeline, calls } = fixture(options);
  const correction = 'Perdon mixtas café y blancas🥰';
  history.push({ direction: 'inbound', content: correction });
  const reviewed = await pipeline.processMessage(7, 91, correction, null, { now });
  assert.match(reviewed.response, /2x Huevos Jumbo mixtos.*\$16\.500/);
  assert.match(reviewed.response, /Despacho: Gratis/);
  assert.match(reviewed.response, /Fecha solicitada: 2026-12-19/);
  assert.equal(calls.claims, 0);
  options.state = reviewed.newState;
  history.push({ direction: 'outbound', content: reviewed.response }, { direction: 'inbound', content: 'Confirmado' });
  const result = await pipeline.processMessage(7, 91, 'Confirmado', null, { now });
  assert.equal(result.duplicate, true);
  assert.equal(calls.claims, 1);
  assert.equal(calls.orders.length, 0);
  assert.equal(calls.extractions, 0);
});

test('reproduce una compra por WhatsApp desde la oferta hasta la anulación, sin WhatsApp', async () => {
  const now = '2026-12-29T21:02:00Z';
  const history = [];
  const record = (direction, content) => history.push({ direction, content, created_at: now });
  const f = fixture({ history, state: 'exploring', trackState: true, webPricing: true, draft: {},
    settings: { payment_info: 'Cuenta de prueba' },
    products: [
      { id: 21, sku: 'DR-EGG-V2-XL-30-BLANCO', title: 'Huevos XL blancos · Bandeja de 30', price: 8792, stock: 20, active: true },
      { id: 22, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', price: 9592, stock: 20, active: true },
    ],
  });
  // Historical opening and quote. Replay actual subsequent inbound messages
  // with newly generated responses in place of the incorrect ones.
  record('inbound', '¡Hola! Quiero más información.');
  record('outbound', '🎄 Tenemos 20% en bandejas XL, L y M y 10% en cajas de huevos hasta el 1 de enero inclusive.\n¿Qué formato te gustaría llevar?');
  record('inbound', 'Solamente por caja ??');
  record('outbound', 'No, el 20% es solo en bandejas (XL, L y M). Las cajas de 120 y 180 tienen 10% navideño.\n\n¿Te cotizo alguna caja en particular?');
  record('inbound', 'Caja no es mucho para mi solo bandeja 30 por eso consulto.');
  record('outbound', 'Te entiendo, una bandeja de 30 es más manejable. Van con 20%:\n\nM cafés o mixtos: $7.192\nL blancos: $7.592\nXL blancos: $8.792\n\n¿Cuál te sirve?');
  record('inbound', 'Los blancos XL$ 8.792 me imagino fresquito ???');
  record('outbound', 'Sí, fresquitos y de gallinas libres de nuestro campo en Altovalsol 🐔. Esa es la bandeja de 30 XL blancos a $8.792, con despacho gratis en La Serena y Coquimbo.\n\n¿Te la pido?');
  const turn = async message => {
    record('inbound', message);
    const result = await f.pipeline.processMessage(7, 91, message, null, { now });
    record('outbound', result.response);
    return result;
  };
  const accepted = await turn('Si por favor se paga al entregar o tranferencia');
  assert.match(accepted.response, /XL blancos.*8\.792/);
  assert.match(accepted.response, /efectivo al recibir o por transferencia/);
  assert.equal(f.calls.states.at(-1)[2].items[0].quantity, 1);
  const changed = await turn('Puede ser mixtas para probar');
  assert.match(changed.response, /XL mixtos.*9\.592/);
  await turn('Le puse mixta');
  assert.equal(f.calls.states.at(-1)[2].items[0].product_id, '22');
  assert.equal(f.calls.states.at(-1)[2].items[0].quantity, 1);
  const cancelled = await turn('No se preocupe déjemelo nulo.');
  assert.equal(cancelled.newState, 'exploring');
  assert.equal(Object.keys(f.calls.states.at(-1)[2]).length, 0);
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.claims, 0);
});

test('el OK al resumen con una consulta de pago registra una sola orden y responde ambas cosas', async () => {
  const history = [];
  const f = fixture({ history, settings: { payment_info: 'Cuenta de prueba' } });
  const review = await f.pipeline.processMessage(7, 91, 'Estos son mis datos');
  history.push({ direction: 'outbound', content: review.response });
  const message = 'Sí, por favor, ¿se paga al recibir o por transferencia?';
  history.push({ direction: 'inbound', content: message });
  const result = await f.pipeline.processMessage(7, 91, message);
  assert.match(result.response, /Pedido confirmado/);
  assert.match(result.response, /efectivo al recibir o por transferencia/);
  assert.equal(f.calls.orders.length, 1);
  assert.equal(f.calls.extractions, 1);
});

for (const message of [
  'Cuánto vale la bandeja de 30 huevos\nO venden al por mayor??',
  '¿Cuánto cuesta una bandeja de 30 o solo venden al por mayor?',
  '¿Cuál es el precio de una bandeja de 30 huevos o venden solamente por mayor?',
  '¿Cuál es el valor de la bandeja de 30 o es solo al por mayor?',
  '¿Venden solo al por mayor? ¿Cuánto vale una bandeja de 30?',
  '¿Puedo comprar una bandeja de 30 o venden solo por mayor?',
]) test(`compra mínima: ${message.replace(/\n/g, ' ')}`, async () => {
  const f = fixture({ state: 'interested', draft: {}, webPricing: true,
    history: [
      { direction: 'inbound', content: '¡Hola! Quiero más información.' },
      { direction: 'outbound', content: 'Tenemos 20% en bandejas XL, L y M y 10% en cajas hasta el 1 de enero inclusive. ¿Qué formato te gustaría llevar?' },
    ],
    products: [
      { id: 51, title: 'Huevos M mixtos · Bandeja de 30', price: 8990, stock: 10, active: true },
      { id: 52, title: 'Huevos L blancos · Bandeja de 30', price: 9490, stock: 10, active: true },
      { id: 53, title: 'Huevos XL blancos · Bandeja de 30', price: 10990, stock: 10, active: true },
      { id: 54, title: 'Huevos XL blancos · Bandeja de 20', price: 8490, stock: 10, active: true },
    ],
    campaignOffers: [{ id: 1, status: 'sent', sent_at: '2026-12-29T21:38:00Z', expires_at: '2027-01-02T03:00:00Z',
      scope: { discount_target: 'selected', discount_pct: 20, product_ids: ['51', '52', '53', '54'],
        meta_adset_id: '120252587156480010', holiday_format: 'trays' } }],
  });
  const result = await f.pipeline.processMessage(7, 91, message, null,
    { now: '2026-12-29T21:39:00Z' });
  assert.match(result.response, /puedes comprar una sola bandeja de 30 huevos/);
  for (const price of ['7.192', '7.592', '8.792']) assert.ok(result.response.includes(price), result.response);
  assert.doesNotMatch(result.response, /Bandeja de 20/);
  assert.equal(result.switchToHuman, undefined);
  assert.equal(result.adminNotice, undefined);
  assert.equal(f.calls.orders.length, 0);
});

for (const message of [
  'Quiero cotizar 10 cajas de XL para mi negocio en La Serena',
  'Necesito precios por mayor para mi negocio',
  '¿Cuánto sale un pallet de huevos?',
]) test(`aviso mayorista: ${message}`, async () => {
  const f = fixture({ state: 'interested', draft: {} });
  const result = await f.pipeline.processMessage(7, 91, message);
  assert.equal(result.switchToHuman, true);
  assert.match(result.adminNotice, /Consulta mayorista/);
  assert.ok(result.adminNotice.includes(message));
  assert.equal(f.calls.orders.length, 0);
});


for (const message of [
  'Si por favor se paga al entregar o tranferencia',
  'Sí, por favor. ¿Se paga al recibir o por transferencia?',
  'Sí, gracias. ¿Cómo se paga?',
  'Sí, ¿puedo pagar por transferencia?',
  'Sí, ¿transferencia o efectivo al recibir?',
  'Sí, por favor, ¿se puede pagar al recibir?',
]) test(`aceptación y pago: ${message}`, async () => {
  const now = '2026-12-29T21:39:00Z';
  const f = fixture({ state: 'interested', draft: {}, webPricing: true, settings: { payment_info: 'Cuenta ficticia' },
    history: [
      { direction: 'outbound', content: 'Es una bandeja de 30 XL blancos a $8.792. ¿Te la pido?', created_at: now },
      { direction: 'inbound', content: message, created_at: now },
    ],
    products: [{ id: 51, sku: 'DR-EGG-V2-XL-30-BLANCO', title: 'Huevos XL blancos · Bandeja de 30', price: 8792, stock: 10 }],
  });
  const result = await f.pipeline.processMessage(7, 91, message, null, { now });
  assert.match(result.response, /XL blancos.*8\.792/);
  assert.match(result.response, /efectivo al recibir o por transferencia/);
  const [item] = f.calls.states.at(-1)[2].items;
  assert.equal(String(item.product_id), '51');
  assert.equal(item.quantity, 1);
  assert.equal(result.switchToHuman, undefined);
  assert.equal(f.calls.orders.length, 0);
});

const mediumTrayProducts = [
  { id: 61, sku: 'DR-EGG-V2-M-30-CAFE', title: 'Huevos M cafés · Bandeja de 30', price: 8990, stock: 10 },
  { id: 62, sku: 'DR-EGG-V2-M-30-MIXTO', title: 'Huevos M mixtos · Bandeja de 30', price: 8990, stock: 10 },
];
const mediumTrayOffer = {
  id: 1, status: 'sent', sent_at: '2026-12-29T21:38:00Z', expires_at: '2027-01-02T03:00:00Z',
  scope: { discount_target: 'selected', discount_pct: 20, product_ids: ['61', '62'],
    meta_adset_id: '120252587156480010', holiday_format: 'trays' },
};
const trayChatNow = '2026-12-29T22:38:00Z';

for (const [size, color, sku, acceptance] of [
  ['M', 'Mixtos', 62, 'Si'],
  ['tamaño M', 'Cafés', 61, 'Sí, por favor'],
  ['Calibre M.', 'Puede ser mixtas para probar', 62, 'Sip'],
  ['Sí', 'Cafés', 61, 'Dale'],
]) test(`elige color después de «${size}» y conserva la bandeja con «${acceptance}»`, async () => {
  const history = [
    { direction: 'inbound', content: '30huevos M', created_at: trayChatNow },
    { direction: 'outbound', content: 'La bandeja de 30 huevos M cafés o mixtos está a $7.192 con el 20% de descuento. Y desde una bandeja el despacho es gratis en La Serena y Coquimbo.\n\n¿Cafés o mixtos?', created_at: trayChatNow },
  ];
  const f = fixture({ history, state: 'interested', draft: {}, trackState: true, webPricing: true,
    products: mediumTrayProducts, campaignOffers: [mediumTrayOffer] });
  const turn = async content => {
    history.push({ direction: 'inbound', content, created_at: trayChatNow });
    const result = await f.pipeline.processMessage(7, 91, content, null, { now: trayChatNow });
    history.push({ direction: 'outbound', content: result.response, created_at: trayChatNow });
    return result;
  };
  const clarification = await turn(size);
  assert.match(clarification.response, /30 huevos tamaño M.*cafés o mixtos/i);
  assert.equal(f.calls.states.length, 0);
  const quote = await turn(color);
  assert.match(quote.response, /7\.192.*¿Te lo pido\?/);
  const checkout = await turn(acceptance);
  assert.match(checkout.response, /7\.192/);
  assert.match(checkout.response, /dirección/);
  assert.doesNotMatch(checkout.response, /caja|¿Qué producto/i);
  const [item] = f.calls.states.at(-1)[2].items;
  assert.equal(Number(item.product_id), sku);
  assert.equal(item.quantity, 1);
  assert.equal(f.calls.orders.length, 0);
});

for (const question of ['¿Te lo pido?', '¿Te la preparo?', '¿Te lo reservo?']) {
  test(`conserva la oferta original al aceptar «${question}»`, async () => {
    const history = [{ direction: 'outbound', content: `Huevos M mixtos, bandeja de 30 a $7.192. ${question}`, created_at: trayChatNow }];
    const f = fixture({ history, state: 'interested', draft: {}, webPricing: true,
      products: mediumTrayProducts, campaignOffers: [mediumTrayOffer] });
    const result = await f.pipeline.processMessage(7, 91, 'Si', null, { now: trayChatNow });
    assert.match(result.response, /M mixtos.*7\.192/);
    assert.match(result.response, /dirección/);
    assert.doesNotMatch(result.response, /caja|¿Qué producto/i);
    assert.equal(f.calls.orders.length, 0);
  });
}

for (const [quantity, question, approval, count] of [
  ['Una bandeja de treinta.', '¿Tienen queso o aceitunas?', 'Si, los datos estan correctos.', 1],
  ['Una de 30', '¿Hay aceitunas y queso de cabra?', 'Confirmo pedido.', 1],
  ['Dos bandejas de 30 huevos', '¿Venden queso y aceitunas?', 'Los datos son correctos.', 2],
]) test(`conserva la cotización al elegir «${quantity}» y confirma con «${approval}»`, async () => {
  const now = '2026-12-29T22:40:00Z';
  const history = [{ direction: 'outbound', content: 'Anotado: XL mixto, bandeja de 30 a $9.592. ¿Te preparo una o dos?', created_at: now }];
  const f = fixture({ history, state: 'interested', trackState: true, webPricing: true,
    draft: { ...draft(), items: [] },
    products: [
      { id: 71, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', price: 9592, stock: 10 },
      { id: 72, sku: 'DR-EGG-V2-XL-30-CAFE', title: 'Huevos XL cafés · Bandeja de 30', price: 10392, stock: 10 },
      { id: 73, title: 'Queso de cabra', price: 10000, stock: 10 },
      { id: 74, title: 'Aceitunas verdes', price: 2000, stock: 0 },
    ],
  });
  const turn = async content => {
    history.push({ direction: 'inbound', content, created_at: now });
    const result = await f.pipeline.processMessage(7, 91, content, null, { now });
    history.push({ direction: 'outbound', content: result.response, created_at: now });
    return result;
  };
  const review = await turn(quantity);
  assert.match(review.response, new RegExp(`${count}x Huevos XL mixtos`));
  assert.match(review.response, /¿Todo correcto\?/);
  const availability = await turn(question);
  assert.match(availability.response, /Tenemos disponible: Queso de cabra/i);
  assert.match(availability.response, /no tenemos aceitunas disponibles/i);
  assert.equal(f.calls.orders.length, 0);
  const result = await turn(approval);
  assert.equal(result.orderCreated.orderId, 812);
  assert.equal(result.switchToHuman, undefined);
  assert.equal(f.calls.orders.length, 1);
});

for (const [text, grade, qty] of [
  ['¡Hola! Quiero más información.quiero una bandeja de 30\nCalle de prueba 231 serena centro\nCelular 911111111', 'XL', 1],
  ['Quiero dos bandejas de 30. Mi dirección es Calle de prueba 231, La Serena.', 'Tamaño M', 2],
]) test(`pregunta primero el tamaño y conserva datos con «${grade}»`, async () => {
  const now = '2026-12-29T22:40:00Z';
  const history = [];
  const item = { product_name: 'Bandeja 30 huevos', quantity: qty };
  const original = { ...draft(), address: 'Calle de prueba 231', customer_phone: '56911111111', items: [item] };
  const f = fixture({ history, state: 'interested', trackState: true, draft: {}, webPricing: true,
    extract: () => original, products: [...mediumTrayProducts,
      { id: 71, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', price: 9592, stock: 10 },
      { id: 72, sku: 'DR-EGG-V2-XL-30-CAFE', title: 'Huevos XL cafés · Bandeja de 30', price: 10392, stock: 10 },
    ],
  });
  const turn = async content => {
    history.push({ direction: 'inbound', content, created_at: now });
    const result = await f.pipeline.processMessage(7, 91, content, null, { now });
    history.push({ direction: 'outbound', content: result.response, created_at: now });
    return result;
  };
  const size = await turn(text);
  assert.match(size.response, /tamaño prefieres: M o XL/i);
  assert.doesNotMatch(size.response, /Huevos [MX].*Bandeja/);
  const color = await turn(grade);
  assert.match(color.response, /mixtas.*café/i);
  const review = await turn('Mixtas');
  assert.match(review.response, new RegExp(`${qty}x Huevos (?:M|XL) mixtos`));
  const saved = f.calls.states.at(-1)[2];
  assert.equal(saved.address, original.address);
  assert.equal(saved.customer_phone, original.customer_phone);
  assert.equal(f.calls.orders.length, 0);
});

const campaignCartProducts = [
  { id: 61, sku: 'DR-EGG-V2-M-30-CAFE', title: 'Huevos M cafés · Bandeja de 30', price: 8990, stock: 10 },
  { id: 71, sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', price: 11990, stock: 10 },
  { id: 72, sku: 'DR-EGG-V2-XL-30-CAFE', title: 'Huevos XL cafés · Bandeja de 30', price: 12990, stock: 10 },
  { id: 81, sku: 'DR-EGG-V2-M-180-CAFE', title: 'Huevos M cafés · Caja de 180', price: 40000, stock: 10 },
];
const [campaignM, campaignXL, campaignCoffeeXL, campaignBox] = campaignCartProducts;
const campaignCartNow = '2027-01-02T01:09:00Z';
const fixedCartOffer = (product, price, minimum, settings = {}) => ({
  id: product.id, product_id: String(product.id), product_title: product.title, message_id: 100,
  offer_price: price, scope: { min_units: minimum }, status: 'sent',
  sent_at: '2027-01-01T23:44:00Z', expires_at: '2027-01-02T12:12:00Z', ...settings,
});
const cartMOffer = fixedCartOffer(campaignM, 5900, 2);
const cartBoxOffer = fixedCartOffer(campaignBox, 28500, 1);
const cartLine = (product, quantity) => ({ product_id: String(product.id), product_name: product.title, quantity });

test('campaña M a XL: conversación de Pablo recalcula el pedido con la base vigente', async () => {
  const history = [
    { direction: 'outbound', content: '1 bandeja XL a $9.000 o 2 XL a $16.000.', created_at: '2026-12-15T19:53:00Z' },
    { direction: 'outbound', id: 100, content: 'M cafés a $5.900 desde 2 bandejas y caja M a $28.500.', created_at: '2027-01-01T23:44:00Z' },
  ];
  const f = fixture({ history, trackState: true, webPricing: true,
    products: campaignCartProducts,
    boxAd: { ad_id: require('../src/services/diez-rios-box-ad').XL_OPENING_AD_IDS[0], message_id: 9 },
    pool: { query: async sql => ({ rows: sql.includes('FROM box_ad_customers')
      ? [{ ad_id: require('../src/services/diez-rios-box-ad').XL_OPENING_AD_IDS[0], entry_message_id: 9 }] : [] }) },
    campaignOffers: [cartMOffer, cartBoxOffer, {
      id: 99, status: 'sent', sent_at: '2026-12-29T15:00:00Z', expires_at: '2027-01-02T03:00:00Z',
      scope: { discount_target: 'selected', discount_pct: 20, product_ids: ['61', '71', '72'],
        meta_adset_id: '120252587156480010', holiday_format: 'trays' },
    }],
    draft: { items: [cartLine(campaignM, 2)], city: 'Coquimbo' },
  });
  const turn = async content => {
    history.push({ direction: 'inbound', content, created_at: campaignCartNow });
    const result = await f.pipeline.processMessage(7, 91, content, null, { now: campaignCartNow });
    history.push({ direction: 'outbound', content: result.response, created_at: campaignCartNow });
    return result.response;
  };
  assert.match(await turn('XL'), /2 bandejas de 30 huevos XL/);
  const quote = await turn('Mixtos');
  assert.match(quote, /2x Huevos XL mixtos.*19\.184/);
  assert.doesNotMatch(quote, /14\.400|Huevos M cafés/);
  assert.equal(f.calls.orders.length, 0);
  assert.equal(f.calls.claims, 0);
});

for (const { name, items, expected, extra = [], prior = items, message = 'Estos son mis datos', offers = [cartMOffer, cartBoxOffer] } of [
  { name: 'una bandeja M al precio normal', items: [cartLine(campaignM, 1)], expected: 8990 },
  { name: 'dos bandejas M al precio de oferta', items: [cartLine(campaignM, 2)], expected: 11800 },
  { name: 'tres bandejas M al precio de oferta sin tope', items: [cartLine(campaignM, 3)], expected: 17700 },
  { name: 'una caja M accede a su propio precio', items: [cartLine(campaignBox, 1)], expected: 28500 },
  { name: 'la caja no cuenta para el mínimo de bandejas', items: [cartLine(campaignM, 1), cartLine(campaignBox, 1)], expected: 37490 },
  { name: 'una XL no cuenta para el mínimo de M', items: [cartLine(campaignM, 1), cartLine(campaignXL, 1)], expected: 20980 },
  { name: 'bajar de dos a una elimina el precio guardado', items: [{ ...cartLine(campaignM, 1), locked_quote: true, promotion_offer: true, price: 5900 }],
    prior: [cartLine(campaignM, 2)], expected: 8990 },
  { name: 'cambiar M a XL descarta el precio guardado', items: [{ ...cartLine(campaignXL, 1), locked_quote: true, promotion_offer: true, price: 5900 }],
    prior: [cartLine(campaignM, 1)], message: 'Quiero huevos XL mixtos', expected: 11990 },
  { name: 'una XL usa su propia oferta vigente', items: [cartLine(campaignCoffeeXL, 1)], extra: [fixedCartOffer(campaignCoffeeXL, 10500, 1)], expected: 10500 },
  { name: 'una oferta vencida no vuelve desde el texto anterior', items: [cartLine(campaignM, 1)],
    offers: [{ ...cartMOffer, expires_at: '2027-01-02T00:00:00Z' }], expected: 8990 },
]) {
  test('campaña M a XL: ' + name, async () => {
    const history = [{ id: 100, direction: 'outbound', content: '[Template: oferta campaña]\nHuevos M cafés · Bandeja de 30 a $5.900. ¿Qué cantidad quieres?', created_at: '2027-01-01T23:44:00Z' }];
    const f = fixture({ history, products: campaignCartProducts, campaignOffers: [...offers, ...extra],
      draft: { ...draft(), delivery_date: undefined, items: prior },
      extract: previous => ({ ...previous, items }),
    });
    const result = await f.pipeline.processMessage(7, 91, message, null, { now: campaignCartNow });
    assert.ok(result.response.includes('Total: $' + expected.toLocaleString('es-CL')), result.response);
    assert.equal(f.calls.orders.length, 0);
    assert.equal(f.calls.claims, 0);
  });
}
