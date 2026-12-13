const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { buildMessage, findCandidates, claim } = require('../src/services/ad-quote-follow-up');
const { REVIEW_REMINDER } = require('../src/services/order-checkout');

const quote = 'Nuestra promo es de 2 bandejas de 30 huevos de primera (L mixtos o cafés), 60 huevos por $16.000. ¿En qué sector te gustaría recibirlos?';
const summaries = 'Revisa el resumen antes de crear tu pedido:\n📦 2x Huevos L cafés · Bandeja de 30 — $16.000\n¿Todo correcto?';
const now = new Date('2026-11-30T15:00:00Z');

test('retoma el precio exacto o aclara una sola cosa sin prometer cupo', () => {
  const history = [{ direction: 'inbound', content: 'Hola, quiero información' }, { direction: 'outbound', content: quote }];
  const reply = (last, draft = {}) => buildMessage(last, history, draft, { zone: 'La Serena y Coquimbo' }, now);
  assert.match(reply(quote), /sector.*\$16\.000/);
  assert.match(reply(quote, { city: 'La Serena' }), /revise si.*\$16\.000 hoy/);
  assert.match(reply('Bandeja XL de 30: $9.900.\nCaja de 100 huevos XL: $24.500.'), /bandeja XL o la caja XL/);
  assert.equal(reply(summaries), REVIEW_REMINDER);
  assert.match(reply(summaries, { delivery_date: '2026-11-29' }), /próximo reparto disponible/);
  assert.equal(buildMessage(quote, [{ direction: 'inbound', content: 'Solo estaba cotizando' }], {}, {}, now), null);
  assert.equal(buildMessage(quote, [{ direction: 'inbound', content: 'SALIR' }], {}, {}, now), null);
  const color = 'Para las 2 bandejas, ¿prefieres mixtas (café y blancos) o solo café?';
  assert.equal(buildMessage(color, [...history, { direction: 'inbound', content: 'Las dos' }, { direction: 'outbound', content: color }], {}, {}, now), color);
});

