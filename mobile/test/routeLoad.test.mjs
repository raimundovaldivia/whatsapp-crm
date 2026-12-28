import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRouteManifest } from '../src/utils/routeLoad.mjs';

test('recognizes the legacy XL café trays without mixing colors or formats', () => {
  const items = [
    { name: 'BANDEJA HUEVO XL CAFE', quantity: 15 },
    { name: 'Huevos XL cafés · Bandeja de 30', quantity: 8 },
    { name: 'Huevos XL cafés · Bandeja de 20', quantity: 1 },
    { name: 'Huevos XL blancos · Bandeja de 30', quantity: 2 },
  ];
  const summary = buildRouteManifest([{ items }]);
  assert.deepEqual(summary.eggs.map(row => [row.color, row.size, row.units, row.quantity]), [
    ['blancos', 'XL', 30, 2],
    ['cafe', 'XL', 20, 1],
    ['cafe', 'XL', 30, 23],
  ]);
  assert.equal(summary.totalEggs, 770);
  assert.equal(summary.unknownEggPackages, 0);
});

test('keeps the unreported size out of the egg total and the fee out of the load', () => {
  const items = [
    { name: 'Huevos XL', quantity: 2 },
    { name: 'Queso fresco', quantity: 6 },
    { name: 'Despacho', quantity: 1 },
    { name: 'Huevos L blancos · Bandeja de 30', quantity: 1, loadItem: false },
    { name: 'Caja de campo', product_family: 'eggs', egg_color: 'mixto', product_variant: 'l', content_units: 180, quantity: 1 },
  ];
  const summary = buildRouteManifest([{ items }]);
  assert.equal(summary.totalPackages, 9);
  assert.equal(summary.totalEggs, 180);
  assert.equal(summary.unknownEggPackages, 2);
  assert.equal(summary.other.length, 1);
  assert.equal(summary.other[0].name, 'Queso fresco');
});

test('counts the eight 180-egg XL mixed boxes recorded on DR-1287', () => {
  const items = [{ raw_name: 'CAJA XL MIXTA 180', quantity: 8 }];
  const summary = buildRouteManifest([{ items }]);

  assert.equal(summary.totalEggs, 1440);
  assert.equal(summary.unknownEggPackages, 0);
  assert.deepEqual(summary.eggs.map(({ color, size, pack, units, quantity }) =>
    [color, size, pack, units, quantity]), [['mixtos', 'XL', 'caja', 180, 8]]);
});
