import test from 'node:test';
import assert from 'node:assert/strict';
import { buildManifestDetails, buildRouteManifest, summarizeRouteLoad } from './route-load-summary.js';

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

test('separates egg colors and formats even when the backend supplies the same product key', () => {
  const common = { product_key: 'huevos:xl:30', product_label: 'Huevos XL · 30 unidades', content_units: 30 };
  const items = [
    { ...common, name: 'Huevos XL blancos · Bandeja de 30', quantity: 2 },
    { ...common, name: 'Huevos XL cafés · Bandeja de 30', quantity: 1 },
    { ...common, name: 'Huevos XL blancos · Caja de 30', quantity: 1 },
    { name: 'BANDEJA HUEVO XL MIXTA', quantity: 3 },
    { ...common, name: 'Huevos XL mixtos · Bandeja de 30', quantity: 1 },
    { name: 'Huevos XL', quantity: 16 },
    { name: 'Despacho', quantity: 1, price: 2000 },
    { name: 'Costo de envío a domicilio', quantity: 1 },
    { name: 'Queso fresco', quantity: 6 },
    { name: 'Huevos XL · Bandeja de 30', quantity: 5, loadItem: false },
  ];
  const manifest = buildRouteManifest([{ items }]);
  assert.deepEqual(manifest.eggs.map(({ color, pack, units, quantity }) => [color, pack, units, quantity]), [
    ['blancos', 'bandeja', 30, 2],
    ['blancos', 'caja', 30, 1],
    ['cafe', 'bandeja', 30, 1],
    ['mixtos', 'bandeja', 30, 4],
    [null, null, null, 16],
  ]);
  assert.deepEqual(manifest.other.map(row => [row.name, row.quantity]), [['Queso fresco', 6]]);
  assert.equal(manifest.totalEggs, 240);
  assert.equal(manifest.totalPackages, 30);
  assert.equal(manifest.unknownEggPackages, 16);
});

test('counts the route total after the missing XL pack size is confirmed', () => {
  const items = [
    { name: 'Huevos XL', content_units: 30, quantity: 16 },
    { name: 'Huevos L · 30 unidades', quantity: 14 },
    { name: 'Huevos XL · 30 unidades', quantity: 9 },
    { name: 'Queso fresco', quantity: 6 },
    { name: 'Huevos M · 30 unidades', quantity: 4 },
    { name: 'Huevos Jumbo · 20 unidades', quantity: 2 },
    { name: 'Despacho', quantity: 1 },
    { name: 'Huevos M · 180 unidades', quantity: 1 },
    { name: 'Huevos XL · 20 unidades', quantity: 1 },
  ];
  const { eggs, totalEggs, totalPackages, unknownEggPackages } = buildRouteManifest([{ items }]);
  assert.equal(totalEggs, 1530);
  assert.equal(totalPackages, 53);
  assert.equal(unknownEggPackages, 0);
  assert.equal(eggs.find(row => row.size === 'XL' && row.units === 30).color, null);
});

test('merges the legacy XL café tray with current 30-egg trays', () => {
  const items = [
    { name: 'BANDEJA HUEVO XL CAFE', quantity: 15 },
    { name: 'Huevos XL cafés · Bandeja de 30', quantity: 8 },
    { name: 'Huevos XL cafés · Bandeja de 20', quantity: 1 },
    { name: 'Huevos XL cafés', quantity: 1 },
  ];
  const { eggs, totalEggs, unknownEggPackages } = buildRouteManifest([{ items }]);
  assert.deepEqual(eggs.map(row => [row.color, row.pack, row.units, row.quantity]), [
    ['cafe', 'bandeja', 20, 1],
    ['cafe', 'bandeja', 30, 23],
    ['cafe', null, null, 1],
  ]);
  assert.equal(totalEggs, 710);
  assert.equal(unknownEggPackages, 1);
});

test('excludes delivery fees from saved-route loading and preserves the order total', () => {
  const stops = [{ customerName: 'Cliente', totalPrice: 13500, items: [
    { name: 'Huevos XL cafés · Bandeja de 30', quantity: 2 },
    { name: 'Despacho', quantity: 1, price: 1500 },
    { name: 'Servicio de envío a domicilio', quantity: 1 },
    { name: 'Retirar envase', quantity: 1, loadItem: false },
  ] }];
  assert.deepEqual(buildManifestDetails(stops), [{
    name: 'Huevos XL cafés · Bandeja de 30', quantity: 2,
    stops: [{ customer: 'Cliente', quantity: 2, stopNumber: 1 }],
  }]);
  assert.equal(summarizeRouteLoad(stops).totalAmount, 13500);
});

test('counts business egg formats in pending and selected orders', () => {
  const businessOrder = { totalPrice: 140000, items: [
    { name: 'Huevos XL empresa', catalog_egg_pack_units: 180, quantity: 2 },
    { name: 'Caja empresa L (180)', quantity: 1 },
    { name: 'Caja XL de 100', catalog_egg_pack_units: 180, quantity: 1 },
    { name: 'Huevos Jumbo empresa', quantity: 1 },
  ] };
  const homeOrder = { totalPrice: 9000, items: [{ name: 'Huevos XL � Bandeja de 30', quantity: 1 }] };

  assert.deepEqual(summarizeRouteLoad([businessOrder, homeOrder]), {
    totalAmount: 149000, totalEggs: 670, unknownEggPackages: 1,
  });
  assert.deepEqual(summarizeRouteLoad([businessOrder]), {
    totalAmount: 140000, totalEggs: 640, unknownEggPackages: 1,
  });
});

test('counts the historical XL café tray title used by the business order', () => {
  const manifest = buildRouteManifest([{ items: [{ name: 'HUEVO XL CAFE (30)', quantity: 15 }] }]);
  assert.equal(manifest.totalEggs, 450);
  assert.equal(manifest.unknownEggPackages, 0);
  assert.equal(manifest.eggs[0].pack, 'bandeja');
});

test('counts the eight XL mixed boxes in pending and selected delivery totals', () => {
  const boxes = { items: [{ raw_name: 'CAJA XL MIXTA 180', quantity: 8 }] };
  const selectedOrders = [boxes, { items: [{ name: 'Huevos L · Bandeja de 30', quantity: 46 }] }];
  const pendingOrders = [...selectedOrders, { items: [{ name: 'Huevos XL · Bandeja de 30', quantity: 2 }] }];

  assert.equal(summarizeRouteLoad(pendingOrders).totalEggs, 2880);
  assert.deepEqual(summarizeRouteLoad(selectedOrders), {
    totalAmount: 0, totalEggs: 2820, unknownEggPackages: 0,
  });
  assert.equal(summarizeRouteLoad([{ items: [
    { name: 'CAJA XL MIXTA', quantity: 1 },
    { name: 'CAJA XL MIXTA 180 G', quantity: 1 },
  ] }]).unknownEggPackages, 2);
});