test('la ventana de 25 a 30 minutos reclama una sola vez y revalida respuestas, actividad humana, pedidos y bajas', async () => {
  const pool = new PGlite();
  try {
    await pool.exec(
      'CREATE TABLE settings (organization_id int, key text, value text);' +
      'CREATE TABLE conversations (id int, organization_id int, phone_number text, whatsapp_channel_id int, order_draft text, sales_started_at timestamp, same_day_hold_until timestamp, source_channel text, agent_mode text, pipeline_state text, hot_lead_excluded bool, campaign_manual_hold bool, agent_mode_changed_at timestamp, last_message_at timestamp, last_inbound_at timestamp);' +
      'CREATE TABLE whatsapp_channels (id int, organization_id int, provider text, assigned_user_id int);' +
      'CREATE TABLE messages (id int, conversation_id int, direction text, sent_by text, agent_type text, type text, status text, content text, created_at timestamp);' +
      'CREATE TABLE ad_quote_follow_ups (quote_message_id int PRIMARY KEY);' +
      'CREATE TABLE whatsapp_attributions (organization_id int, conversation_id int, provider text, source_type text, message_id int, ad_id text, ctwa_clid text, last_seen_at timestamptz);' +
      'CREATE TABLE contacts (organization_id int, phone text, opt_out bool);' +
      'CREATE TABLE orders (organization_id int, conversation_id int, customer_phone text, status text, created_at timestamp);' +
      'CREATE TABLE shopify_orders (organization_id int, customer_phone text, financial_status text, raw_json jsonb, shopify_created_at timestamp, synced_at timestamp);' +
      'CREATE TABLE payment_proofs (organization_id int, conversation_id int, created_at timestamp);'
    );
    await pool.exec(
      "INSERT INTO settings VALUES (7, 'ad_quote_follow_up_since', '2026-11-30T14:00:00Z');" +
      "INSERT INTO conversations VALUES (1, 7, '56911111111', 1, '{}', NULL, NULL, 'whatsapp', 'ai', 'interested', false, false, NULL, '2026-11-30 14:35:00', '2026-11-30 14:34:00');" +
      "INSERT INTO whatsapp_channels VALUES (1, 7, 'evolution', NULL);" +
      "INSERT INTO whatsapp_attributions VALUES (7, 1, 'evolution', 'click_to_whatsapp', 1, '1234', NULL, '2026-11-30T14:34:00Z');" +
      "INSERT INTO messages VALUES (1, 1, 'inbound', 'client', NULL, 'text', 'read', 'Hola', '2026-11-30 14:34:00');"
    );
    await pool.query("INSERT INTO messages VALUES (2, 1, 'outbound', 'ai', 'sales', 'text', 'sent', $1, '2026-11-30 14:35:00')", [quote]);
    assert.equal((await findCandidates(pool, new Date('2026-11-30T14:59:59Z'))).length, 0);
    assert.equal((await findCandidates(pool, new Date('2026-11-30T15:05:00Z'))).length, 0);
    assert.deepEqual((await findCandidates(pool, now)).map(row => row.quote_id), [2]);
    assert.deepEqual(await Promise.all([claim(pool, 2), claim(pool, 2)]), [true, false]);
    assert.equal((await findCandidates(pool, now)).length, 0);
    assert.equal((await findCandidates(pool, now, 2)).length, 1);

    await pool.exec("INSERT INTO messages VALUES (3, 1, 'inbound', 'client', NULL, 'text', 'read', 'Sí', '2026-11-30 14:59:00')");
    assert.equal((await findCandidates(pool, now, 2)).length, 0);
    await pool.exec("DELETE FROM messages WHERE id = 3; UPDATE conversations SET campaign_manual_hold = true");
    assert.equal((await findCandidates(pool, now, 2)).length, 0);
    await pool.exec("UPDATE conversations SET campaign_manual_hold = false; INSERT INTO orders VALUES (7, 2, '+56 9 1111 1111', 'confirmed', '2026-11-30 14:50:00')");
    assert.equal((await findCandidates(pool, now, 2)).length, 0);
    await pool.exec("DELETE FROM orders; INSERT INTO contacts VALUES (7, '+56 9 1111 1111', true)");
    assert.equal((await findCandidates(pool, now, 2)).length, 0);
    await pool.exec("DELETE FROM contacts; UPDATE settings SET value = '2026-11-30T14:36:00Z'");
    assert.equal((await findCandidates(pool, now, 2)).length, 0);

    // 22:26 in Santiago, followed by the next local morning at 09:00.
    const reopenedAt = new Date('2026-12-09T12:00:00Z');
    await pool.exec(`
      DELETE FROM ad_quote_follow_ups;
      UPDATE conversations SET last_message_at = '2026-12-09 01:26:00', last_inbound_at = '2026-12-09 01:25:00';
      UPDATE messages SET created_at = '2026-12-09 01:25:00' WHERE id = 1;
      UPDATE messages SET created_at = '2026-12-09 01:26:00' WHERE id = 2;
      UPDATE whatsapp_attributions SET last_seen_at = '2026-12-09T01:25:00Z';
    `);
    assert.equal((await findCandidates(pool, new Date('2026-12-09T01:52:00Z'))).length, 0);
    assert.equal((await findCandidates(pool, new Date('2026-12-09T11:59:59Z'))).length, 0);
    assert.deepEqual((await findCandidates(pool, reopenedAt)).map(row => row.quote_id), [2]);

    await pool.exec("INSERT INTO messages VALUES (3, 1, 'inbound', 'client', NULL, 'text', 'read', 'Sí', '2026-12-09 11:00:00')");
    assert.equal((await findCandidates(pool, reopenedAt)).length, 0);
    await pool.exec(`
      INSERT INTO conversations (id, organization_id, phone_number, source_channel) VALUES (2, 7, '911111111', 'whatsapp');
      UPDATE messages SET conversation_id = 2 WHERE id = 3;
    `);
    assert.equal((await findCandidates(pool, reopenedAt)).length, 0);
    await pool.exec("DELETE FROM messages WHERE id = 3; INSERT INTO orders VALUES (7, 2, '+56 9 1111 1111', 'confirmed', '2026-12-09 11:30:00')");
    assert.equal((await findCandidates(pool, reopenedAt)).length, 0);
    await pool.exec('DELETE FROM orders');
    assert.equal((await findCandidates(pool, new Date('2026-12-10T12:00:00Z'))).length, 0);
    assert.equal(await claim(pool, 2), true);
    assert.equal((await findCandidates(pool, reopenedAt)).length, 0);

    // The shorter delay applies only to an actual XL opening from one of its configured ads.
    const { XL_OPENING_AD_IDS, XL_OPENING_PROMPT } = require('../src/services/diez-rios-box-ad');
    const xlOpening = { xlOpening: true };
    const fastTime = new Date('2026-12-09T15:01:00Z');
    await pool.exec(`
      ALTER TABLE messages ADD COLUMN prompt_version text;
      CREATE TABLE ad_xl_delivery_follow_ups (quote_message_id int PRIMARY KEY, sent_message_id int);
      DELETE FROM ad_quote_follow_ups;
      UPDATE messages SET created_at = '2026-12-09 14:59:00' WHERE id = 1;
      UPDATE messages SET created_at = '2026-12-09 15:00:00' WHERE id = 2;
      UPDATE conversations SET last_message_at = '2026-12-09 15:00:00', last_inbound_at = '2026-12-09 14:59:00';
      UPDATE whatsapp_attributions SET last_seen_at = '2026-12-09T14:59:00Z';
    `);
    await pool.query('UPDATE messages SET prompt_version = $1 WHERE id = 2', [XL_OPENING_PROMPT]);
    assert.equal((await findCandidates(pool, fastTime, null, xlOpening)).length, 0);
    await pool.query('UPDATE whatsapp_attributions SET ad_id = $1', [XL_OPENING_AD_IDS[0]]);
    assert.equal((await findCandidates(pool, new Date('2026-12-09T15:00:59Z'), null, xlOpening)).length, 0);
    assert.deepEqual((await findCandidates(pool, fastTime, null, xlOpening)).map(row => row.quote_id), [2]);

    const xlDelivery = { xlDelivery: true };
    assert.equal((await findCandidates(pool, new Date('2026-12-09T15:00:02Z'), null, xlDelivery)).length, 0);
    assert.deepEqual((await findCandidates(pool, new Date('2026-12-09T15:00:03Z'), null, xlDelivery)).map(row => row.quote_id), [2]);
    assert.deepEqual(await Promise.all([claim(pool, 2, xlDelivery), claim(pool, 2, xlDelivery)]), [true, false]);
    await pool.exec(`
      INSERT INTO messages VALUES (4, 1, 'outbound', 'ai', 'ad_xl_delivery', 'text', 'sent',
        'Despacho gratis desde una bandeja', '2026-12-09 15:00:03', 'ad_xl_delivery:v1');
      UPDATE ad_xl_delivery_follow_ups SET sent_message_id = 4 WHERE quote_message_id = 2;
    `);
    const [next] = await findCandidates(pool, fastTime, null, xlOpening);
    assert.equal(next.quote_id, 2);
    assert.equal(next.last_outbound_at.toISOString(), '2026-12-09T15:00:03.000Z');
    assert.equal((await findCandidates(pool, fastTime, null, xlDelivery)).length, 0);
    await pool.exec("INSERT INTO messages VALUES (5, 1, 'inbound', 'client', NULL, 'text', 'read', 'Sí', '2026-12-09 15:00:58', NULL)");
    assert.equal((await findCandidates(pool, fastTime, null, xlOpening)).length, 0);
    await pool.exec('DELETE FROM messages WHERE id IN (4, 5)');
    assert.equal(await claim(pool, 2), true);
    assert.equal((await findCandidates(pool, fastTime, null, xlOpening)).length, 0);
    await pool.exec('DELETE FROM ad_quote_follow_ups; UPDATE messages SET prompt_version = NULL WHERE id = 2');
    assert.equal((await findCandidates(pool, fastTime, null, xlOpening)).length, 0);
  } finally {
    await pool.close();
  }
});

