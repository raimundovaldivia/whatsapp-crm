const chileDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' });
const crmSales = new Set(['draft', 'sent', 'nuevo', 'por_despachar', 'payment_received',
  'asignado_ruta', 'en_camino', 'no_entregado', 'entregado', 'paid']);
const crmPending = new Set(['draft', 'sent', 'nuevo', 'por_despachar', 'payment_received', 'no_entregado']);
const closed = new Set(['cancelled', 'cancelado', 'cancelado_definitivo', 'failed', 'refunded', 'voided']);

export function orderDay(date) {
  return Number.isFinite(date?.getTime()) ? chileDate.format(date) : '';
}

function orderKey(order) {
  const shopifyId = order.source === 'shopify' ? order.rawId : order.raw.shopify_order_id;
  return shopifyId ? `shopify-${String(shopifyId).split('/').at(-1)}` : order._key;
}

function statusOf(order) {
  return order.source === 'shopify' ? order.crmStatus : order.botStatus;
}

function isCancelled(order) {
  const { raw, financialStatus } = order;
  return closed.has(statusOf(order)) || financialStatus === 'VOIDED' || financialStatus === 'REFUNDED'
    || raw.last_attempt_status === 'cancelado_definitivo'
    || Boolean(raw.raw_json?.cancelledAt || raw.raw_json?.cancelled_at);
}

function isDispatched(order) {
  return Boolean(order.raw.delivered_at || order.raw.warehouse_sale)
    || ['asignado_ruta', 'en_camino', 'entregado', 'delivered'].includes(statusOf(order))
    || ['FULFILLED', 'RESTOCKED'].includes(order.fulfillmentStatus);
}

function needsDispatch(order, today) {
  if (isCancelled(order) || isDispatched(order)) return false;
  const { raw } = order;
  const status = statusOf(order);
  const deliveryDay = String(raw.delivery_date || '').slice(0, 10);
  if (deliveryDay > today && (order.source === 'shopify' || status !== 'no_entregado')) return false;
  if (order.source === 'bot') return crmPending.has(status);
  return status === 'por_despachar' || status === 'no_entregado' || Boolean(deliveryDay)
    || Number(raw.dispatch_count) > 0 || Boolean(raw.last_attempt_at || raw.last_attempt_status);
}

export function orderPanelTotals(orders, visible, now = new Date()) {
  const today = orderDay(now);
  const year = today.slice(0, 4);
  const month = today.slice(0, 7);
  const shopify = new Map(orders.filter(order => order.source === 'shopify').map(order => [orderKey(order), order]));
  const saleFor = order => shopify.get(orderKey(order)) || order;

  function sales(rows) {
    const unique = new Map(rows.map(order => [orderKey(order), saleFor(order)]));
    return [...unique.values()].reduce((sum, order) => {
      if (isCancelled(order) || (order.source === 'bot' && !crmSales.has(order.botStatus))) return sum;
      return sum + (Number.isFinite(order.total) ? order.total : 0);
    }, 0);
  }

  const pending = new Set();
  for (const order of visible) {
    const canonical = saleFor(order);
    if (!isCancelled(canonical) && !isDispatched(canonical) && needsDispatch(order, today)) {
      pending.add(orderKey(order));
    }
  }

  return {
    pending: pending.size,
    salesYear: sales(orders.filter(order => orderDay(saleFor(order).date).startsWith(year))),
    salesMonth: sales(orders.filter(order => orderDay(saleFor(order).date).startsWith(month))),
  };
}
