const { todayISOChile } = require('./business-date');

const keyOf = order => `${order.source}_${order.id}`;
const textKey = value => String(value || '').normalize('NFD').replace(/\p{Diacritic}/gu, '')
  .toLowerCase().trim().replace(/[\s,]+/g, ' ');

function customerKey(order) {
  if (!['bot', 'shopify'].includes(order.source)) return null;
  const digits = String(order.phone || '').replace(/\D/g, '');
  return /^(?:56)?[2-9]\d{8}$/.test(digits) ? digits.slice(-9) : null;
}

function destinationKey(order) {
  const address = textKey(order.address || order.fullAddress);
  const city = textKey(order.city);
  if (!address) return null;
  const point = order.manualLocation && order.lat != null && order.lng != null
    ? [Number(order.lat).toFixed(5), Number(order.lng).toFixed(5)]
    : null;
  return JSON.stringify([address, city, textKey(order.address2), point]);
}

function groupDeliveryOrders(orders, { strict = false, date = todayISOChile() } = {}) {
  const groups = new Map();
  const customers = new Map();
  for (const order of orders) {
    const customer = customerKey(order);
    const destination = destinationKey(order);
    const day = order.deliveryDate || date;
    const visit = customer && destination ? JSON.stringify([customer, destination, day]) : keyOf(order);
    if (strict && customer && customers.has(customer) && customers.get(customer).visit !== visit) {
      const first = customers.get(customer).order;
      const error = new Error(`Revisa la dirección y la fecha de ${order.customerName || 'este cliente'} antes de despachar. Los pedidos ${first.orderName || first.id} y ${order.orderName || order.id} tienen destinos o fechas diferentes.`);
      error.status = 409;
      throw error;
    }
    if (customer) customers.set(customer, { visit, order });
    if (!groups.has(visit)) groups.set(visit, []);
    groups.get(visit).push(order);
  }
  return [...groups.values()];
}

function deliveryVisitStops(orders, statuses = {}) {
  return groupDeliveryOrders(orders).map((members, index) => {
    const pending = members.filter(order => !statuses[keyOf(order)] || statuses[keyOf(order)] === 'pending');
    const primary = pending[0] || members[0];
    const stopNumber = index + 1;
    if (members.length === 1) return { ...primary, stopNumber };
    return {
      ...primary,
      stopNumber,
      orderName: members.map(order => order.orderName).filter(Boolean).join(' · '),
      totalPrice: members.reduce((sum, order) => sum + (Number(order.totalPrice) || 0), 0),
      amountDue: pending.reduce((sum, order) => sum + (Number(order.amountDue) || 0), 0),
      prepaid: pending.length > 0 && pending.every(order => order.prepaid),
      items: pending.flatMap(order => order.items || []),
      visitOrders: members,
      visitOrderKeys: pending.map(keyOf),
    };
  });
}

function deliveryBalance(totalPrice, prepaid, installments) {
  return prepaid ? 0 : Math.max(0, Math.round(Number(totalPrice) || 0) - (Number(installments) || 0));
}

module.exports = { keyOf, customerKey, groupDeliveryOrders, deliveryVisitStops, deliveryBalance };
