const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

async function database() {
  const engine = new PGlite();
  const query = async (sql, params) => {
    const result = params?.length ? await engine.query(sql, params) : (await engine.exec(sql)).at(-1);
    return { ...result, rowCount: result.affectedRows ?? result.rows?.length ?? 0 };
  };
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  const setup = load('src/db/setup.js', { pg: { Pool } });
  await setup.setupDatabase();
  const db = load('src/db/database.js', { pg: { Pool } });
  return { engine, query, db };
}

test('voucher dismissal applies to one order and keeps the proof under review', async t => {
  const { engine, query, db } = await database();
  t.after(() => engine.close());
  await engine.exec(`
    INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'), (2,'B','b');
    INSERT INTO conversations(id,organization_id,phone_number) VALUES
      (21,1,'56911111111'), (22,2,'56911111111');
    INSERT INTO orders(id,organization_id,items,customer_phone,total_price,status,payment_method,created_at,delivered_at)
      VALUES (30,1,'[]','911111111',40000,'entregado','transferencia','2026-12-07','2026-12-07'),
             (31,1,'[]','56911111111',40000,'entregado','transferencia','2026-12-01','2026-12-01'),
             (32,2,'[]','56911111111',40000,'entregado','transferencia','2026-12-07','2026-12-07');
    INSERT INTO shopify_orders(organization_id,shopify_order_id,customer_phone,total_price,crm_status,financial_status,
                               payment_method,shopify_created_at,delivered_at)
      VALUES (1,'30','56911111111',40000,'entregado','pending','transferencia','2026-12-07','2026-12-07');
    INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id,status,created_at)
      VALUES (90,1,21,NULL,'older','pending','2026-12-01'),
             (91,1,21,31,'latest','pre_verified','2026-12-02');
  `);
  const collection = load('src/services/payment-collection.js', { '../db/database': db });
  const { getAccounts, dismissProof } = load('src/services/payment-accounts.js', {
    '../db/database': db,
    './payment-collection': collection,
  });
  const readOrders = async () => {
    const data = await getAccounts(1, '2026-12');
    return Object.fromEntries(data.accounts.flatMap(account => account.orders.map(order => [`${order.source}:${order.id}`, order])));
  };
  const wrongProof = { source: 'bot', orderId: '30', proofId: 91 };
  assert.equal((await readOrders())['bot:30'].customer_reviewable_proof_id, 91);
  await assert.rejects(dismissProof({ query }, 2, 9, { ...wrongProof, orderId: '32' }), { status: 404 });
  await assert.rejects(dismissProof({ query }, 1, 9, { ...wrongProof, orderId: '31' }), { status: 409 });
  await dismissProof({ query }, 1, 9, wrongProof);
  await dismissProof({ query }, 1, 10, wrongProof);
  const orders = await readOrders();
  assert.equal(orders['bot:30'].customer_reviewable_proof_id, 90);
  assert.equal(orders['bot:30'].customer_proof_dismissed, true);
  assert.equal(orders['bot:30'].balance, 40000);
  assert.equal(orders['bot:30'].customer_has_reviewable_proof, true);
  assert.equal(orders['bot:31'].evidence.voucher_id, 91);
  assert.equal(orders['shopify:30'].customer_reviewable_proof_id, 91);
  assert.equal((await collection.getCustomerReviewableProofs(1)).get('56911111111'), 91);
  assert.deepEqual((await query('SELECT proof_id, created_by FROM account_proof_dismissals')).rows, [{ proof_id: 91, created_by: 9 }]);
});

