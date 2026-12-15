const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chooseColors } = require('../src/services/egg-order-color');
const { isCheckoutPriceQuestion, isStandaloneDeliveryPreference } = require('../src/services/order-input-policy');
const { turn } = require('../src/services/campaign-combos');

const eggs = grade => [
  { id: 'white', sku: `DR-EGG-V2-${grade}-30-BLANCO`, title: `Huevos ${grade} blancos · Bandeja de 30` },
  { id: 'brown', sku: `DR-EGG-V2-${grade}-30-CAFE`, title: `Huevos ${grade} cafés · Bandeja de 30` },
];

test('lo escrito como Loscafe fija el color de las tres bandejas y la consulta siguiente lo conserva', () => {
  const products = eggs('L');
  const previous = { items: [{ product_name: 'Bandeja L', quantity: 3 }], _egg_color_pending: 'L-30' };
  const draft = structuredClone(previous);
  assert.equal(chooseColors({ products, previous, draft, message: 'Loscafe' }), null);
  assert.deepEqual(draft.items, [{ product_name: products[1].title, product_id: 'brown', quantity: 3 }]);
  assert.equal(isCheckoutPriceQuestion('Cuanto saldria'), true);
  const next = structuredClone(draft);
  assert.equal(chooseColors({ products, previous: draft, draft: next, message: 'Cuanto saldria' }), null);
  assert.deepEqual(next.items, draft.items);
});

test('el combo conserva su elección cuando el cliente reitera la opción y luego indica un horario', () => {
  const products = [...eggs('XL'), { id: 'cheese', title: 'Queso fresco de 700 g' }];
  const offers = [{ id: 'offer', offer_price: 18000, scope: {
    combo_name: 'XL con queso fresco',
    combo_groups: [
      { label: 'Bandeja XL de 30', product_ids: ['white', 'brown'], quantity: 1 },
      { label: 'Queso', product_ids: ['cheese'], quantity: 1 },
    ],
  } }];
  const selection = turn({ offers, products, previous: { id: 'offer', choices: { 1: 'cheese' } }, message: 'Cafe' });
  assert.deepEqual(selection.items.map(item => item.product_id), ['brown', 'cheese']);
  const previous = { ...selection.state, items: selection.items };
  assert.equal(turn({ offers, products, previous, message: '3' }), null);
  assert.equal(isStandaloneDeliveryPreference('Mañana en la tarde tipo 3'), true);
  assert.equal(isStandaloneDeliveryPreference('¿Mañana hacen reparto?'), false);
  assert.equal(isStandaloneDeliveryPreference('Mañana y agrega una bandeja'), false);
});