test('interpreta un sí en función de la pregunta guardada y conserva las correcciones explícitas', () => {
  const { AGENT_TYPE, PREFIX, expectedAnswer, replyContext, respond } = require('../src/services/ad-follow-up-reply');
  const cases = [
    ['sector', '¿En qué sector estás? Así te confirmo el despacho para las dos bandejas.'],
    ['delivery', '¿Quieres que revise si todavía alcanzamos a llevarte las dos bandejas hoy?'],
    ['format', '¿Buscas bandejas para la casa o prefieres una caja?'],
    ['quantity', '¿Cuántas bandejas quieres llevar?'],
    ['color', 'Para las bandejas, ¿prefieres mixtas o solo café?'],
    ['confirmation', REVIEW_REMINDER],
  ];
  for (const [expected, reminder] of cases) {
    assert.equal(expectedAnswer(reminder), expected);
    const outbound = { direction: 'outbound', sent_by: 'ai', agent_type: AGENT_TYPE, prompt_version: PREFIX + expected, content: reminder };
    const history = [outbound, { direction: 'inbound', content: 'Sí' }];
    const context = replyContext(history);
    assert.equal(context.expected, expected);
    assert.equal(replyContext([{ ...outbound, prompt_version: null }]).expected, expected);
    assert.equal(replyContext([...history, { direction: 'outbound', sent_by: 'human', content: 'Hola' }]), null);
    assert.equal(respond(context, 'Sí, pero mejor una caja XL'), null);
    assert.equal(respond(context, 'Solo estaba cotizando').close, true);
    const answer = respond(context, 'Sí');
    if (expected === 'confirmation') assert.equal(answer, null);
    else assert.ok(answer.response);
  }
  const context = { expected: 'delivery' };
  assert.match(respond(context, 'Sí, revisa').response, /sector o comuna/);
  assert.equal(respond(context, 'Sí', { sector: 'coquimbo', deliveryReply: place => place }).response, 'coquimbo');
  assert.equal(respond({ expected: 'color', reminder: 'Para la bandeja, ¿te sirve solo café?' }, 'Sí'), null);
});

