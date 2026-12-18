import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historicalItems, repeatOrderProducts } from './repeat-order-products.mjs';

const box180 = { id: 180, title: 'Huevos XL cafés · Caja de 180', is_business: true };
const box120 = { id: 120, title: 'Huevos XL cafés · Caja de 120', is_business: true };
const tray = { id: 30, title: 'Huevos XL cafés · Bandeja de 30', is_business: true };
const repeat = (name, products, productId) => repeatOrderProducts({
  source: 'bot',
  items: historicalItems([{ name, quantity: 1, product_id: productId }]),
}, products)[0];

test('an older B2B name offers current business boxes of the same size and color', () => {
  const line = repeat('B2B HUEVOS CAFE XL', [
    box180, box120, tray,
    { ...box180, id: 1, title: 'Huevos XL blancos · Caja de 180' },
    { ...box180, id: 2, title: 'Huevos L cafés · Caja de 180' },
    { ...box180, id: 3, stock: 0 },
    { ...box180, id: 4, active: false },
    { ...box180, id: 5, is_business: false },
  ]);
  assert.equal(line.item.quantity, 1);
  assert.deepEqual(line.options, [box180, box120]);
  assert.equal(line.confirmFormat, true);
  assert.equal(repeat('B2B HUEVOS CAFE XL', [box120]).confirmFormat, true);
});

test('an explicit capacity or matching local ID resolves a historical box', () => {
  assert.deepEqual(repeat('B2B HUEVOS CAFE XL CAJA DE 180', [box120, box180]).options, [box180]);
  assert.deepEqual(repeat('B2B HUEVOS CAFE XL CAJA DE 180', [box120]).options, []);
  const byId = repeat('B2B HUEVOS CAFE XL', [box180, box120], 180);
  assert.deepEqual(byId.options, [box180]);
  assert.equal(byId.confirmFormat, undefined);
});

test('exact titles and earlier tray formats retain their behavior', () => {
  assert.deepEqual(repeat(box180.title, [box180, tray]).options, [box180]);
  assert.deepEqual(repeat('Huevos de campo tamaño XL bandeja de 30 cafés', [box180, tray]).options, [tray]);
});
