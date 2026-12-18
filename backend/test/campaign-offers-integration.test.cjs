const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const store = require('../src/services/campaign-offers-store');
const rules = require('../src/services/campaign-offers');

const T0 = new Date('2026-10-19T13:00:00.000Z');
const LATER = new Date('2026-10-19T16:00:00.000Z');
const EXPIRES = '2026-10-19T23:59:00.000Z';

async function setup() {
  const engine = new PGlite();
  await engine.exec(`
    CREATE TABLE organizations (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, organization_id INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, direction TEXT, content TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, organization_id INTEGER);
    CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT, organization_id INTEGER DEFAULT 1);
    INSERT INTO products (id, title) VALUES (51,'Huevos Jumbo cafés · Bandeja de 20');
    INSERT INTO organizations VALUES (1,'A');
    INSERT INTO conversations VALUES (10,1),(11,1);
    INSERT INTO messages (id, conversation_id, direction, content) VALUES
      (100,10,'outbound','Mensaje original de campaña'),(101,10,'outbound','Otra oferta'),(102,10,'outbound','Oferta posterior');
    INSERT INTO orders VALUES (500,1),(501,1);
  `);
  await engine.exec(fs.readFileSync(path.join(__dirname, '../src/db/campaign-offers.sql'), 'utf8'));
  const pool = { query: (sql, params) => engine.query(sql, params) };
  return { engine, pool };
}

const fields = { product_id: '51', offer_price: 8000, expires_at: EXPIRES, scope: 'all_units', recipients: ['56967692870'] };

test('persistencia convierte el cierre local a un instante explícito, incluso con sesión UTC', async () => {
  const { engine, pool } = await setup();
  try {
    await engine.exec("SET TIME ZONE 'UTC'");
    const offer = await store.createDraft(pool, 1, 10, { ...fields, expires_at: '2026-10-20T13:00' });
    assert.equal(new Date(offer.expires_at).toISOString(), '2026-10-20T16:00:00.000Z');
    assert.equal(rules.isExpiredOffer(offer, new Date('2026-10-20T15:59:59Z')), false);
    assert.equal(rules.isExpiredOffer(offer, new Date('2026-10-20T16:00:00Z')), true);
  } finally { await engine.close(); }
});

test('la migración es idempotente y agrega las columnas nuevas', async () => {
  const { engine } = await setup();
  await engine.exec(fs.readFileSync(path.join(__dirname, '../src/db/campaign-offers.sql'), 'utf8'));
  const cols = (await engine.query(`SELECT column_name FROM information_schema.columns WHERE table_name='campaign_offers'`)).rows.map(r => r.column_name);
  for (const c of ['product_id', 'offer_price', 'scope', 'superseded_at', 'expired_at', 'status']) assert.ok(cols.includes(c), c);
});

test('una oferta nueva reemplaza solo a la anterior del mismo producto', async () => {
  const { pool } = await setup();
  const a = await store.createDraft(pool, 1, 10, fields);
  await store.markSent(pool, 1, a.id, 100, T0);
  const b = await store.createDraft(pool, 1, 10, { ...fields, product_id: '50' });
  await store.markSent(pool, 1, b.id, 101, new Date('2026-10-19T14:00:00.000Z'));
  const active = await store.activeForConversation(pool, 1, 10);
  assert.deepEqual(active.map(o => o.id).sort(), [a.id, b.id].sort());
  const { rows: stillA } = await pool.query(`SELECT status FROM campaign_offers WHERE id = $1`, [a.id]);
  assert.equal(stillA[0].status, 'sent');
  const c = await store.createDraft(pool, 1, 10, { ...fields, offer_price: 7000 });
  await store.markSent(pool, 1, c.id, 102, new Date('2026-10-19T15:00:00.000Z'));
  const { rows } = await pool.query(`SELECT status FROM campaign_offers WHERE id = $1`, [a.id]);
  assert.equal(rows[0].status, 'superseded');
});