test('account orders carry the latest confirmed delivery from their own store and source', async t => {
  const { engine, db } = await database();
  t.after(() => engine.close());
  await engine.exec(`
    INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'), (2,'B','b');
    INSERT INTO orders(id,organization_id,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES(21,1,'[]',10000,'entregado','transferencia','2026-11-01','2026-11-22'),
            (22,1,'[]',15000,'entregado','transferencia','2026-11-01','2026-11-22');
    INSERT INTO shopify_orders(organization_id,shopify_order_id,total_price,crm_status,financial_status,
                               payment_method,shopify_created_at,delivered_at)
      VALUES(1,'21',8000,'entregado','pending','transferencia','2026-11-01','2026-11-22');
    INSERT INTO delivery_routes(id,organization_id,name,status,completed_at,stop_statuses,stop_times)
      VALUES
        (75,1,'Norte','completed','2026-11-22T22:00:00Z','{"bot_21":"entregado"}','{"bot_21":"2026-11-22T02:00:00Z"}'),
        (76,1,'Sur','completed','2026-11-22T22:00:00Z','{"bot_21":"partial"}','{"bot_21":"2026-11-20T15:00:00Z"}'),
        (77,1,'Centro','completed','2026-11-22T22:00:00Z','{"shopify_21":"entregado","bot_22":"not_delivered"}','{}'),
        (78,2,'Otra empresa','completed','2026-11-24T10:00:00Z','{"bot_21":"entregado","bot_22":"entregado"}','{}'),
        (79,1,'Intento posterior','completed','2026-11-25T10:00:00Z','{"bot_21":"postponed"}','{}');
  `);
  const { getAccounts } = load('src/services/payment-accounts.js', { '../db/database': db });
  const normal = await getAccounts(1, '2026-11');
  assert.equal(normal.delivery_routes_available, false);
  assert.ok(normal.accounts.every(account => account.orders.every(order => !Object.hasOwn(order, 'delivery_route'))));
  const routed = await getAccounts(1, '2026-11', { includeDeliveryRoutes: true });
  assert.equal(routed.delivery_routes_available, true);
  assert.deepEqual(routed.summary, normal.summary);
  const orders = Object.fromEntries(routed.accounts.flatMap(account =>
    account.orders.map(order => [`${order.source}:${order.id}`, order.delivery_route])
  ));
  assert.deepEqual(JSON.parse(JSON.stringify(orders)), {
    'bot:21': { id: 75, name: 'Norte', day: '2026-11-21' },
    'bot:22': null,
    'shopify:21': { id: 77, name: 'Centro', day: '2026-11-22' },
  });
});

test('account conversations prefer the linked chat and only fall back to a populated chat in the same store', async t => {
  const { engine, db } = await database();
  t.after(() => engine.close());
  await engine.exec(`
    INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'), (2,'B','b');
    INSERT INTO whatsapp_channels(id,organization_id,name,evolution_api_url,evolution_instance,webhook_token)
      VALUES (1,1,'Canal A','https://example.test','a','test-a'), (2,1,'Canal B','https://example.test','b','test-b');
    INSERT INTO conversations(id,organization_id,phone_number,updated_at,whatsapp_channel_id)
      VALUES (11,1,'56912345678','2026-11-01',NULL), (12,1,'56912345678','2026-11-03',1),
             (13,1,'56912345678','2026-11-04',2), (14,2,'56912345678','2026-11-05',NULL);
    INSERT INTO messages(conversation_id,direction,content) VALUES (11,'inbound','Pago'), (12,'inbound','Hola'), (14,'inbound','Otra tienda');
    INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES (21,1,11,'+56 9 1234 5678','[]',10000,'entregado','transferencia','2026-11-01','2026-11-22'),
             (22,1,14,'56912345677','[]',15000,'entregado','transferencia','2026-11-01','2026-11-22');
    INSERT INTO shopify_orders(organization_id,shopify_order_id,customer_phone,total_price,crm_status,financial_status,
                               payment_method,shopify_created_at,delivered_at)
      VALUES (1,'21','9 1234 5678',8000,'entregado','pending','transferencia','2026-11-01','2026-11-22');
  `);
  const { getAccounts } = load('src/services/payment-accounts.js', { '../db/database': db });
  const { accounts } = await getAccounts(1, '2026-11');
  const conversations = Object.fromEntries(accounts.flatMap(account =>
    account.orders.map(order => [`${order.source}:${order.id}`, order.conversation_id])
  ));
  assert.deepEqual(conversations, { 'bot:21': 11, 'bot:22': null, 'shopify:21': 12 });
});

