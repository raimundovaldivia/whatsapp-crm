const test = require('node:test');
const assert = require('node:assert/strict');
const { deliveryBusinessEggFormats, normalizeDeliveryItem } = require('../src/services/delivery-egg-formats');

test('recovers business egg formats from the order product ID or an unambiguous title', () => {
  const normalize = deliveryBusinessEggFormats([
    { id: 1, title: 'Huevos XL empresa', pack_units: 180, is_business: true },
    { id: 2, title: 'Huevos L empresa', description: 'Caja de 180 huevos de campo.', is_business: true },
    { id: 3, title: 'Huevos M empresa', pack_units: 180, is_business: true },
    { id: 4, title: 'Huevos M empresa', pack_units: 30, is_business: false },
    { id: 5, title: 'Queso empresa', pack_units: 900, is_business: true },
  ]);

  assert.equal(normalize({ productId: '1', name: 'Caja XL', quantity: 2 }).catalog_egg_pack_units, 180);
  assert.equal(normalize({ name: 'HUEVOS L EMPRESA' }).catalog_egg_pack_units, 180);
  assert.equal(normalize({ name: 'Huevos M empresa' }).catalog_egg_pack_units, undefined);
  assert.equal(normalize({ product_id: 4, name: 'Huevos M empresa' }).catalog_egg_pack_units, undefined);
  assert.equal(normalize({ product_id: 5, name: 'Queso empresa' }).catalog_egg_pack_units, undefined);
});

test('keeps egg units already recorded in the original order', () => {
  const item = normalizeDeliveryItem({ name: 'Caja XL', pack_unit: 'huevos', pack_size: 100 });
  assert.equal(item.content_units, 100);
  assert.equal(item.product_family, 'eggs');
});
