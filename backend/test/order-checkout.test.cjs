const test = require('node:test');
const assert = require('node:assert/strict');
const checkout = require('../src/services/order-checkout');

const draft = { customer_name: 'Cliente Prueba', address: 'Plaza de Armas s/n', city: 'La Serena',
  customer_phone: '56911111111', notes: 'No despachar' };
const priced = { items: [{ name: 'Huevos XL', quantity: 1, price: 11990 }], total: 11990 };
const history = [{ direction: 'outbound', content: checkout.reviewReply(draft, priced) }];

test('un rechazo posterior invalida el resumen aunque el siguiente mensaje diga OK', () => {
  for (const content of ['SALIR', 'No.', 'NO QUIERO HUEVOS NI HACER PEDIDO', 'no necesito huevos porque están muy caros']) {
    const events = [...history, { direction: 'inbound', content }, { direction: 'inbound', content: 'OK' }];
    assert.equal(checkout.matchesReview(draft, draft, priced, events), false, content);
    assert.equal(checkout.matchesReview({ ...draft, _reviewed_order: checkout.signature(draft, priced) }, draft, priced, events), false, content);
    assert.equal(checkout.matchesReview(draft, draft, priced, [...events, ...history]), true, content);
  }
});

test('separa solo las comunas completas repetidas al final de la dirección', () => {
  const cases = [
    ['Plaza de Armas s/n, La Serena, LA SERENA', 'La Serena', 'Plaza de Armas s/n'],
    ['Av. La Serena 123, depto. 4', 'La Serena', 'Av. La Serena 123, depto. 4'],
    ['Calle 123, Tomé, TOME', 'Tomé', 'Calle 123'],
    ['Calle 123, La Serena Norte', 'La Serena', 'Calle 123, La Serena Norte'],
    ['La Serena, La Serena', 'La Serena', 'La Serena'],
  ];
  for (const [address, city, expected] of cases) {
    const original = { address, city };
    assert.equal(checkout.normalizeDraft(original).address, expected);
    assert.equal(original.address, address, 'no altera el borrador anterior');
  }
  assert.equal(checkout.formatAddress({ address: 'La Serena', city: 'La Serena' }), 'La Serena');
});

test('un resumen guardado por la versión anterior acepta la misma dirección normalizada', () => {
  const signature = JSON.parse(checkout.signature(draft, priced));
  signature.address = 'plaza de armas s/n, la serena, la serena';
  const previous = { ...draft, address: signature.address, _reviewed_order: JSON.stringify(signature) };
  assert.equal(checkout.matchesReview(previous, draft, priced, history), true);
  for (const change of [{ address: 'Otra calle 456' }, { city: 'Coquimbo' },
    { customer_phone: '56922222222' }, { notes: 'Entregar a otra persona' }]) {
    assert.equal(checkout.matchesReview(previous, { ...draft, ...change }, priced, history), false);
  }
  assert.equal(checkout.matchesReview(previous, draft, priced, []), false);
  assert.equal(checkout.matchesReview({ ...previous, _reviewed_order: 'invalid' }, draft, priced, history), false);
});

test('un resumen anterior sin firma admite solo la misma dirección y los mismos productos', () => {
  const previous = { ...draft, address: 'Plaza de Armas s/n, La Serena' };
  assert.equal(checkout.matchesReview(previous, draft, priced, history), true);
  assert.equal(checkout.matchesReview(previous, { ...draft, address: 'Otra calle 456' }, priced, history), false);
});

test('aclaraciones breves conservan solo un resumen enviado y vigente', () => {
  const previous = { ...draft, _reviewed_order: checkout.signature(draft, priced) };
  for (const text of [checkout.PAYMENT_REVIEW_REPLY, checkout.REVIEW_REMINDER]) {
    const followup = { direction: 'outbound', content: text };
    assert.equal(checkout.matchesReview(previous, draft, priced, [...history, followup]), true);
    assert.equal(checkout.matchesReview(previous, draft, priced, [followup]), false);
    assert.equal(checkout.matchesReview(previous, draft, { ...priced, total: 20000 }, [...history, followup]), false);
    for (const content of ['¿Quieres cancelar el pedido?', 'Otra promoción', 'Pedido confirmado']) {
      assert.equal(checkout.matchesReview(previous, draft, priced, [...history, { direction: 'outbound', content }, followup]), false);
    }
    assert.equal(checkout.matchesReview(previous, { ...draft, notes: 'Otra nota' }, priced, [...history, followup]), false);
  }
});