test('conversation preview uses the store scope and leaves unread state unchanged', async () => {
  const messages = [{ id: 1, content: 'Hola' }];
  const router = load('src/routes/conversations.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': {
      getConversationById: async (id, org) => id === 11 && org === 1 ? { id } : null,
      getMessagesByConversation: async id => { assert.equal(id, 11); return messages; },
      markConversationAsRead: async () => { assert.fail('Preview must leave conversation unread state unchanged'); },
    },
  });
  const preview = handler(router, 'get', '/:id/messages');
  const own = response();
  await preview({ orgId: 1, params: { id: '11' }, query: { preview: '1' } }, own);
  assert.equal(own.body.success, true);
  assert.equal(own.body.data.messages, messages);
  const foreign = response();
  await preview({ orgId: 2, params: { id: '11' }, query: { preview: '1' } }, foreign);
  assert.equal(foreign.code, 404);
});

test('collection blocks purchase at each entry point until all notified debts are verified', async t => {
  const { engine, db, query } = await database();
  t.after(() => engine.close());
  await engine.exec(`
    INSERT INTO organizations(id,name,slug) VALUES(1,'A','diez-rios'), (2,'B','other');
    INSERT INTO conversations(id,organization_id,phone_number) VALUES(1,1,'56912345678'), (2,2,'56912345678');
    INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES(21,1,1,'912345678','[]',10000,'entregado','transferencia','2026-11-20','2026-11-20'),
            (22,1,1,'56912345678','[]',15000,'entregado','transferencia','2026-11-21','2026-11-21');
    INSERT INTO shopify_orders(organization_id,shopify_order_id,customer_phone,total_price,crm_status,financial_status,
                               payment_method,shopify_created_at,delivered_at)
      VALUES(1,'90','56912345678',8000,'entregado','pending','transferencia','2026-11-22','2026-11-22');
  `);
  const collection = load('src/services/payment-collection.js', { '../db/database': db });
  const { getAccounts } = load('src/services/payment-accounts.js', { '../db/database': db });
  await collection.registerChargeSent('bot', 22, 1, 'old-reminder');
  assert.equal(await db.getCollectionState(1, '912345678'), null);
  await collection.registerChargeSent('bot', 21, 1, 'new-reminder', db.getPool(), '56912345678');
  await collection.registerChargeSent('shopify', '90', 1, 'new-reminder', db.getPool(), '56912345678');
  assert.equal((await db.getCollectionState(1, '+56 9 1234 5678')).status, 'in_collection');
  assert.equal(await db.getCollectionState(2, '912345678'), null);
  await query("UPDATE orders SET payment_promised_for = '2099-12-01' WHERE id = 21");
  assert.equal((await db.getCollectionState(1, '912345678')).orders.length, 2);

  const reject = { code: 'CUSTOMER_COLLECTION_HOLD', status: 409 };
  const order = { organizationId: 1, conversationId: 1, customerPhone: '912345678', customerName: 'Test',
    shippingAddress: {}, items: [{ title: 'Test', quantity: 1, price: 5000 }], totalPrice: 5000 };
  await assert.rejects(db.createOrder({ ...order, creationGuard: {} }), reject);
  await assert.rejects(db.createOrder(order), reject);
  await assert.rejects(db.createStoreOrder({ ...order, items: [{ productId: 1, quantity: 1 }] }), reject);
  const result = response();
  const router = load('src/routes/orders.js', {
    '../db/database': db,
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
  });
  await handler(router, 'post', '/')({
    orgId: 1, body: { customerName: 'Test', phone: '912345678', items: [{ name: 'Test', price: 5000 }] },
  }, result);
  assert.equal(result.code, 409);
  assert.equal(result.body.code, 'CUSTOMER_COLLECTION_HOLD');

  await query("INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id,status) VALUES(41,1,1,21,'receipt-41','pending')");
  assert.equal((await db.getCollectionState(1, '912345678')).status, 'proof_under_review');
  await assert.rejects(db.createOrder(order), /comprobante está en revisión/);
  assert.equal((await getAccounts(1, '2026-11')).accounts[0].orders.find(o => o.id === '21').collection_status, 'proof_under_review');

  await query("UPDATE payment_proofs SET status = 'verified' WHERE id = 41");
  assert.equal((await db.getCollectionState(1, '912345678')).status, 'in_collection');
  await assert.rejects(db.createOrder(order), reject);
  await query("UPDATE shopify_orders SET financial_status = 'paid' WHERE shopify_order_id = '90' AND organization_id = 1");
  assert.equal(await db.getCollectionState(1, '912345678'), null);
  assert.equal((await db.createOrder({ ...order, conversationId: null })).status, 'draft');
});

