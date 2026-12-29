const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const { AUTO_CONFIRM_REVIEW, canOfferAutoConfirmation } = require('../src/services/order-checkout');

test('la ventana requiere una compra expresa y se detiene con una consulta o una negativa', () => {
  const now = new Date('2026-12-29T13:48:00Z');
  const draft = { delivery_date: '2026-12-29' };
  const inbound = content => ({ direction: 'inbound', content, created_at: '2026-12-29T13:46:00Z' });
  const order = inbound('Quiero 2 porfavor más adelante compro más');
  assert.equal(canOfferAutoConfirmation(draft, 'Calle Uno 123', [order], now), true);
  for (const content of [
    '¿Tienen 2 bandejas?', 'Quiero 2, no confirmes el pedido', 'Quiero 2, pero te aviso',
    'Me mandas el enlace de la tienda', 'Por ahora solo quiero cotizar',
    'Quiero 2 días para pensarlo', 'Quiero 2 fotos',
  ]) {
    assert.equal(canOfferAutoConfirmation(draft, 'Calle Uno 123', [inbound(content)], now), false, content);
  }
  assert.equal(canOfferAutoConfirmation(draft, '¿Cuándo llegan?', [order], now), false);
  assert.equal(canOfferAutoConfirmation(draft, 'Calle Uno 123', [order, inbound('No quiero hacer un pedido')], now), false);
  assert.equal(canOfferAutoConfirmation({ ...draft, editing_order_id: 5 }, 'Quiero 2', [], now), false);
});

test('Postgres aplica el plazo desde el envío y comprueba de nuevo el chat y el borrador al tomar el pedido', async () => {
  const engine = new PGlite();
  class Pool {
    async query(sql, params) {
      const result = await engine.query(sql, params);
      return { ...result, rowCount: result.affectedRows ?? result.rows.length };
    }
  }
  try {
    await engine.exec(`
      CREATE TABLE conversations (
        id int PRIMARY KEY, organization_id int, phone_number text, whatsapp_channel_id int,
        order_draft text, pipeline_state text, agent_mode text, campaign_manual_hold bool,
        source_channel text, updated_at timestamp
      );
      CREATE TABLE messages (
        id int PRIMARY KEY, conversation_id int, prompt_version text, direction text, sent_by text,
        whatsapp_message_id text, status text, outbound_queue jsonb, created_at timestamp
      );
      CREATE TABLE orders (
        id int, organization_id int, conversation_id int, status text, created_at timestamp,
        updated_at timestamp, delivery_date date
      );
      INSERT INTO conversations VALUES (1,7,'56911111111',2,'{}','collecting_order','ai',false,'whatsapp',NOW());
    `);
    await engine.query(`INSERT INTO messages VALUES
      (3,1,$1,'outbound','ai','wa-3','sent',
       jsonb_build_object('state','sent','sentAt', NOW()-INTERVAL '4 minutes'),NOW()-INTERVAL '9 minutes')`,
    [AUTO_CONFIRM_REVIEW]);
    const db = load('src/db/database.js', { pg: { Pool } });
    const claim = (orgId = 7, draft = '{}') => db.claimOrderCreation(1, {
      orgId, autoConfirmReview: { messageId: 3, draft, version: AUTO_CONFIRM_REVIEW },
    });
    assert.equal((await db.getDueOrderReviews(AUTO_CONFIRM_REVIEW)).length, 0);
    assert.equal(await claim(), false);
    await engine.exec(`UPDATE messages SET outbound_queue =
      jsonb_build_object('state','sent','sentAt',NOW()-INTERVAL '5 minutes 1 second') WHERE id=3`);
    assert.deepEqual((await db.getDueOrderReviews(AUTO_CONFIRM_REVIEW)).map(m => m.id), [1]);
    assert.equal(await claim(8), false);
    assert.equal(await claim(7, '{"changed":true}'), false);
    await engine.exec(`UPDATE conversations SET agent_mode='human' WHERE id=1`);
    assert.equal(await claim(), false);
    await engine.exec(`
      UPDATE conversations SET agent_mode='ai' WHERE id=1;
      INSERT INTO messages VALUES (4,1,NULL,'inbound','client','wa-4','sent',NULL,NOW());
    `);
    assert.equal((await db.getDueOrderReviews(AUTO_CONFIRM_REVIEW)).length, 0);
    assert.equal(await claim(), false);
    await engine.exec('DELETE FROM messages WHERE id=4');
    assert.equal(await claim(), true);
    assert.equal(await claim(), false);
  } finally {
    await engine.close();
  }
});
