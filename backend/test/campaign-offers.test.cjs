const test = require('node:test');
const assert = require('node:assert/strict');
const offers = require('../src/services/campaign-offers');

const now = new Date('2026-10-19T13:00:00.000Z');
const catalog = [
  { product_id: '50', title: 'Huevos Jumbo mixtos · Bandeja de 20', available: true, unit_cost: 6000, min_margin_pct: 20 },
  { product_id: '51', title: 'Huevos Jumbo cafés · Bandeja de 20', available: true },
];
const complete = {
  product_id: '51', offer_price: 8000, expires_at: '2026-10-19T23:59:00.000Z',
  scope: 'all_units', recipients: ['56967692870'],
};

test('una oferta sin costo ni margen queda bloqueada hasta que el operador confirme el margen', () => {
  const blocked = offers.validateOfferDraft(complete, { catalog, now });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.missing, ['margin_confirmed']);
  assert.match(blocked.warnings[0], /margen sin verificar/);
  const confirmed = offers.validateOfferDraft({ ...complete, margin_confirmed: true }, { catalog, now });
  assert.equal(confirmed.ok, true);
  assert.deepEqual(confirmed.missing, []);
});

test('con costo y margen cargados no hace falta confirmación', () => {
  const r = offers.validateOfferDraft(complete, { catalog: [{ ...catalog[1], unit_cost: 6000, min_margin_pct: 20 }], now });
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, []);
});

test('campos faltantes se devuelven para revisión manual', () => {
  const { ok, missing } = offers.validateOfferDraft({ ...complete, margin_confirmed: true, expires_at: undefined, scope: '' }, { catalog, now });
  assert.equal(ok, false);
  assert.deepEqual(missing.sort(), ['expires_at', 'scope']);
});

test('el alcance por defecto debe ser explícito y el tope debe ser entero positivo', () => {
  assert.equal(offers.validateOfferDraft({ ...complete, margin_confirmed: true, scope: { cap_units: 2 } }, { catalog, now }).ok, true);
  assert.equal(offers.validateOfferDraft({ ...complete, margin_confirmed: true, scope: { cap_units: 0 } }, { catalog, now }).ok, false);
});

test('rechaza precio bajo el margen mínimo y producto ambiguo', () => {
  const low = offers.validateOfferDraft({ ...complete, product_id: '50', offer_price: 5000 }, { catalog, now });
  assert.equal(low.ok, false);
  assert.match(low.errors[0], /bajo el mínimo/);
  const unknown = offers.validateOfferDraft({ ...complete, product_id: '999' }, { catalog, now });
  assert.match(unknown.errors[0], /exactamente un producto/);
});

test('rechaza vigencia pasada', () => {
  const r = offers.validateOfferDraft({ ...complete, expires_at: '2026-10-18T10:00:00.000Z' }, { catalog, now });
  assert.match(r.errors[0], /ya pasó/);
});

test('fecha sin hora cubre el día de Chile; hora explícita vence exactamente al cierre', () => {
  assert.equal(offers.offerExpiryDate('2026-10-20').toISOString(), '2026-10-21T02:59:59.999Z');
  assert.equal(offers.offerExpiryDate('2026-07-20').toISOString(), '2026-07-21T03:59:59.999Z');
  assert.equal(offers.offerExpiryDate('2026-10-20T13:00').toISOString(), '2026-10-20T16:00:00.000Z');
  assert.equal(offers.offerExpiryDate('2026-07-20T13:00').toISOString(), '2026-07-20T17:00:00.000Z');
  for (const value of ['2026-02-30', '2026-10-20T25:00', '2026-09-06T00:30', 'invalid', null]) assert.equal(offers.offerExpiryDate(value), null);
  const fields = { ...complete, margin_confirmed: true, expires_at: '2026-10-20T13:00' };
  assert.equal(offers.validateOfferDraft(fields, { catalog, now: new Date('2026-10-20T15:59:59Z') }).ok, true);
  assert.equal(offers.validateOfferDraft(fields, { catalog, now: new Date('2026-10-20T16:00:00Z') }).ok, false);
  assert.equal(offers.validateOfferDraft({ ...fields, expires_at: '2026-10-20' }, { catalog, now: new Date('2026-10-21T02:59:59Z') }).ok, true);
});