test('collection skips reconciled transfers and keeps only the transfer portion of mixed payments', async t => {
  const { engine, db } = await database();
  t.after(() => engine.close());
  await engine.exec(`
    INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'), (2,'B','b');
    INSERT INTO orders(id,organization_id,customer_phone,items,total_price,status,payment_method,payment_transfer_amount)
      VALUES(1,1,'56911112222','[]',10000,'entregado','transferencia',NULL),
            (2,1,'56911112222','[]',15000,'entregado','mixto',5000),
            (3,1,'56911112222','[]',15000,'entregado','mixto',0),
            (4,2,'56911112222','[]',10000,'entregado','transferencia',NULL);
    INSERT INTO shopify_orders(organization_id,shopify_order_id,total_price,crm_status,financial_status,payment_method)
      VALUES(1,'101',10000,'entregado','pending','transferencia'),
            (1,'102',10000,'entregado','PAID','transferencia');
    INSERT INTO bank_movements(organization_id,movement_key,date,kind,amount,status,matched_orders)
      VALUES(1,'m1','2026-11-20','abono',20000,'matched',
          '[{"source":"bot","id":1},{"source":"shopify","id":"101"},{"source":"bot","id":"4"}]');
  `);
  const collection = load('src/services/payment-collection.js', { '../db/database': db });
  const pending = await collection.getPendingCharges(1);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, '2');
  assert.equal(pending[0].total_price, 5000);
  assert.equal((await collection.getPendingCharges(2))[0].id, '4');
});

test('voucher and bank movement verify one order together and the operation is reversible', async () => {
  const { engine, query, db } = await database();
  try {
    await engine.exec(`
      INSERT INTO organizations(id,name,slug) VALUES(1,'A','a');
      INSERT INTO conversations(id,organization_id,phone_number,contact_name) VALUES(1,1,'+56911112222','Cliente Uno');
      INSERT INTO contacts(id,organization_id,phone,name,client_type) VALUES(1,1,'+56911112222','Cliente Uno','personal');
      INSERT INTO orders(id,organization_id,conversation_id,customer_phone,customer_name,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES(1,1,1,'+56911112222','Cliente Uno','[]',40000,'entregado','transferencia','2026-09-20','2026-09-20');
      INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id,customer_phone,customer_name,status,
                                 extracted_amount,extracted_date,extracted_reference,ai_confidence,amount_matches,created_at)
      VALUES(1,1,1,1,'media-1','+56911112222','Cliente Uno','pre_verified',40000,'2026-09-21','REF-777','high',TRUE,'2026-09-21');
      INSERT INTO bank_movements(id,organization_id,movement_key,date,kind,amount,description,payer,doc_number,status)
      VALUES(1,1,'m1','2026-09-21','abono',40000,'Transferencia Cliente Uno','Cliente Uno','REF-777','pending');
    `);
    const recon = load('src/services/reconciliation.js', { '../db/database': db });
    const result = await recon.confirm(1, 1, [{ source:'bot', id:'1' }], 9);
    assert.equal(result.proofVerification.verified.id, 1);
    assert.ok(result.proofVerification.evidence.score >= 60);

    const proof = (await query(`SELECT status,bank_movement_id,reconciliation_score,reconciliation_confidence,verification_method
                                  FROM payment_proofs WHERE id=1`)).rows[0];
    assert.equal(proof.status, 'verified');
    assert.equal(proof.bank_movement_id, 1);
    assert.equal(proof.verification_method, 'bank_reconciliation_manual');
    assert.equal((await query('SELECT status FROM orders WHERE id=1')).rows[0].status, 'paid');

    await recon.unmatch(1, 1);
    const reverted = (await query('SELECT status,bank_movement_id,reconciliation_score FROM payment_proofs WHERE id=1')).rows[0];
    assert.equal(reverted.status, 'pre_verified');
    assert.equal(reverted.bank_movement_id, null);
    assert.equal(reverted.reconciliation_score, null);
    assert.equal((await query('SELECT status FROM orders WHERE id=1')).rows[0].status, 'entregado');
  } finally {
    await engine.close();
  }
});

