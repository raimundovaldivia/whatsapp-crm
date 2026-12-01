const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');

test('distingue salidas repetidas, incidencias pendientes y entregas parciales', () => {
  const { deliveryFollowUp, validSelection } = load('src/services/delivery-follow-up.js');
  const classification = order => Object.values(deliveryFollowUp(order));
  assert.deepEqual(classification({ status: 'por_despachar' }), [false, false, false]);
  assert.deepEqual(classification({ status: 'no_entregado', dispatch_count: 1 }), [false, true, true]);
  assert.deepEqual(classification({ status: 'por_despachar', last_attempt_status: 'reprogramado', dispatch_count: 2 }), [true, true, true]);
  assert.deepEqual(classification({ status: 'paid', partial_parent_id: '123' }), [false, true, true]);
  assert.deepEqual(classification({ status: 'paid', delivered_at: '2026-12-01', last_attempt_status: 'sin_resolver', dispatch_count: 2 }), [true, false, true]);
  assert.deepEqual(classification({ crm_status: 'en_camino', last_attempt_status: 'no_entregado', dispatch_count: 2 }), [true, false, false]);
  assert.deepEqual(classification({ crm_status: 'cancelled', last_attempt_status: 'sin_resolver', dispatch_count: 2 }), [true, false, false]);
  assert.equal(validSelection([{ source: 'shopify', id: '9876543210123' }]), true);
  assert.equal(validSelection([{ source: 'bot', id: '1 OR 1=1' }]), false);
});

test('agrupa CRM y Shopify por destinatario, aísla la tienda y vuelve a validar los avisos en cola', async t => {
  const pool = new PGlite();
  t.after(() => pool.close());
  class Pool {
    async connect() { return { query: sql => pool.exec(sql), release() {} }; }
    async end() {}
  }
  await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
  await pool.exec(`
    INSERT INTO organizations (id, name, slug) VALUES (1, 'Diez Ríos', 'diez-rios'), (2, 'Otra', 'otra');
    INSERT INTO orders (id, organization_id, customer_phone, status, dispatch_count, items, total_price) VALUES
      (101, 1, '+56 9 1111 2222', 'no_entregado', 1, '[]', '1000'),
      (102, 2, '56911112222', 'no_entregado', 1, '[]', '1000'),
      (103, 1, 'instagram:1234567890', 'no_entregado', 1, '[]', '1000'),
      (104, 1, '56933334444', 'entregado', 2, '[]', '1000');
    INSERT INTO shopify_orders (organization_id, shopify_order_id, shopify_name, customer_phone, crm_status, dispatch_count)
      VALUES (1, '9876543210123', '#WEB-20', '911112222', 'no_entregado', 2);
  `);
  const notices = [];
  const service = load('src/services/delivery-follow-up.js', {
    '../db/database': {
      getPool: () => pool,
      normalizePhone(value) {
        const digits = String(value || '').replace(/\D/g, '');
        return /^9\d{8}$/.test(digits) ? '56' + digits : digits;
      },
    },
    './order-notices': {
      send: async (orgId, stop, options) => {
        notices.push({ orgId, stop, options });
        return { queued: true };
      },
    },
  });
  const selection = [
    { source: 'bot', id: '101' }, { source: 'shopify', id: '9876543210123' },
    { source: 'bot', id: '102' }, { source: 'bot', id: '103' },
    { source: 'bot', id: '104' }, { source: 'bot', id: '101' },
  ];
  const results = await service.enqueue(1, selection);
  assert.equal(notices.length, 2);
  assert.equal(notices[0].stop.orderName, '#DR-101, #WEB-20');
  assert.equal(notices[0].options.kind, 'delivery_follow_up_pending');
  assert.equal(notices[1].options.kind, 'delivery_follow_up');
  assert.equal(results[0].reason, 'ORDER_UNAVAILABLE');
  assert.equal(results[1].reason, 'NO_PHONE');
  const ref = notices[0].options.queueRef;
  assert.equal(await service.stillCurrent(pool, 1, ref.deliveryFollowUpOrders, '56911112222'), true);
  await service.enqueue(1, selection.slice(0, 2).reverse());
  assert.equal(ref.key, notices[2].options.queueRef.key);
  await pool.exec("UPDATE shopify_orders SET crm_status = 'entregado' WHERE shopify_order_id = '9876543210123'");
  assert.equal(await service.stillCurrent(pool, 1, ref.deliveryFollowUpOrders, '56911112222'), false);
});