test('la última oferta enviada es la válida y las anteriores pendientes quedan superseded', () => {
  const first = { offer_id: 1, status: 'sent', sent_at: '2026-10-19T12:00:00.000Z', expires_at: '2026-10-19T23:59:00.000Z', product_id: '51' };
  const second = { offer_id: 2, status: 'sent', sent_at: '2026-10-19T12:30:00.000Z', expires_at: '2026-10-19T23:59:00.000Z', product_id: '50' };
  const all = offers.supersedePending([first], now).concat(second);
  assert.equal(all[0].status, 'superseded');
  assert.equal(offers.activeOfferForNewOrder(all, now).offer_id, 2);
});

test('si la última oferta venció, no hay oferta para un pedido nuevo', () => {
  const old = { offer_id: 3, status: 'sent', sent_at: '2026-10-19T12:00:00.000Z', expires_at: '2026-10-19T12:30:00.000Z' };
  assert.equal(offers.activeOfferForNewOrder([old], now), null);
});

test('el precio aplica a todas las unidades del producto ofrecido, sin tope', () => {
  const offer = { offer_id: 4, status: 'sent', product_id: '51', offer_price: 8000, scope: 'all_units', expires_at: '2026-10-19T23:59:00.000Z' };
  const items = [{ product_id: '51', quantity: 6, unit_price: 10050 }, { product_id: '50', quantity: 1, unit_price: 9150 }];
  const { items: out, applied } = offers.applyOfferToItems(items, offer, null, now);
  assert.equal(applied, true);
  assert.equal(out[0].unit_price, 8000);
  assert.equal(out[0].offer_units, 6);
  assert.equal(out[1].unit_price, 9150);
});

test('un tope de unidades limita hasta dónde aplica el precio', () => {
  const offer = { offer_id: 5, status: 'sent', product_id: '51', offer_price: 8000, scope: { cap_units: 2 }, expires_at: '2026-10-19T23:59:00.000Z' };
  const items = [{ product_id: '51', quantity: 5, unit_price: 10050 }];
  const { items: out } = offers.applyOfferToItems(items, offer, null, now);
  assert.equal(out[0].offer_units, 2);
});

test('canjear pasa la oferta a redeemed; no se puede canjear dos veces', () => {
  const offer = { offer_id: 6, status: 'sent', product_id: '51', expires_at: '2026-10-19T23:59:00.000Z' };
  const redeemed = offers.redeem(offer, 777, now);
  assert.equal(redeemed.status, 'redeemed');
  assert.equal(redeemed.redeemed_order_id, 777);
  assert.throws(() => offers.redeem(redeemed, 778, now), /no está disponible/);
});

test('cancelar un pedido canjeado devuelve la oferta a sent solo si sigue vigente', () => {
  const valid = { offer_id: 7, status: 'redeemed', redeemed_order_id: 1, expires_at: '2026-10-19T23:59:00.000Z' };
  assert.equal(offers.onOrderCancelled(valid, now).status, 'sent');
  const expired = { offer_id: 8, status: 'redeemed', redeemed_order_id: 2, expires_at: '2026-10-19T12:00:00.000Z' };
  const after = offers.onOrderCancelled(expired, now);
  assert.equal(after.status, 'expired');
  assert.equal(after.redeemed_order_id, null);
});

test('un problema de despacho mantiene la oferta y su precio para ese pedido aunque haya vencido', () => {
  const redeemed = { offer_id: 9, status: 'redeemed', redeemed_order_id: 42, product_id: '51', offer_price: 8000, scope: 'all_units', expires_at: '2026-10-19T12:00:00.000Z' };
  assert.equal(offers.onDispatchProblem(redeemed).status, 'redeemed');
  const items = [{ product_id: '51', quantity: 3, unit_price: 10050 }];
  assert.equal(offers.applyOfferToItems(items, redeemed, 42, now).items[0].unit_price, 8000);
  assert.equal(offers.applyOfferToItems(items, redeemed, 99, now).applied, false);
});

