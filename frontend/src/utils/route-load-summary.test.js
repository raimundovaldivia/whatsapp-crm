import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRouteLoad } from './route-load-summary.js';

test('counts eggs from the route checklist, including legacy trays and boxes', () => {
  const items = [
    ['BANDEJA HUEVO XL MIXTA', 20],
    ['Huevos XL cafés · Bandeja de 30', 8],
    ['Huevos XL blancos · Bandeja de 30', 5],
    ['Huevos XL mixtos · Bandeja de 20', 4],
    ['Huevos XL mixtos · Bandeja de 30', 4],
    ['CAJA XL DE 100', 3],
    ['Aceitunas Negras Enteras (500 gr)', 2],
    ['Huevos L cafés · Bandeja de 30', 2],
    ['Huevos L mixtos · Bandeja de 30', 2],
    ['Huevos XL cafés · Bandeja de 20', 2],
    ['QUESO FRESCO 800 gr', 2],
    ['Huevos Jumbo · Caja de 100', 1],
    ['Huevos Jumbo cafés · Bandeja de 30', 1],
    ['Huevos M cafés · Bandeja de 30', 1],
  ].map(([name, quantity]) => ({ name, quantity }));

  assert.deepEqual(summarizeRouteLoad([{ totalPrice: '90000', prepaid: true, items }, { totalPrice: '11000' }]), {
    totalAmount: 101000,
    totalEggs: 1810,
    unknownEggPackages: 0,
  });
});

test('uses recorded package sizes and reports egg products with an unknown format', () => {
  const items = [
    { title: 'Caja de campo', product_family: 'eggs', content_units: 180, quantity: '2' },
    { product_name: 'Bandeja huevos Jumbo', quantity: 3 },
    { name: 'Huevos XL · Bandeja de 20', quantity: 5, loadItem: false },
    { name: 'Queso fresco', pack_unit: 'g', content_units: 800, quantity: 1 },
  ];

  assert.deepEqual(summarizeRouteLoad([{ totalPrice: 0, items }]), {
    totalAmount: 0,
    totalEggs: 360,
    unknownEggPackages: 3,
  });
});
