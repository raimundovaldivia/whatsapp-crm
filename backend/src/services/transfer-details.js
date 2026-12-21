const db = require('../db/database');

const SETTING_KEY = 'transfer_details';
const MAX_LENGTH = 2000;

function clean(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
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
