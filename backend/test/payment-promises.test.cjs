const test = require('node:test');
const assert = require('node:assert/strict');

test('reconoce una transferencia pendiente sin inventar una fecha', () => {
  const promises = service();
  for (const message of [
    'Sí... recién llegué a la casa, en un momento le transfiero',
    'Ok le transfiero cuando llegue a casa, ando en el centro',
    'En un rato pago',
  ]) {
    assert.equal(promises.detectPaymentPromise(message, '2026-12-22'), null);
    assert.equal(promises.isUndatedTransferPromise(message), true);
  }
  for (const message of [
    'Si le transfiero ahora me llega hoy',
    '¿Le transfiero ahora?',
    'No le transfiero por ahora',
    'No voy a transferir en un rato',
    'Ya le transferí, te mandé el comprobante',
    'Le transfiero en un rato y quiero agregar otra bandeja',
  ]) {
    assert.equal(promises.isUndatedTransferPromise(message), false, message);
  }
});

test('el pago sigue pendiente después de un agradecimiento y un nuevo pedido retoma la venta', () => {
  const promises = service();
  const history = [
    { direction: 'inbound', content: 'Ok le transfiero cuando llegue a casa' },
    { direction: 'outbound', content: 'Te comparto los datos de transferencia' },
    { direction: 'inbound', content: 'Gracias.' },
  ];
  assert.equal(promises.isAwaitingCustomerTransfer(history), true);
  history.push({ direction: 'inbound', content: 'Quiero pedir otra bandeja XL' });
  assert.equal(promises.isAwaitingCustomerTransfer(history), false);
});
const { load } = require('./helpers.cjs');

function service(overrides = {}) {
  return load('src/services/payment-promises.js', {
    '../db/database': { getPool: () => ({ query: async () => ({ rows: [] }) }) },
    './outbound-policy': { isCustomerMessagingHour: () => true },
    ...overrides,
  });
}

test('detecta una promesa de pago con fecha explícita en horario de Chile', () => {
  const promises = service();
  const promise = promises.detectPaymentPromise('El lunes deposito', '2026-10-17');
  assert.equal(promise.date, '2026-10-19');
  assert.match(promise.label, /lunes,? 19 de octubre/i);
  assert.equal(promises.detectPaymentPromise('el lunes te escribo', '2026-10-17'), null);
  assert.equal(promises.detectPaymentPromise('deposité ayer', '2026-10-17'), null);
});

test('reconoce fallas temporales de acceso bancario sin escalar', () => {
  const promises = service();
  assert.equal(promises.isTemporaryPaymentAccessIssue('Se me bloqueó la clave del banco'), true);
  assert.equal(promises.isTemporaryPaymentAccessIssue('La app no me deja entrar para transferir'), true);
  assert.equal(promises.isTemporaryPaymentAccessIssue('No quiero pagar'), false);
});

test('guardar un compromiso aplica organización e identificador del pedido', async () => {
  let query;
  const promises = service({
    '../db/database': {
      getPool: () => ({
        query: async (sql, params) => {
          query = { sql, params };
          return { rows: [{ id: '44', payment_promised_for: '2026-10-19' }] };
        },
      }),
    },
  });
  const saved = await promises.recordPaymentPromise(7, { source: 'bot', id: '44' }, { date: '2026-10-19' }, 'Deposito el lunes');
  assert.equal(saved.id, '44');
  assert.match(query.sql, /organization_id = \$3 AND id = \$4/);
  assert.deepEqual(Array.from(query.params), ['2026-10-19', 'Deposito el lunes', 7, 44]);
});
