const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');
const { groupEligibleCollections } = require('../src/services/daily-collection-policy');

const now = new Date('2026-12-01T15:00:00Z');
const order = (id, phone, extra = {}) => ({
  id, source: 'bot', customer_phone: phone, delivered_at: '2026-11-30T15:00:00Z', ...extra,
});
const normalize = value => String(value || '').replace(/\D/g, '');

test('agrupa desde el lunes en hora de Chile y excluye pagos en revisión, promesas y avisos recientes', () => {
  const orders = [
    order(1, '56911111111'), order(2, '+56 9 1111 1111'),
    order(3, '56922222222', { delivered_at: '2026-11-30T02:59:59Z' }),
    order(4, '56933333333'),
    order(5, '56944444444'),
    order(6, '56944444444', { delivered_at: '2026-11-27T15:00:00Z', payment_promised_for: new Date('2026-12-03T00:00:00Z') }),
    order(7, '56955555555', { charge_request_count: 3 }),
    order(8, '56966666666', { charge_status: 'delivered', charge_requested_at: '2026-11-30T15:00:00Z' }),
    order(9, '56977777777', { charge_status: 'read', charge_requested_at: '2026-11-29T15:00:00Z', charge_request_count: 2 }),
    order(10, '56988888888', { charge_status: 'sent', charge_requested_at: '2026-11-29T15:00:00Z' }),
    order(11, '56999999999', { delivered_at: '2026-12-02T13:00:00Z' }),
  ];
  const { groups, excluded } = groupEligibleCollections(orders, new Map([['56933333333', 100]]), normalize, now);
  assert.deepEqual(groups.map(group => group.map(entry => entry.id)), [[1, 2], [9]]);
  assert.deepEqual(excluded, {
    voucher_por_revisar: 1, compromiso_futuro: 1, revision_tras_tercer_aviso: 1, aviso_reciente_o_pendiente: 2,
  });
});

test('el simulador nunca encola y el envío diario solo corre una vez y fuerza redacción con IA', async () => {
  const settings = new Map();
  const sends = [];
  const pool = {
    query: async () => ({ rows: [{ id: 7 }] }),
    connect: async () => ({ query: async () => ({ rows: [{ locked: true }] }), release() {} }),
  };
  const job = load('src/services/daily-collection.js', {
    '../db/database': {
      getPool: () => pool, normalizePhone: normalize,
      getSetting: async (_org, key) => settings.get(key),
      setSetting: async (_org, key, value) => settings.set(key, value),
    },
    './payment-collection': {
      getPendingCharges: async () => [order(1, '56911111111')],
      getCustomerReviewableProofs: async () => new Map(),
      sendChargeGroupRequest: async (...args) => { sends.push(args); return { ok: true }; },
    },
    './commercial': { permitted: async () => true },
    './daily-collection-policy': { groupEligibleCollections },
  }, { console: { info() {}, warn() {}, error() {} } });
  assert.equal((await job.run({ mode: 'preview', now })).customers, 1);
  assert.equal(sends.length, 0);
  assert.equal(await job.run({ mode: 'send', now: new Date('2026-12-01T13:59:00Z') }), null);
  assert.equal((await job.run({ mode: 'send', now })).queued, 1);
  assert.equal(await job.run({ mode: 'send', now }), null);
  assert.equal(sends.length, 1);
  assert.equal(sends[0][0], 7);
  assert.equal(sends[0][2].aiOnly, true);
  assert.equal(sends[0][2].dailyDay, '2026-12-01');

  settings.set('daily_collection_latest_report', JSON.stringify({
    day: '2026-12-01', mode: 'send', queued: 0, failed: 1,
  }));
  assert.equal((await job.run({ mode: 'send', now })).queued, 1);
  assert.equal(await job.run({ mode: 'send', now }), null);
  assert.equal(sends.length, 2);
});
