const db = require('../db/database');

const SETTING_KEY = 'transfer_details';
const MAX_LENGTH = 2000;

function clean(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').trim();
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length !== 6) return text;

  const [holder, rawRut, bank, type, account, email] = lines;
  const rut = rawRut.replace(/^RUT\s*:\s*/i, '').replace(/[.\s-]/g, '');
  const number = account.replace(/^(?:número de cuenta|nro\.? de cuenta|n[º°o] de cuenta|cuenta)\s*:\s*/iu, '');
  if (!/^\d{7,8}[\dK]$/i.test(rut) || !/^\d+$/.test(number) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return text;

  const formattedRut = rut.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + '-' + rut.at(-1).toUpperCase();
  return [holder, formattedRut, bank, type, number, email].join('\n');
}

function parseSetting(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

async function getTransferDetails(orgId, legacyChargeSettings) {
  const current = parseSetting(await db.getSetting(orgId, SETTING_KEY));
  if (typeof current === 'string') return clean(current);

  const legacyPayment = clean(await db.getSetting(orgId, 'payment_info'));
  if (legacyPayment) return legacyPayment;

  const legacyCharge = legacyChargeSettings === undefined
    ? parseSetting(await db.getSetting(orgId, 'charge_settings'))
    : legacyChargeSettings;
  return clean(legacyCharge?.bankDetails);
}

async function saveTransferDetails(orgId, value) {
  const details = clean(value);
  // Un valor vacío explícito evita que vuelva a aparecer la cuenta anterior.
  await db.setSetting(orgId, SETTING_KEY, JSON.stringify(details));
  return details;
}

module.exports = { MAX_LENGTH, getTransferDetails, saveTransferDetails };
