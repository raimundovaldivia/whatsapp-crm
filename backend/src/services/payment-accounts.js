const { getPool, normalizePhone } = require('../db/database');
const { canResetCashPayment, isResetCashPayment, canEditOrderPaymentMethod, dispatchCashReceiver } = require('../utils/payment-breakdown');
const { getCustomerReviewableProofs, getPendingCharges } = require('./payment-collection');

const { getPaymentHistory } = require('./order-payment-history');

const OPENING_DATE = '2026-09-01';

function digits(value) { return String(value || '').replace(/\D/g, '').slice(-8); }
function asDate(value) { const d = value ? new Date(value) : null; return d && !Number.isNaN(d.getTime()) ? d : null; }
function monthBounds(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})$/);
  const now = new Date();
  const year = match ? Number(match[1]) : now.getUTCFullYear();
  const month = match ? Number(match[2]) : now.getUTCMonth() + 1;
  if (month < 1 || month > 12) throw Object.assign(new Error('Mes inválido'), { status: 400 });
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 1));
  return { key: `${year}-${String(month).padStart(2, '0')}`, start, end };
}

function inRange(date, start, end) { return date && date >= start && date < end; }

async function getDeliveredRoutes(pool, orgId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.name, stop.key, r.stop_times ->> stop.key AS stop_time,
            COALESCE(r.completed_at, r.sent_at, r.created_at) AS fallback_time
       FROM delivery_routes r
       CROSS JOIN LATERAL jsonb_each_text(r.stop_statuses) AS stop
      WHERE r.organization_id=$1 AND r.status <> 'draft'
        AND stop.value IN ('entregado', 'partial')
      ORDER BY r.id DESC`, [orgId]
  );
  const chileDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Santiago' });
  const routes = new Map();
  for (const row of rows) {
    const at = asDate(row.stop_time) || asDate(row.fallback_time);
    // Keep one delivery per order so a repeated stop can't duplicate the balance.
    if (!at || (routes.has(row.key) && routes.get(row.key).at >= at)) continue;
    routes.set(row.key, { id: row.id, name: row.name, day: chileDate.format(at), at });
  }
  return routes;
}

async function getAccounts(orgId, month, { includeDeliveryRoutes = false, canEditPayments = false, paymentHistoryViewer = null } = {}) {
  const pool = getPool();
  const bounds = monthBounds(month);
  const baseline = new Date(`${OPENING_DATE}T00:00:00.000Z`);
  const [ordersResult, proofsResult, movementsResult, monthlyOrdersResult, reviewableProofs, collectionOrders, reportResult, routes, installmentsResult, creditsResult, paymentHistory] = await Promise.all([
    pool.query(
      `WITH account_orders AS (
       SELECT 'bot' AS source, o.id::text AS id, CONCAT('#DR-', o.id) AS label,
              COALESCE(NULLIF(o.customer_name,''), c.contact_name, 'Cliente') AS customer_name,
              COALESCE(NULLIF(o.customer_phone,''), c.phone_number) AS phone,
              COALESCE(ct.client_type, 'personal') AS client_type,
              o.total_price::numeric AS total,
              CASE WHEN o.payment_record_source='collection_cash_reset' THEN 0
                   WHEN o.payment_method='efectivo' THEN CASE WHEN o.payment_record_source='dispatch_cash_declared'
                     THEN COALESCE(o.payment_cash_amount, 0) ELSE o.total_price::numeric END
                   WHEN o.payment_method='mixto' THEN COALESCE(o.payment_cash_amount,0)
                   ELSE 0 END AS cash_amount,
              CASE WHEN o.payment_method='transferencia' THEN o.total_price::numeric
                   WHEN o.payment_method='mixto' THEN COALESCE(o.payment_transfer_amount,0)
                   ELSE 0 END AS transfer_amount,
              o.status, o.payment_method, o.delivered_at, NULL::text AS crm_status, o.dispatch_details,
              COALESCE(o.delivered_at, o.created_at) AS charge_date,
              o.payment_marked_at AS payment_date, o.payment_marked_at AT TIME ZONE 'UTC' AS cash_payment_at,
              o.payment_marked_at::text AS payment_mark, o.payment_record_source,
              o.payment_previous_status, o.shopify_order_id IS NOT NULL AS linked_shopify,
              o.updated_at::text AS payment_version,
              COALESCE(o.charge_request_count, 0) AS charge_request_count,
              c.id AS linked_conversation_id
         FROM orders o
         LEFT JOIN conversations c ON c.id=o.conversation_id AND c.organization_id=o.organization_id
         LEFT JOIN LATERAL (
           SELECT client_type FROM contacts co
            WHERE co.organization_id=o.organization_id
              AND regexp_replace(co.phone,'[^0-9]','','g')=regexp_replace(COALESCE(NULLIF(o.customer_phone,''),c.phone_number,''),'[^0-9]','','g')
            ORDER BY co.updated_at DESC NULLS LAST LIMIT 1
         ) ct ON TRUE
        WHERE o.organization_id=$1 AND o.status NOT IN ('cancelled','cancelado')
          AND o.payment_method IN ('efectivo','transferencia','mixto','otro','tarjeta','tarjeta_debito','tarjeta_credito')
          AND o.total_price::numeric > 0
          AND (o.delivered_at IS NOT NULL OR o.status IN ('entregado','paid') OR o.payment_record_source='collection_cash_reset')
          AND o.created_at >= $2::date
       UNION ALL
       SELECT 'shopify', s.shopify_order_id, COALESCE(NULLIF(s.shopify_name,''), '#' || s.shopify_order_id),
              COALESCE(NULLIF(s.customer_name,''), 'Cliente'), s.customer_phone,
              COALESCE(ct.client_type, 'personal'),
              s.total_price::numeric,
              CASE WHEN s.payment_record_source='collection_cash_reset' THEN 0
                   WHEN s.payment_method='efectivo' THEN CASE WHEN s.payment_record_source='dispatch_cash_declared'
                     THEN COALESCE(s.payment_cash_amount, 0) ELSE s.total_price::numeric END
                   WHEN s.payment_method='mixto' THEN COALESCE(s.payment_cash_amount,0)
                   ELSE 0 END,
              CASE WHEN s.payment_method='transferencia' THEN s.total_price::numeric
                   WHEN s.payment_method='mixto' THEN COALESCE(s.payment_transfer_amount,0)
                   ELSE 0 END,
              s.financial_status,
              s.payment_method, s.delivered_at, s.crm_status, s.dispatch_details, COALESCE(s.delivered_at,s.shopify_created_at,s.synced_at), s.payment_marked_at, s.payment_marked_at AT TIME ZONE 'UTC',
              s.payment_marked_at::text, s.payment_record_source, s.payment_previous_status, FALSE,
              s.updated_at::text,
              COALESCE(s.charge_request_count, 0), NULL::integer
         FROM shopify_orders s
         LEFT JOIN LATERAL (
           SELECT client_type FROM contacts co
            WHERE co.organization_id=s.organization_id
              AND regexp_replace(co.phone,'[^0-9]','','g')=regexp_replace(COALESCE(s.customer_phone,''),'[^0-9]','','g')
            ORDER BY co.updated_at DESC NULLS LAST LIMIT 1
         ) ct ON TRUE
        WHERE s.organization_id=$1 AND COALESCE(s.crm_status,'') <> 'cancelled'
          AND s.payment_method IN ('efectivo','transferencia','mixto','otro','tarjeta','tarjeta_debito','tarjeta_credito')
          AND (s.payment_method NOT IN ('otro','tarjeta','tarjeta_debito','tarjeta_credito') OR UPPER(COALESCE(s.financial_status,'')) NOT IN ('VOIDED','REFUNDED'))
          AND s.total_price::numeric > 0
          AND (s.delivered_at IS NOT NULL OR s.crm_status='entregado' OR UPPER(COALESCE(s.financial_status,''))='PAID' OR s.payment_record_source='collection_cash_reset')
          AND s.shopify_created_at >= $2::date
       )
       SELECT account_orders.*,
              COALESCE(linked_conversation_id, (
                SELECT c.id FROM conversations c
                 WHERE c.organization_id=$1
                   AND c.phone_number = CASE WHEN phone_digits ~ '^9[0-9]{8}$'
                     THEN '56' || phone_digits ELSE NULLIF(phone_digits, '') END
                   AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=c.id)
                 ORDER BY c.updated_at DESC NULLS LAST, c.id DESC LIMIT 1
              )) AS conversation_id
         FROM account_orders
         CROSS JOIN LATERAL (
           SELECT regexp_replace(split_part(split_part(phone, '@', 1), ':', 1), '[^0-9]', '', 'g') AS phone_digits
         ) normalized_phone`,
      [orgId, OPENING_DATE]
    ),
    pool.query(
      `SELECT id, order_id, order_ids, status, created_at, bank_verified_at, bank_movement_id,
              reconciliation_score, reconciliation_confidence, verification_method, amount_matches
         FROM payment_proofs WHERE organization_id=$1
        ORDER BY CASE WHEN verification_method='chat_installment' THEN 3 WHEN verification_method='chat_evidence' THEN 1
                      WHEN status='verified' THEN 0 WHEN status='pre_verified' THEN 1 WHEN status='pending' THEN 2 ELSE 4 END,
                 bank_movement_id DESC NULLS LAST, created_at DESC`, [orgId]
    ),
    pool.query(
      `SELECT id, amount, date, payer, doc_number, matched_orders, matched_at, match_method
         FROM bank_movements WHERE organization_id=$1 AND status='matched'`, [orgId]
    ),
    // Este total responde a "cuánto suman los pedidos del mes". Se calcula
    // por fecha de creación y no por delivered_at: varias órdenes históricas
    // de Shopify recibieron una fecha técnica al sincronizarse y no deben
    // convertirse en ventas del mes por ese motivo.
    pool.query(
      `SELECT COUNT(*)::int AS orders, COALESCE(SUM(total), 0)::numeric AS total
         FROM (
           SELECT o.total_price::numeric AS total
             FROM orders o
            WHERE o.organization_id=$1
              AND o.status NOT IN ('cancelled','cancelado')
              AND COALESCE(NULLIF(o.total_price::text,''),'0')::numeric > 0
              AND o.created_at >= $2 AND o.created_at < $3
           UNION ALL
           SELECT s.total_price::numeric
             FROM shopify_orders s
            WHERE s.organization_id=$1
              AND COALESCE(s.crm_status,'') <> 'cancelled'
              AND COALESCE(NULLIF(s.total_price::text,''),'0')::numeric > 0
              AND s.shopify_created_at >= $2 AND s.shopify_created_at < $3
         ) monthly_orders`,
      [orgId, bounds.start.toISOString(), bounds.end.toISOString()]
    ),
    getCustomerReviewableProofs(orgId, pool),
    getPendingCharges(orgId, {}, { pool, collectionOnly: true }),
    pool.query("SELECT value FROM settings WHERE organization_id=$1 AND key='daily_collection_latest_report'", [orgId]),
    includeDeliveryRoutes ? getDeliveredRoutes(pool, orgId) : null,
    pool.query(
      `SELECT id, source, order_id, amount, method, received_by_name,
                COALESCE((received_on + TIME '12:00') AT TIME ZONE 'America/Santiago', created_at) AS payment_at
           FROM order_installments WHERE organization_id=$1 ORDER BY payment_at, id`, [orgId]
    ),
    pool.query(
      `SELECT c.proof_id, c.order_id, c.customer_phone, c.customer_name, c.amount, c.created_at,
              COALESCE(r.total, 0) AS refunded_amount, r.history,
              (c.created_at < ($2::date::timestamp AT TIME ZONE 'America/Santiago')) AS credit_in_period
         FROM payment_account_credits c
         LEFT JOIN LATERAL (
           SELECT SUM(amount) AS total, jsonb_agg(jsonb_build_object(
             'id', id::text, 'amount', amount, 'method', method, 'refunded_on', refunded_on,
             'responsible_name', responsible_name, 'reason', reason, 'has_receipt', receipt_type IS NOT NULL
           ) ORDER BY refunded_on DESC, id DESC) AS history
           FROM payment_account_refunds
           WHERE organization_id=c.organization_id AND proof_id=c.proof_id AND refunded_on < $2::date
         ) r ON TRUE
         WHERE c.organization_id=$1 AND (c.created_at < ($2::date::timestamp AT TIME ZONE 'America/Santiago') OR r.total IS NOT NULL)
         ORDER BY c.created_at DESC, c.proof_id DESC`,
      [orgId, bounds.end.toISOString().slice(0, 10)]
    ),
    paymentHistoryViewer == null ? null : getPaymentHistory(pool, orgId, bounds.key),
  ]);
  const collectionStates = new Map(collectionOrders.map(order => [
    `${order.source}:${order.id}`,
    reviewableProofs.has(order.collection_phone) ? 'proof_under_review' : 'in_collection',
  ]));

  const proofsByOrder = new Map();
  for (const proof of proofsResult.rows) {
    for (const id of proof.order_ids || (proof.order_id == null ? [] : [proof.order_id])) {
      const key = String(id);
      if (!proofsByOrder.has(key)) proofsByOrder.set(key, []);
      proofsByOrder.get(key).push(proof);
    }
  }
  const bankByOrder = new Map();
  for (const movement of movementsResult.rows) {
    let matched = movement.matched_orders;
    if (typeof matched === 'string') { try { matched = JSON.parse(matched); } catch { matched = []; } }
    for (const order of Array.isArray(matched) ? matched : []) bankByOrder.set(`${order.source}:${order.id}`, movement);
  }

  const installmentsByOrder = new Map();
  for (const row of installmentsResult.rows) {
    const key = `${row.source}:${row.order_id}`;
    if (!installmentsByOrder.has(key)) installmentsByOrder.set(key, []);
    installmentsByOrder.get(key).push({
      id: row.id, amount: Number(row.amount), method: row.method,
      date: asDate(row.payment_at), received_by_name: row.received_by_name,
    });
  }

  const accounts = new Map();
  const accountByOrder = new Map();
  for (const row of ordersResult.rows) {
    const chargeDate = asDate(row.charge_date);
    if (!chargeDate || chargeDate < baseline || chargeDate >= bounds.end) continue;
    const vouchers = row.source === 'bot' ? proofsByOrder.get(String(row.id)) || [] : [];
    const [proof] = vouchers;
    const bank = bankByOrder.get(`${row.source}:${row.id}`) || (proof?.bank_movement_id ? movementsResult.rows.find(m => Number(m.id) === Number(proof.bank_movement_id)) : null);
    const status = isResetCashPayment(row) && ['paid', 'payment_received'].includes(String(row.status).toLowerCase())
      ? 'pending' : row.status;
    const transferPaid = row.source === 'bot'
      ? String(status).toLowerCase() === 'paid' || (proof?.status === 'verified' && proof.verification_method !== 'chat_installment') || !!bank
      : String(status).toUpperCase() === 'PAID' || !!bank;
    const transferPaymentDate = transferPaid && Number(row.transfer_amount) > 0
      ? (asDate(bank?.matched_at) || asDate(proof?.bank_verified_at) || asDate(row.payment_date) || (proof?.verification_method !== 'chat_evidence' ? asDate(proof?.created_at) : null) || chargeDate)
      : null;
    const cashPaymentDate = Number(row.cash_amount) > 0 ? (asDate(row.payment_date) || chargeDate) : null;
    const amount = Math.round(Number(row.total) || 0);
    const cashAmount = Math.min(amount, Math.max(0, Math.round(Number(row.cash_amount) || 0)));
    const transferAmount = Math.min(amount - cashAmount, Math.max(0, Math.round(Number(row.transfer_amount) || 0)));
    const installments = installmentsByOrder.get(`${row.source}:${row.id}`) || [];
    const installmentAmount = installments.reduce((sum, payment) => sum + payment.amount, 0);
    const settlementAmount = transferPaid ? Math.max(0, transferAmount - installmentAmount) : 0;
    const otherPaid = ['otro', 'tarjeta', 'tarjeta_debito', 'tarjeta_credito'].includes(row.payment_method) && (String(status).toLowerCase() === 'paid'
      || (row.source === 'bot' && status === 'payment_received'));
    const otherPaymentDate = otherPaid ? (asDate(row.payment_date) || chargeDate) : null;
    const otherAmount = otherPaid ? Math.max(0, amount - installmentAmount) : 0;
    const paymentParts = [
      { method: 'efectivo', amount: cashAmount, date: cashPaymentDate },
      ...installments,
      { method: 'transferencia', amount: settlementAmount, date: transferPaymentDate },
      { method: row.payment_method, amount: otherAmount, date: otherPaymentDate },
    ].filter(payment => payment.amount > 0 && payment.date);
    const paidAmount = cashAmount + installmentAmount + settlementAmount + otherAmount;
    const balance = Math.max(0, amount - paidAmount);
    const phone = digits(row.phone);
    const normalizedName = String(row.customer_name || '').toLowerCase().trim();
    // Sin teléfono, un nombre genérico no identifica a una cuenta real. Mantener
    // esos pedidos separados evita mezclar deudas de clientes distintos.
    const key = phone || (/^(cliente|sin nombre)?$/.test(normalizedName)
      ? `order:${row.source}:${row.id}`
      : `name:${normalizedName}`);
    if (!accounts.has(key)) accounts.set(key, {
      key, customer_name: row.customer_name || 'Cliente', customer_phone: row.phone || null,
      client_type: row.client_type === 'empresa' ? 'empresa' : 'personal', orders: [],
    });
    if (row.source === 'bot') accountByOrder.set(String(row.id), key);
    const route = routes?.get(`${row.source}_${row.id}`);
    const canChangePayment = canEditPayments && !row.linked_shopify && !bank && !proof?.bank_movement_id
      && !['verified', 'pre_verified'].includes(proof?.status) && !installments.length;
    const canEditLocalPayment = canChangePayment && canEditOrderPaymentMethod(row.source,
      { ...row, financial_status: row.status }, Boolean(route));
    const paid = String(status).toLowerCase() === 'paid';
    const canResetCash = canChangePayment && paid && row.payment_method === 'efectivo'
      && canResetCashPayment(row.source, row.payment_record_source, row.payment_mark);
    accounts.get(key).orders.push({
      source: row.source, id: row.id, label: row.label, amount, status,
      conversation_id: row.conversation_id, customer_phone: row.phone || null,
      ...(routes && { delivery_route: route ? { id: route.id, name: route.name, day: route.day } : null }),
      payment_method: row.payment_method, cash_amount: cashAmount, transfer_amount: transferAmount,
      paid_amount: paidAmount, balance, charge_date: chargeDate,
      installments, payment_parts: paymentParts,
      charge_request_count: Number(row.charge_request_count) || 0,
      customer_reviewable_proof_id: reviewableProofs.get(normalizePhone(row.phone)) || null,
      collection_status: collectionStates.get(`${row.source}:${row.id}`) || null,
      cash_payment_date: cashPaymentDate, transfer_payment_date: transferPaymentDate,
      payment_mark: row.payment_mark,
      editable_payment_version: canEditLocalPayment ? row.payment_version : null,
      cash_reset_version: canResetCash ? row.payment_version : null,
      cash_received_by: dispatchCashReceiver({ ...row, payment_marked_at: row.cash_payment_at }),
      can_reset_payment: canResetCash || (row.payment_method !== 'efectivo' && paid && !row.linked_shopify && !bank
        && !proof?.bank_movement_id && (proof?.verification_method === 'chat_installment'
          || !['verified', 'pre_verified'].includes(proof?.status))
        && (row.payment_record_source === 'manual_history' || (row.source === 'bot' && !row.payment_record_source
          && (!row.payment_mark || row.payment_previous_status)))),
      payment_date: transferPaymentDate || cashPaymentDate || otherPaymentDate, paid: balance === 0,
      evidence: {
        voucher_id: proof?.id || null, voucher_status: proof?.verification_method === 'chat_installment' ? 'installment' : proof?.status || null,
        voucher_count: vouchers.length,
        bank_movement_id: bank?.id || null, bank_payer: bank?.payer || null,
        bank_date: bank?.date || null, bank_reference: bank?.doc_number || null,
        verification_method: proof?.verification_method || bank?.match_method || null,
        score: proof?.reconciliation_score == null ? null : Number(proof.reconciliation_score),
        confidence: proof?.reconciliation_confidence || null,
      },
    });
  }

  const creditsByAccount = new Map();
  for (const credit of creditsResult.rows) {
    const phoneKey = digits(credit.customer_phone);
    const key = phoneKey || accountByOrder.get(String(credit.order_id)) || `order:bot:${credit.order_id}`;
    if (!accounts.has(key)) accounts.set(key, {
      key, customer_name: credit.customer_name || 'Cliente', customer_phone: credit.customer_phone || null,
      client_type: 'personal', orders: [],
    });
    if (!creditsByAccount.has(key)) creditsByAccount.set(key, []);
    creditsByAccount.get(key).push({
      id: credit.proof_id, order_id: credit.order_id, order_label: `#DR-${credit.order_id}`,
      original_amount: Number(credit.amount),
      amount: credit.credit_in_period === false ? 0 : Number(credit.amount) - Number(credit.refunded_amount || 0),
      refunds: credit.history || [],
      date: asDate(credit.created_at).toISOString(),
    });
  }

  const result = [];
  for (const account of accounts.values()) {
    const credits = creditsByAccount.get(account.key) || [];
    const creditBalance = credits.reduce((sum, credit) => sum + credit.amount, 0);
    let opening = 0, charges = 0, payments = 0, cashPayments = 0, transferPayments = 0, otherPayments = 0;
    const entries = [];
    for (const order of account.orders) {
      if (order.charge_date < bounds.start) opening += order.amount;
      else if (inRange(order.charge_date, bounds.start, bounds.end)) {
        charges += order.amount;
        entries.push({ type: 'charge', date: order.charge_date, amount: order.amount, order });
      }
      for (const payment of order.payment_parts) {
        if (!payment.amount || !payment.date) continue;
        if (payment.date < bounds.start) opening -= payment.amount;
        else if (inRange(payment.date, bounds.start, bounds.end)) {
          payments += payment.amount;
          if (payment.method === 'efectivo') cashPayments += payment.amount;
          if (payment.method === 'transferencia') transferPayments += payment.amount;
          if (['otro', 'tarjeta', 'tarjeta_debito', 'tarjeta_credito'].includes(payment.method)) otherPayments += payment.amount;
          entries.push({ type: 'payment', method: payment.method, date: payment.date, amount: payment.amount, order });
        }
      }
    }
    const closing = opening + charges - payments;
    if (!entries.length && closing === 0 && !credits.length) continue;
    result.push({
      ...account, opening_balance: opening, charges, payments,
      cash_payments: cashPayments, transfer_payments: transferPayments, other_payments: otherPayments, closing_balance: closing,
      credit_balance: creditBalance, credits,
      entries: entries.sort((a, b) => a.date - b.date).map(e => ({ ...e, date: e.date.toISOString() })),
      orders: account.orders.map(o => ({
        ...o,
        charge_date: o.charge_date?.toISOString(), payment_date: o.payment_date?.toISOString(),
        cash_payment_date: o.cash_payment_date?.toISOString(), transfer_payment_date: o.transfer_payment_date?.toISOString(),
      })),
    });
  }
  result.sort((a, b) => b.closing_balance - a.closing_balance || a.customer_name.localeCompare(b.customer_name));
  const monthlyOrders = monthlyOrdersResult.rows[0] || {};
  let dailyCollection = null;
  try { dailyCollection = JSON.parse(reportResult.rows[0]?.value || 'null'); } catch {}
  return {
    month: bounds.key, openingDate: OPENING_DATE, accounts: result, dailyCollection,
    delivery_routes_available: includeDeliveryRoutes,
    can_review_proofs: canEditPayments,
    ...(paymentHistory && { payment_history: paymentHistory, payment_history_viewer: paymentHistoryViewer }),
    summary: {
      customers: result.length,
      debtors: result.filter(a => a.closing_balance > 0).length,
      orders: Number(monthlyOrders.orders) || 0,
      order_total: Math.round(Number(monthlyOrders.total) || 0),
      charged_orders: result.reduce((sum, a) => sum + a.orders.filter(o => inRange(asDate(o.charge_date), bounds.start, bounds.end)).length, 0),
      receivable: result.reduce((sum, a) => sum + Math.max(0, a.closing_balance), 0),
      charges: result.reduce((sum, a) => sum + a.charges, 0),
      payments: result.reduce((sum, a) => sum + a.payments, 0),
      cash_payments: result.reduce((sum, a) => sum + a.cash_payments, 0),
      transfer_payments: result.reduce((sum, a) => sum + a.transfer_payments, 0),
      other_payments: result.reduce((sum, a) => sum + a.other_payments, 0),
    },
  };
}

module.exports = { OPENING_DATE, monthBounds, getAccounts };
