const db = require('../db/database');
const { getTransferDetails } = require('./transfer-details');

function clean(value) {
  return String(value || '').replace(/\r\n/g, '\n').trim();
}

function composePaymentOptions({ paymentMethods = '', paymentInfo = '', bankDetails = '' } = {}) {
  const methods = clean(paymentMethods);
  const details = clean(paymentInfo) || clean(bankDetails);
  if (!methods && !details) return '';

  const sections = ['💳 *Opciones de pago*'];
  if (methods) sections.push(`Puedes pagar con: ${methods.replace(/[.\s]+$/, '')}.`);
  if (details) sections.push(details);
  return sections.join('\n\n');
}

async function buildPaymentOptionsMessage(orgId, { transferOnly = false } = {}) {
  const [paymentInfo, deliveryRaw] = await Promise.all([
    getTransferDetails(orgId),
    transferOnly ? null : db.getSetting(orgId, 'delivery_info'),
  ]);
  if (transferOnly) {
    return paymentInfo ? `*Datos de transferencia*\n\n${paymentInfo}` : '';
  }
  let paymentMethods = '';
  try { paymentMethods = JSON.parse(deliveryRaw || '{}')?.paymentMethods || ''; } catch {}
  return composePaymentOptions({
    paymentMethods,
    paymentInfo,
  });
}

module.exports = { composePaymentOptions, buildPaymentOptionsMessage };