test('dos ofertas de productos distintos se aplican juntas en un solo pedido', async () => {
  const { pool } = await setup();
  const a = await store.createDraft(pool, 1, 10, fields);
  await store.markSent(pool, 1, a.id, 100, T0);
  const b = await store.createDraft(pool, 1, 10, { ...fields, product_id: '50', offer_price: 6000 });
  await store.markSent(pool, 1, b.id, 101, T0);
  const active = (await store.activeForConversation(pool, 1, 10)).filter(o => o.status === 'sent');
  const promo = rules.toPromotionContextMany(active, T0);
  assert.equal(promo.specialPrices['51'].unitPrice, 8000);
  assert.equal(promo.specialPrices['50'].unitPrice, 6000);
  await store.redeem(pool, 1, a.id, 500, T0);
  await store.redeem(pool, 1, b.id, 500, T0);
  const { rows } = await pool.query(`SELECT status, redeemed_order_id FROM campaign_offers WHERE id IN ($1,$2) ORDER BY id`, [a.id, b.id]);
  assert.deepEqual(rows.map(r => [r.status, r.redeemed_order_id]), [['redeemed', 500], ['redeemed', 500]]);
});

test('canje y cancelación: vuelve a sent si la vigencia corresponde', async () => {
  const { pool } = await setup();
  const o = await store.createDraft(pool, 1, 10, fields);
  await store.markSent(pool, 1, o.id, 100, T0);
  const redeemed = await store.redeem(pool, 1, o.id, 500, T0);
  assert.equal(redeemed.status, 'redeemed');
  const released = await store.releaseOnCancel(pool, 1, 500, T0);
  assert.equal(released.status, 'sent');
  assert.equal(released.redeemed_order_id, null);
});

test('cancelar después de la vigencia deja la oferta expirada y no permite otro pedido', async () => {
  const { pool } = await setup();
  const o = await store.createDraft(pool, 1, 10, fields);
  await store.markSent(pool, 1, o.id, 100, T0);
  await store.redeem(pool, 1, o.id, 500, T0);
  const released = await store.releaseOnCancel(pool, 1, 500, new Date('2026-10-20T01:00:00.000Z'));
  assert.equal(released.status, 'expired');
  await assert.rejects(store.redeem(pool, 1, o.id, 501, new Date('2026-10-20T01:00:00.000Z')), /no está disponible/);
});

test('un despacho con problemas conserva la oferta en el pedido aunque haya vencido', async () => {
  const { pool } = await setup();
  const o = await store.createDraft(pool, 1, 10, fields);
  await store.markSent(pool, 1, o.id, 100, T0);
  await store.redeem(pool, 1, o.id, 500, T0);
  const expired = await store.expireDue(pool, 1, new Date('2026-10-20T01:00:00.000Z'));
  assert.equal(expired.length, 0, 'una oferta canjeada no se marca expirada');
  const { rows } = await pool.query(`SELECT status, redeemed_order_id FROM campaign_offers WHERE id = $1`, [o.id]);
  assert.equal(rows[0].status, 'redeemed');
  assert.equal(rows[0].redeemed_order_id, 500);
});

test('expireDue marca como expirada una oferta enviada y vencida', async () => {
  const { pool } = await setup();
  const o = await store.createDraft(pool, 1, 11, fields);
  await store.markSent(pool, 1, o.id, 102, T0);
  const expired = await store.expireDue(pool, 1, new Date('2026-10-20T01:00:00.000Z'));
  assert.equal(expired.length, 1);
  assert.equal(expired[0].status, 'expired');
  assert.ok(expired[0].expired_at);
});

test('toPromotionContext entrega el precio por el mismo camino que las promociones del bot', async () => {
  const { pool } = await setup();
  const o = await store.createDraft(pool, 1, 10, fields);
  const sent = await store.markSent(pool, 1, o.id, 100, T0);
  const promo = rules.toPromotionContext({ ...sent, product_title: 'Huevos Jumbo cafés · Bandeja de 20' }, T0);
  assert.equal(promo.active, true);
  assert.equal(promo.specialPrices['51'].unitPrice, 8000);
  assert.equal(promo.offers[0].price, 8000);
});

test('toPromotionContextMany ignora ofertas vencidas y no mezcla precios de otros productos', async () => {
  const sentOld = { id: 1, product_id: '51', offer_price: 8000, expires_at: '2026-10-18T00:00:00.000Z', status: 'sent', scope: 'all_units' };
  const sentOk = { id: 2, product_id: '50', offer_price: 6000, expires_at: EXPIRES, status: 'sent', scope: 'all_units' };
  const live = [sentOld, sentOk].filter(o => !rules.isExpiredOffer(o, T0));
  const promo = rules.toPromotionContextMany(live, T0);
  assert.deepEqual(Object.keys(promo.specialPrices), ['50']);
  assert.equal(promo.specialPrices['50'].unitPrice, 6000);
  assert.equal(rules.toPromotionContextMany([], T0), null);
});

