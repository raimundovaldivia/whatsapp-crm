const { test } = require('node:test');
const assert = require('node:assert/strict');
const { addressDetails, deliveryPointParam, shippingObject, shopifyAddress, legacyDriverResponse, readLegacyDriverAddress } = require('../src/utils/address-details');

test('Shopify conserva el departamento original hasta que el operador lo edita o borra', () => {
  const row = { raw_json: { shippingAddress: { address1: 'Calle Uno 23', address2: 'Torre A', city: 'Coquimbo' } } };
  assert.equal(shopifyAddress(row).address2, 'Torre A');
  assert.equal(shopifyAddress({ ...row, shipping_address2: '' }).address2, '');
  assert.deepEqual(addressDetails({ addressDescription: '  Portón azul  ' }), { addressDescription: 'Portón azul' });
  assert.deepEqual(shippingObject('Calle antigua 2'), { address: 'Calle antigua 2' });
});

test('la app instalada muestra ambos campos, conserva la navegación y puede devolver la dirección sin duplicarlos', () => {
  const stop = { address: 'Calle Uno 23', city: 'Coquimbo', address2: 'Torre A, depto. 2', addressDescription: 'Portón azul\nPreguntar en conserjería', fullAddress: 'Calle Uno 23, Coquimbo', lat: -29.9, lng: -71.2 };
  const response = legacyDriverResponse({ route: { orders: [stop], optimized_route: [stop] } });
  for (const view of [response.route.orders[0], response.route.optimized_route[0]]) {
    assert.match(view.address, /Casa \/ Depto\.: Torre A/);
    assert.match(view.address, /Referencia: Portón azul/);
    assert.equal(view.fullAddress, stop.fullAddress);
    assert.equal(view.lat, stop.lat);
    assert.deepEqual(readLegacyDriverAddress(view), stop);
  }
  assert.equal(stop.address, 'Calle Uno 23');
  assert.deepEqual(readLegacyDriverAddress({ address: 'Calle Dos' }), { address: 'Calle Dos' });
});

test('un pin ausente conserva la selección y un null la elimina de forma explícita', () => {
  assert.equal(deliveryPointParam({}), null);
  assert.equal(deliveryPointParam({ deliveryPoint: null }), 'null');
  const point = { lat: -29.905, lng: -71.251 };
  assert.deepEqual(JSON.parse(deliveryPointParam({ deliveryPoint: { ...point, manualLocation: true } })), point);
  for (const deliveryPoint of [{ lat: 91, lng: -71 }, { lat: -29, lng: -181 }, { lat: 0, lng: 0 }, { lat: '-29', lng: -71 }]) {
    assert.throws(() => deliveryPointParam({ deliveryPoint }), { status: 400 });
  }
});
