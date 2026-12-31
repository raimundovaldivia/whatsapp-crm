const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load, handler, response, noop } = require('./helpers.cjs');

test('el aviso de entrega distingue prepago, comprobantes y saldos de los pedidos de la parada', async t => {
  const engine = new PGlite();
  t.after(() => engine.close());
  const query = async (sql, params) => {
    const result = params?.length ? await engine.query(sql, params) : (await engine.exec(sql)).at(-1);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  class Pool {
    query(...args) { return query(...args); }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
  const phone = '56911112222';
  await engine.exec(`
    INSERT INTO organizations(id,name,slug) VALUES (1,'Diez Ríos','diez-rios'),(2,'Otra','otra');
    INSERT INTO conversations(id,organization_id,phone_number) VALUES (1,1,'${phone}'),(2,2,'${phone}');
    INSERT INTO orders(id,organization_id,conversation_id,items,total_price,status,customer_phone,created_at)
      VALUES (900,1,1,'[]','9000','paid','${phone}',NOW()-INTERVAL '14 days');
  `);

  const notices = [];
  let failQueue = false;
  const router = load('src/routes/delivery.js', {
    '../db/database': { getPool: () => new Pool(), normalizePhone: value => String(value || '').replace(/\D/g, '') },
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../services/order-notices': {
      enabled: async () => true,
      send: async (_org, stop, notice) => {
        if (failQueue) throw Object.assign(new Error('Falla simulada'), { code: 'QUEUE_FAILURE' });
        notices.push({ ...notice, label: stop.orderName });
        return { queued: true };
      },
    },
  });
  let nextId = 1000;
  for (const scenario of [
    { name: 'prepago confirmado', paid: true, prepaid: true, balance: 0 },
    { name: 'transferencia pendiente sin respaldo', balance: 9000 },
    { name: 'comprobante vinculado pendiente', proof: 'linked', review: true, balance: 0 },
    { name: 'comprobante prevalidado', proof: 'pre-verified', review: true, balance: 0 },
    { name: 'comprobante de varios pedidos que cubre el actual', proof: 'multi', review: true, balance: 0 },
    { name: 'comprobante de varios pedidos que no cubre el actual', proof: 'multi-other', balance: 9000 },
    { name: 'comprobante reciente del cliente sin vincular', proof: 'unlinked', review: true, balance: 0 },
    { name: 'comprobante pendiente de un pedido anterior', proof: 'other-order', balance: 9000 },
    { name: 'comprobante antiguo sin vincular', proof: 'old', balance: 9000 },
    { name: 'comprobante rechazado', proof: 'rejected', balance: 9000 },
    { name: 'comprobante de otra organización con el mismo número', proof: 'other-org', balance: 9000 },
    { name: 'efectivo', method: 'efectivo', balance: 0 },
    { name: 'entrega prepagada sin teléfono', paid: true, missingPhone: true },
    { name: 'fallo antes de encolar el aviso', paid: true, queueFailure: true },
    { name: 'dos pedidos prepagados en la misma parada', paid: true, group: true, groupPaid: true, prepaid: true, balance: 0 },
    { name: 'un prepago y un saldo en la misma parada', paid: true, group: true, balance: 9000 },
    { name: 'pago prepagado que cambió antes de la entrega', expectPrepaid: true, rejection: 409 },
  ]) {
    await t.test(scenario.name, async () => {
      await query('DELETE FROM payment_proofs');
      const id = nextId++;
      const stopPhone = scenario.missingPhone ? null : phone;
      failQueue = Boolean(scenario.queueFailure);
      const insertOrder = (id, paid) => query(
        `INSERT INTO orders(id,organization_id,conversation_id,items,total_price,status,customer_name,customer_phone,payment_method,created_at)
         VALUES ($1,1,1,'[]','9000',$2,'Maca',$3,'transferencia',NOW()-INTERVAL '1 day')`,
        [id, paid ? 'paid' : 'en_camino', stopPhone],
      );
      await insertOrder(id, scenario.paid);
      if (scenario.group) await insertOrder(id + 100, scenario.groupPaid);
      if (scenario.proof) {
        const org = scenario.proof === 'other-org' ? 2 : 1;
        const orderId = ['linked', 'pre-verified'].includes(scenario.proof) ? id : scenario.proof === 'other-order' ? 900 : null;
        const linked = scenario.proof === 'multi' ? [900, id] : scenario.proof === 'multi-other' ? [900] : null;
        const proofStatus = { rejected: 'rejected', 'pre-verified': 'pre_verified' }[scenario.proof] || 'pending';
        await query(
          `INSERT INTO payment_proofs(organization_id,conversation_id,order_id,media_id,customer_phone,status,created_at,order_ids)
           VALUES ($1,$1,$2,'fixture',$3,$4,NOW()-$5::interval,$6::int[])`,
          [org, orderId, phone, proofStatus,
            scenario.proof === 'old' ? '14 days' : '1 hour', linked],
        );
      }
      const members = (scenario.group ? [id, id + 100] : [id])
        .map(id => ({ source: 'bot', id, phone: stopPhone, address: 'Dirección de prueba', city: 'La Serena' }));
      await query(
        `INSERT INTO delivery_routes(id,organization_id,name,status,orders)
         VALUES ($1,1,'Ruta de prueba','in_progress',$2)`,
        [id, JSON.stringify(members)],
      );
      const deliver = async () => {
        const res = response();
        await handler(router, 'patch', '/routes/1/stops')({
          orgId: 1, userId: 1, role: 'owner', params: { id: String(id) },
          body: {
            stopKey: `bot_${id}`, status: 'entregado', paymentMethod: scenario.method || 'transferencia',
            expectPrepaid: scenario.expectPrepaid,
            ...(scenario.group && { visitOrderKeys: [`bot_${id}`, `bot_${id + 100}`], expectedDue: scenario.groupPaid ? 0 : 9000 }),
          },
        }, res);
        return res;
      };
      const before = notices.length;
      const res = await deliver();
      assert.equal(res.code, scenario.rejection || 200, JSON.stringify(res.body));
      if (scenario.rejection) {
        assert.equal(notices.length, before);
        return;
      }
      const { rows: [order] } = await query('SELECT status,delivered_at FROM orders WHERE id=$1', [id]);
      assert.ok(order.delivered_at);
      assert.equal(order.status, scenario.paid || scenario.method === 'efectivo' ? 'paid' : 'entregado');
      if (scenario.missingPhone || scenario.queueFailure) {
        assert.equal(res.body.customerFollowup?.status, scenario.missingPhone ? 'skipped' : 'failed');
        assert.equal(res.body.customerFollowup?.reason, scenario.missingPhone ? 'NO_PHONE' : 'QUEUE_FAILURE');
        assert.equal(notices.length, before);
        assert.equal((await deliver()).code, 409);
        return;
      }
      assert.equal(res.body.customerFollowup?.status, 'queued', JSON.stringify(res.body));
      assert.equal(notices.length, before + 1);
      const notice = notices.at(-1);
      assert.equal(notice.label, scenario.group ? `#DR-${id} · #DR-${id + 100}` : `#DR-${id}`);
      assert.equal(notice.prepaid, Boolean(scenario.prepaid));
      assert.equal(notice.orderCount, scenario.group ? 2 : 1);
      assert.equal(notice.transferBalance, scenario.balance);
      assert.equal(notice.receiptUnderReview, Boolean(scenario.review));
      assert.equal((await deliver()).code, 409);
      assert.equal(notices.length, before + 1, 'el reintento no duplica el aviso');
    });
  }
});
