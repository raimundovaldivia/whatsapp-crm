const test = require('node:test');
const assert = require('node:assert/strict');
const checkout = require('../src/services/order-checkout');
const pricing = require('../src/services/order-pricing');
const { isReviewedAffirmative } = require('../src/services/order-input-policy');
const { chooseColors } = require('../src/services/egg-order-color');
const trayMenu = require('../src/services/tray-menu-offer');

const products = [
  { id: 71, sku: 'DR-EGG-V2-JUMBO-20-CAFE', title: 'Huevos Jumbo cafés · Bandeja de 20', price: 9900, inventoryQuantity: 20 },
  { id: 72, sku: 'DR-EGG-V2-JUMBO-20-MIXTO', title: 'Huevos Jumbo mixtos · Bandeja de 20', price: 9900, inventoryQuantity: 20 },
  { id: 73, sku: 'DR-EGG-V2-JUMBO-20-BLANCO', title: 'Huevos Jumbo blancos · Bandeja de 20', price: 9900, inventoryQuantity: 20 },
  { id: 80, sku: 'DR-EGG-V2-XL-30-CAFE', title: 'Huevos XL cafés · Bandeja de 30', price: 9900, inventoryQuantity: 20 },
];
const menu = {
  direction: 'outbound', sent_by: 'ai', created_at: '2026-12-14T22:18:00Z',
  content: [
    'Te cuento estas dos alternativas, las dos a $16.500 en total:',
    '',
    '1) Combo queso y Jumbo: 1 queso fresco de 700 g + 1 bandeja Jumbo de 20 (blancos, cafés o mixtos, como quieras).',
    '2) Combo dos bandejas Jumbo: 2 bandejas Jumbo de 20 huevos, cada una en blancos, cafés o mixtos.',
    '',
    'Ambos con despacho gratis en La Serena y Coquimbo, y la promo vale hasta el domingo 20 de diciembre a las 23:59.',
  ].join('\n'),
};
const campaign = { direction: 'outbound', created_at: '2026-12-18T13:11:00Z', content: '20% de descuento en bandejas XL, L y M.' };
const now = new Date('2026-12-18T14:26:29Z');
const shipping = { fee: 1500, freeFrom: 20000 };
const details = {
  customer_name: 'Cliente de prueba', customer_phone: '56911111111', city: 'La Serena', address: 'Dirección de prueba 123',
  delivery_date: '2026-12-19',
};
const basket = { ...details, items: [{ product_name: products[0].title, product_id: 71, quantity: 2 }],
  _egg_color_choices: { 'JUMBO-20': ['CAFE'] } };

test('corregir Jumbo cafés a mixtos conserva cantidad y fecha, aplica el menú y acepta Confirmado', () => {
  const wrong = pricing.priceItems(basket.items, products, { specialPrices: { 71: { quantities: { 2: 19337 } } } });
  const oldReview = [{ direction: 'outbound', content: checkout.reviewReply(basket, wrong) }];
  const previous = { ...basket, _reviewed_order: checkout.signature(basket, wrong) };
  const corrected = { ...previous };
  assert.equal(chooseColors({ products, previous, draft: corrected, message: 'Perdon mixtas café y blancas🥰' }), null);
  assert.deepEqual(corrected.items.map(({ product_id, quantity }) => ({ product_id, quantity })), [{ product_id: 72, quantity: 2 }]);
  assert.equal(corrected.delivery_date, '2026-12-19');

  const listPrice = pricing.priceItems(corrected.items, products, { campaignDiscounts: [{ id: 9, pct: 20, productIds: ['80'] }] });
  const quote = trayMenu.quote(listPrice, products, corrected, [menu, ...oldReview, campaign], now, shipping);
  assert.equal(quote.total, 16500);
  assert.equal(quote.deliveryFee, 0);
  assert.equal(quote.items[0].price, 8250);
  assert.equal(String(quote.items[0].product_id), '72');
  assert.equal(checkout.matchesReview(previous, corrected, quote, oldReview), false);

  const summary = checkout.reviewReply(corrected, quote);
  assert.match(summary, /Jumbo mixtos/);
  assert.match(summary, /16\.500/);
  const reviewed = { ...corrected, _reviewed_order: checkout.signature(corrected, quote) };
  const approval = 'Confirmado';
  assert.equal(isReviewedAffirmative(approval, reviewed), true);
  assert.equal(isReviewedAffirmative('Confirmado, pero cambia a cafés', reviewed), false);
  assert.equal(checkout.matchesReview(reviewed, reviewed, quote, [{ direction: 'outbound', content: summary }]), true);
});

test('una respuesta con fecha seguida del color resuelve ambos datos sin volver a pedir el color', () => {
  const previous = { ...details, items: [{ product_name: '2 bandejas Jumbo de 20', quantity: 2 }], _egg_color_pending: 'JUMBO-20' };
  const draft = { ...previous };
  assert.equal(chooseColors({ products, previous, draft, message: 'Mejor si es.para el sabado café gracias' }), null);
  assert.equal(draft.items[0].product_id, 71);
  assert.equal(draft.delivery_date, details.delivery_date);
});

test('el total solo aplica al formato anunciado, en cobertura y dentro de la vigencia', () => {
  const current = pricing.priceItems(basket.items, products);
  for (const [cart, draft, messages, date] of [
    [current, basket, [{ ...menu, direction: 'inbound' }], now],
    [current, basket, [{ ...menu, agent_type: 'sales' }], now],
    [current, { ...basket, city: 'Otra comuna' }, [menu], now],
    [current, { ...basket, delivery_date: '2026-12-21' }, [menu], now],
    [current, basket, [menu], new Date('2026-12-21T03:01:00Z')],
    [pricing.priceItems([{ ...basket.items[0], quantity: 1 }], products), basket, [menu], now],
    [pricing.priceItems([{ product_name: products[3].title, quantity: 2 }], products), basket, [menu], now],
  ]) assert.equal(trayMenu.quote(cart, products, draft, messages, date, shipping), null);
});
