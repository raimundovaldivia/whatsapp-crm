import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderDay, orderPanelTotals } from './order-panel-totals.js';

const now = new Date('2026-12-12T17:00:00Z');
const date = new Date('2026-12-05T15:00:00Z');
const crm = (id, botStatus, total, raw = {}) => ({
  _key: `bot-${id}`, rawId: id, source: 'bot', botStatus, total, date, raw,
});
const shopify = (id, total, fields = {}) => ({
  _key: `shopify-${id}`, rawId: id, source: 'shopify', crmStatus: 'nuevo', total, date, raw: {}, ...fields,
});

test('includes confirmed CRM orders and warehouse sales while counting linked Shopify orders once', () => {
  const local = crm(1, 'draft', 14500);
  const warehouse = crm(2, 'paid', 11500, { warehouse_sale: true });
  const mirror = crm(3, 'por_despachar', 30000, { shopify_order_id: 'gid://shopify/Order/4' });
  const web = shopify('4', 32000, { fulfillmentStatus: 'FULFILLED' });
  const cancelled = shopify('5', 5000, { raw: { raw_json: { cancelledAt: '2026-12-06' } } });
  const staleMirror = crm(6, 'por_despachar', 5000, { shopify_order_id: '5' });
  const refunded = shopify('7', 12000, { financialStatus: 'REFUNDED' });
  const orders = [local, warehouse, mirror, web, cancelled, staleMirror, refunded];

  assert.deepEqual(orderPanelTotals(orders, orders, now), { pending: 1, salesYear: 58000, salesMonth: 58000 });
  assert.deepEqual(orderPanelTotals(orders, [warehouse], now), { pending: 0, salesYear: 58000, salesMonth: 58000 });
});

test('dispatch count uses active work and collapses mirrored orders', () => {
  const orders = [
    shopify('1', 1000),
    shopify('2', 2000, { raw: { delivery_date: '2026-12-12' } }),
    shopify('3', 3000, { crmStatus: 'por_despachar', raw: { delivery_date: '2026-12-13' } }),
    shopify('4', 4000, { crmStatus: 'por_despachar', fulfillmentStatus: 'FULFILLED' }),
    crm(5, 'payment_received', 3000, { shopify_order_id: '2' }),
    crm(6, 'nuevo', 6000, { delivered_at: '2026-12-10' }),
    crm(7, 'no_entregado', 7000),
    crm(8, 'asignado_ruta', 8000),
  ];
  assert.equal(orderPanelTotals(orders, orders, now).pending, 2);
});

test('calendar month follows Chile at midnight in summer and winter', () => {
  const orders = [
    { ...crm(1, 'paid', 10000), date: new Date('2026-12-01T02:59:59Z') },
    { ...crm(2, 'paid', 19000), date: new Date('2026-12-01T03:00:00Z') },
  ];
  assert.equal(orderDay(new Date('2026-07-01T03:59:59Z')), '2026-06-30');
  assert.equal(orderDay(new Date('2026-07-01T04:00:00Z')), '2026-07-01');
  assert.deepEqual(orderPanelTotals(orders, orders, now), { pending: 0, salesYear: 29000, salesMonth: 19000 });
});

test('calendar year starts at midnight in Chile and ignores list filters', () => {
  const orders = [
    { ...crm(1, 'paid', 10000), date: new Date('2026-01-01T02:59:59Z') },
    { ...crm(2, 'paid', 19000), date: new Date('2026-01-01T03:00:00Z') },
    crm(3, 'paid', 21000),
  ];
  assert.deepEqual(orderPanelTotals(orders, [], now), { pending: 0, salesYear: 40000, salesMonth: 21000 });
});