test('una oferta por colores se canjea una vez y se recupera al cancelar', async () => {
  const { engine, pool } = await setup();
  try {
    const expires_at = new Date(Date.now() + 86400000).toISOString();
    const scope = { product_ids: ['51', '52', '53'], cap_units: 2 };
    const offer = await store.createDraft(pool, 1, 10, { ...fields, expires_at, scope });
    await store.markSent(pool, 1, offer.id, 100);
    const items = [
      { product_id: '52', quantity: 1, price: 8000, campaign_group_id: offer.id },
      { product_id: '53', quantity: 1, price: 8000, campaign_group_id: offer.id },
    ];
    await assert.rejects(() => store.redeemGroups(pool, 1, 11, 500, items), /cotizar/);
    await assert.rejects(() => store.redeemGroups(pool, 1, 10, 500, [...items, items[0]]), /cotizar/);
    await store.redeemGroups(pool, 1, 10, 500, items);
    await assert.rejects(() => store.redeemGroups(pool, 1, 10, 501, items), /cotizar/);
    assert.equal((await store.releaseOnCancel(pool, 1, 500)).status, 'sent');
    await store.redeemGroups(pool, 1, 10, 501, items);
  } finally { await engine.close(); }
});

test('un pedido que no alcanza el mínimo deja la oferta disponible', async () => {
  const { engine, pool } = await setup();
  try {
    const offer = await store.createDraft(pool, 1, 10, { ...fields, expires_at: '2099-01-01', scope: { min_units: 2 } });
    await store.markSent(pool, 1, offer.id, 100, T0);
    const line = { product_id: '51', quantity: 1, price: 8000, campaign_group_id: offer.id };
    await assert.rejects(store.redeemGroups(pool, 1, 10, 500, [line]), /cotizar el pedido/);
    assert.equal((await store.activeForConversation(pool, 1, 10))[0].status, 'sent');
    await store.redeemGroups(pool, 1, 10, 500, [{ ...line, quantity: 2 }]);
    assert.equal((await store.activeForConversation(pool, 1, 10))[0].status, 'redeemed');
    await assert.rejects(store.redeemGroups(pool, 1, 10, 501, [{ ...line, quantity: 2 }]), /cotizar el pedido/);
  } finally { await engine.close(); }
});

test('el despacho de campaña conserva los términos del envío y se canjea con la oferta', async () => {
  const { engine, pool } = await setup();
  try {
    const shipping = { city: 'La Serena', fee: 1500, free_from_units: 2 };
    const offer = await store.createDraft(pool, 1, 10, { ...fields, expires_at: '2099-01-01', scope: { shipping } });
    await store.markSent(pool, 1, offer.id, 100, T0);
    const active = await store.activeForConversation(pool, 1, 10);
    const promo = rules.toPromotionContextMany(active, T0);
    assert.deepEqual(promo.campaignShippingOffers, [{ offerId: offer.id, messageId: 100, rule: shipping }]);
    const items = [{ product_id: '51', quantity: 1, price: 8000, campaign_group_id: offer.id }];
    await store.redeemGroups(pool, 1, 10, 500, items);
    assert.equal((await store.activeForConversation(pool, 1, 10))[0].status, 'redeemed');
  } finally { await engine.close(); }
});

