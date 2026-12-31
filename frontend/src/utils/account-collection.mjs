export function collectionDate(value) {
  if (!value) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date(value));
}

export function matchesCollectionSearch(query, { name, phone, label, route } = {}) {
  const term = query.trim().toLowerCase();
  if (!term) return true;
  if ([name, route].some(value => String(value || '').toLowerCase().includes(term))) return true;
  if (label && String(label).toLowerCase().replace(/^#/, '').includes(term.replace(/^#/, '')) && term !== '#') return true;
  const digits = term.replace(/\D/g, '');
  return Boolean(digits && /^[\d+()\s-]+$/.test(term) && String(phone || '').replace(/\D/g, '').includes(digits));
}

// El detalle debe usar el mismo cierre mensual que la cuenta, incluso si se pagó después.
export function collectionOrders(accounts, month, { query = '', onlyDebtors = false, from = '', to = '', byDelivery = false } = {}) {
  const [year, number] = month.split('-').map(Number);
  const end = Date.UTC(year, number, 1);
  return accounts.flatMap(account => account.orders.map(order => {
    const beforeClose = value => value && new Date(value).getTime() < end;
    const payments = Array.isArray(order.payment_parts)
      ? order.payment_parts.reduce((sum, payment) => sum + (beforeClose(payment.date) ? Number(payment.amount) : 0), 0)
      : (beforeClose(order.cash_payment_date) ? Number(order.cash_amount) || 0 : 0)
      + (beforeClose(order.transfer_payment_date) ? Number(order.transfer_amount) || 0 : 0);
    return { ...order, customer_name: account.customer_name, customer_phone: order.customer_phone || account.customer_phone,
      account_key: account.key, date: collectionDate(order.charge_date),
      closing_paid: payments, closing_due: Math.max(0, Number(order.amount) - payments) };
  })).filter(order => {
    const day = byDelivery ? order.delivery_route?.day : order.date;
    return (!onlyDebtors || order.closing_due > 0)
      && (!from || (day && day >= from)) && (!to || (day && day <= to))
      && matchesCollectionSearch(query, { label: order.label, name: order.customer_name,
        phone: order.customer_phone, route: byDelivery ? order.delivery_route?.name : null });
  }).sort((a, b) => a.date.localeCompare(b.date) || String(a.label).localeCompare(String(b.label)));
}

export function groupByDeliveryRoute(orders) {
  const groups = new Map();
  for (const order of orders) {
    const route = order.delivery_route;
    const key = route ? `${route.day}:${route.id}` : 'unassigned';
    if (!groups.has(key)) groups.set(key, { key, day: route?.day, name: route?.name, rows: [] });
    groups.get(key).rows.push(order);
  }
  return [...groups.values()].sort((a, b) => (a.day || '9999').localeCompare(b.day || '9999')
    || (a.name || '').localeCompare(b.name || ''));
}

function isPaymentConflict(error) {
  return error.response?.status === 409 && error.response?.data?.code === 'PAYMENT_CHANGED';
}

const paymentFields = ['source', 'id', 'status', 'payment_method', 'payment_mark', 'payment_date',
  'amount', 'cash_amount', 'transfer_amount', 'paid_amount', 'balance',
  'total_price', 'payment_cash_amount', 'payment_transfer_amount', 'payment_marked_at', 'payment_record_source'];

export async function saveCollectionPayment({ order, save, refresh, canSave }) {
  try {
    await save(order);
    return true;
  } catch (error) {
    if (!isPaymentConflict(error)) throw error;
  }

  const current = await refresh();
  if (!current || !canSave(current) || !paymentFields.every(field => order[field] === current[field])
    || order.cash_received_by?.id !== current.cash_received_by?.id
    || order.delivery_route?.id !== current.delivery_route?.id || order.delivery_route?.day !== current.delivery_route?.day) return false;

  try {
    await save(current);
    return true;
  } catch (error) {
    if (!isPaymentConflict(error)) throw error;
    await refresh();
    return false;
  }
}

export function orderPaymentResetPayload(order) {
  return {
    paymentMark: order.payment_mark,
    ...(order.payment_method === 'efectivo' && { cashPaymentVersion: order.payment_version }),
  };
}

export function orderPaymentEditPayload(order, { method, paidOn, keepPending, receivedBy }) {
  return {
    source: order.source,
    id: order.id,
    paymentMethod: method,
    paymentVersion: order.editable_payment_version ?? order.payment_version,
    paidOn,
    keepPending,
    ...(receivedBy != null && { receivedBy }),
  };
}
