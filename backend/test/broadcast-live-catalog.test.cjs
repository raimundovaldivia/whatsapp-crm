const test = require('node:test');
const assert = require('node:assert/strict');
const { forAudience, mismatch } = require('../src/services/broadcast-live-catalog');

const products = [
  { id: 1, title: 'Huevos M cafés · Bandeja de 30', stock: 5, price: 8990, active: true },
  { id: 2, title: 'Huevos XL mixtos · Bandeja de 20', stock: 0, price: 9990, active: true },
  { id: 3, title: 'Queso fresco · pieza de 700 g', stock: 8, price: 10000, active: true },
  { id: 4, title: 'Queso fresco de cabra', stock: 8, price: 7000, active: false },
  { id: 5, title: 'Aceitunas negras · 500 g', stock: -1, price: 4500, active: true },
  { id: 6, title: 'Huevos XL · Caja de 180', stock: 3, price: 47000, active: true, is_business: true },
];

test('catálogo promocional solo expone productos vigentes, con stock y para ese público', () => {
  assert.deepEqual(forAudience(products, 'natural').map(product => product.id), [1, 3, 5]);
});

test('la campaña no confunde queso fresco con el queso de cabra retirado', () => {
  const catalog = forAudience(products, 'natural');
  assert.match(mismatch('Tenemos huevitos de campo, aceitunas y queso de cabra. ¿Te reservo?', catalog), /queso/);
  assert.equal(mismatch('Tenemos huevitos de campo, aceitunas y queso fresco de 700 g.', catalog), null);
});

test('puede agradecer una compra pasada y ofrecer un producto vigente', () => {
  const catalog = forAudience(products, 'natural');
  assert.equal(mismatch('Gracias por tu compra anterior de queso de cabra. Tenemos queso fresco.', catalog), null);
});

test('la misma revalidación omite presentaciones agotadas y ofertas con stock que cambió', () => {
  const message = 'Reserva 2 bandejas de 30 huevos M cafés.';
  const offer = { product_id: '1' };
  assert.equal(mismatch(message, forAudience(products, 'natural'), [offer]), null);
  assert.match(mismatch('Tenemos bandejas de 20 huevos XL mixtos.', forAudience(products, 'natural')), /huevos/);
  const live = products.map(product => product.id === 1 ? { ...product, stock: 0 } : product);
  assert.match(mismatch(message, forAudience(live, 'natural'), [offer]), /producto de la oferta/);
});

test('la ficha vigente de 700 g se ofrece como queso de cabra solo mientras tenga stock', () => {
  const product = { id: 68, title: 'Queso fresco · pieza de 700 g', price: 10000, stock: 4 };
  const message = 'Tenemos queso de cabra para el próximo reparto.';
  const available = forAudience([product], 'natural');
  assert.equal(available[0].title, 'Queso de cabra fresco · pieza de 700 g');
  assert.equal(mismatch(message, available), null);
  assert.match(mismatch(message, forAudience([{ ...product, stock: 0 }], 'natural')), /queso/);
});
