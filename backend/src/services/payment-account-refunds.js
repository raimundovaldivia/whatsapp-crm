const { createHash } = require('node:crypto');
const { isValidISODate, todayISOChile } = require('./business-date');

const MAX_BYTES = 5 * 1024 * 1024;
const validId = value => Number.isInteger(value) && value > 0 && value <= 2147483647;
const fail = (status, message) => Object.assign(new Error(message), { status });

function parseReceipt(value) {
  if (value == null) return { bytes: null, type: null, hash: null };
  const types = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
  const { type, base64 } = value;
  if (!types.includes(type) || typeof base64 !== 'string' ||
      base64.length > Math.ceil(MAX_BYTES / 3) * 4 || base64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw fail(400, 'Adjunta un PDF, JPG, PNG o WEBP de hasta 5 MB.');
  }
  const bytes = Buffer.from(base64, 'base64');
  const matches = {
    'application/pdf': bytes.subarray(0, 5).toString() === '%PDF-',
    'image/jpeg': bytes.subarray(0, 3).toString('hex') === 'ffd8ff',
    'image/png': bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
    'image/webp': bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP',
  };
  if (bytes.length > MAX_BYTES || !matches[type]) throw fail(400, 'El comprobante no coincide con el formato indicado.');
  return { bytes, type, hash: createHash('sha256').update(bytes).digest('hex') };
}

async function recordCreditRefund(pool, orgId, actorId, input) {
  const { proofId, amount, method, refundedOn, responsibleId, requestId, expectedBalance } = input || {};
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
  if (!validId(proofId) || !validId(amount) || !validId(expectedBalance) || !validId(responsibleId) ||
      !['transferencia', 'efectivo', 'otro'].includes(method) || !isValidISODate(refundedOn) ||
      refundedOn > todayISOChile() || !reason || reason.length > 500 ||
      typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw fail(400, 'Completa el monto en pesos, medio, fecha, responsable y motivo de la devolución.');
  }
  const receipt = parseReceipt(input.receipt);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [credit] } = await client.query(
      'SELECT amount FROM payment_account_credits WHERE organization_id=$1 AND proof_id=$2 FOR UPDATE',
      [orgId, proofId]
    );
    if (!credit) throw fail(404, 'Saldo a favor no encontrado.');
    const { rows: [previous] } = await client.query(
      "SELECT id, amount, method, TO_CHAR(refunded_on, 'YYYY-MM-DD') AS refunded_on, responsible_id, reason, receipt_hash FROM payment_account_refunds WHERE organization_id=$1 AND proof_id=$2 AND request_id=$3",
      [orgId, proofId, requestId]
    );
    const { rows: [totals] } = await client.query(
      'SELECT COALESCE(SUM(amount), 0) AS refunded, COALESCE(BOOL_OR(receipt_hash=$3), false) AS reused_receipt FROM payment_account_refunds WHERE organization_id=$1 AND proof_id=$2',
      [orgId, proofId, receipt.hash]
    );
    const available = Number(credit.amount) - Number(totals.refunded);
    if (previous) {
      if (previous.amount !== amount || previous.method !== method || previous.refunded_on !== refundedOn ||
          previous.responsible_id !== responsibleId || previous.reason !== reason || previous.receipt_hash !== receipt.hash) {
        throw fail(409, 'Esta solicitud ya se registró con otros datos.');
      }
      await client.query('COMMIT');
      return { id: previous.id, remaining: available, alreadyRecorded: true };
    }
    if (expectedBalance !== available || amount > available) {
      throw fail(409, 'El saldo cambió o es insuficiente. Actualiza la cuenta y revisa el monto disponible.');
    }
    if (totals.reused_receipt) throw fail(409, 'Este comprobante ya está registrado para el mismo saldo a favor.');
    const { rows: [responsible] } = await client.query(
      "SELECT COALESCE(NULLIF(BTRIM(name), ''), email) AS name FROM users WHERE organization_id=$1 AND id=$2",
      [orgId, responsibleId]
    );
    if (!responsible) throw fail(400, 'Selecciona un responsable de esta tienda.');
    const { rows: [refund] } = await client.query(
      'INSERT INTO payment_account_refunds (organization_id, proof_id, request_id, amount, method, refunded_on, responsible_id, responsible_name, created_by, reason, receipt_data, receipt_type, receipt_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id',
      [orgId, proofId, requestId, amount, method, refundedOn, responsibleId, responsible.name, actorId, reason, receipt.bytes, receipt.type, receipt.hash]
    );
    await client.query('COMMIT');
    return { id: refund.id, remaining: available - amount };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function listBankRefunds(pool, orgId) {
  const { rows } = await pool.query(
    "SELECT r.id, r.amount, TO_CHAR(r.refunded_on, 'YYYY-MM-DD') AS refunded_on, r.responsible_name, r.reason, (r.receipt_type IS NOT NULL) AS has_receipt, c.customer_name, CONCAT('#DR-',c.order_id) AS order_label " +
    "FROM payment_account_refunds r JOIN payment_account_credits c USING (organization_id, proof_id) " +
    "WHERE r.organization_id=$1 AND r.method='transferencia' ORDER BY r.refunded_on DESC, r.id DESC",
    [orgId]
  );
  return rows;
}

async function getRefundReceipt(pool, orgId, id) {
  // Bigint IDs come back as strings through pg. Bound them before querying.
  if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) return null;
  const { rows: [receipt] } = await pool.query(
    'SELECT receipt_data, receipt_type FROM payment_account_refunds WHERE organization_id=$1 AND id=$2 AND receipt_type IS NOT NULL',
    [orgId, id]
  );
  return receipt;
}

module.exports = { recordCreditRefund, listBankRefunds, getRefundReceipt };