test('una oferta vencida no se puede usar para un pedido nuevo', () => {
  const expired = { offer_id: 10, status: 'sent', product_id: '51', offer_price: 8000, scope: 'all_units', expires_at: '2026-10-19T12:00:00.000Z' };
  const items = [{ product_id: '51', quantity: 2, unit_price: 10050 }];
  assert.equal(offers.applyOfferToItems(items, expired, null, now).applied, false);
  assert.equal(offers.expireDue([expired], now)[0].status, 'expired');
});

test('las ofertas por colores comparten cupo y conservan el precio habitual del excedente', () => {
  const pricing = require('../src/services/order-pricing');
  const products = [
    { id: '91', title: 'Huevos XL blancos · Caja de 120', price: 39060 },
    { id: '92', title: 'Huevos XL cafés · Caja de 120', price: 39060 },
    { id: '93', title: 'Huevos XL mixtos · Caja de 120', price: 39060 },
    { id: '94', title: 'Huevos XL cafés · Caja de 180', price: 55000 },
  ];
  const scope = { product_ids: ['91', '92', '93'], cap_units: 2 };
  const group = { ...complete, product_id: '91', scope, offer_price: 33000, margin_confirmed: true,
    id: 71, status: 'sent' };
  const available = products.map(p => ({ ...p, product_id: p.id }));
  assert.equal(offers.validateOfferDraft(group, { catalog: available, now }).ok, true);
  assert.equal(offers.validateOfferDraft({ ...group, scope: { ...scope, product_ids: ['91', '94'] } }, { catalog: available, now }).ok, false);
  assert.equal(offers.hasOfferConflicts([group, { product_id: '92' }]), true);
  const cart = [{ title: products[0].title, quantity: 1 }, { title: products[1].title, quantity: 2 }];
  const { specialPrices } = offers.toPromotionContext(group, now);
  const quote = pricing.priceItems(cart, products, { specialPrices });
  assert.equal(quote.total, 33000 * 2 + 39060);
  assert.deepEqual(quote.items.map(item => [item.product_id, item.quantity, item.campaign_group_id]), [
    ['91', 1, 71], ['92', 1, 71], ['92', 1, undefined],
  ]);
  const unlimited = offers.toPromotionContext({ ...group, scope: { ...scope, cap_units: null } }, now);
  assert.equal(pricing.priceItems(cart, products, unlimited).total, 33000 * 3);
});

test('la compra mínima admite combinar los colores de la oferta', () => {
  const { priceItems } = require('../src/services/order-pricing');
  const products = [
    { id: '91', title: 'Huevos M blancos · Bandeja de 30', price: 8500 },
    { id: '92', title: 'Huevos M cafés · Bandeja de 30', price: 8600 },
    { id: '93', title: 'Huevos L blancos · Bandeja de 30', price: 9500 },
  ];
  const scope = { product_ids: ['91', '92'], min_units: 2, cap_units: 2 };
  const offer = { ...complete, product_id: '91', scope, offer_price: 7000, margin_confirmed: true, id: 71, status: 'sent' };
  const catalog = products.map(p => ({ ...p, product_id: p.id }));
  const validate = scope => offers.validateOfferDraft({ ...offer, scope }, { catalog, now });
  assert.equal(validate(scope).ok, true);
  for (const minimum of [0, 1.5, '2', 3]) assert.equal(validate({ ...scope, min_units: minimum }).ok, false);
  assert.equal(validate({ min_units: 2 }).ok, true);

  const quote = (quantities, campaign = offer) => priceItems(
    quantities.map(([index, quantity]) => ({ title: products[index].title, quantity })),
    products, offers.toPromotionContext(campaign, now)
  );
  assert.equal(quote([[0, 1]]).total, 8500);
  assert.equal(quote([[0, 1], [2, 1]]).total, 18000);
  assert.equal(quote([[0, 1], [1, 1]]).total, 14000);
  assert.equal(quote([[0, 1], [0, 1]]).total, 14000);
  assert.equal(quote([[0, 1], [1, 2]]).total, 22600);
  assert.equal(quote([[0, 1], [1, 1]], { ...offer, scope: { min_units: 2 } }).total, 17100);
  assert.equal(quote([[0, 3]], { ...offer, scope: { min_units: 2 } }).total, 21000);
  assert.equal(offers.applyOfferToItems([{ product_id: '91', quantity: 1 }], offer, null, now).applied, false);
});