test('la alternativa usa dos bandejas M a su precio promocional y exige disponibilidad', () => {
  const { mFollowUpReply } = require('../src/services/diez-rios-box-ad');
  const { expectedAnswer, respond } = require('../src/services/ad-follow-up-reply');
  const tray = { sku: 'DR-EGG-V2-M-30-CAFE', inventoryQuantity: 2 };
  const message = mFollowUpReply([tray]);
  assert.match(message, /2 bandejas M de 30 huevos cada una por \$14\.900/);
  const expected = expectedAnswer(message);
  assert.equal(expected, 'alternative_size');
  assert.equal(respond({ expected }, 'Sí').response, '¿Te acomoda más M o XL?');
  assert.equal(respond({ expected }, 'Las M'), null);
  assert.equal(mFollowUpReply([{ ...tray, inventoryQuantity: 1 }]), null);
  assert.equal(mFollowUpReply([{ ...tray, available: false }]), null);
  assert.equal(mFollowUpReply([{ ...tray, sku: 'DR-EGG-V2-XL-30-CAFE' }]), null);
});

test('el mensaje de despacho indica el reparto más cercano y mantiene el envío gratis de una bandeja', () => {
  const { adDeliveryReply } = require('../src/services/delivery-timing');
  const { shippingForStore, withShipping } = require('../src/services/quantity-pricing');
  const delivery = { schedule: 'Lunes a viernes de 11:00 a 18:00', zone: 'La Serena y Coquimbo', cutoffTime: '13:00' };
  const before = adDeliveryReply(delivery, new Date('2026-12-14T14:00:00Z'));
  assert.match(before, /bandeja XL de 30 huevos.*\$9\.900, con despacho gratis/i);
  assert.match(before, /despacho hoy.*13:00/);
  const after = adDeliveryReply(delivery, new Date('2026-12-18T18:00:00Z'));
  assert.match(after, /próximo reparto habitual.*lunes/);
  assert.match(after, /confirmamos cobertura y cupo/);
  assert.match(adDeliveryReply({ ...delivery, cutoffTime: null }, new Date('2026-12-13T18:00:00Z')), /lunes/);
  const quote = { total: 9900, items: [{ name: 'Huevos XL mixtos · Bandeja de 30', quantity: 1, matched: true }] };
  const priced = withShipping(quote, shippingForStore({ fee: 2000, freeFrom: 15000 }, true));
  assert.equal(priced.deliveryFee, 0);
  assert.equal(priced.total, 9900);
});
