const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('closed routes release unpaid cash collections and keep each attempt in its own route', async () => {
  const engine = new PGlite();
  const query = (sql, parameters) => parameters?.length
    ? engine.query(sql, parameters) : engine.exec(sql).then(results => results.at(-1));
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  try {
    await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
    await engine.exec(`
      INSERT INTO organizations (id,name,slug) VALUES (1,'Diez Ríos','diez-rios'),(2,'Otra','otra');
      INSERT INTO users (id,organization_id,name,email,role,password_hash) VALUES (1,1,'Repartidor','driver@example.test','repartidor','fixture');
      INSERT INTO delivery_routes (id,organization_id,name,status,driver_user_id,orders,sent_at) VALUES
        (1,1,'Anterior','completed',1,'[]',NOW()),
        (2,1,'En curso','in_progress',1,'[]',NOW()),
        (3,1,'Nueva','sent',1,'[]',NOW());
      INSERT INTO orders (id,organization_id,items,total_price,status,payment_method)
      SELECT id,1,'[]',10000,CASE WHEN id=4 THEN 'paid' ELSE 'entregado' END,'transferencia'
      FROM generate_series(1,4) id;
      INSERT INTO delivery_cash_collections
        (id,organization_id,route_id,source,order_id,order_label,customer_name,destination,scheduled_balance,status,resolved_at)
      SELECT ('00000000-0000-0000-0000-00000000000' || id)::uuid,1,CASE WHEN id=3 THEN 2 ELSE 1 END,
        'bot',id::text,'DR-' || id,'Cliente','-29.9, -71.2',10000,
        CASE WHEN id=2 THEN 'not_collected' ELSE 'pending' END, CASE WHEN id=2 THEN NOW() END
      FROM generate_series(1,4) id;
      INSERT INTO order_installments (organization_id,source,order_id,request_id,amount,method)
      VALUES (1,'bot','2','00000000-0000-0000-0000-000000000099',3000,'transferencia');
    `);
    const pool = new Pool();
    const router = load('src/routes/delivery-cash-collections.js', {
      '../db/database': { getPool: () => pool },
      '../middleware/auth': { requireRole: () => noop },
      '../services/cash-collection-payments': require('../src/services/cash-collection-payments'),
    });
    const list = orgId => router.pendingCashCollections(pool, orgId);
    const pending = await list(1);
    assert.deepEqual(Array.from(pending, row => [row.order_id, row.scheduled_balance]), [['1',10000],['2',7000]]);
    assert.equal((await list(2)).length, 0);

    const client = await pool.connect();
    await client.query('BEGIN');
    await router.assignCashCollections(client, 1, 3, Array.from(pending, row => row.id));
    await client.query('COMMIT');
    assert.equal((await list(1)).length, 0);
    const { rows: attempts } = await query(`
      SELECT id,route_id,status,scheduled_balance FROM delivery_cash_collections
      WHERE order_id IN ('1','2') ORDER BY order_id, route_id
    `);
    assert.deepEqual(attempts.map(row => [row.route_id, row.status, row.scheduled_balance]), [
      [1,'not_collected',10000], [3,'pending',10000], [1,'not_collected',10000], [3,'pending',7000],
    ]);
    assert.notEqual(attempts[0].id, attempts[1].id);
    assert.notEqual(attempts[2].id, attempts[3].id);
    const lateReceipt = response();
    await handler(router, 'patch', '/' + attempts[0].id)({
      orgId: 1, userId: 1, role: 'repartidor', params: { id: attempts[0].id }, body: { amount: 10000 },
    }, lateReceipt);
    assert.equal(lateReceipt.code, 409);
    await assert.rejects(router.assignCashCollections(client, 1, 3, [attempts[2].id]), { status: 409 });
    const { cashCollectionJson, finishTransferCashRoutes } = require('../src/services/cash-collection-payments');
    await query("INSERT INTO conversations (id,organization_id,phone_number) VALUES (1,1,'56900000001')");
    const { rows: [proof] } = await query(`
      INSERT INTO payment_proofs (organization_id, conversation_id, order_id, order_ids, media_id, status)
      VALUES (1,1,3,ARRAY[3,2],'fixture','pending') RETURNING id
    `);
    const order2Visit = attempts[3].id;
    const visit = async id => (await query(
      `SELECT ${cashCollectionJson} AS visit FROM delivery_cash_collections c WHERE c.id=$1`, [id])).rows[0].visit;
    assert.equal((await visit(order2Visit)).status, 'transfer_review');
    assert.equal((await visit(order2Visit)).scheduled_balance, 7000);

    const blocked = response();
    await handler(router, 'patch', '/' + order2Visit)({
      orgId: 1, userId: 1, role: 'repartidor', params: { id: order2Visit }, body: { amount: 7000 },
    }, blocked);
    assert.equal(blocked.code, 409);
    assert.equal((await query("SELECT COUNT(*)::int AS count FROM order_installments WHERE method='efectivo'")).rows[0].count, 0);

    await query("UPDATE payment_proofs SET status='rejected' WHERE id=$1", [proof.id]);
    assert.equal((await visit(order2Visit)).status, 'pending');
    assert.equal((await visit(order2Visit)).scheduled_balance, 7000);

    const order3Visit = '00000000-0000-0000-0000-000000000003';
    await query("UPDATE orders SET status='paid', payment_marked_at=NOW() WHERE organization_id=1 AND id=3");
    assert.equal((await visit(order3Visit)).status, 'paid_by_transfer');
    assert.equal((await visit(order3Visit)).collected_amount, 0);
    await finishTransferCashRoutes(pool, 1);
    assert.equal((await query('SELECT status FROM delivery_routes WHERE id=2')).rows[0].status, 'completed');
    assert.equal((await query('SELECT status FROM delivery_routes WHERE id=3')).rows[0].status, 'sent');

    await query("INSERT INTO order_installments (organization_id,source,order_id,request_id,amount,method) VALUES (1,'bot','2','00000000-0000-0000-0000-000000000098',7000,'efectivo')");
    await query("UPDATE orders SET status='paid', payment_record_source='installments' WHERE organization_id=1 AND id=2");
    assert.equal((await visit(order2Visit)).status, 'pending');

    await query(require('node:fs').readFileSync(require.resolve('../src/db/delivery-cash-transfer-status.sql'), 'utf8'));
    const oldVisit = '00000000-0000-0000-0000-000000000004';
    assert.equal((await visit(oldVisit)).status, 'paid_by_transfer');

  } finally {
    await engine.close();
  }
});