// Exercise the same quote path used by the bot, including discounted line IDs.
test('el despacho de campaña suma calibres de un mismo mensaje en La Serena', () => {
  const campaignShipping = require('../src/services/campaign-shipping');
  const { priceItems } = require('../src/services/order-pricing');
  const { withShipping } = require('../src/services/quantity-pricing');
  const products = [
    { id: '91', title: 'Huevos M blancos · Bandeja de 30', price: 8500 },
    { id: '92', title: 'Huevos XL cafés · Bandeja de 30', price: 9500 },
    { id: '93', title: 'Huevos L blancos · Bandeja de 30', price: 7800 },
  ];
  const shipping = { city: 'La Serena', fee: 1500, free_from_units: 2 };
  const first = { ...complete, status: 'sent', id: 21, message_id: 100, product_id: '91', offer_price: 5500, scope: { shipping } };
  const second = { ...first, id: 22, product_id: '92', offer_price: 8400 };
  const catalog = products.map(p => ({ ...p, product_id: p.id }));
  assert.equal(offers.validateOfferDraft({ ...first, margin_confirmed: true }, { catalog, now }).ok, true);
  assert.equal(offers.validateOfferDraft({
    ...first, scope: { shipping: { ...shipping, fee: -1 } }, margin_confirmed: true,
  }, { catalog, now }).ok, false);
  const price = (quantities, sent = [first, second], city = 'La Serena') => {
    const promotion = offers.toPromotionContextMany(sent, now);
    const priced = priceItems(quantities.map(([index, quantity]) => ({ title: products[index].title, quantity })), products, promotion);
    return campaignShipping.apply(priced, promotion, city, 'La Serena y Coquimbo')
      ?? withShipping(priced, { fee: 2000, freeFrom: 25000 });
  };
  const single = price([[0, 1]]);
  assert.deepEqual([single.productsTotal, single.deliveryFee, single.total], [5500, 1500, 7000]);
  const same = price([[0, 2]]);
  assert.deepEqual([same.deliveryFee, same.total], [0, 11000]);
  const mixed = price([[0, 1], [1, 1]]);
  assert.deepEqual([mixed.deliveryFee, mixed.total], [0, 13900]);
  assert.equal(price([[0, 1], [1, 1]], [first, { ...second, message_id: 101 }]).deliveryFee, 1500);
  assert.equal(price([[0, 1], [2, 1]]).deliveryFee, 1500);
  assert.equal(price([[0, 1]], [first], 'Coquimbo').deliveryFee, 2000);
  const bothCities = { ...first, scope: { shipping: { ...shipping, city: 'La Serena y Coquimbo' } } };
  assert.equal(price([[0, 1]], [bothCities], 'Coquimbo').deliveryFee, 1500);
  assert.equal(price([[0, 2]], [bothCities], 'Coquimbo').deliveryFee, 0);
  assert.equal(price([[0, 1]], [bothCities], 'Ovalle').deliveryFee, 2000);
  assert.equal(price([[0, 1]], [first], '').deliveryFee, 2000);
  assert.equal(price([[0, 1]], [{ ...first, expires_at: '2020-01-01' }]).deliveryFee, 2000);
});

