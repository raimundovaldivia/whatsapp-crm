const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { enqueue, nextDue, canAttempt, buildMessage } = require('../src/services/ad-promo-third-follow-up');
const { AGENT_TYPE, PREFIX, replyContext, respond } = require('../src/services/ad-follow-up-reply');

test('the next local morning, a single entry per phone and eligibility across lines', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE organizations (id int PRIMARY KEY, slug text);
      CREATE TABLE settings (organization_id int, key text, value text, PRIMARY KEY (organization_id, key));
      CREATE TABLE conversations (id int, organization_id int, phone_number text, whatsapp_channel_id int,
        order_draft text, source_channel text, agent_mode text, pipeline_state text, hot_lead_excluded bool,
        campaign_manual_hold bool, agent_mode_changed_at timestamp);
      CREATE TABLE whatsapp_channels (id int, organization_id int, provider text, assigned_user_id int);
      CREATE TABLE messages (id int PRIMARY KEY, conversation_id int, direction text, sent_by text,
        agent_type text, type text, status text, content text, created_at timestamp);
      CREATE TABLE contacts (organization_id int, phone text, opt_out bool);
      CREATE TABLE orders (organization_id int, conversation_id int, customer_phone text, status text, created_at timestamp, updated_at timestamp, delivery_date date);
      CREATE TABLE shopify_orders (organization_id int, customer_phone text, financial_status text,
        raw_json jsonb, shopify_created_at timestamp, synced_at timestamp);
      CREATE TABLE payment_proofs (organization_id int, conversation_id int, created_at timestamp);
      INSERT INTO organizations VALUES (7, 'diez-rios-mrs96z69');
      INSERT INTO conversations VALUES
        (1, 7, '56911111111', 1, '{}', 'whatsapp', 'ai', 'interested', false, false, NULL),
        (2, 7, '911111111', 2, '{}', 'whatsapp', 'ai', 'interested', false, false, NULL),
        (3, 7, '56933333333', 1, '{}', 'whatsapp', 'ai', 'interested', false, false, NULL),
        (4, 7, '56944444444', 1, '{}', 'whatsapp', 'ai', 'interested', false, false, NULL),
        (5, 7, '56955555555', 1, '{}', 'whatsapp', 'ai', 'interested', false, false, NULL);
      INSERT INTO whatsapp_channels VALUES (1, 7, 'evolution', NULL), (2, 7, 'evolution', NULL);
      INSERT INTO messages VALUES
        (11, 2, 'outbound', 'ai', 'ad_quote_follow_up', 'text', 'sent', 'Pago por las dos bandejas de primera por $16.000.', '2026-12-07 21:58'),
        (12, 1, 'outbound', 'ai', 'ad_quote_follow_up', 'text', 'sent', 'Despacho para las dos bandejas de primera por $16.000.', '2026-12-08 01:03'),
        (13, 3, 'outbound', 'ai', 'ad_quote_follow_up', 'text', 'sent', 'Despacho para las dos bandejas de primera por $14.000.', '2026-12-08 01:04'),
        (5, 1, 'inbound', 'client', NULL, 'text', 'read', 'Hola', '2026-12-08 00:35'),
        (6, 3, 'inbound', 'client', NULL, 'text', 'read', 'Hola', '2026-12-08 00:36'),
        (7, 4, 'inbound', 'client', NULL, 'text', 'read', 'Hola', '2026-12-06 02:59'),
        (8, 4, 'outbound', 'ai', 'ad_quote_follow_up', 'text', 'sent', 'Despacho para las dos bandejas de primera por $16.000.', '2026-12-06 03:24'),
        (9, 5, 'inbound', 'client', NULL, 'text', 'read', 'Hola', '2026-12-06 03:00'),
        (10, 5, 'outbound', 'ai', 'ad_quote_follow_up', 'text', 'sent', 'Despacho para las dos bandejas de primera por $16.000.', '2026-12-06 03:25'),
        (1, 2, 'inbound', 'client', NULL, 'text', 'read', 'Hola', '2026-12-07 21:32');
    `);
    await db.exec('ALTER TABLE messages ADD COLUMN prompt_version text');
    await db.exec(readFileSync(join(__dirname, '../src/db/ad-quote-follow-up.sql'), 'utf8'));
    await enqueue(db);
    assert.equal((await db.query('SELECT * FROM ad_promo_third_follow_ups')).rows.length, 3);
    await db.exec("DELETE FROM ad_promo_third_follow_ups; DELETE FROM settings WHERE key = 'ad_promo_third_follow_up_since'");
    await enqueue(db);
    assert.equal((await db.query('SELECT * FROM ad_promo_third_follow_ups')).rows.length, 0);
    await db.exec("INSERT INTO settings VALUES (7, 'ad_promo_third_follow_up_since', '2026-12-06T03:00:00Z')");
    await enqueue(db);
    await enqueue(db);
    assert.equal((await db.query('SELECT * FROM ad_promo_third_follow_ups')).rows.length, 3);
    assert.equal(await nextDue(db, new Date('2026-12-07T10:59:59Z')), undefined);
    assert.equal((await nextDue(db, new Date('2026-12-07T11:00:00Z'))).second_message_id, 10);
    await db.exec("UPDATE ad_promo_third_follow_ups SET status = 'skipped' WHERE second_message_id = 10");
    assert.equal(await nextDue(db, new Date('2026-12-08T10:59:59Z')), undefined);
    const morning = new Date('2026-12-08T11:00:00Z');
    const candidate = await nextDue(db, morning);
    assert.equal(candidate.second_message_id, 12);
    assert.equal(candidate.eligible, true);
    await db.exec("INSERT INTO messages VALUES (14, 2, 'inbound', 'client', NULL, 'text', 'read', 'Hola', '2026-12-08 01:05')");
    assert.equal((await nextDue(db, morning, 12)).eligible, false);
    await db.exec("UPDATE ad_promo_third_follow_ups SET status = 'skipped' WHERE second_message_id = 12");
    assert.equal((await nextDue(db, morning)).second_message_id, 13);
    await db.exec("INSERT INTO orders VALUES (7, 1, '+56 9 3333 3333', 'sent', '2026-12-06 09:00', NULL, NULL)");
    assert.equal((await nextDue(db, morning, 13)).eligible, false);
    await db.exec("DELETE FROM orders; INSERT INTO contacts VALUES (7, '+56 9 3333 3333', true)");
    assert.equal((await nextDue(db, morning, 13)).eligible, false);

    assert.equal(await canAttempt(db, morning), true);
    await db.exec(`INSERT INTO ad_promo_third_follow_ups
      (organization_id, phone, second_message_id, due_at, status, attempted_at)
      SELECT 7, i::text, 11, '2026-12-08 11:00Z', 'attempted', '2026-12-08 11:01Z' FROM generate_series(1,9) i`);
    assert.equal(await canAttempt(db, new Date('2026-12-08T11:01:59Z')), false);
    assert.equal(await canAttempt(db, new Date('2026-12-08T11:02:00Z')), true);
    await db.exec(`INSERT INTO ad_promo_third_follow_ups VALUES
      (7, '10', 11, '2026-12-08 11:00Z', 'attempted', '2026-12-08 11:02Z', NULL, NULL)`);
    assert.equal(await canAttempt(db, new Date('2026-12-08T11:06:59Z')), false);
    assert.equal(await canAttempt(db, new Date('2026-12-08T11:07:00Z')), true);
  } finally {
    await db.close();
  }
});

test('delivery language uses the current schedule and an affirmative does not create an order', () => {
  const delivery = { schedule: 'lunes a viernes', cutoffTime: '16:00', zone: 'La Serena y Coquimbo' };
  const open = buildMessage(delivery, {}, ['Soy de Coquimbo'], new Date('2026-12-08T11:00:00Z'));
  assert.match(open, /si queda cupo para despacho hoy en Coquimbo/);
  assert.match(buildMessage(delivery, {}, [], new Date('2026-12-08T20:00:00Z')), /próximo reparto/);
  assert.match(buildMessage(delivery, {}, [], new Date('2026-12-12T11:00:00Z')), /próximo reparto/);
  assert.match(buildMessage({}, {}, [], new Date('2026-12-08T11:00:00Z')), /próximo reparto/);
  const context = replyContext([{ direction: 'outbound', sent_by: 'ai', agent_type: AGENT_TYPE,
    prompt_version: PREFIX + 'promo_quantity', content: open }]);
  assert.equal(context.expected, 'promo_quantity');
  assert.match(respond(context, 'Sí').response, /dos bandejas.*una sola/);
  assert.equal(respond(context, 'Una sola por favor'), null);
});