test('conserva la bandeja XL blanca ante un sí y acepta el color alternativo explícito', () => {
  const { chooseColors } = require('../src/services/egg-order-color');
  const { isBareAffirmative } = require('../src/services/order-input-policy');
  const products = [['BLANCO', 'blancos'], ['MIXTO', 'mixtos'], ['CAFE', 'café']].map(([color, label], id) => ({
    id: id + 1, sku: 'DR-EGG-V2-XL-30-' + color, title: 'Huevos XL ' + label + ' · Bandeja de 30', price: 10990
  }));
  const generic = { product_name: 'Huevos XL bandeja 30', quantity: 2 };
  const previous = { items: [{ product_name: products[0].title, product_id: 1, quantity: 2 }] };
  const draft = { items: [generic] };
  assert.equal(isBareAffirmative('sip'), true);
  assert.equal(isBareAffirmative('sip pero mixtos'), false);
  assert.equal(chooseColors({ products, previous, draft, message: 'sip', affirmative: true }), null);
  assert.equal(draft.items[0].product_id, 1);
  assert.equal(draft.items[0].quantity, 2);
  const pickup = { items: [generic] };
  const unavailable = chooseColors({ products: products.slice(1), previous,
    draft: pickup, message: 'XL en blancos', affirmative: false });
  assert.match(unavailable, /no está disponible/);
  const substitute = { items: [generic] };
  assert.equal(chooseColors({ products: products.slice(1), previous: pickup,
    draft: substitute, message: 'En mixtos', affirmative: false }), null);
  assert.equal(substitute.items[0].product_id, 2);
  assert.equal(substitute.items[0].quantity, 2);
  assert.match(chooseColors({ products, previous: {}, draft: { items: [generic] }, message: '2 bandejas XL' }), /blancas/);
});

test('distingue retiro y consulta de precio durante el cierre', () => {
  const { isPickupRequest, requestsDispatchInstead, isCheckoutPriceQuestion } = require('../src/services/order-input-policy');
  assert.equal(isPickupRequest('Para ir a buscarlos'), true);
  assert.equal(isPickupRequest('Cliente prefiere ir a buscarlos (retiro en tienda) en lugar de despacho'), true);
  assert.equal(isPickupRequest('Vivo en una parcela cerca de Las Rojas'), false);
  assert.equal(isPickupRequest('No quiero ir a buscarlos, prefiero despacho'), false);
  assert.equal(requestsDispatchInstead('Mejor con despacho'), true);
  assert.equal(isCheckoutPriceQuestion('El preci varía si son 2'), true);
  assert.equal(isCheckoutPriceQuestion('Quiero cambiar a 2 bandejas'), false);
  const reviewed = { ...draft, _reviewed_order: checkout.signature(draft, priced) };
  const priceAnswer = checkout.priceReply(priced, []) + '\n\n¿Confirmas el pedido del resumen anterior?';
  assert.match(priceAnswer, /11\.990/);
  assert.equal(checkout.matchesReview(reviewed, reviewed, priced, [...history, { direction: 'outbound', content: priceAnswer }]), true);
  assert.equal(checkout.matchesReview(reviewed, reviewed, { ...priced, total: 12990 }, history), false);
});

test('verifica el stock total si el mismo producto tiene líneas promocionadas y a precio habitual', () => {
  const item = { name: 'Huevos XL cafés', product_id: '1', matched: true, quantity: 2, price: 9000 };
  const split = { items: [item, { ...item, price: 12000 }] };
  assert.match(checkout.catalogIssue(split, [{ id: '1', stock: 3 }]), /No hay disponibilidad suficiente/);
  assert.equal(checkout.catalogIssue(split, [{ id: '1', stock: 4 }]), null);
});

test('un sticker pide el sí solo para un resumen vigente y una vez por revisión', () => {
  const review = { ...history[0], id: 10, sent_by: 'ai' };
  const reminder = { direction: 'outbound', content: checkout.STICKER_REVIEW_REPLY,
    outbound_queue: { state: 'queued' } };
  const payment = { direction: 'outbound', content: 'Recibimos el comprobante' };
  const answer = { id: 13, direction: 'inbound', content: 'Sí', type: 'text' };
  assert.equal(checkout.shouldRequestStickerConfirmation([review], 12), true);
  assert.equal(checkout.shouldRequestStickerConfirmation([review, reminder], 14), false);
  assert.equal(checkout.shouldRequestStickerConfirmation([review, payment], 12), false);
  assert.equal(checkout.shouldRequestStickerConfirmation([review, answer], 12), false);
  assert.equal(checkout.shouldRequestStickerConfirmation([review], 9), false);
  assert.equal(checkout.shouldRequestStickerConfirmation([
    { ...review, outbound_queue: { state: 'queued' } },
  ], 12), false);
  assert.equal(checkout.matchesReview({ ...draft, _reviewed_order: checkout.signature(draft, priced) },
    draft, priced, [review, reminder]), true);
});