test('el borrador de Shopify lleva el mismo despacho calculado en el pedido', async () => {
  const { load } = require('./helpers.cjs');
  const inputs = [];
  const shopify = load('src/services/shopify-api.js', { axios: { create: () => ({
    post: async (_path, body) => {
      inputs.push(body.variables.input);
      return { data: { data: { draftOrderCreate: { draftOrder: { id: 'draft-1' }, userErrors: [] } } } };
    },
  }) } });
  const args = ['shop.example', 'test-token', { name: 'Ana' }, [{ title: 'Huevos M', price: 5500, quantity: 1 }], ''];
  await shopify.createDraftOrder(...args, { deliveryFee: 1500 });
  await shopify.createDraftOrder(...args, { deliveryFee: 0 });
  await shopify.createDraftOrder(...args);
  assert.deepEqual(inputs.map(input => input.shippingLine?.priceWithCurrency.amount), ['1500', '0', undefined]);
  assert.equal(inputs[0].shippingLine.priceWithCurrency.currencyCode, 'CLP');
});

test('un precio unitario de campaña no se interpreta como un combo ni lo reemplaza otra escala', () => {
  const promotionContext = require('../src/services/promotion-context');
  const pricing = require('../src/services/order-pricing');
  const welcomePricing = require('../src/services/xl-welcome-pricing');
  const products = [
    { id: 51, title: 'Huevos L blancos Bandeja de 30', price: 9000 },
    { id: 52, title: 'Huevos XL blancos Bandeja de 30', price: 12000 },
  ];
  const promotion = offers.toPromotionContext({
    ...complete, id: 11, status: 'sent', product_title: products[0].title,
    product_id: '51', offer_price: 7300,
  }, now);
  assert.equal(promotionContext.selectedOffer('Quiero dos L de $7.300 y dos XL', promotion), null);
  assert.match(promotionContext.priceReply(promotion), /\$7\.300 por unidad/);
  const quote = pricing.priceItems(products.map(p => ({ title: p.title, quantity: 2 })), products, promotion);
  const withWelcome = welcomePricing.applyQuote(quote, {
    enabled: true, eligible: true, web: true, adCustomerPrices: { '51': 6500 },
    overrides: [{ product_id: '51', custom_price: 6000 }],
  });
  assert.ok(withWelcome.total < quote.total, 'la otra bandeja conserva su escala');
  assert.equal(withWelcome.items[0].price, 7300);
  assert.equal(withWelcome.items[0].quantity, 2);
  assert.equal(withWelcome.total, Math.round(withWelcome.items.reduce((sum, item) => sum + item.price * item.quantity, 0)));
});

test('la oferta con tope para un solo producto se aplica hasta el límite y el resto conserva su precio', () => {
  const { priceItems } = require('../src/services/order-pricing');
  const product = { id: 51, title: 'Huevos L blancos Bandeja de 30', price: 9000 };
  const promotion = offers.toPromotionContext({
    ...complete, id: 11, status: 'sent', product_title: product.title,
    product_id: '51', offer_price: 7300, scope: { cap_units: 2 },
  }, now);
  const cart = [{ title: product.title, quantity: 1 }, { title: product.title, quantity: 2 }];
  const quote = priceItems(cart, [product], promotion);
  assert.equal(quote.total, 23600);
  assert.deepEqual(quote.items.map(item => [item.quantity, item.price]), [[2, 7300], [1, 9000]]);
  assert.equal(priceItems(quote.items, [product], promotion).total, 23600);
});