test('two compatible vouchers remain for human review instead of being auto-verified', async () => {
  const { engine, query, db } = await database();
  try {
    await engine.exec(`
      INSERT INTO organizations(id,name,slug) VALUES(1,'A','a');
      INSERT INTO conversations(id,organization_id,phone_number,contact_name) VALUES(1,1,'+56922223333','Cliente Dos');
      INSERT INTO orders(id,organization_id,conversation_id,customer_phone,customer_name,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES(1,1,1,'+56922223333','Cliente Dos','[]',12000,'entregado','transferencia','2026-09-20','2026-09-20');
      INSERT INTO payment_proofs(organization_id,conversation_id,order_id,media_id,status,extracted_amount,amount_matches,created_at)
      VALUES(1,1,1,'media-a','pre_verified',12000,TRUE,'2026-09-21'),
            (1,1,1,'media-b','pre_verified',12000,TRUE,'2026-09-21');
      INSERT INTO bank_movements(id,organization_id,movement_key,date,kind,amount,payer,status)
      VALUES(1,1,'m1','2026-09-21','abono',12000,'Cliente Dos','pending');
    `);
    const recon = load('src/services/reconciliation.js', { '../db/database': db });
    const result = await recon.confirm(1, 1, [{ source:'bot', id:'1' }], 9);
    assert.equal(result.proofVerification.verified, null);
    assert.equal(result.proofVerification.candidates, 2);
    assert.deepEqual((await query('SELECT DISTINCT status FROM payment_proofs')).rows.map(r => r.status), ['pre_verified']);
  } finally {
    await engine.close();
  }
});

test('monthly account starts at zero in September and carries debt into October', async () => {
  const { engine, db } = await database();
  try {
    await engine.exec(`
      INSERT INTO organizations(id,name,slug) VALUES(1,'A','a');
      INSERT INTO conversations(id,organization_id,phone_number,contact_name) VALUES(1,1,'+56933334444','Empresa Cliente');
      INSERT INTO contacts(id,organization_id,phone,name,client_type) VALUES(1,1,'+56933334444','Empresa Cliente','empresa');
      INSERT INTO orders(id,organization_id,conversation_id,customer_phone,customer_name,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES(1,1,1,'+56933334444','Empresa Cliente','[]',90000,'entregado','transferencia','2026-08-20','2026-08-20'),
            (2,1,1,'+56933334444','Empresa Cliente','[]',40000,'entregado','transferencia','2026-09-20','2026-09-20'),
            (3,1,1,'+56933334444','Empresa Cliente','[]',12000,'entregado','efectivo','2026-09-21','2026-09-21');
      INSERT INTO orders(id,organization_id,conversation_id,customer_phone,customer_name,items,total_price,status,payment_method,
                         payment_cash_amount,payment_transfer_amount,created_at,delivered_at)
      VALUES(4,1,1,'+56933334444','Empresa Cliente','[]',20000,'entregado','mixto',8000,12000,'2026-09-22','2026-09-22');
    `);
    const accounts = load('src/services/payment-accounts.js', { '../db/database': db });
    const september = await accounts.getAccounts(1, '2026-09');
    assert.equal(september.accounts.length, 1);
    assert.equal(september.accounts[0].client_type, 'empresa');
    assert.equal(september.accounts[0].opening_balance, 0, 'August is outside the declared baseline');
    assert.equal(september.accounts[0].charges, 72000, 'the account charges the complete delivered orders');
    assert.equal(september.accounts[0].cash_payments, 20000, 'cash and the cash portion of mixed payments are recorded');
    assert.equal(september.accounts[0].transfer_payments, 0);
    assert.equal(september.accounts[0].closing_balance, 52000);
    assert.equal(september.summary.orders, 3);
    assert.equal(september.summary.order_total, 72000, 'monthly order total includes full cash and mixed orders');
    assert.equal(september.summary.charged_orders, 3);
    assert.equal(september.summary.cash_payments, 20000);
    assert.equal(september.summary.transfer_payments, 0);

    const october = await accounts.getAccounts(1, '2026-10');
    assert.equal(october.accounts[0].opening_balance, 52000);
    assert.equal(october.accounts[0].charges, 0);
    assert.equal(october.accounts[0].closing_balance, 52000);
  } finally {
    await engine.close();
  }
});

