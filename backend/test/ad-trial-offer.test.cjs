const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { turn, applyQuote, redeem, proposedAmount, quoteFor } = require('../src/services/ad-trial-offer');

const products = [
  { id: 5, sku: 'DR-EGG-V2-M-30-MIXTO' },
  { id: 6, sku: 'DR-EGG-V2-M-30-CAFE' },
  { id: 7, sku: 'DR-EGG-V2-L-30-MIXTO' },
];
const prices = { offers: products, specialPrices: {
  5: { totals: [7500, 14000] }, 6: { totals: [7500, 14000] }, 7: { totals: [8000, 15000] },
} };
const inbound = { orgId: 1, conversationId: 2, phone: '+56 9 8361 2001', prices };

test('negocia dentro del mínimo y la cotización vigente, conservando el precio por dos', () => {
  assert.equal(proposedAmount('Pagaría 7 lucas'), 7000);
  assert.equal(proposedAmount('$7.200 por bandeja'), 7200);
  assert.equal(proposedAmount('entre 6 y 7 mil'), null);
  assert.equal(proposedAmount('Quiero dos bandejas'), null);
  assert.deepEqual(quoteFor(prices, 'M', 5500), { grade: 'M', unit_price: 6500, pair_price: 13000 });
  assert.deepEqual(quoteFor(prices, 'L', 7700), { grade: 'L', unit_price: 7700, pair_price: 15000 });
  assert.deepEqual(quoteFor(prices, 'M', 9000), { grade: 'M', unit_price: 7500, pair_price: 14000 });
  assert.equal(quoteFor(prices, 'XL', 8500), null);
});

test('ofrece tras una objeción y canjea una sola vez por teléfono entre conversaciones', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE organizations (id integer PRIMARY KEY, slug text);
      CREATE TABLE settings (organization_id integer, key text, value text, PRIMARY KEY (organization_id, key));
      CREATE TABLE messages (id integer PRIMARY KEY, created_at timestamp, direction text,
        sent_by text, agent_type text, prompt_version text);
      INSERT INTO organizations VALUES (1, 'diez-rios-mrs96z69');`);
    await db.exec(readFileSync(join(__dirname, '../src/db/ad-quote-follow-up.sql'), 'utf8'));
    const quote = { direction: 'outbound', sent_by: 'ai', content: 'La bandeja M cuesta $7.500.' };
    assert.deepEqual(await turn(db, { ...inbound, message: 'Estoy cotizando', history: [quote] }), {});
    assert.deepEqual(await turn(db, { ...inbound, message: 'No está caro', history: [quote] }), {});
    const question = await turn(db, { ...inbound, message: 'Me parece caro', history: [quote] });
    assert.match(question.response, /A qué precio.*M/);
    const reply = { direction: 'outbound', sent_by: 'ai', content: question.response, prompt_version: question.promptVersion };
    const outcome = await turn(db, { ...inbound, message: '7000', history: [reply] });
    assert.match(outcome.response, /\$7\.000.*\$14\.000.*despacho gratis/);
    assert.equal((await turn(db, { ...inbound, conversationId: 3, message: 'Me parece caro', history: [quote] })).offer.unit_price, 7000);
    await redeem(db, 1, '983612001', 99);
    await assert.rejects(redeem(db, 1, '+56 9 8361 2001', 100), { code: 'AD_TRIAL_UNAVAILABLE' });
    const repeat = await turn(db, { ...inbound, conversationId: 3, message: 'Me parece caro', history: [quote] });
    assert.match(repeat.response, /ya fue usada/);
  } finally {
    await db.close();
  }
});

test('cobra la oferta en cobertura solo si el pedido tiene hasta dos bandejas', () => {
  const tray = { name: 'Huevos M · Bandeja de 30', product_id: 5, matched: true, price: 7500, quantity: 1 };
  const other = { ...tray, name: 'Huevos L · Bandeja de 30', product_id: 7, price: 8000 };
  const offer = { ...quoteFor(prices, 'M', 6500), phone: '56983612001' };
  const quote = { items: [tray, { ...tray, product_id: 6, price: 7000 }], total: 14500, subtotal: 14500 };
  const price = (quote, city = 'La Serena') => applyQuote(quote, products, offer, { city }, 'La Serena y Coquimbo');
  assert.equal(price(quote).total, 13000);
  assert.equal(price(quote).deliveryFee, 0);
  assert.equal(price(quote).trialOfferPhone, offer.phone);
  assert.equal(price(quote, 'Santiago'), quote);
  assert.equal(price({ ...quote, items: [...quote.items, other] }).trialOfferPhone, undefined);
  const single = price({ items: [tray], total: 7500, subtotal: 7500 }, 'Coquimbo');
  assert.deepEqual([single.total, single.deliveryFee], [6500, 0]);
});
