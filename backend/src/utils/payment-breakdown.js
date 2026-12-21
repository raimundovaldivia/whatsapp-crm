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

function orderIsPaid(source, row) {
  return source === 'bot' ? row?.status === 'paid' : String(row?.financial_status || '').toLowerCase() === 'paid';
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

module.exports = { paymentBreakdown, orderIsPaid, canResetCashPayment, isResetCashPayment };
