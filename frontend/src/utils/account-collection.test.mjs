import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesCollectionSearch, orderPaymentEditPayload, orderPaymentResetPayload, saveCollectionPayment } from './account-collection.mjs';

const order = {
  id: '1206', source: 'bot', status: 'paid', payment_method: 'efectivo',
  payment_date: '2026-12-21T13:00:00.000Z', payment_mark: '2026-12-21 13:00:00',
  amount: 60000, cash_amount: 60000, transfer_amount: 0, paid_amount: 60000, balance: 0,
  can_reset_payment: true, cash_reset_version: 'old', delivery_route: { id: 12, day: '2026-12-21' },
};
const conflict = () => Object.assign(new Error('El pago cambió'), { response: { status: 409, data: { code: 'PAYMENT_CHANGED' } } });

test('reintenta con la versión actual si el pago autorizado sigue igual', async () => {
  const versions = [];
  const saved = await saveCollectionPayment({
    order,
    save: async current => { versions.push(current.cash_reset_version); if (versions.length === 1) throw conflict(); },
    refresh: async () => ({ ...order, cash_reset_version: 'new' }),
    canSave: current => current.can_reset_payment,
  });
  assert.equal(saved, true);
  assert.deepEqual(versions, ['old', 'new']);
});

test('muestra el estado actualizado sin repetir una corrección sobre un pago distinto', async () => {
  for (const change of [{ cash_amount: 50000 }, { payment_mark: 'replaced' }, { can_reset_payment: false }]) {
    let attempts = 0;
    const saved = await saveCollectionPayment({
      order,
      save: async () => { attempts++; throw conflict(); },
      refresh: async () => ({ ...order, ...change, cash_reset_version: 'new' }),
      canSave: current => current.can_reset_payment,
    });
    assert.equal(saved, false);
    assert.equal(attempts, 1);
  }
});

test('si el pago vuelve a cambiar, actualiza y termina sin otro intento', async () => {
  let attempts = 0;
  let refreshes = 0;
  const saved = await saveCollectionPayment({
    order,
    save: async () => { attempts++; throw conflict(); },
    refresh: async () => ({ ...order, cash_reset_version: String(++refreshes) }),
    canSave: current => current.can_reset_payment,
  });
  assert.equal(saved, false);
  assert.equal(attempts, 2);
  assert.equal(refreshes, 2);
});

test('mantiene los errores de conciliación visibles', async () => {
  const error = Object.assign(new Error('Pago conciliado'), { response: { status: 409 } });
  await assert.rejects(saveCollectionPayment({
    order,
    save: async () => { throw error; },
    refresh: async () => assert.fail('no debe recargar por un pago conciliado'),
    canSave: current => current.can_reset_payment,
  }), error);
});

test('Pedidos envía la versión exacta y la marca del efectivo que se mostró', () => {
  const payment_version = '2026-12-21 13:00:05.123456';
  const payment_mark = '2026-12-21 13:00:00.456789';
  assert.deepEqual(orderPaymentResetPayload({ payment_method: 'efectivo', payment_version, payment_mark }),
    { cashPaymentVersion: payment_version, paymentMark: payment_mark });
  assert.deepEqual(orderPaymentResetPayload({ payment_method: 'transferencia', payment_mark }), { paymentMark: payment_mark });
});

test('Pedidos recarga una edición del total y requiere una nueva confirmación', async () => {
  const original = { ...order, total_price: '90000', payment_cash_amount: '90000', payment_version: 'old' };
  let attempts = 0;
  const saved = await saveCollectionPayment({
    order: original,
    save: async () => { attempts++; throw conflict(); },
    refresh: async () => ({ ...original, total_price: '60000', payment_cash_amount: '60000', payment_version: 'new' }),
    canSave: () => true,
  });
  assert.equal(saved, false);
  assert.equal(attempts, 1);
});

test('Pedidos y Cobranza envían la misma corrección de medio y conservan el saldo pendiente', () => {
  const changes = { method: 'transferencia', paidOn: null, keepPending: true };
  const raw = { source: 'bot', id: '1206', payment_version: '2026-12-21 13:00:00.123456' };
  const account = { source: raw.source, id: raw.id, editable_payment_version: raw.payment_version };
  const expected = { source: 'bot', id: '1206', paymentMethod: 'transferencia',
    paymentVersion: raw.payment_version, paidOn: null, keepPending: true };
  assert.deepEqual(orderPaymentEditPayload(raw, changes), expected);
  assert.deepEqual(orderPaymentEditPayload(account, changes), expected);
});

test('collection search accepts an order number and a formatted phone', () => {
  const order = { label: '#DR-1262', name: 'Suramar', phone: '56974773780' };
  assert.ok(matchesCollectionSearch('#DR-1262', order));
  assert.ok(matchesCollectionSearch('1262', order));
  assert.ok(matchesCollectionSearch('+56 9 7477 3780', order));
  assert.ok(matchesCollectionSearch('SURAMAR', order));
  assert.equal(matchesCollectionSearch('1263', order), false);
});

test('cash receipt payload includes the person who received it', () => {
  const changes = { method: 'efectivo', paidOn: '2026-12-23', keepPending: false, receivedBy: 7 };
  assert.equal(orderPaymentEditPayload(order, changes).receivedBy, 7);
});
