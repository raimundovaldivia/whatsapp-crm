const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyDeliveryAddress } = require('../src/services/verify-delivery-address');
const { buildVerifiedAddressZones } = require('../src/services/order-delivery-zone');

const component = (long_name, ...types) => ({ long_name, short_name: long_name, types });
const makeResult = ({ street = 'Avenida Las Rosas', number = '123', commune = 'Coquimbo', city = commune,
  sector = 'Sindempart', precision = 'ROOFTOP', partial = false } = {}) => ({
  partial_match: partial,
  geometry: { location_type: precision, location: { lat: -29.95, lng: -71.32 } },
  address_components: [
    component('CL', 'country'), component(street, 'route'), component(number, 'street_number'),
    component(commune, 'administrative_area_level_3'), component(city, 'locality'),
    component(sector, 'sublocality_level_1'),
  ],
});
function check(results, overrides = {}) {
  return verifyDeliveryAddress({
    address: 'Av. Las Rosas N° 123', commune: 'Coquimbo', apiKey: 'test-key', orgId: 1,
    axios: { get: async () => ({ data: { status: 'OK', results } }) },
    loadKnownZones: async () => new Map(), ...overrides,
  });
}

test('accepts a precise numbered match and only suggests zones in the store catalogue', async () => {
  assert.deepEqual(await check([makeResult()]), { status: 'verified', zone: 'Sindempart' });
  assert.deepEqual(await check([makeResult({ sector: 'Otro sector' })]), { status: 'verified', zone: null });
});

test('rejects a different street, number or municipality and imprecise or ambiguous results', async () => {
  for (const result of [
    makeResult({ street: 'Avenida Las Rosas Norte' }), makeResult({ number: '132' }),
    makeResult({ commune: 'La Serena', city: 'Coquimbo' }),
    makeResult({ partial: true }), makeResult({ precision: 'RANGE_INTERPOLATED' }),
  ]) assert.deepEqual(await check([result]), { status: 'review' });
  assert.deepEqual(await check([makeResult(), makeResult()]), { status: 'review' });
});

test('distinguishes an unavailable provider, skips incomplete requests and flags disagreements with corrections', async () => {
  const unexpected = { get: async () => { assert.fail('address should not be sent'); } };
  assert.deepEqual(await check([], { address: 'Avenida Las Rosas', axios: unexpected }), { status: 'incomplete' });
  assert.deepEqual(await check([], { address: 'Av. Las Rosas 123, La Serena', axios: unexpected }), { status: 'review' });
  assert.deepEqual(await check([], { apiKey: '', axios: unexpected }), { status: 'unavailable' });
  assert.deepEqual(await check([], { axios: { get: async () => ({ data: { status: 'OVER_QUERY_LIMIT' } }) } }), { status: 'unavailable' });
  assert.deepEqual(await check([makeResult({ sector: 'Peñuelas' })], {
    address: 'Av. Las Rosas 123',
    loadKnownZones: async () => new Map([['coquimbo:avenida las rosas 123', 'coquimbo:sindempart']]),
  }), { status: 'verified', zone: null, zoneConflict: true });
});

test('a concurrent lookup only shares the request within the same store', async () => {
  let calls = 0;
  const axios = { get: async () => { calls++; return { data: { status: 'OK', results: [makeResult()] } }; } };
  await Promise.all([check([], { axios }), check([], { axios }), check([], { axios, orgId: 2 })]);
  assert.equal(calls, 2);
  await check([], { axios });
  assert.equal(calls, 3);
});

test('only sends the street, number, commune and country to the provider', async () => {
  let sent;
  const axios = { get: async (_url, { params }) => {
    sent = params.address;
    return { data: { status: 'OK', results: [makeResult()] } };
  } };
  const result = await check([], { address: 'Avenida Las Rosas 123, Sindempart, Depto. 15', axios });
  assert.equal(result.status, 'verified');
  assert.equal(sent, 'avenida las rosas 123, coquimbo, chile');
});

test('recovers a sector from a delivered address when the geocoder confirms the address without a neighborhood', async () => {
  const historical = { source: 'bot', status: 'entregado',
    shipping_address: { address1: 'Avda. Las Rosas N° 123, Sindempart', city: 'Coquimbo' } };
  const input = { address: 'Av. Las Rosas 123' };
  const results = [makeResult({ sector: '' })];
  const checkAgainst = rows => check(results, { ...input, loadKnownZones: async () => buildVerifiedAddressZones(rows) });
  assert.deepEqual(await checkAgainst([historical]), { status: 'verified', zone: 'Sindempart' });
  assert.deepEqual(await checkAgainst([{ ...historical, status: 'nuevo' }]), { status: 'verified', zone: null });
  const other = { ...historical, shipping_address: { address1: 'Avenida Las Rosas 123, Peñuelas', city: 'Coquimbo' } };
  assert.deepEqual(await checkAgainst([historical, other]), { status: 'verified', zone: null });
  assert.deepEqual(await checkAgainst([{ ...historical, shipping_address: { address1: 'Avenida Las Rosas 132, Sindempart', city: 'Coquimbo' } }]), { status: 'verified', zone: null });
});
