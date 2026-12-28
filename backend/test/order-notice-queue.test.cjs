const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');
const policy = require('../src/services/outbound-policy');

async function fixture(t, collection) {
  const engine = new PGlite();
  t.after(() => engine.close());
  await engine.exec(`CREATE TABLE organizations(id INT PRIMARY KEY);
    INSERT INTO organizations VALUES(1);
    CREATE TABLE conversations(id INT PRIMARY KEY, organization_id INT, phone_number TEXT, whatsapp_channel_id INT, pipeline_state TEXT);
    INSERT INTO conversations VALUES(11,1,'56911111111',5,'exploring'),(12,1,'56922222222',5,'exploring');
    ALTER TABLE conversations ADD COLUMN agent_mode TEXT NOT NULL DEFAULT 'ai';
    ALTER TABLE conversations ADD COLUMN campaign_manual_hold BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE scheduled_orders(id INT PRIMARY KEY, organization_id INT, conversation_id INT, status TEXT, sent_at TIMESTAMP);
    CREATE TABLE messages(id SERIAL PRIMARY KEY, conversation_id INT, direction TEXT, content TEXT, type TEXT, status TEXT,
      sent_by TEXT, agent_type TEXT, outbound_queue JSONB, whatsapp_message_id TEXT UNIQUE, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE contacts(organization_id INT, phone TEXT, opt_out BOOLEAN);
    CREATE TABLE delivery_routes(id INT PRIMARY KEY, organization_id INT, status TEXT, stop_statuses JSONB, orders JSONB, started_at TIMESTAMPTZ);
    CREATE TABLE delivery_customer_events(id INT PRIMARY KEY,organization_id INT,status TEXT,sent_at TIMESTAMPTZ,last_error TEXT,updated_at TIMESTAMPTZ);
    INSERT INTO delivery_routes VALUES(7,1,'in_progress','{}','[{"source":"bot","id":836}]','2099-02-04T14:30:00Z');
    INSERT INTO delivery_customer_events VALUES(18,1,'pending',NULL,NULL,NOW());`);
  let available = Promise.resolve();
  const pool = { connect: async () => {
    const previous = available;
    let release;
    available = new Promise(resolve => { release = resolve; });
    await previous;
    return { query: (sql,args) => engine.query(sql,args), release };
  }, query: async (sql,args) => {
    const client = await pool.connect();
    try { return await client.query(sql,args); } finally { client.release(); }
  } };
  await load('src/db/setup.js', { pg: {} }).ensureOrderNoticeLanes(pool);
  const config = { id: 5, provider: 'evolution', status: 'connected', phone_number: '56942876413' };
  const db = { getPool: () => pool, normalizePhone: value => value, getWhatsappChannel: async () => config, updateConversationLastMessage: async () => {}, updatePipelineState: async () => {} };
  db.lockCollectionCustomer = (client, orgId, phone) =>
    client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`collection:${orgId}:${phone}`]);
  const createService = () => load('src/services/order-notice-queue.js', {
    '../db/database': db, './outbound-policy': policy, './payment-collection': collection,
  });
  const service = createService();
  const phones = ['56911111111','56922222222'];
  const enqueue = (i, kind, ref = {}) => service.enqueue({ orgId: 1, conversationId: 11 + i, phone: phones[i], channelId: 5,
    kind, text: 'Texto transaccional ' + kind, agentType: kind, ref });
  const sent = [];
  let ms = new Date('2099-02-04T15:00:00Z').getTime();
  const options = { pool, clock: () => new Date(ms), refreshChannel: async () => ({ channel: config }),
    send: async (...args) => { sent.push(args); return { messageId: 'evo-' + sent.length }; } };
  const advance = n => { ms += n * 1000; };
  return { pool, enqueue, service, createService, options, advance, sent, config };
}

