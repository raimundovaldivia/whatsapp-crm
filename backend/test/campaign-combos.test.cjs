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

test('una XL puede pertenecer a dos combos y solo se aplica el precio del combo elegido', () => {
  const makeCombo = (id, name, price, label, productId) => ({ ...offer, id, offer_price: price, scope: {
    combo_name: name, combo_groups: [{ label: 'Huevos XL', quantity: 1, product_ids: ['51'] },
      { label, quantity: 1, product_ids: [productId] }],
  } });
  const cheese = makeCombo('91', 'XL de campo', 13900, 'Queso', '71');
  const olives = makeCombo('92', 'XL de la casa', 10900, 'Aceitunas', '61');
  const offers = [cheese, olives];
  assert.equal(rules.hasOfferConflicts(offers), false);
  assert.equal(rules.hasOfferConflicts([cheese, { ...olives, scope: { ...olives.scope, combo_name: 'XL DE CÁMPO!' } }]), true);
  assert.equal(rules.hasOfferConflicts([cheese, { product_id: '51' }]), true);
  assert.equal(takeTurn('Quiero el de queso', null, { offers }).state.id, cheese.id);
  assert.equal(takeTurn('Queso', null, { offers, campaignReply: true }).state.id, cheese.id);
  assert.equal(takeTurn('Quiero XL de la casa', null, { offers }).state.id, olives.id);
  const menu = takeTurn('Sí', null, { offers, affirmative: true });
  assert.deepEqual(menu.offerMenu, ['91', '92']);
  assert.match(menu.response, /2\. XL de la casa/);
  assert.deepEqual(takeTurn('XL', null, { offers, offerMenu: menu.offerMenu }).offerMenu, menu.offerMenu);
  assert.equal(takeTurn('mañana', null, { offers, offerMenu: menu.offerMenu }), null);
  const picked = takeTurn('la opción 2', null, { offers: [olives, cheese], offerMenu: menu.offerMenu });
  assert.equal(picked.state.id, olives.id);
  assert.deepEqual(picked.items.map(item => item.product_id), ['51', '61']);
  const expired = takeTurn('la opción 2', null, { offers: [cheese], offerMenu: menu.offerMenu });
  assert.equal(expired.state, undefined);
  assert.deepEqual(expired.offerMenu, ['91', '92']);
  assert.match(expired.response, /1\. XL de campo/);
  const switched = takeTurn('mejor XL de campo', picked.state, { offers });
  assert.equal(switched.state.id, cheese.id);
  const priced = priceItems(picked.items, products, { campaignCombo: { offer: olives, choices: picked.state.choices } });
  assert.equal(priced.total, 10900);
  assert.equal(priced.items.filter(line => line.product_id === '51').reduce((n, line) => n + line.quantity, 0), 1);
  assert.ok(priced.items.every(line => line.campaign_group_id === olives.id));
});

test('admite dos, tres, cuatro y más grupos, incluso reutilizando una categoría', () => {
  const original = offer.scope.combo_groups;
  for (const count of [2, 3, 4, 8]) {
    const groups = Array.from({ length: count }, (_, index) => original[index % original.length]);
    const changed = { ...offer, scope: { ...offer.scope, combo_groups: groups } };
    assert.equal(rules.validateOfferDraft(changed, { catalog: products }).ok, true);
    assert.equal(rules.hasOfferConflicts([changed]), false);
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

test('Tamara: aplica $18.000 al pedido de dos bandejas L café y conserva las opciones anunciadas', () => {
  const eggs = [
    { id: '101', title: 'Huevos L blancos · Bandeja de 30', price: 9900, stock: 12 },
    { id: '102', title: 'Huevos L cafés · Bandeja de 30', price: 9935, stock: 12 },
    { id: '103', title: 'Huevos L mixtos · Bandeja de 30', price: 9900, stock: 12 },
    { id: '104', title: 'Queso fresco · Pieza de 700 g', price: 11000, stock: 12 },
  ];
  const tray = { label: 'Bandeja L de 30', quantity: 1, product_ids: ['101', '102', '103'] };
  const pair = {
    id: '99', message_id: 650, offer_price: 18000,
    scope: { combo_name: 'Combo dos bandejas L', combo_groups: [
      { ...tray, label: 'Primera bandeja L de 30' }, { ...tray, label: 'Segunda bandeja L de 30' },
    ] },
  };
  const cheese = {
    id: '98', message_id: 650, offer_price: 18000,
    scope: { combo_name: 'Combo queso y L', combo_groups: [
      { label: 'Queso fresco de 700 g', quantity: 1, product_ids: ['104'] }, tray,
    ] },
  };
  const history = [{ id: 650, direction: 'outbound', content:
    'Hola Tamara 😊 Somos Diez Ríos. Te dejo dos alternativas, cada una por $18.000 en total:\n\n'
    + '1) Combo queso y L: Queso fresco de 700 g + 1 bandeja L de 30 huevos.\n'
    + '2) Combo dos bandejas L: 2 bandejas L de 30 huevos cada una.' }];
  const turn = (message, extra = {}) => combos.turn({ offers: [pair, cheese], products: eggs, history, message, ...extra });
  const selected = turn('Quiero 2 bandejas de 30 L café, porfa');
  assert.equal(selected.state.complete, true);
  assert.equal(selected.state.id, pair.id);
  assert.deepEqual(selected.items.map(item => [item.product_id, item.quantity]), [['102', 1], ['102', 1]]);
  const priced = priceItems(selected.items, eggs, { campaignCombo: { offer: pair, choices: selected.state.choices } });
  assert.equal(priced.total, 18000);
  assert.ok(combos.matchesRedemption(pair, priced.items));
  assert.match(turn('Quiero 2 bandejas de 30 L café, porfa', { previous: selected.state }).response, /ya está anotado/);

  const menu = turn('Pero el combo dice 18.000');
  assert.deepEqual(menu.offerMenu, [cheese.id, pair.id]);
  assert.match(menu.response, /1\. Combo queso y L[^\n]*\n2\. Combo dos bandejas L/);
  assert.equal(turn('1', { offerMenu: menu.offerMenu }).state.id, cheese.id);
  assert.equal(turn('2').state.id, pair.id);
  const afterMoreMessages = turn('¿Cuáles combos tienen?', {
    history: [],
    offers: [pair, cheese].map(offer => ({ ...offer, campaign_message_content: history[0].content })),
  });
  assert.deepEqual(afterMoreMessages.offerMenu, [cheese.id, pair.id]);
  const onlyPair = turn('1', { offers: [pair], offerMenu: menu.offerMenu });
  assert.match(onlyPair.response, /2\. Combo dos bandejas L/);
  assert.equal(onlyPair.state, undefined);

  assert.equal(turn('Quiero 3 bandejas de 30 L café'), null);
  assert.equal(turn('Quiero 2 bandejas de 20 L café'), null);
  assert.equal(turn('Quiero 2 bandejas de 30 XL café'), null);
  assert.equal(turn('Quiero 2 bandejas de 30 L café y blancas'), null);
  assert.equal(turn('Quiero 2 bandejas de 30 L café', { offers: [cheese] }), null);
  assert.equal(turn('Quiero 2 bandejas de 30 L café', { offers: [] }), null);
  assert.match(turn('Quiero 2 bandejas de 30 L café', {
    products: eggs.map(product => product.id === '102' ? { ...product, stock: 1 } : product),
  }).response, /stock insuficiente|no hay stock suficiente/);
});
