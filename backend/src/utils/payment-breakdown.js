const CARD_PAYMENT_METHODS = ['tarjeta_debito', 'tarjeta_credito'];
const isCardPayment = method => CARD_PAYMENT_METHODS.includes(method);

function paymentBreakdown(method, totalValue, cashValue, transferValue) {
  const total = Math.max(0, Math.round(Number(totalValue) || 0));
  if (method === 'mixto') {
    const cash = Math.round(Number(cashValue));
    const transfer = Math.round(Number(transferValue));
    if (!Number.isFinite(cash) || !Number.isFinite(transfer) || cash <= 0 || transfer <= 0 || cash + transfer !== total) {
      const error = new Error(`Los montos de efectivo y transferencia deben sumar exactamente $${total.toLocaleString('es-CL')}`);
      error.status = 400;
      throw error;
    }
    return { cash, transfer };
  }
  if (method === 'efectivo') return { cash: total, transfer: 0 };
  if (method === 'transferencia') return { cash: 0, transfer: total };
  if (method) return { cash: 0, transfer: 0 };
  return { cash: null, transfer: null };
}

function deliveryPaymentBreakdown(method, total, cash, transfer) {
  if (method !== 'efectivo' || cash === undefined) return paymentBreakdown(method, total, cash, transfer);
  if (!Number.isSafeInteger(cash) || cash < 0 || cash > total) {
    throw Object.assign(new Error('El efectivo recibido debe estar entre $0 y el total por cobrar.'), { status: 400 });
  }
  return { cash, transfer: 0 };
}

function orderIsPaid(source, row) {
  return source === 'bot' ? row?.status === 'paid' : String(row?.financial_status || '').toLowerCase() === 'paid';
}

function canEditOrderProducts(source, order) {
  if (!order) return false;
  const status = String(source === 'shopify' ? order.financial_status : order.status).toLowerCase();
  return !['paid', 'payment_received', 'cancelled', 'voided', 'refunded'].includes(status)
    && order.crm_status !== 'cancelled';
}

function canResetCashPayment(source, recordSource, paymentMark) {
  // En Resel el origen puede venir de una regularización histórica.
  // El movimiento, la conciliación y los abonos se validan por separado.
  if (source === 'bot') return recordSource !== 'installments';
  return Boolean(paymentMark) && [null, 'manual_history', 'warehouse', 'collection_payment_edit'].includes(recordSource);
}

function isResetCashPayment(order) {
  return order.payment_method === 'efectivo' && order.payment_record_source === 'collection_cash_reset';
}

function canEditOrderPaymentMethod(source, order, hasDeliveryRoute = false) {
  const bot = source === 'bot';
  const status = String(bot ? order.status : order.financial_status).toLowerCase();
  const deliveryStatus = bot ? status : String(order.crm_status).toLowerCase();
  const reset = isResetCashPayment(order);
  const paid = status === 'paid' && !reset;
  const mark = order.payment_marked_at ?? order.payment_mark;
  const knownSource = [null, 'manual_history', 'warehouse', 'collection_payment_edit'].includes(order.payment_record_source);
  const localCash = bot && order.payment_method === 'efectivo' && canResetCashPayment(source, order.payment_record_source, mark);
  if (!['efectivo', 'transferencia', 'otro', 'tarjeta', ...CARD_PAYMENT_METHODS].includes(order.payment_method) || (!knownSource && !localCash && !reset)
    || ['cancelled', 'cancelado', 'failed', 'voided', 'refunded', 'partially_refunded', 'partially_paid'].includes(status)
    || (bot && (order.shopify_order_id || order.linked_shopify))
    || (!bot && (order.cancelled_at || order.raw_json?.cancelledAt || ['cancelled', 'cancelado'].includes(deliveryStatus)))) return false;
  if (paid) return bot || Boolean(mark);
  if (reset) return true;
  return ['transferencia', 'otro', 'tarjeta', ...CARD_PAYMENT_METHODS].includes(order.payment_method) && Boolean(order.delivered_at || deliveryStatus === 'entregado' || hasDeliveryRoute)
    && (!bot || status === 'entregado');
}

function dispatchCashReceiver(order) {
  const details = order.dispatch_details;
  if (!details?.cashReceivedBy || order.payment_method !== 'efectivo' || !order.payment_marked_at) return null;
  const at = new Date(order.payment_marked_at);
  return Number.isFinite(at.getTime()) && at.toISOString() === details.cashPaymentAt ? details.cashReceivedBy : null;
}

module.exports = { CARD_PAYMENT_METHODS, isCardPayment, paymentBreakdown, deliveryPaymentBreakdown, orderIsPaid, canEditOrderProducts, canResetCashPayment, isResetCashPayment, canEditOrderPaymentMethod, dispatchCashReceiver };
