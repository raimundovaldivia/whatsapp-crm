const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { PAYMENT_HISTORY_SCHEMA, recordPaymentHistory, getPaymentHistory } = require('../src/services/order-payment-history');

test('payment history retains original marks and reversals within the selected store and Chilean month', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE organizations (id integer PRIMARY KEY);
    CREATE TABLE users (id integer, organization_id integer, name text);
    CREATE TABLE conversations (id integer, organization_id integer, contact_name text, phone_number text);
    CREATE TABLE orders (
      id integer, organization_id integer, conversation_id integer, customer_name text, customer_phone text,
      total_price numeric, payment_method text, payment_transfer_amount numeric, payment_record_source text,
      status text, payment_marked_by integer, payment_marked_at timestamp
    );
    CREATE TABLE shopify_orders (
      shopify_order_id text, organization_id integer, shopify_name text, customer_name text, customer_phone text,
      total_price numeric, payment_method text, payment_transfer_amount numeric, payment_record_source text,
      financial_status text, payment_marked_by integer, payment_marked_at timestamp
    );
    CREATE TABLE payment_proofs (id integer, organization_id integer, order_id integer, status text, verification_method text);
    CREATE TABLE order_installments (organization_id integer, source text, order_id text, amount integer);
    INSERT INTO organizations VALUES (1), (2);
    INSERT INTO users VALUES (10, 1, 'Ana'), (20, 2, 'Otra tienda');
    INSERT INTO conversations VALUES (5, 1, 'Cliente de prueba', '56900000000'), (6, 2, 'Otra tienda', '56900000001');
    INSERT INTO orders VALUES
      (1, 1, 5, NULL, '', 16000, 'transferencia', 16000, 'manual_history', 'paid', 10, '2026-12-01 02:59:59'),
      (2, 1, 5, NULL, '', 17000, 'transferencia', 17000, 'manual_history', 'paid', 10, '2026-12-01 03:00:00'),
      (3, 1, 5, NULL, '', 18000, 'mixto', 13000, NULL, 'paid', 10, '2026-12-03'),
      (2, 2, 6, 'Otra tienda', '', 21000, 'efectivo', 0, 'manual_history', 'paid', 20, '2026-12-01 04:00:00');
    INSERT INTO payment_proofs VALUES (9, 1, 3, 'verified', 'chat_payment'), (11, 2, 3, 'verified', 'chat_payment');
    INSERT INTO order_installments VALUES (1, 'bot', '3', 3000), (2, 'bot', '3', 5000);
    INSERT INTO shopify_orders VALUES ('123', 1, '#123', 'Shopify', '', 15000, 'efectivo', 0, 'manual_history', 'paid', 10, '2026-12-02');
  `);
  await db.exec(PAYMENT_HISTORY_SCHEMA);
  await db.exec(PAYMENT_HISTORY_SCHEMA);
  const initial = await getPaymentHistory(db, 1, '2026-12');
  assert.deepEqual(initial.map(row => row.order_label), ['#DR-3', '#123', '#DR-2']);
  assert.equal(initial[0].proof_id, 9);
  assert.equal(Number(initial[0].amount), 10000);
  assert.equal(initial[2].actor_name, 'Ana');
  assert.equal((await getPaymentHistory(db, 2, '2026-12'))[0].actor_name, 'Otra tienda');
  assert.deepEqual((await getPaymentHistory(db, 1, '2026-11')).map(row => row.order_label), ['#DR-1']);

  const order = { id: 2, conversation_id: 5, payment_method: 'transferencia' };
  const mark = { orgId: 1, source: 'bot', order, action: 'marked', actorId: 10, amount: 17000, previousMark: '2026-12-01 03:00:00' };
  await db.exec('BEGIN');
  await recordPaymentHistory(db, mark);
  await recordPaymentHistory(db, mark);
  await db.exec("UPDATE orders SET status='entregado', payment_marked_at=NULL, payment_marked_by=NULL WHERE id=2 AND organization_id=1");
  await recordPaymentHistory(db, { ...mark, action: 'reset', previousMark: null });
  await db.exec("UPDATE order_payment_history SET recorded_at='2026-12-04T12:00:00Z' WHERE action='reset'");
  await db.exec('COMMIT');
  await db.exec("UPDATE orders SET customer_name='Nombre actualizado' WHERE id=2 AND organization_id=1");

  const history = (await getPaymentHistory(db, 1, '2026-12')).filter(row => row.order_id === '2');
  assert.deepEqual(history.map(row => row.action), ['reset', 'marked']);
  assert.deepEqual(history.map(row => row.customer_name), ['Cliente de prueba', 'Cliente de prueba']);
  assert.equal(history[1].legacy, false);
  assert.equal(Number(history[1].amount), 17000);

  await db.exec('BEGIN');
  await recordPaymentHistory(db, { ...mark, action: 'verified', proofId: 99, previousMark: null });
  await db.exec('ROLLBACK');
  assert.equal((await db.query('SELECT 1 FROM order_payment_history WHERE proof_id=99')).rows.length, 0);
});
