const { todayISOChile } = require('./business-date');

const FIRST_DELIVERY_DAY = '2026-11-30';
const MIN_REMINDER_INTERVAL = 48 * 60 * 60 * 1000;
const MAX_REMINDERS = 3;
const promiseDay = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);

function groupEligibleCollections(orders, proofs, normalizePhone, now) {
  const customers = new Map();
  const excluded = {};
  function count(reason) { excluded[reason] = (excluded[reason] || 0) + 1; }
  for (const order of orders) {
    const phone = normalizePhone(order.customer_phone);
    if (!/^[1-9]\d{7,14}$/.test(phone)) {
      count('sin_telefono');
      continue;
    }
    if (!customers.has(phone)) customers.set(phone, []);
    customers.get(phone).push(order);
  }
  const today = todayISOChile(now);
  const groups = [];
  for (const [phone, customerOrders] of customers) {
    const eligibleByDate = customerOrders.filter(order => {
      const delivered = order.delivered_at ? new Date(order.delivered_at) : null;
      return delivered && delivered <= now && todayISOChile(delivered) >= FIRST_DELIVERY_DAY;
    });
    if (!eligibleByDate.length) continue;
    if (proofs.has(phone) || customerOrders.some(order => ['pending', 'pre_verified'].includes(order.proof_status))) {
      count('voucher_por_revisar');
      continue;
    }
    if (customerOrders.some(order => promiseDay(order.payment_promised_for) > today)) {
      count('compromiso_futuro');
      continue;
    }
    const eligible = eligibleByDate.filter(order => Number(order.charge_request_count || 0) < MAX_REMINDERS);
    if (!eligible.length) {
      count('revision_tras_tercer_aviso');
      continue;
    }
    if (customerOrders.some(order => ['pending', 'sent'].includes(order.charge_status)
      || (order.charge_requested_at && (!order.charge_status
        || now - new Date(order.charge_requested_at) < MIN_REMINDER_INTERVAL)))) {
      count('aviso_reciente_o_pendiente');
      continue;
    }
    groups.push(eligible);
  }
  return { groups, excluded };
}

module.exports = { groupEligibleCollections };