test('el límite compartido suma XL, L y M y descuenta compras previas del cliente', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const store = require('../src/services/campaign-offers-store');
  const shipping = require('../src/services/campaign-shipping');
  const { priceItems } = require('../src/services/order-pricing');
  const db = new PGlite();
  const rule = { city: 'La Serena y Coquimbo', fee: 1500, free_from_units: 2, max_units: 3 };
  const products = [
    { id: '1', title: 'Huevos XL blancos · Bandeja de 30', price: 9000 },
    { id: '2', title: 'Huevos L blancos · Bandeja de 30', price: 8000 },
    { id: '3', title: 'Huevos M cafés · Bandeja de 30', price: 7000 },
    { id: '4', title: 'Queso fresco · pieza de 700 g', price: 9000 },
  ];
  const prices = [7000, 6000, 5000];
  const snapshot = products.slice(0, 3).map(({ id }, index) => ({
    id: Number(id) + 10, product_id: id, offer_price: prices[index], message_id: 120,
    scope: { shipping: rule, cap_units: 3 }, status: 'sent', expires_at: '2099-12-20',
  }));
  try {
    await db.exec(`CREATE TABLE orders(id BIGINT PRIMARY KEY, organization_id INT, status TEXT, items JSONB);
      CREATE TABLE products(id INT PRIMARY KEY, organization_id INT, title TEXT);
      CREATE TABLE messages(id INT PRIMARY KEY, conversation_id INT, direction TEXT, content TEXT);
      CREATE TABLE campaign_offers(id INT PRIMARY KEY, organization_id INT, conversation_id INT, message_id INT, product_id TEXT,
        offer_price INT, scope JSONB, status TEXT, expires_at TIMESTAMPTZ, sent_at TIMESTAMPTZ, created_at TIMESTAMPTZ,
        redeemed_order_id BIGINT, redeemed_at TIMESTAMPTZ);`);
    const combo = { ...snapshot[0], id: 14, offer_price: 18000,
      scope: { combo_name: 'XL con queso', combo_groups: [
        { label: 'XL de 30', quantity: 1, product_ids: ['1'] },
        { label: 'Queso fresco', quantity: 1, product_ids: ['4'] },
      ], shipping: { ...rule, tray_product_ids: ['1'] } } };
    assert.equal(offers.hasOfferConflicts([...snapshot, combo]), false);
    assert.equal(offers.hasOfferConflicts([snapshot[0], { ...combo, scope: { ...combo.scope, shipping: undefined } }]), true);
    const catalog = products.map(product => ({ ...product, product_id: product.id }));
    assert.equal(offers.validateOfferDraft({ ...combo, recipients: ['56911111111'], margin_confirmed: true }, { catalog, now }).ok, true);
    assert.equal(offers.validateOfferDraft({ ...combo, scope: { ...combo.scope, shipping: {
      ...rule, tray_product_ids: ['4'],
    } }, recipients: ['56911111111'], margin_confirmed: true }, { catalog, now }).ok, false);
    for (const offer of [...snapshot, combo]) {
      await db.query(`INSERT INTO campaign_offers(id, organization_id, conversation_id, message_id, product_id,
        offer_price, scope, status, expires_at, sent_at, created_at) VALUES ($1,7,8,$2,$3,$4,$5,$6,$7,NOW(),NOW())`,
      [offer.id, offer.message_id, offer.product_id, offer.offer_price, JSON.stringify(offer.scope), offer.status, offer.expires_at]);
    }
    const promotion = offers.toPromotionContextMany(snapshot, now);
    const comboQuote = (xl, m) => priceItems([
      { title: products[0].title, quantity: xl }, { title: products[3].title, quantity: 1 },
      ...(m ? [{ title: products[2].title, quantity: m }] : []),
    ], products, { ...promotion, campaignCombo: { offer: combo, choices: { 0: '1', 1: '4' } } });
    const comboPromotion = { ...promotion, campaignShippingOffers: [...promotion.campaignShippingOffers,
      { offerId: combo.id, messageId: combo.message_id, rule: combo.scope.shipping }] };
    const combination = shipping.apply(comboQuote(1, 1), comboPromotion, 'Coquimbo', 'La Serena y Coquimbo');
    assert.deepEqual([combination.productsTotal, combination.deliveryFee, combination.total], [23000, 0, 23000]);
    const comboAlone = shipping.apply(comboQuote(1, 0), comboPromotion, 'La Serena', 'La Serena y Coquimbo');
    assert.deepEqual([comboAlone.productsTotal, comboAlone.deliveryFee, comboAlone.total], [18000, 1500, 19500]);
    assert.equal(await store.campaignLimitIssue(db, 7, 8, [...snapshot, combo], comboQuote(2, 1).items), null);
    assert.match(await store.campaignLimitIssue(db, 7, 8, [...snapshot, combo], comboQuote(2, 2).items), /hasta 3 bandejas/);
    const price = quantities => priceItems(quantities.flatMap((quantity, i) =>
      quantity ? [{ title: products[i].title, quantity }] : []), products, promotion);
    assert.deepEqual(shipping.parse(rule), rule);
    assert.equal(shipping.parse({ ...rule, max_units: 1 }), null);
    assert.match(shipping.guidance(promotion), /Máximo de 3 bandejas en total/);
    const pair = shipping.apply(price([1, 0, 1]), promotion, 'Coquimbo', 'La Serena y Coquimbo');
    assert.deepEqual([pair.productsTotal, pair.deliveryFee, pair.total], [12000, 0, 12000]);
    const single = shipping.apply(price([0, 1, 0]), promotion, 'La Serena', 'La Serena y Coquimbo');
    assert.deepEqual([single.productsTotal, single.deliveryFee, single.total], [6000, 1500, 7500]);
    assert.equal(await store.campaignLimitIssue(db, 7, 8, snapshot, price([1, 1, 1]).items), null);
    assert.match(await store.campaignLimitIssue(db, 7, 8, snapshot, price([2, 1, 1]).items), /hasta 3 bandejas/);
    assert.match(await store.campaignLimitIssue(db, 7, 8, snapshot, price([4, 0, 0]).items), /hasta 3 bandejas/);

    await db.query("INSERT INTO orders VALUES (200,7,'nuevo',$1)", [JSON.stringify(price([2, 0, 0]).items)]);
    await store.redeemGroups(db, 7, 8, 200, price([2, 0, 0]).items);
    assert.equal(await store.campaignLimitIssue(db, 7, 8, snapshot, price([0, 1, 0]).items), null);
    assert.match(await store.campaignLimitIssue(db, 7, 8, snapshot, price([0, 1, 1]).items), /Te quedan 1 bandeja/);
    await assert.rejects(store.redeemGroups(db, 7, 8, 201, price([0, 1, 1]).items), { code: 'CAMPAIGN_TRAY_LIMIT' });
    assert.equal((await db.query("SELECT status FROM campaign_offers WHERE id = 12")).rows[0].status, 'sent');
    await db.exec("UPDATE orders SET status = 'cancelled' WHERE id = 200");
    assert.equal(await store.campaignLimitIssue(db, 7, 8, snapshot, price([0, 1, 1]).items), null);
    await db.query("INSERT INTO orders VALUES (202,7,'nuevo',$1)", [JSON.stringify(comboAlone.items)]);
    await store.redeemGroups(db, 7, 8, 202, comboAlone.items);
    assert.equal(await store.campaignLimitIssue(db, 7, 8, snapshot, price([0, 1, 1]).items), null);
    assert.match(await store.campaignLimitIssue(db, 7, 8, snapshot, price([0, 2, 1]).items), /Te quedan 2 bandejas/);
  } finally { await db.close(); }
});