test('el combo convive con una oferta individual y se canjea completo una sola vez', async () => {
  const { engine, pool } = await setup();
  try {
    const solo = await store.createDraft(pool, 1, 10, fields);
    await store.markSent(pool, 1, solo.id, 100, T0);
    const combo = await store.createDraft(pool, 1, 10, {
      ...fields, offer_price: 15001, expires_at: new Date(Date.now() + 86400000).toISOString(),
      scope: { combo_name: 'Combo de campo', combo_groups: [
        { label: 'Huevos', quantity: 1, product_ids: ['51'] },
        { label: 'Aceitunas', quantity: 1, product_ids: ['61', '62'] },
        { label: 'Queso', quantity: 1, product_ids: ['71'] },
      ] },
    });
    await store.markSent(pool, 1, combo.id, 101, LATER);
    const current = await store.activeForConversation(pool, 1, 10);
    assert.equal(current.length, 2);
    assert.equal(current.find(offer => offer.id === combo.id).campaign_message_content, 'Otra oferta');
    assert.equal(current.find(offer => offer.id === solo.id).campaign_message_content, null);
    assert.equal(current.find(offer => offer.id === solo.id).status, 'sent');
    assert.deepEqual(current.find(offer => offer.id === combo.id).scope.combo_groups[1].product_ids, ['61', '62']);
    const lines = ['51', '62', '71'].map((product_id, campaign_combo_group) => ({
      product_id, campaign_combo_group, campaign_group_id: combo.id,
      quantity: 1, price: campaign_combo_group === 0 ? 5001 : 5000,
    }));
    await assert.rejects(store.redeemGroups(pool, 1, 10, 500, lines.slice(1)), /cambió/);
    await store.redeemGroups(pool, 1, 10, 500, lines);
    await assert.rejects(store.redeemGroups(pool, 1, 10, 501, lines));
    await store.releaseOnCancel(pool, 1, 500);
    assert.equal((await store.activeForConversation(pool, 1, 10)).find(offer => offer.id === combo.id).status, 'sent');
  } finally {
    await engine.close();
  }
});

test('una aclaración de Evolution conserva a Diva en un combo vigente y respeta el modo humano', async () => {
  const { keepHumanAfterEvolutionText } = require('../src/services/conversation-mode');
  const { pool, engine } = await setup();
  try {
    await engine.exec(`
      ALTER TABLE conversations ADD COLUMN agent_mode TEXT DEFAULT 'ai', ADD COLUMN order_draft TEXT;
      ALTER TABLE messages ADD COLUMN sent_by TEXT, ADD COLUMN status TEXT;
      UPDATE messages SET sent_by = 'ai' WHERE id = 101;
    `);
    const combo = await store.createDraft(pool, 1, 10, {
      ...fields, offer_price: 16500, expires_at: '2099-01-01',
      scope: { combo_name: 'Combo queso y Jumbo', combo_groups: [
        { label: 'Huevos', quantity: 1, product_ids: ['51'] },
        { label: 'Queso', quantity: 1, product_ids: ['71'] },
      ] },
    });
    await store.markSent(pool, 1, combo.id, 101, T0);
    const db = {
      getPool: () => pool,
      setAgentMode: (id, mode) => pool.query('UPDATE conversations SET agent_mode = $2 WHERE id = $1', [id, mode]),
    };
    assert.equal(await keepHumanAfterEvolutionText(10, db), false);
    assert.equal((await pool.query('SELECT agent_mode FROM conversations WHERE id = 10')).rows[0].agent_mode, 'ai');
    await db.setAgentMode(10, 'human');
    assert.equal(await keepHumanAfterEvolutionText(10, db), false);
    assert.equal((await pool.query('SELECT agent_mode FROM conversations WHERE id = 10')).rows[0].agent_mode, 'human');
    await db.setAgentMode(10, 'ai');
    await pool.query("UPDATE campaign_offers SET expires_at = NOW() - INTERVAL '1 day' WHERE id = $1", [combo.id]);
    assert.equal(await keepHumanAfterEvolutionText(10, db), true);
    assert.equal(await keepHumanAfterEvolutionText(11, db), true);
  } finally {
    await engine.close();
  }
});

