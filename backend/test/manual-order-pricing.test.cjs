'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculate, summary, verify } = require('../src/services/manual-order-pricing');

const catalog = [{ id: 'xl', title: 'Huevos XL cafés', price: 12990, quantity_prices: [12990, 22000] }];
const item = { productId: 'xl', quantity: 2 };
const context = { enabled: false };

test('el precio manual por unidad se aplica antes del descuento y el despacho se suma por separado', () => {
  const quote = calculate({
    items: [{ ...item, unitPrice: '8500', discount: '10' }],
    discount: '500', discountType: 'fixed', deliveryFee: '1500',
  }, catalog, context);
  assert.equal(quote.items[0].volume_total, 17000);
  assert.equal(quote.items[0].price, 7400);
  assert.equal(quote.productsTotal, 14800);
  assert.equal(quote.deliveryFee, 1500);
  assert.equal(quote.total, 16300);
  assert.equal(quote.saving, 2200);
  assert.match(summary(quote), /Despacho: \$1\.500\nTotal: \$16\.300/);
});

test('el total manual corresponde a productos y el cargo queda incluido en la firma', () => {
  const input = { items: [item], manualTotal: '8500' };
  const quote = calculate({ ...input, deliveryFee: '1500' }, catalog, context);
  assert.equal(quote.items[0].line_total, 8500);
  assert.equal(quote.total, 10000);
  assert.throws(() => verify(calculate(input, catalog, context), quote.signature), { status: 409 });
});

test('dejar el campo vacío o en cero mantiene la cotización automática', () => {
  const input = { items: [item] };
  const quote = calculate(input, catalog, context);
  assert.equal(calculate({ items: [{ ...item, unitPrice: '' }], deliveryFee: '' }, catalog, context).signature, quote.signature);
  assert.equal(calculate({ ...input, deliveryFee: '0' }, catalog, context).signature, quote.signature);
  assert.equal(calculate({ items: [{ ...item, unitPrice: '0' }], deliveryFee: '1500' }, catalog, context).total, 1500);
  for (const deliveryFee of [-1, '0.5', ' ', true]) {
    assert.throws(() => calculate({ ...input, deliveryFee }, catalog, context), { status: 400 });
  }
});