test('valida el porcentaje, el alcance, el catálogo y la vigencia de descuentos de campaña', () => {
  const now = new Date('2026-12-17T16:00:00Z');
  const catalog = [
    { product_id: '1', title: 'Huevos XL', price: 9000, unit_cost: 4000, min_margin_pct: 10, stock: 5 },
    { product_id: '2', title: 'Queso fresco', price: 7000, unit_cost: 3500, min_margin_pct: 10, stock: 5 },
    { product_id: '3', title: 'Caja XL', price: 30000, stock: 0 },
  ];
  const rules = require('../src/services/campaign-offers');
  const order = { expires_at: '2026-12-19', recipients: ['56912345678'],
    scope: { discount_target: 'order', discount_pct: 30 } };
  const selected = { ...order, product_id: '1',
    scope: { discount_target: 'selected', discount_pct: 30, product_ids: ['1', '2'] } };
  const validate = offer => rules.validateOfferDraft(offer, { catalog, now });
  assert.equal(validate(order).ok, true);
  assert.equal(validate(selected).ok, true);
  assert.equal(validate({ ...order, scope: { ...order.scope, discount_pct: 101 } }).ok, false);
  assert.equal(validate({ ...order, scope: { ...order.scope, discount_pct: 70 } }).ok, false);
  assert.equal(validate({ ...order, expires_at: '2026-12-16' }).ok, false);
  assert.equal(validate({ ...selected, scope: { ...selected.scope, product_ids: ['1', '3'] } }).ok, false);
  assert.equal(rules.hasOfferConflicts([order, selected]), true);
});