test('si cambia el historial de cobro en espera, cancela el recordatorio de la etapa anterior', async t => {
  const order = { source: 'bot', id: 321, customer_phone: '56911111111', total_price: 10000, charge_request_count: 0 };
  const f = await fixture(t, {
    getCustomerReviewableProofs: async () => new Map(),
    getPendingCharges: async () => [order],
    registerChargeSent: () => assert.fail('No debe contarse un aviso que no se envió'),
  });
  await f.enqueue(0, 'charge_reminder', { charges: [{ source: 'bot', id: '321', total: 10000, count: 0 }] });
  order.charge_request_count = 1;
  const result = await f.service.tick(1, f.options);
  assert.equal(result.outbound_queue.state, 'cancelled');
  assert.match(result.outbound_queue.reason, /otro recordatorio/);
  assert.equal(f.sent.length, 0);
});

test('una orden en modo manual puede enviar su resumen programado y una fecha cambiada lo invalida', async t => {
  const f = await fixture(t);
  await f.pool.query("UPDATE conversations SET agent_mode='human'");
  await f.pool.query('CREATE TABLE orders(id INT, organization_id INT, status TEXT, delivery_date DATE, created_at TIMESTAMP, updated_at TIMESTAMP)');
  await f.pool.query(`INSERT INTO orders VALUES (41,1,'draft','2099-02-05',NOW()::timestamp - interval '1 minute',NULL),
      (42,1,'draft','2099-02-07',NOW()::timestamp - interval '1 minute',NULL)`);
  await f.enqueue(0, 'order_summary', { summaryOrderId: 41, manualOrder: true, deliveryDate: '2099-02-05' });
  await f.enqueue(1, 'order_summary', { summaryOrderId: 42, manualOrder: true, deliveryDate: '2099-02-06' });
  assert.equal((await f.service.tick(1, f.options)).outbound_queue.state, 'sent');
  f.advance(121);
  const result = await f.service.tick(1, f.options);
  assert.equal(result.outbound_queue.state, 'cancelled');
  assert.match(result.outbound_queue.reason, /Cambió la fecha programada/);
  assert.equal(f.sent.length, 1);
});

test('un comprobante del cliente recibido después de encolar bloquea el WhatsApp del lote', async t => {
  const proofs = new Map();
  const f = await fixture(t, {
    getCustomerReviewableProofs: async () => proofs,
    getPendingCharges: async () => [{ source: 'bot', id: 321, customer_phone: '56911111111',
      total_price: 10000, charge_request_count: 0 }],
  });
  await f.enqueue(0, 'charge_reminder', { charges: [{ source: 'bot', id: '321', total: 10000, count: 0 }] });
  proofs.set('56911111111', 23);
  const result = await f.service.tick(1, f.options);
  assert.equal(result.outbound_queue.state, 'cancelled');
  assert.match(result.outbound_queue.reason, /comprobante pendiente de revisión/);
  assert.equal(f.sent.length, 0);
});

test('la cobranza automática detiene un adjunto del otro canal sin voucher registrado', async t => {
  const order = { source: 'bot', id: 321, customer_phone: '56911111111', total_price: 10000,
    created_at: new Date('2099-02-04T13:00:00Z') };
  const collection = {
    getCustomerReviewableProofs: async () => new Map(),
    getPendingCharges: async () => [order],
    registerChargeSent: () => assert.fail('No debe enviarse ni contar el aviso'),
  };
  const f = await fixture(t, collection);
  const { hasUnreviewedReceiptAttachment } = load('src/services/payment-collection.js', {
    '../db/database': { getPool: () => f.pool },
  });
  collection.hasUnreviewedReceiptAttachment = hasUnreviewedReceiptAttachment;
  await f.pool.query(`ALTER TABLE messages ADD COLUMN media_id TEXT`);
  await f.pool.query(`CREATE TABLE payment_proofs(organization_id INT, conversation_id INT, media_id TEXT)`);
  await f.pool.query(`INSERT INTO conversations(id,organization_id,phone_number,whatsapp_channel_id,pipeline_state) VALUES(13,1,'911111111',6,'exploring'),(14,2,'56911111111',6,'exploring')`);
  const insert = (conversation, content, media, created) => f.pool.query(
    `INSERT INTO messages(conversation_id,direction,type,content,media_id,created_at)
     VALUES($1,'inbound','image',$2,$3,$4)`, [conversation, content, media, new Date(created.replace(' ', 'T') + ':00Z')]
  );
  await insert(14, '[Comprobante de pago]', 'otra-organizacion', '2099-02-04 14:00');
  await insert(13, '[Imagen]', 'foto-anterior', '2099-02-04 12:00');
  await insert(13, '[Comprobante de pago]', 'ya-revisado', '2099-02-04 14:00');
  await f.pool.query(`INSERT INTO payment_proofs VALUES(1,13,'ya-revisado')`);
  assert.equal(await hasUnreviewedReceiptAttachment(1, '56911111111', [order], f.pool), false);
  await f.enqueue(0, 'charge', { automatic: true, charges: [{ source: 'bot', id: '321', total: 10000 }] });
  await insert(13, '📷 [Imagen]', 'foto-sin-revisar', '2099-02-04 14:30');
  const result = await f.service.tick(1, f.options);
  assert.equal(result.outbound_queue.state, 'cancelled');
  assert.match(result.outbound_queue.reason, /adjunto que requiere revisión/);
  assert.deepEqual(f.sent, []);
});