test('the account returns the count for each order and a grouped message is counted only once per order', async t => {
  const { engine, db } = await database();
  t.after(() => engine.close());
  await engine.exec(`
    INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'),(2,'B','b');
    INSERT INTO conversations(id,organization_id,phone_number) VALUES(1,1,'911112222'),(2,2,'56911112222');
    INSERT INTO orders(id,organization_id,customer_phone,items,total_price,status,payment_method,created_at,delivered_at)
      VALUES(1,1,'56911112222','[]',10000,'entregado','transferencia','2026-11-10','2026-11-10');
    INSERT INTO shopify_orders(organization_id,shopify_order_id,customer_phone,total_price,crm_status,financial_status,
                               payment_method,shopify_created_at,delivered_at,charge_request_count)
      VALUES(1,'102','56911112222',10000,'entregado','pending','transferencia','2026-11-11','2026-11-11',1);
  `);
  const { registerChargeSent } = load('src/services/payment-collection.js', { '../db/database': db });
  const { getAccounts } = load('src/services/payment-accounts.js', { '../db/database': db });
  const counter = async () => {
    const report = await getAccounts(1, '2026-11');
    return Object.fromEntries(report.accounts.flatMap(account =>
      account.orders.map(order => [order.source, order.charge_request_count])));
  };
  assert.deepEqual(await counter(), { bot: 0, shopify: 1 });
  const proofIds = async () => {
    const report = await getAccounts(1, '2026-11');
    return Array.from(report.accounts).flatMap(account => Array.from(account.orders, order => order.customer_reviewable_proof_id));
  };
  await engine.exec(`
    INSERT INTO payment_proofs(id,organization_id,conversation_id,media_id,status)
      VALUES(20,2,2,'other-tenant','pending');
  `);
  assert.deepEqual(await proofIds(), [null, null]);
  await engine.exec(`
    INSERT INTO payment_proofs(id,organization_id,conversation_id,media_id,status)
      VALUES(21,1,1,'unlinked-voucher','pre_verified');
  `);
  assert.deepEqual(await proofIds(), [21, 21]);
  await engine.exec("UPDATE payment_proofs SET status = 'rejected' WHERE id = 21");
  assert.deepEqual(await proofIds(), [null, null]);
  for (const attempt of ['same-receipt', 'same-receipt']) {
    await registerChargeSent('bot', 1, 1, attempt);
    await registerChargeSent('shopify', '102', 1, attempt);
  }
  assert.deepEqual(await counter(), { bot: 1, shopify: 2 });
});

