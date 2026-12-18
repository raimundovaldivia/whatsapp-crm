const { isValidISODate, todayISOChile } = require('./business-date');

const ORDER_SOURCES = {
  bot: { table: 'orders', key: 'id', paid: "status = 'paid'" },
  shopify: { table: 'shopify_orders', key: 'shopify_order_id', paid: "financial_status = 'paid'" },
};

// The planned cash portion of a mixed delivery is already recorded by dispatch.
function transferAmount(order) {
  const total = Math.max(0, Math.round(Number(order.total_price) || 0));
  if (order.payment_method !== 'mixto') return total;
  const cash = Math.max(0, Math.round(Number(order.payment_cash_amount) || 0));
  const transfer = Math.max(0, Math.round(Number(order.payment_transfer_amount) || 0));
  return Math.max(0, Math.min(total - cash, transfer));
}

// The aliases and sources passed here are fixed by the callers' SQL.
function transferBalanceSQL(alias, source) {
  const key = ORDER_SOURCES[source].key;
  return `GREATEST(0,
    CASE WHEN ${alias}.payment_method = 'mixto' THEN LEAST(
      COALESCE(ROUND(${alias}.payment_transfer_amount), 0),
      ROUND(${alias}.total_price::numeric) - COALESCE(ROUND(${alias}.payment_cash_amount), 0))
    ELSE ROUND(${alias}.total_price::numeric) END
    - COALESCE((SELECT SUM(i.amount) FROM order_installments i
                 WHERE i.organization_id = ${alias}.organization_id
                   AND i.source = '${source}' AND i.order_id = ${alias}.${key}::text), 0))`;
}

async function installmentTotal(client, orgId, source, id) {
  const { rows: [row] } = await client.query(
    'SELECT COALESCE(SUM(amount), 0) AS amount FROM order_installments WHERE organization_id=$1 AND source=$2 AND order_id=$3',
    [orgId, source, String(id)]
  );
  return Number(row.amount);
}

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

async function openInstallmentBalance(client, orgId, source, orderId, order) {
  const deliveryStatus = source === 'bot' ? order.status : order.crm_status;
  const financialStatus = String(source === 'bot' ? order.status : order.financial_status).toLowerCase();
  if ((!order.delivered_at && deliveryStatus !== 'entregado')
      || ['cancelled', 'cancelado'].includes(deliveryStatus)
      || ['paid', 'payment_received', 'voided', 'refunded'].includes(financialStatus)
      || !['transferencia', 'mixto'].includes(order.payment_method)) {
    throw failure(409, 'El pedido no tiene un saldo habilitado para abonos.');
  }
  const { rows: [evidence] } = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM payment_proofs
       WHERE organization_id=$1 AND $2='bot' AND order_id::text=$3 AND status='verified'
       AND verification_method IS DISTINCT FROM 'chat_installment'
       UNION ALL
       SELECT 1 FROM bank_movements bm
       WHERE bm.organization_id=$1 AND bm.status='matched'
         AND bm.matched_orders @> jsonb_build_array(jsonb_build_object('source',$2::text,'id',$3::text))
       UNION ALL
       SELECT 1 FROM bank_movements bm
       WHERE bm.organization_id=$1 AND bm.status='matched'
         AND bm.matched_orders @> jsonb_build_array(jsonb_build_object('source',$2::text,'id',$3::numeric))
     ) AS settled`,
    [orgId, source, orderId]
  );
  const balance = transferAmount(order) - await installmentTotal(client, orgId, source, orderId);
  if (evidence.settled || balance <= 0) throw failure(409, 'El pedido ya está pagado.');
  return balance;
}

async function recordInstallmentInTransaction(client, orgId, userId, input = {}) {
  const { source, id, amount, method, requestId, receivedOn = null, receivedBy = null } = input || {};
  const orderId = typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : '';
  if (!Object.hasOwn(ORDER_SOURCES, source) || !/^[1-9]\d{0,29}$/.test(orderId)
      || (source === 'bot' && Number(orderId) > 2147483647)
      || !Number.isSafeInteger(amount) || amount <= 0 || amount > 2147483647
      || !['efectivo', 'transferencia'].includes(method)
      || typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw failure(400, 'Ingresa un pedido, monto en pesos y medio de pago válidos.');
  }
  const { table, key, paid } = ORDER_SOURCES[source];
  const { rows: [order] } = await client.query(
    `SELECT * FROM ${table} WHERE ${key}=$1 AND organization_id=$2 FOR UPDATE`, [orderId, orgId]
  );
  if (!order) throw failure(404, 'Pedido no encontrado.');
  const { rows: [previous] } = await client.query(
    `SELECT amount, method, received_by, TO_CHAR(received_on, 'YYYY-MM-DD') AS received_on
       FROM order_installments
      WHERE organization_id=$1 AND source=$2 AND order_id=$3 AND request_id=$4`,
    [orgId, source, orderId, requestId]
  );
  if (previous) {
    if (Number(previous.amount) !== amount || previous.method !== method
        || previous.received_on !== receivedOn || previous.received_by !== receivedBy) {
      throw failure(409, 'Este registro ya se utilizó con otros datos.');
    }
    return { alreadyRecorded: true };
  }
  const balance = await openInstallmentBalance(client, orgId, source, orderId, order);
  if (amount > balance) throw failure(409, 'El abono supera el saldo pendiente. Actualiza la cuenta y revisa el monto.');
  let receiverName = null;
  if (receivedBy !== null) {
    const { rows: [receiver] } = await client.query(
      `SELECT COALESCE(NULLIF(BTRIM(name), ''), email) AS name FROM users
       WHERE organization_id=$1 AND id=$2 AND merged_into_user_id IS NULL`,
      [orgId, receivedBy]
    );
    if (!receiver) throw failure(400, 'Selecciona una persona de esta organización para recibir el abono.');
    receiverName = receiver.name;
  }
  await client.query(
    `INSERT INTO order_installments
       (organization_id, source, order_id, request_id, amount, method, created_by, received_on, received_by, received_by_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [orgId, source, orderId, requestId, amount, method, userId ?? null, receivedOn, receivedBy, receiverName]
  );
  if (amount === balance) {
    await client.query(
      `UPDATE ${table} SET ${paid}, payment_marked_at=NOW(), payment_marked_by=$3,
         payment_record_source='installments', updated_at=NOW()
       WHERE ${key}=$1 AND organization_id=$2`,
      [orderId, orgId, userId ?? null]
    );
  }
  return { balance: balance - amount, paid: amount === balance };
}

async function recordInstallment(pool, orgId, userId, input) {
  const { receivedOn, receivedBy } = input || {};
  if (typeof receivedOn !== 'string' || !isValidISODate(receivedOn) || receivedOn > todayISOChile()) {
    throw failure(400, 'Ingresa una fecha de recepción válida que no sea futura.');
  }
  if (!Number.isSafeInteger(receivedBy) || receivedBy < 1 || receivedBy > 2147483647) {
    throw failure(400, 'Selecciona quién recibió el abono.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await recordInstallmentInTransaction(client, orgId, userId, input);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { openInstallmentBalance, installmentTotal, recordInstallment, recordInstallmentInTransaction, transferAmount, transferBalanceSQL };
