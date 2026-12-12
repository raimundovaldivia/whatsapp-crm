const test = require('node:test');
const assert = require('node:assert/strict');
const combos = require('../src/services/campaign-combos');
const rules = require('../src/services/campaign-offers');
const { priceItems } = require('../src/services/order-pricing');

const products = [
  ['51', 'Huevos XL blancos · Bandeja de 30', 8000],
  ['52', 'Huevos XL cafés · Bandeja de 30', 8300],
  ['61', 'Aceitunas verdes 250 g', 4700],
  ['62', 'Aceitunas negras 250 g', 4800],
  ['71', 'Queso fresco de cabra', 6200],
  ['72', 'Queso madurado de cabra', 7200],
  ['73', 'Manjar de cabra', 7000],
].map(([id, title, price]) => ({ id, product_id: id, title, price, stock: 30, available: true }));
const offer = {
  id: '81', product_id: '51', status: 'sent', offer_price: 15301, expires_at: '2030-01-02',
  recipients: ['56911111111'], margin_confirmed: true,
  scope: { combo_name: 'Combo de campo', combo_groups: [
    { label: 'Huevos XL', quantity: 1, product_ids: ['51', '52'] },
    { label: 'Aceitunas', quantity: 1, product_ids: ['61', '62'] },
    { label: 'Queso', quantity: 1, product_ids: ['71', '72'] },
  ] },
};
const takeTurn = (message, previous, overrides = {}) => combos.turn({ offers: [offer], products, message, previous, ...overrides });

test('admite dos, tres, cuatro y más grupos, incluso reutilizando una categoría', () => {
  const original = offer.scope.combo_groups;
  for (const count of [2, 3, 4, 8]) {
    const groups = Array.from({ length: count }, (_, index) => original[index % original.length]);
    const changed = { ...offer, scope: { ...offer.scope, combo_groups: groups } };
    assert.equal(rules.validateOfferDraft(changed, { catalog: products }).ok, true);
    assert.equal(rules.duplicateOfferProducts([changed]), false);
  }
  assert.equal(rules.validateOfferDraft({ ...offer, scope: { ...offer.scope, combo_groups: [original[0]] } }, { catalog: products }).ok, false);
  assert.equal(rules.validateOfferDraft(offer, { catalog: products.filter(p => p.id !== '72') }).ok, false);
  assert.equal(rules.validateOfferDraft({ ...offer, margin_confirmed: false }, { catalog: products }).ok, false);
  const costs = products.map(p => ({ ...p, unit_cost: 4700, min_margin_pct: 20 }));
  assert.match(rules.validateOfferDraft(offer, { catalog: costs }).errors.join(' '), /mínimo con margen/);
});

test('recuerda varias elecciones y pide solo el grupo que falta', () => {
  const selected = takeTurn('Quiero el combo con huevos cafés y aceitunas verdes');
  assert.deepEqual(selected.state.choices, { 0: '52', 1: '61' });
  assert.match(selected.response, /qué opción prefieres para Queso/i);
  const complete = takeTurn('la opción 2 por favor', selected.state);
  assert.equal(complete.state.complete, true);
  assert.deepEqual(complete.items.map(item => item.product_id), ['52', '61', '72']);
  assert.equal(takeTurn('Calle Uno 21', complete.state), null);
  assert.equal(takeTurn('quita el combo', complete.state).clear, true);
  assert.equal(takeTurn('quiero el combo', complete.state, { offers: [] }).clear, true);
});

test('no repite una sola mención en grupos que comparten opciones', () => {
  const repeated = { ...offer, scope: { ...offer.scope, combo_groups: [offer.scope.combo_groups[1], offer.scope.combo_groups[1]] } };
  const first = takeTurn('Quiero el combo con aceitunas verdes', null, { offers: [repeated] });
  assert.deepEqual(first.state.choices, { 0: '61' });
  const complete = takeTurn('1', first.state, { offers: [repeated] });
  assert.deepEqual(complete.items.map(item => item.product_id), ['61', '61']);
});

test('cotiza el combo completo en CLP exactos y deja el queso adicional a su precio normal', () => {
  const choices = { 0: '52', 1: '61', 2: '72' };
  const items = [products[1], products[2], products[5]].map((product, index) => ({
    product_name: product.title, quantity: index === 2 ? 2 : 1,
  }));
  const result = priceItems(items, products, { campaignCombo: { offer, choices } });
  const bundle = result.items.filter(line => line.campaign_combo_group != null);
  assert.equal(result.total, 22501);
  assert.equal(combos.matchesRedemption(offer, bundle), true);
  assert.equal(combos.matchesRedemption(offer, bundle.slice(1)), false);
  assert.equal(combos.matchesRedemption(offer, [{ ...bundle[0], price: 1 }, ...bundle.slice(1)]), false);
  assert.equal(result.items.find(line => line.campaign_group_id == null).price, 7200);
  assert.equal(priceItems(items.slice(0, 2), products, { campaignCombo: { offer, choices } }).total, 13000);
  assert.deepEqual(combos.withoutItems(result.items, bundle).map(item => [item.product_id, item.quantity]), [['72', 1]]);
});