test('Diva valoriza el porcentaje sobre el subtotal elegible y conserva el total al redondear', () => {
  const rules = require('../src/services/campaign-offers');
  const { priceItems, summaryBlock } = require('../src/services/order-pricing');
  const promotions = require('../src/services/promotion-context');
  const now = new Date('2026-12-17T16:00:00Z');
  const products = [{ id: '1', title: 'Huevos XL', price: 9005 }, { id: '2', title: 'Queso fresco', price: 7000 }];
  const items = [{ product_name: 'Huevos XL', quantity: 3 }, { product_name: 'Queso fresco', quantity: 1 }];
  const base = { id: '42', status: 'sent', expires_at: '2026-12-19', product_id: '', offer_price: 0,
    scope: { discount_target: 'order', discount_pct: 30 } };
  const broad = rules.toPromotionContextMany([base], now);
  const full = priceItems(items, products, broad);
  assert.equal(full.total, 23810);
  assert.equal(full.items.reduce((sum, item) => sum + item.quantity, 0), 4);
  assert.ok(full.items.every(item => item.campaign_group_id === '42'));
  assert.match(summaryBlock(full), /Descuento de campaña incluido/);
  assert.match(promotions.priceReply(broad), /30%.*todos los productos/);

  const selected = rules.toPromotionContextMany([{ ...base, product_id: '1', product_title: 'Huevos XL',
    scope: { discount_target: 'selected', discount_pct: 30, product_ids: ['1'] } }], now);
  const mixed = priceItems(items, products, selected);
  assert.equal(mixed.total, 25910);
  assert.equal(mixed.items.at(-1).price, 7000);
  assert.match(promotions.priceReply(selected), /30%.*Huevos XL/);
  assert.deepEqual(rules.availableSentOffers([base], new Date('2026-12-20T08:00:00Z')), []);
});

test('el descuento usa el precio del cliente antes del catálogo y respeta los productos elegidos', () => {
  const { priceItems } = require('../src/services/order-pricing');
  const products = [
    { id: '1', title: 'Huevos XL cafés', price: 9000 },
    { id: '2', title: 'Huevos L cafés', price: 8000 },
    { id: '3', title: 'Queso fresco', price: 7000 },
  ];
  const cart = products.map(product => ({ product_name: product.title, quantity: 1 }));
  cart[0].quantity = 2;
  const options = {
    specialPrices: { '1': { totals: [8000, 14000] } },
    customerPricing: { enabled: true, eligible: false, overrides: [{ product_id: '2', custom_price: 6000 }] },
    campaignDiscounts: [{ id: '42', pct: 30, productIds: ['1', '2'] }],
  };
  const selected = priceItems(cart, products, options);
  assert.deepEqual(selected.items.map(item => item.price), [4900, 4200, 7000]);
  assert.deepEqual(selected.items.map(item => item.campaign_discount_base_price), [7000, 6000, undefined]);
  assert.equal(selected.total, 21000);

  const all = priceItems(cart, products, { ...options, campaignDiscounts: [{ id: '42', pct: 30, productIds: null }] });
  assert.deepEqual(all.items.map(item => item.price), [4900, 4200, 4900]);
  assert.equal(all.total, 18900);
});