test('el máximo de campaña suma bandejas de pedidos anteriores con items guardados como texto', async () => {
  const { engine, pool } = await setup();
  try {
    await engine.exec("ALTER TABLE orders ADD COLUMN items TEXT, ADD COLUMN status TEXT");
    const shipping = { city: 'La Serena', fee: 1500, free_from_units: 2, max_units: 3, tray_product_ids: ['51'] };
    const offer = await store.createDraft(pool, 1, 10, { ...fields, expires_at: '2099-01-01', scope: { shipping } });
    await store.markSent(pool, 1, offer.id, 100, T0);
    const active = await store.activeForConversation(pool, 1, 10);
    const line = { product_id: '51', quantity: 2, price: 8000, campaign_group_id: offer.id };
    assert.equal(await store.campaignLimitIssue(pool, 1, 10, active, [line]), null);
    await store.redeemGroups(pool, 1, 10, 500, [line]);
    await pool.query("UPDATE orders SET items = $1, status = 'pending' WHERE id = 500", [JSON.stringify([line])]);
    assert.match(await store.campaignLimitIssue(pool, 1, 10, active, [line]), /Te quedan 1 bandeja/);
    assert.equal(await store.campaignLimitIssue(pool, 1, 10, active, [{ ...line, quantity: 1 }]), null);
  } finally { await engine.close(); }
});


test('el descuento del pedido queda asociado al destinatario y se canjea una sola vez', async () => {
  const { engine, pool } = await setup();
  try {
    const expires = '2099-12-19';
    const previous = await store.createDraft(pool, 1, 10, { ...fields, expires_at: expires });
    await store.markSent(pool, 1, previous.id, 100, T0);
    const broad = await store.createDraft(pool, 1, 10, {
      ...fields, expires_at: expires, product_id: '', offer_price: 0,
      scope: { discount_target: 'order', discount_pct: 30 },
    });
    await store.markSent(pool, 1, broad.id, 101, LATER);
    const offers = await store.activeForConversation(pool, 1, 10);
    assert.deepEqual(rules.availableSentOffers(offers).map(row => row.id), [broad.id, previous.id]);
    assert.deepEqual(await store.activeForConversation(pool, 1, 11), []);
    const line = { product_id: '51', quantity: 2, price: 7000, campaign_group_id: broad.id, campaign_discount_base_price: 10000 };
    await assert.rejects(store.redeemGroups(pool, 1, 10, 500, [{ ...line, price: 6000 }]));
    await store.redeemGroups(pool, 1, 10, 500, [line]);
    await assert.rejects(store.redeemGroups(pool, 1, 10, 501, [line]));
    await store.releaseOnCancel(pool, 1, 500, LATER);
    await store.redeemGroups(pool, 1, 10, 501, [line]);
  } finally { await engine.close(); }
});

test('los porcentajes vigentes conviven y solo se canjean las ofertas que ganan en cada producto', async () => {
  const { engine, pool } = await setup();
  try {
    const send = async (scope, date, expires_at = '2099-12-19') => {
      const offer = await store.createDraft(pool, 1, 10, { ...fields, expires_at, scope });
      return store.markSent(pool, 1, offer.id, 100, new Date(date));
    };
    const jumbo = await send({ discount_target: 'products', discount_pct: 30, product_ids: ['51'] }, T0);
    const broad = await send({ discount_target: 'order', discount_pct: 20 }, LATER);
    const weaker = await send({ discount_target: 'products', discount_pct: 15, product_ids: ['51'] }, LATER);
    await send({ discount_target: 'order', discount_pct: 50 }, LATER, EXPIRES);
    const offers = rules.availableSentOffers(await store.activeForConversation(pool, 1, 10));
    assert.deepEqual(offers.map(({ id }) => id), [weaker.id, broad.id, jumbo.id]);
    const context = rules.toPromotionContextMany(offers);
    const lines = rules.applyCampaignDiscounts([
      { matched: true, product_id: '51', price: 44400, quantity: 1 },
      { matched: true, product_id: '52', price: 10000, quantity: 1 },
    ], context.campaignDiscounts);
    assert.deepEqual(lines.map(({ price, campaign_group_id }) => [price, campaign_group_id]), [
      [31080, jumbo.id], [8000, broad.id],
    ]);
    const fixedPrice = { matched: true, product_id: '51', price: 28000, quantity: 1, promotion_offer: true };
    assert.deepEqual(rules.applyCampaignDiscounts([fixedPrice], context.campaignDiscounts), [fixedPrice]);
    await engine.exec('BEGIN');
    await store.redeemGroups(pool, 1, 10, 500, lines);
    await engine.exec('COMMIT');
    const { rows } = await engine.query('SELECT id, status FROM campaign_offers ORDER BY id');
    assert.deepEqual(rows.slice(0, 3).map(({ status }) => status), ['redeemed', 'redeemed', 'sent']);
  } finally { await engine.close(); }
});