test('la cobranza queda activa solo al registrar el aviso aceptado por Evolution', async t => {
  const accepted = [];
  const f = await fixture(t, {
    getCustomerReviewableProofs: async () => new Map(),
    getPendingCharges: async () => [{ source: 'bot', id: '321', customer_phone: '56911111111', total_price: 10000 }],
    registerChargeSent: async (source, id, orgId, receipt, _client, collectionPhone) => {
      accepted.push({ source, id, orgId, receipt, collectionPhone });
    },
  });
  await f.enqueue(0, 'charge_reminder', { charges: [{ source: 'bot', id: '321', total: 10000, count: 0 }] });
  assert.equal(accepted.length, 0);
  const result = await f.service.tick(1, f.options);
  assert.equal(result.outbound_queue.state, 'sent');
  assert.deepEqual(accepted, [{ source: 'bot', id: '321', orgId: 1, receipt: 'evo-1', collectionPhone: '56911111111' }]);
});

test('una sola cola para tipos y destinatarios distintos, con 120 segundos entre aceptaciones incluso tras reiniciar', async t => {
  const f = await fixture(t);
  const ref = { key: 'event:18', deliveryEventId: 18, routeId: 7, stopKey: 'bot_836' };
  const one = await f.enqueue(0, 'delivery_consolidated', ref);
  const duplicate = await f.enqueue(0, 'delivery_consolidated', ref);
  const two = await f.enqueue(1, 'entregado');
  assert.equal(one.message.id, duplicate.message.id);
  assert.ok(one.queued && two.queued && !one.sent);
  assert.equal(f.sent.length, 0);
  const workers = [f.service, f.createService()];
  await Promise.all(workers.map(worker => worker.tick(1, f.options)));
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0][0], '56911111111');
  assert.equal((await f.pool.query('SELECT status FROM delivery_customer_events')).rows[0].status, 'sent');
  f.advance(119);
  await f.createService().tick(1, f.options);
  assert.equal(f.sent.length, 1);
  f.advance(1);
  await f.createService().tick(1, f.options);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1][0], '56922222222');
  assert.ok((await f.pool.query('SELECT * FROM messages')).rows.every(m => m.whatsapp_message_id && m.outbound_queue.state === 'sent'));
});

test('una parada entregada sale de la cola sin enviar el aviso de reparto; un envío incierto no se repite', async t => {
  const f = await fixture(t);
  await f.enqueue(0, 'delivery_consolidated', { routeId: 7, stopKey: 'bot_836', key: 'route-7' });
  await f.pool.query(`UPDATE delivery_routes SET stop_statuses='{"bot_836":"entregado"}'`);
  assert.equal((await f.service.tick(1, f.options)).outbound_queue.state, 'cancelled');
  await f.enqueue(1, 'web_order', { key: 'web-2' });
  f.config.status = 'disconnected';
  assert.equal((await f.service.tick(1, f.options)).outbound_queue.state, 'queued');
  f.config.status = 'connected'; f.advance(30);
  const uncertain = await f.service.tick(1, { ...f.options, send: async () => { throw new Error('timeout'); } });
  assert.equal(uncertain.outbound_queue.state, 'uncertain');
  f.advance(180);
  assert.equal(await f.createService().tick(1, f.options), undefined);
  await assert.rejects(f.enqueue(1, 'web_order', { key: 'web-2' }), { code: 'NOTICE_REQUIRES_REVIEW' });
  assert.equal(f.sent.length, 0);
});


