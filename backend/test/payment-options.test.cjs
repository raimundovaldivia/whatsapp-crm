const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

function service(settings = {}) {
  return load('src/services/payment-options.js', {
    '../db/database': { getSetting: async (_orgId, key) => settings[key] ?? null },
  });
}

test('arma las opciones con los métodos y las instrucciones oficiales configuradas', async () => {
  const payment = service({
    payment_info: 'Diez Ríos SpA\nBanco Santander · Cuenta 123',
    delivery_info: JSON.stringify({ paymentMethods: 'Transferencia o efectivo' }),
  });
  assert.equal(
    await payment.buildPaymentOptionsMessage(7),
    '💳 *Opciones de pago*\n\nPuedes pagar con: Transferencia o efectivo.\n\nDiez Ríos SpA\nBanco Santander · Cuenta 123'
  );
});

test('usa los datos de cobranza como respaldo sin inventar información', async () => {
  const payment = service({ charge_settings: JSON.stringify({ bankDetails: 'Banco Estado · Cuenta 456' }) });
  assert.match(await payment.buildPaymentOptionsMessage(7), /Banco Estado · Cuenta 456/);
  assert.equal(service().composePaymentOptions(), '');
});

test('Diva, el chat y Cobranza usan la cuenta vigente de cada tienda', async () => {
  const stores = new Map([
    [7, { payment_info: 'Cuenta anterior del bot', charge_settings: JSON.stringify({ bankDetails: 'Cuenta anterior de cobranza' }) }],
    [8, { charge_settings: JSON.stringify({ bankDetails: 'Otra tienda' }) }],
  ]);
  const deps = {
    '../db/database': {
      getSetting: async (id, key) => stores.get(id)[key] ?? null,
      setSetting: async (id, key, value) => { stores.get(id)[key] = value; },
    },
  };
  const transfer = load('src/services/transfer-details.js', deps);
  const options = load('src/services/payment-options.js', deps);
  const collection = load('src/services/payment-collection.js', deps);

  assert.equal((await collection.getChargeSettings(7)).bankDetails, 'Cuenta anterior del bot');
  await transfer.saveTransferDetails(7, '  Banco vigente\r\nCuenta 123  ');
  assert.equal(await transfer.getTransferDetails(7), 'Banco vigente\nCuenta 123');
  assert.equal(await options.buildPaymentOptionsMessage(7, { transferOnly: true }), 'Banco vigente\nCuenta 123');
  assert.match(collection.buildChargeMessage(
    { customer_name: 'Ana', order_label: 'DR-1', total_price: 1000 },
    await collection.getChargeSettings(7),
  ), /Banco vigente\nCuenta 123$/);
  assert.equal(await transfer.getTransferDetails(8), 'Otra tienda');

  await transfer.saveTransferDetails(7, '');
  assert.equal((await collection.getChargeSettings(7)).bankDetails, '');
  assert.equal(await options.buildPaymentOptionsMessage(7, { transferOnly: true }), '');
});

test('los datos de Banco de prueba salen en seis líneas sin etiquetas', async () => {
  const configured = [
    'TITULAR DE PRUEBA',
    'RUT: 761234567',
    'Banco de prueba',
    'Cuenta Vista',
    'Número de cuenta: 123456789',
    'pagos@example.test',
  ].join('\r\n');
  const payment = service({ transfer_details: JSON.stringify(configured) });
  assert.equal(await payment.buildPaymentOptionsMessage(7, { transferOnly: true }), [
    'TITULAR DE PRUEBA',
    '76.123.456-7',
    'Banco de prueba',
    'Cuenta Vista',
    '123456789',
    'pagos@example.test',
  ].join('\n'));
});