test('manual installments reduce the monthly balance and collection, and the last one settles the order', async t => {
  const { engine, db } = await database();
  t.after(() => engine.close());
  await engine.exec(
    "INSERT INTO organizations(id,name,slug) VALUES (1,'A','a'),(2,'B','b');" +
    "INSERT INTO orders(id,organization_id,customer_phone,items,total_price,status,payment_method,created_at,delivered_at,collection_phone) " +
    "VALUES (942,1,'56911223344','[]',90000,'entregado','transferencia','2026-11-22','2026-11-22','56911223344');" +
    "INSERT INTO shopify_orders(organization_id,shopify_order_id,total_price,crm_status,financial_status,payment_method,shopify_created_at,delivered_at) " +
    "VALUES (1,'942',15000,'entregado','pending','mixto','2026-12-02','2026-12-02');" +
    "UPDATE shopify_orders SET payment_cash_amount=5000,payment_transfer_amount=10000 WHERE organization_id=1;"
  );
  const { recordInstallment } = require('../src/services/order-installments');
  const { getAccounts } = load('src/services/payment-accounts.js', { '../db/database': db });
  const collection = load('src/services/payment-collection.js', { '../db/database': db });
  const pool = db.getPool();
  const first = { source: 'bot', id: '942', amount: 30000, method: 'transferencia', requestId: 'a72193d4-4206-4d02-a0d0-cea000000001' };
  await assert.rejects(recordInstallment(pool, 2, null, first), { status: 404 });
  await assert.rejects(recordInstallment(pool, 1, null, { ...first, amount: 5.5 }), { status: 400 });
  assert.deepEqual(await recordInstallment(pool, 1, null, first), { balance: 60000, paid: false });
  assert.deepEqual(await recordInstallment(pool, 1, null, first), { alreadyRecorded: true });
  await assert.rejects(recordInstallment(pool, 1, null, { ...first, amount: 2 }), { status: 409 });
  const second = { ...first, requestId: 'a72193d4-4206-4d02-a0d0-cea000000002', method: 'efectivo' };
  await assert.rejects(recordInstallment(pool, 1, null, { ...second, amount: 60001 }), { status: 409 });
  await engine.exec("UPDATE order_installments SET created_at='2026-11-25T12:00:00Z'");
  assert.equal((await db.getCollectionState(1, '56911223344')).orders[0].total_price, 60000);
  const november = await getAccounts(1, '2026-11');
  assert.equal(november.summary.payments, 30000);
  assert.equal(november.summary.receivable, 60000);

  assert.deepEqual(await recordInstallment(pool, 1, null, { ...second, amount: 60000 }), { balance: 0, paid: true });
  await engine.exec("UPDATE order_installments SET created_at='2026-12-07T12:00:00Z' WHERE method='efectivo'");
  assert.equal(await db.getCollectionState(1, '56911223344'), null);
  const december = await getAccounts(1, '2026-12');
  const order = december.accounts.flatMap(account => account.orders).find(order => order.source === 'bot');
  assert.equal(order.status, 'paid');
  assert.equal(order.balance, 0);
  assert.equal(order.paid_amount, 90000);
  assert.equal(order.payment_parts.length, 2);
  assert.equal(december.summary.cash_payments, 65000);
  assert.equal(december.summary.transfer_payments, 0);
  assert.equal(december.summary.receivable, 10000);
  assert.equal((await collection.getPendingCharges(1)).find(order => order.source === 'shopify').total_price, 10000);
  await assert.rejects(recordInstallment(pool, 1, null, { ...first, source: 'shopify', amount: 15000 }), { status: 409 });
  assert.equal((await recordInstallment(pool, 1, null, { ...first, source: 'shopify', amount: 4000 })).balance, 6000);
  assert.equal((await collection.getPendingCharges(1)).find(order => order.source === 'shopify').total_price, 6000);
  assert.equal((await getAccounts(1, '2026-11')).summary.receivable, 60000);

  const reconciliation = load('src/services/reconciliation.js', { '../db/database': db });
  await engine.exec(
    "INSERT INTO bank_statements(id,organization_id,filename,account) VALUES (32,1,'test.pdf','123');" +
    "INSERT INTO bank_movements(id,organization_id,statement_id,movement_key,date,kind,amount,payer,status) " +
    "VALUES (32,1,32,'wrong','2026-12-07','abono',10000,'Test','pending'),(33,1,32,'remaining','2026-12-07','abono',6000,'Test','pending');"
  );
  const selected = [{ source: 'shopify', id: '942' }];
  await assert.rejects(reconciliation.confirm(1, 32, selected, null), { status: 409 });
  await assert.rejects(reconciliation.confirm(1, 33, selected, null, null, { automatic: true }), { status: 409 });
  assert.equal((await collection.getPendingCharges(1))[0].total_price, 6000);
  assert.equal((await reconciliation.confirm(1, 33, selected, null)).ok, true);
  assert.equal((await collection.getPendingCharges(1)).length, 0);
});