test('recupera el estado incorrecto del 6413 sin enviar un aviso de reparto del día anterior ni duplicar la confirmación', async t => {
  const f = await fixture(t);
  await f.enqueue(0, 'delivery_consolidated', { routeId: 7, stopKey: 'bot_836', key: 'route-7' });
  const confirmation = await f.enqueue(0, 'entregado', { key: 'delivered-7' });
  f.advance(86400);
  f.config.status = 'ventas-principal';
  const options = { ...f.options, refreshChannel: async () => ({ channel: { ...f.config, status: 'connected' } }) };
  const obsolete = await f.service.tick(1, options);
  assert.equal(obsolete.outbound_queue.state, 'cancelled');
  assert.equal(obsolete.outbound_queue.reason, 'El aviso de reparto corresponde a otro día');
  const sent = await f.service.tick(1, options);
  assert.equal(sent.id, confirmation.message.id);
  assert.equal(sent.outbound_queue.state, 'sent');
  assert.equal(f.sent[0][2].phone_number, '56942876413');
  assert.equal((await f.enqueue(0, 'entregado', { key: 'delivered-7' })).sent, true);
  f.advance(120);
  await f.createService().tick(1, options);
  assert.equal(f.sent.length, 1);
});

test('un aviso vinculado al 2949 queda para revisión sin llamar a Evolution', async t => {
  const f = await fixture(t);
  f.config.phone_number = '56955552949';
  await f.enqueue(0, 'entregado', { key: 'channel-review' });
  assert.equal((await f.service.tick(1, f.options)).outbound_queue.state, 'review');
  assert.equal(f.sent.length, 0);
});

test('la cola 6413 respeta el modo humano del chat original y del chat de salida', async t => {
  const f = await fixture(t);
  await f.pool.query("INSERT INTO scheduled_orders VALUES(95,1,12,'pending',NULL)");
  await f.enqueue(0, 'scheduled_order', { scheduledId: 95, confirmationDraft: {} });
  await f.pool.query("UPDATE conversations SET agent_mode='human' WHERE id=12");
  assert.equal(await f.service.tick(1, f.options), undefined);
  await f.pool.query("UPDATE conversations SET agent_mode=CASE WHEN id=11 THEN 'human' ELSE 'ai' END");
  assert.equal(await f.service.tick(1, f.options), undefined);
  assert.equal(f.sent.length, 0);
  await f.pool.query("UPDATE conversations SET agent_mode='ai'");
  assert.equal((await f.service.tick(1, f.options)).outbound_queue.state, 'sent');
  assert.equal(f.sent.length, 1);
  f.advance(121);
  assert.equal(await f.service.tick(1, f.options), undefined);
});

test('una pausa durante la reconexión de Evolution bloquea el recordatorio ya reclamado', async t => {
  const f = await fixture(t);
  await f.pool.query("INSERT INTO scheduled_orders VALUES(96,1,11,'pending',NULL)");
  await f.enqueue(0, 'scheduled_order', { scheduledId: 96, confirmationDraft: {} });
  f.config.status = 'disconnected';
  f.options.refreshChannel = async () => {
    await f.pool.query("UPDATE conversations SET agent_mode='human' WHERE id=11");
    return { channel: { ...f.config, status: 'connected' } };
  };
  assert.equal((await f.service.tick(1, f.options)).outbound_queue.state, 'queued');
  assert.equal(f.sent.length, 0);
  assert.equal((await f.pool.query('SELECT status FROM scheduled_orders WHERE id=96')).rows[0].status, 'pending');
});
