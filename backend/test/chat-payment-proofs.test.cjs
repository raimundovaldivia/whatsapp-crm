const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { ensureOrderInstallments, ensureOrderPaymentHistory, ensurePaymentProofOrderLinks } = require('../src/db/setup');
const { getContext, updateFromChat, getAccountProofDetails, verifyFromAccounts,
  findTransferProof, recordPdfProof } = require('../src/services/chat-payment-proofs');

test('chat vouchers apply once, support installments and keep existing paid orders intact', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = {
    query: db.query.bind(db),
    connect: async () => ({ query: db.query.bind(db), release() {} }),
  };
  await db.exec(
    "CREATE TABLE conversations (id int PRIMARY KEY, organization_id int, phone_number text, contact_name text);" +
    "CREATE TABLE messages (id int PRIMARY KEY, conversation_id int, direction text, type text, media_id text);" +
    "CREATE TABLE orders (id int PRIMARY KEY, organization_id int, conversation_id int, status text, " +
    "customer_phone text, customer_name text, total_price numeric, payment_method text, payment_cash_amount numeric, " +
    "payment_transfer_amount numeric, payment_marked_at timestamptz, payment_marked_by int, " +
    "payment_record_source text, delivered_at timestamptz, delivery_date date, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);" +
    "CREATE TABLE payment_proofs (id serial PRIMARY KEY, organization_id int, conversation_id int, order_id int, " +
    "media_id text, customer_phone text, customer_name text, status text DEFAULT 'pending', created_at timestamptz DEFAULT NOW(), " +
    "extracted_amount numeric, extracted_reference text, verification_method text, amount_matches bool, bank_movement_id int);" +
    "CREATE TABLE organizations (id int PRIMARY KEY); INSERT INTO organizations VALUES (1), (2);" +
    "CREATE TABLE payment_account_credits (proof_id int PRIMARY KEY, organization_id int, order_id int," +
    "customer_phone text, customer_name text, amount int, created_at timestamptz DEFAULT NOW());" +
    "CREATE TABLE bank_movements (organization_id int, status text, matched_orders jsonb, doc_number text, amount numeric);" +
    "INSERT INTO conversations VALUES (1,1,'56911111111','Prueba'),(2,1,'56922222222','Otro'),(3,2,'56911111111','Otra tienda');" +
    "INSERT INTO messages VALUES (1,1,'inbound','image','one'),(2,1,'inbound','image','two')," +
    "(3,1,'inbound','image','three'),(4,1,'inbound','image','four'),(5,1,'outbound','image','five');" +
    "INSERT INTO orders (id,organization_id,conversation_id,status,total_price,payment_method,delivered_at,payment_marked_at,payment_marked_by) VALUES " +
    "(1,1,1,'entregado',27500,'transferencia',NOW(),NULL,NULL)," +
    "(2,1,1,'paid',27500,'efectivo',NOW(),'2026-11-28 16:00+00',8)," +
    "(3,1,2,'entregado',27500,'transferencia',NOW(),NULL,NULL)," +
    "(4,2,3,'paid',27500,'transferencia',NOW(),NULL,NULL);"
  );
  await ensurePaymentProofOrderLinks(pool);
  await ensureOrderInstallments({ query: db.exec.bind(db) });
  await ensureOrderPaymentHistory({ query: db.exec.bind(db) });
  const apply = (id, orderId, action, amount, reference) =>
    updateFromChat(pool, 1, 7, id, { action, orderId, amount, reference });
  assert.deepEqual((await getContext(pool, 1, 1)).orders.map(row => row.id).sort(), [1,2]);
  await assert.rejects(getContext(pool, 2, 1), { status: 404 });
  await assert.rejects(getContext(pool, 1, 5), { status: 404 });
  await assert.rejects(apply(1, 3, 'link'), { status: 404 });
  await assert.rejects(apply(1, 4, 'link'), { status: 404 });
  const linked = await apply(1, 1, 'link');
  assert.equal((await apply(1, 1, 'link')).id, linked.id);
  const readVoucher = async mediaId => {
    assert.equal(mediaId, 'one');
    return { is_payment_proof: true, amount: 16000, currency: 'CLP', reference: '00123456' };
  };
  const suggested = await getContext(pool, 1, 1, readVoucher);
  assert.deepEqual(suggested.suggestedFields, { amount: 16000, reference: '00123456' });
  assert.equal(suggested.proof.extracted_amount, null);
  await db.query('UPDATE payment_proofs SET extracted_amount=10000 WHERE id=$1', [linked.id]);
  assert.deepEqual((await getContext(pool, 1, 1, readVoucher)).suggestedFields,
    { amount: '10000', reference: '00123456' });
  assert.deepEqual((await getContext(pool, 1, 1, async () => null)).suggestedFields,
    { amount: '10000', reference: null });
  assert.deepEqual((await getContext(pool, 1, 2, async () => ({
    is_payment_proof: false, amount: 16000, reference: '00123456',
  }))).suggestedFields, { amount: null, reference: null });
  await assert.rejects(getContext(pool, 2, 1, readVoucher), { status: 404 });
  assert.equal((await getContext(pool, 1, 1)).orders.find(row => row.id === 1).balance, 27500);
  const partial = await apply(1, 1, 'verify', 10000, 'OP-1234');
  assert.equal(partial.verification_method, 'chat_installment');
  assert.deepEqual((await getContext(pool, 1, 1, () => assert.fail('Verified proof reread'))).suggestedFields,
    { amount: '10000', reference: 'OP-1234' });
  await apply(1, 1, 'verify', 10000, 'OP-1234');
  assert.equal((await getContext(pool, 1, 1)).orders.find(row => row.id === 1).balance, 17500);
  await rejectDuplicate();
  await apply(3, 1, 'link');
  const full = await apply(3, 1, 'verify', 18000, 'OP-5678');
  assert.equal(full.verification_method, 'chat_payment');
  assert.equal(full.credit_amount, 500);
  assert.equal((await apply(3, 1, 'verify', 18000, 'OP-5678')).credit_amount, 500);
  const audit = await db.query('SELECT action, amount::int, actor_id, proof_id FROM order_payment_history WHERE order_id=$1', ['1']);
  assert.deepEqual(audit.rows, [{ action: 'verified', amount: 17500, actor_id: 7, proof_id: full.id }]);
  assert.equal((await getContext(pool, 1, 3)).orders.find(row => row.id === 1).paid, true);
  await assert.rejects(apply(3, 2, 'link'), { status: 409 });
  const orderBefore = (await db.query('SELECT * FROM orders WHERE id=2')).rows[0];
  await apply(4, 2, 'link');
  const evidence = await apply(4, 2, 'verify', 27500, 'OP-9012');
  assert.equal(evidence.verification_method, 'chat_evidence');
  assert.equal(evidence.credit_amount, 0);
  assert.deepEqual((await db.query('SELECT * FROM orders WHERE id=2')).rows[0], orderBefore);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM order_installments')).rows[0].count, 1);

  await db.exec(
    "INSERT INTO orders (id,organization_id,conversation_id,status,total_price,payment_method,customer_phone) VALUES " +
    "(5,1,1,'entregado',14900,'transferencia','911111111'),(6,1,1,'entregado',14900,'transferencia','56911111111');" +
    "INSERT INTO payment_proofs (id,organization_id,conversation_id,order_id,customer_phone,status) VALUES " +
    "(101,1,1,NULL,'+56 9 1111 1111','pre_verified'),(102,1,1,6,'56911111111','pending')," +
    "(103,2,3,NULL,'56911111111','pending'),(104,1,1,NULL,'56911111111','pending');"
  );
  const verifyAccount = (proofId, orderId, amount, reference) =>
    verifyFromAccounts(pool, 1, 7, proofId, { orderId, amount, reference });
  await assert.rejects(verifyAccount(101, 3, 14900, 'OP-1122'), { status: 404 });
  await assert.rejects(verifyAccount(101, 5, 0, 'OP-1122'), { status: 400 });
  await assert.rejects(verifyAccount(102, 5, 14900, 'OP-1122'), { status: 409 });
  await assert.rejects(verifyAccount(103, 5, 14900, 'OP-1122'), { status: 404 });
  assert.equal((await db.query('SELECT order_id FROM payment_proofs WHERE id=101')).rows[0].order_id, null);
  await db.query("UPDATE payment_proofs SET extracted_amount=5000, extracted_reference='OP-1122' WHERE id=101");
  const accountProof = await getAccountProofDetails(pool, 1, 101);
  assert.equal(accountProof.extracted_amount, '5000');
  assert.equal(accountProof.extracted_reference, 'OP-1122');
  assert.equal(accountProof.order_id, null);
  assert.equal(accountProof.can_link, true);
  assert.deepEqual(accountProof.orders.map(order => order.id).sort(), [1, 5, 6]);
  await assert.rejects(getAccountProofDetails(pool, 2, 101), { status: 404 });
  assert.equal((await verifyAccount(101, 5, 5000, 'OP-1122')).verification_method, 'chat_installment');
  await verifyAccount(101, 5, 5000, 'OP-1122');
  await assert.rejects(verifyAccount(104, 5, 5000, 'op1122'), { status: 409 });
  const overpaid = await verifyAccount(104, 5, 10000, 'OP-3344');
  assert.equal(overpaid.verification_method, 'chat_payment');
  assert.equal(overpaid.credit_amount, 100);
  assert.equal((await verifyAccount(104, 5, 10000, 'OP-3344')).credit_amount, 100);
  const credits = (await db.query('SELECT order_id, amount FROM payment_account_credits ORDER BY order_id')).rows;
  assert.deepEqual(credits, [{ order_id: 1, amount: 500 }, { order_id: 5, amount: 100 }]);
  assert.equal((await db.query('SELECT status FROM orders WHERE id=5')).rows[0].status, 'paid');

  const linkAccount = (proofId, orderId, expectedOrderId) =>
    verifyFromAccounts(pool, 1, 7, proofId, { action: 'link', orderId, expectedOrderId });
  await db.exec(`
    INSERT INTO conversations VALUES (7,1,'911111111','Mismo cliente');
    INSERT INTO orders (id,organization_id,conversation_id,status,total_price,payment_method,customer_phone) VALUES
      (7,1,7,'entregado',14900,'transferencia','+56 9 1111 1111'),
      (8,1,1,'cancelado',14900,'transferencia','911111111');
    INSERT INTO payment_proofs (id,organization_id,conversation_id,order_id,customer_phone,status,bank_movement_id) VALUES
      (105,1,1,NULL,'56911111111','pending',NULL),
      (106,1,1,6,'56911111111','pre_verified',123);
  `);
  const beforeLink = (await db.query('SELECT * FROM orders ORDER BY id')).rows;
  const options = await getAccountProofDetails(pool, 1, 102);
  assert.equal(options.order_id, 6);
  assert.equal(options.history.find(item => item.id === 102).order_id, 6);
  assert.equal(options.history.find(item => item.id === 105).order_id, null);
  assert.ok(options.history.some(item => item.status === 'verified'));
  assert.ok(!options.history.some(item => item.id === 103));
  assert.ok(options.orders.some(order => order.id === 7 && order.label === '#DR-7' && order.balance === 14900));
  assert.ok(!options.orders.some(order => [2, 3, 4, 8].includes(order.id)));
  await assert.rejects(linkAccount(102, 3, 6), { status: 404 });
  await assert.rejects(linkAccount(102, 4, 6), { status: 404 });
  await assert.rejects(linkAccount(102, 8, 6), { status: 404 });
  await assert.rejects(linkAccount(103, 7, null), { status: 404 });
  await assert.rejects(linkAccount(104, 7, 5), { status: 409 });
  await assert.rejects(linkAccount(106, 7, 6), { status: 409 });
  assert.equal((await getAccountProofDetails(pool, 1, 106)).can_link, false);
  await assert.rejects(linkAccount(105, 7, undefined), { status: 400 });
  assert.deepEqual(await linkAccount(105, 7, null), { order_id: 7, status: 'pending' });
  assert.deepEqual(await linkAccount(102, 7, 6), { order_id: 7, status: 'pending' });
  assert.deepEqual(await linkAccount(102, 7, 6), { order_id: 7, status: 'pending' });
  await assert.rejects(linkAccount(102, 5, 6), { status: 409 });
  assert.equal((await getAccountProofDetails(pool, 1, 102)).order_id, 7);
  assert.equal((await getAccountProofDetails(pool, 1, 105)).history.find(item => item.id === 102).order_id, 7);
  assert.deepEqual((await db.query('SELECT * FROM orders ORDER BY id')).rows, beforeLink);
  assert.equal((await verifyAccount(102, 7, 14900, 'OP-8877')).verification_method, 'chat_payment');
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM order_installments WHERE order_id='5'")).rows[0].count, 1);

  await db.exec(`
    INSERT INTO payment_proofs (id,organization_id,conversation_id,order_id,customer_phone,status,bank_movement_id) VALUES
      (107,1,1,NULL,'56911111111','pending',NULL),
      (108,1,NULL,5,NULL,'verified',NULL),
      (109,2,3,5,'56911111111','pending',NULL);
  `);
  const existingVouchers = await getAccountProofDetails(pool, 1, overpaid.id);
  assert.equal(existingVouchers.history.find(item => item.id === 107).can_link, true);
  assert.equal(existingVouchers.history.find(item => item.id === 106).can_link, false);
  assert.equal(existingVouchers.history.find(item => item.id === 108).order_id, 5);
  assert.ok(!existingVouchers.history.some(item => item.id === 109));

  const paidOrderBefore = (await db.query('SELECT * FROM orders WHERE id=5')).rows[0];
  const historyBefore = (await db.query("SELECT * FROM order_payment_history WHERE order_id='5'")).rows;
  assert.deepEqual(await linkAccount(107, 5, null), { order_id: 5, status: 'pending' });
  assert.deepEqual(await linkAccount(107, 5, null), { order_id: 5, status: 'pending' });
  const linkedIds = (await getAccountProofDetails(pool, 1, overpaid.id)).history
    .filter(item => item.order_id === 5).map(item => item.id).sort((a, b) => a - b);
  assert.deepEqual(linkedIds, [101, 104, 107, 108]);
  assert.deepEqual((await db.query('SELECT * FROM orders WHERE id=5')).rows[0], paidOrderBefore);
  assert.deepEqual((await db.query("SELECT * FROM order_payment_history WHERE order_id='5'")).rows, historyBefore);
  assert.deepEqual((await db.query('SELECT order_id, amount FROM payment_account_credits ORDER BY order_id')).rows, credits);

  await db.exec(`
    INSERT INTO orders (id,organization_id,conversation_id,status,total_price,payment_method) VALUES
      (21,1,1,'entregado',12000,'transferencia'),
      (22,1,7,'entregado',9000,'transferencia'),
      (23,1,1,'entregado',7000,'efectivo');
    INSERT INTO payment_proofs (id,organization_id,conversation_id,customer_phone)
      VALUES (110,1,1,'56911111111'), (111,1,1,'56911111111'), (112,1,1,'56911111111');
  `);
  const shared = (action, orderIds, expectedOrderIds, extra = {}) =>
    verifyFromAccounts(pool, 1, 7, 110, { action, orderIds, expectedOrderIds, ...extra });
  await assert.rejects(shared('link', [21, 21], []), { status: 400 });
  await assert.rejects(shared('link', [21, 23], []), { status: 404 });
  await assert.rejects(shared('link', [21, 3], []), { status: 404 });
  await assert.rejects(shared('link', [21, 4], []), { status: 404 });
  assert.deepEqual((await shared('link', [21, 22], [])).order_ids, [21, 22]);
  assert.deepEqual((await shared('link', [22, 21], [])).order_ids, [21, 22]);
  assert.deepEqual((await getAccountProofDetails(pool, 1, 110)).order_ids, [21, 22]);
  assert.deepEqual((await shared('link', [22], [21, 22])).order_ids, [22]);
  await assert.rejects(shared('link', [21, 22], [21]), { status: 409 });
  await shared('link', [21, 22], [22]);
  const verifyShared = (amount, expectedBalance = 21000) =>
    shared('verify', [21, 22], [21, 22], { amount, expectedBalance, reference: 'OP-21000' });
  await assert.rejects(verifyAccount(110, 21, 21000, 'OP-21000'), { status: 409 });
  await assert.rejects(verifyShared(20999), { status: 400 });
  await assert.rejects(verifyShared(21000, 20000), { status: 409 });
  assert.deepEqual((await db.query("SELECT DISTINCT status FROM orders WHERE id IN (21,22)")).rows,
    [{ status: 'entregado' }]);
  assert.equal((await verifyShared(21500)).credit_amount, 500);
  assert.equal(Number((await verifyShared(21500)).credit_amount), 500);
  assert.deepEqual((await db.query("SELECT DISTINCT status FROM orders WHERE id IN (21,22)")).rows,
    [{ status: 'paid' }]);
  const sharedAudit = await db.query("SELECT order_id, amount::int FROM order_payment_history WHERE proof_id=110 ORDER BY order_id");
  assert.deepEqual(sharedAudit.rows, [{ order_id: '21', amount: 12000 }, { order_id: '22', amount: 9000 }]);
  assert.deepEqual((await db.query("SELECT order_id,amount FROM payment_account_credits WHERE proof_id=110")).rows,
    [{ order_id: 21, amount: 500 }]);
  await assert.rejects(verifyAccount(111, 21, 21500, 'op21000'), { status: 409 });

  await db.exec(`
    ALTER TABLE messages ADD COLUMN created_at timestamptz DEFAULT NOW();
    ALTER TABLE payment_proofs ADD COLUMN extracted_date text, ADD COLUMN extracted_bank text, ADD COLUMN ai_confidence text;
    INSERT INTO messages (id,conversation_id,direction,type,media_id) VALUES
      (11,1,'inbound','document','pdf1'), (12,1,'inbound','document','pdf2'),
      (13,1,'inbound','document','pdf3'), (14,1,'inbound','document','pdf4'),
      (15,1,'outbound','document','pdf5'), (16,1,'inbound','document','pdf6');
    INSERT INTO orders (id,organization_id,conversation_id,status,total_price,payment_method) VALUES
      (31,1,1,'entregado',17597,'transferencia'), (32,1,1,'entregado',18000,'transferencia'),
      (33,1,1,'entregado',18000,'transferencia'), (34,2,3,'entregado',17597,'transferencia');
  `);
  const date = new Date().toISOString().slice(0,10);
  const voucher = { date, amount: 17597, reference: '00123456', bank: 'Banco de prueba', confidence: 'high', recipientMatches: true };
  await assert.rejects(recordPdfProof(pool, 2, 11, voucher), { status: 404 });
  await assert.rejects(recordPdfProof(pool, 1, 15, voucher), { status: 404 });
  const pdf = await recordPdfProof(pool, 1, 11, voucher);
  assert.equal(pdf.order_id, 31);
  assert.equal(pdf.status, 'pending');
  assert.deepEqual((await db.query('SELECT status FROM orders WHERE id=31')).rows, [{ status: 'entregado' }]);
  assert.deepEqual(await recordPdfProof(pool, 1, 11, voucher), { ...pdf, duplicate: true });
  assert.deepEqual(await recordPdfProof(pool, 1, 12, voucher), { ...pdf, duplicate: true });
  assert.deepEqual(await findTransferProof(pool, 1, { ...voucher, customerPhone:'911111111' }, true), pdf);
  assert.equal((await recordPdfProof(pool, 1, 13, { ...voucher, amount: 18000, reference: 'OP-18000' })).order_id, null);
  await db.exec('DELETE FROM orders WHERE id=33');
  assert.equal((await recordPdfProof(pool, 1, 14, { ...voucher, amount: 18000, reference:'OP-18001', recipientMatches: false })).order_id, null);
  assert.equal((await recordPdfProof(pool, 1, 16, { ...voucher, amount: 18001, reference:'OP-18002' })).order_id, null);


  async function rejectDuplicate() {
    await apply(2, 1, 'link');
    await assert.rejects(apply(2, 1, 'verify', 10000, 'op1234'), { status: 409 });
    assert.equal((await apply(2, 1, 'reject')).status, 'rejected');
    await assert.rejects(apply(1, 1, 'reject'), { status: 409 });
  }
});
