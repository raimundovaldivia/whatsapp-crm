'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chooseColors, isColorOnlyReply } = require('../src/services/egg-order-color');

const jumboCafe = 'Huevos Jumbo cafés · Bandeja de 20';
const products = [
  { id: 42, sku: 'DR-EGG-V2-JUMBO-20-CAFE', title: jumboCafe },
  { id: 43, sku: 'DR-EGG-V2-JUMBO-20-MIXTO', title: 'Huevos Jumbo mixtos · Bandeja de 20' },
  { id: 44, sku: 'DR-EGG-V2-JUMBO-20-BLANCO', title: 'Huevos Jumbo blancos · Bandeja de 20' },
];
const jumboTrays = { product_name: 'Huevos Jumbo · Bandeja de 20', quantity: 2 };

test('reconoce el color en una compra escrita como cantidad, calibre, color y formato', () => {
  const draft = { items: [{ ...jumboTrays }] };
  const response = chooseColors({ products, previous: {}, draft, message: '2 jumbo cafe de 20 porfa' });
  assert.equal(response, null);
  assert.deepEqual(draft.items, [{ product_name: jumboCafe, product_id: 42, quantity: 2 }]);
  assert.deepEqual(draft._egg_color_choices, { 'JUMBO-20': ['CAFE'] });
  assert.equal(draft._egg_color_pending, undefined);
});

test('acepta una respuesta de color con negrita y emoji y conserva las bandejas del borrador', () => {
  const previous = { _egg_color_pending: 'JUMBO-20', items: [jumboTrays] };
  const draft = { items: [] };
  const message = '☝🏻 *cafe*';
  assert.equal(isColorOnlyReply(message), true);
  assert.equal(chooseColors({ products, previous, draft, message }), null);
  assert.deepEqual(draft.items, [{ product_name: jumboCafe, product_id: 42, quantity: 2 }]);
  assert.equal(draft._egg_color_pending, undefined);
});

test('sigue pidiendo el color si falta o el cliente ofrece alternativas', () => {
  for (const message of ['2 jumbo de 20 porfa', '2 jumbo cafe o mixtos de 20 porfa']) {
    const draft = { items: [{ ...jumboTrays }] };
    assert.match(chooseColors({ products, previous: {}, draft, message }), /¿prefieres/);
    assert.equal(draft._egg_color_pending, 'JUMBO-20');
    assert.equal(draft._egg_color_choices, undefined);
  }
});

test('pide aclaración si el color solicitado está agotado', () => {
  const draft = { items: [{ ...jumboTrays }] };
  const availableProducts = [{ ...products[0], inventoryQuantity: 0 }, ...products.slice(1)];
  const response = chooseColors({ products: availableProducts, previous: {}, draft, message: '2 jumbo cafe de 20 porfa' });
  assert.match(response, /Esa presentación no está disponible/);
  assert.equal(draft._egg_color_choices, undefined);
});
