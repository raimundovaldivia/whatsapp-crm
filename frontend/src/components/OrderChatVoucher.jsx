import { useState } from 'react';
import { paymentProofsAPI } from '../utils/api.js';
import { crmOrderLabel } from '../utils/order-reference.js';

const pesos = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });
const chileDate = new Intl.DateTimeFormat('es-CL', { dateStyle: 'short', timeZone: 'America/Santiago' });

export default function OrderChatVoucher({ messageId, onUpdated }) {
  const [open, setOpen] = useState(false);
  const [context, setContext] = useState(null);
  const [orderId, setOrderId] = useState('');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const proof = context?.proof;
  const orders = context?.orders || [];
  const selected = orders.find(order => String(order.id) === orderId);
  const linked = selected && proof?.order_id === selected.id;
  const verified = proof?.status === 'verified' || proof?.bank_movement_id;
  const locked = verified || proof?.status === 'rejected';

  async function openVoucher() {
    setOpen(true);
    setBusy(true);
    setError('');
    try {
      const data = await paymentProofsAPI.getChatVoucher(messageId);
      setContext(data);
      const extractedAmount = data.suggestedFields?.amount ?? data.proof?.extracted_amount;
      const extractedReference = data.suggestedFields?.reference ?? data.proof?.extracted_reference;
      const matches = data.orders.filter(order => !order.paid && order.balance > 0
        && order.balance === Number(extractedAmount));
      const suggestedId = data.proof?.order_id ?? (matches.length === 1 ? matches[0].id : null);
      setOrderId(suggestedId ? String(suggestedId) : '');
      setAmount(extractedAmount ?? '');
      setReference(extractedReference ?? '');
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudieron cargar los pedidos.');
    } finally {
      setBusy(false);
    }
  }

  async function save(action) {
    setBusy(true);
    setError('');
    try {
      const updated = await paymentProofsAPI.updateChatVoucher(messageId, {
        action, orderId: selected.id,
        ...(action === 'verify' && { amount: Number(amount), reference }),
      });
      setContext(current => ({ ...current, proof: updated }));
      onUpdated();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar el comprobante.');
    } finally {
      setBusy(false);
    }
  }

  if (!open) return (
    <button type="button" onClick={openVoucher}>
      {proof?.order_id ? `Voucher de ${crmOrderLabel(proof.order_id)}` : 'Vincular voucher a pedido'}
    </button>
  );

  return (
    <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
      <button type="button" disabled={busy} onClick={() => setOpen(false)}>Cerrar voucher</button>
      {busy && <span role="status">Cargando…</span>}
      {error && <span role="alert">{error}</span>}
      {!context && error && <button type="button" onClick={openVoucher}>Reintentar</button>}
      {proof?.order_id && (
        <span>
          {crmOrderLabel(proof.order_id)} · {proof.verification_method === 'chat_installment' ? 'Abono verificado'
            : verified ? 'Voucher verificado' : locked ? 'Rechazado' : 'Por verificar'}
        </span>
      )}
      {proof?.credit_amount > 0 && <span>Saldo a favor del cliente: {pesos.format(proof.credit_amount)}</span>}
      {context && !locked && (
        <form onSubmit={event => { event.preventDefault(); save(linked ? 'verify' : 'link'); }}
          style={{ display: 'grid', gap: 6 }}>
          <label>
            Pedido
            <select value={orderId} disabled={busy} onChange={e => setOrderId(e.target.value)} style={{ width: '100%' }}>
              <option value="">Selecciona un pedido</option>
              <optgroup label="Con saldo pendiente">
                {orders.filter(order => !order.paid && order.balance > 0).map(order => (
                  <option key={order.id} value={order.id}>
                    {crmOrderLabel(order.id)} · {chileDate.format(new Date(order.date))} · {pesos.format(order.balance)}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Pagados">
                {orders.filter(order => order.paid).map(order => (
                  <option key={order.id} value={order.id}>
                    {crmOrderLabel(order.id)} · {chileDate.format(new Date(order.date))} · {pesos.format(order.total)}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
          {selected?.paid && <span>Se adjuntará como respaldo del pago registrado.</span>}
          {selected && selected.proofCount > Number(linked) && <span>Este pedido ya tiene otros vouchers.</span>}
          {linked && (
            <>
              {(!amount || !reference) && (
                <span>Completa los datos que falten mirando el comprobante.</span>
              )}
              <label>
                Monto de la transferencia
                <input type="number" value={amount} onChange={e => setAmount(e.target.value)} min="1" step="1"
                  max={2147483647} disabled={busy} required style={{ width: '100%' }} />
              </label>
              <label>
                Número de operación
                <input value={reference} onChange={e => setReference(e.target.value)} minLength={4} maxLength={120}
                  disabled={busy} required style={{ width: '100%' }} />
              </label>
            </>
          )}
          {linked && !selected.paid && Number(amount) > selected.balance && (
            <span>El excedente de {pesos.format(Number(amount) - selected.balance)} quedará como saldo a favor del cliente.</span>
          )}
          <button type="submit" disabled={busy || !selected}>
            {linked ? (selected.paid ? 'Verificar respaldo' : 'Verificar pago') : 'Vincular a pedido'}
          </button>
          {linked && <button type="button" disabled={busy} onClick={() => save('reject')}>Descartar voucher</button>}
        </form>
      )}
    </div>
  );
}
