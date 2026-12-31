import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../utils/api.js';
import { useTheme } from '../theme.js';
import { collectionDate } from '../utils/account-collection.mjs';
import './PaymentAccountsPanel.css';

export default function OrderPaymentDialog({ order, onSave, onClose, recordCash = false }) {
  const { colors } = useTheme();
  const dialog = useRef(null);
  const saving = useRef(false);
  const titleId = useId();
  const originalDate = collectionDate(order.payment_date);
  const today = collectionDate(new Date());
  const recorded = order.status?.toLowerCase() === 'paid';
  const [method, setMethod] = useState(order.payment_method);
  const [paidOn, setPaidOn] = useState(originalDate || today);
  const existingReceiver = order.cash_received_by ?? order.dispatch_details?.cashReceivedBy;
  const [receivedBy, setReceivedBy] = useState(existingReceiver ? String(existingReceiver.id) : '');
  const [cardApproved, setCardApproved] = useState(false);
  const [cashReceived, setCashReceived] = useState(recorded || recordCash);
  const [receivers, setReceivers] = useState(null);
  const [receiversError, setReceiversError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changedMethod = method !== order.payment_method;
  const recordReceipt = method === 'efectivo' && cashReceived;
  const card = ['tarjeta_debito', 'tarjeta_credito'].includes(method);
  const recordCard = card && !recorded && cardApproved;
  const hasDate = recordReceipt || recordCard || (recorded && (method !== 'transferencia' || !changedMethod));
  const changed = changedMethod || recordCard || (hasDate && paidOn !== originalDate)
    || (recordReceipt && (!recorded || receivedBy !== String(existingReceiver?.id ?? '')));
  const inputStyle = { background: colors.bgInput, color: colors.textPrimary,
    border: '1px solid ' + colors.border, borderRadius: 8, padding: '8px 10px', font: 'inherit' };

  useEffect(() => { if (!dialog.current.open) dialog.current.showModal(); }, []);
  useEffect(() => {
    if (!recordReceipt) return;
    let current = true;
    setReceivers(null);
    setReceiversError('');
    api.get('/payment-proofs/accounts/installments/receivers').then(({ data }) => {
      if (current) setReceivers(data.receivers || []);
    }).catch(err => {
      if (current) setReceiversError(err.response?.data?.error || 'No se pudo cargar el equipo.');
    });
    return () => { current = false; };
  }, [recordReceipt]);

  async function submit(event) {
    event.preventDefault();
    if (saving.current || !changed || (recordReceipt && !receivers?.some(person => String(person.id) === receivedBy))) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await onSave({ method, paidOn: hasDate ? paidOn : null, keepPending: !recorded && !recordReceipt && !recordCard,
        receivedBy: recordReceipt ? Number(receivedBy) : null });
      onClose();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar el medio de pago.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="payment-accounts__confirm" aria-labelledby={titleId}
    style={{ backgroundColor: colors.bgPanel, color: colors.textPrimary, borderColor: colors.border }}
    onCancel={event => { event.preventDefault(); if (!saving.current) onClose(); }}>
    <form onSubmit={submit}>
      <h3 id={titleId}>Editar pago de {order.label}</h3>
      <label style={{ display: 'block', marginTop: 12 }}>Medio de pago
        <select value={method} disabled={busy || recordCash} style={{ ...inputStyle, display: 'block', marginTop: 4 }}
          onChange={event => {
            setMethod(event.target.value);
            if (event.target.value === 'efectivo') setCashReceived(true);
            setError('');
          }}>
          <option value="efectivo">Efectivo</option>
          <option value="transferencia">Transferencia</option>
          <option value="tarjeta_debito">Tarjeta de débito</option>
          <option value="tarjeta_credito">Tarjeta de crédito</option>
          <option value="otro">Otro</option>
        </select>
      </label>
      {method === 'efectivo' && !recorded && !recordCash && <label style={{ display: 'block', marginTop: 12 }}>
        <input type="checkbox" checked={cashReceived} disabled={busy}
          onChange={event => setCashReceived(event.target.checked)} /> Efectivo recibido
      </label>}
      {hasDate && <label style={{ display: 'block', marginTop: 12 }}>{recordReceipt ? 'Fecha de recepción' : 'Fecha de pago'}
        <input type="date" required max={today} value={paidOn} disabled={busy}
          style={{ ...inputStyle, display: 'block', marginTop: 4 }}
          onChange={event => { setPaidOn(event.target.value); setError(''); }} />
      </label>}
      {recordReceipt && <p>Monto recibido <strong>{new Intl.NumberFormat('es-CL', {
        style: 'currency', currency: 'CLP',
      }).format(order.amount ?? order.total_price)}</strong></p>}
      {recordReceipt && <label style={{ display: 'block', marginTop: 12 }}>Recibido por
        <select required value={receivedBy} disabled={busy || !receivers} style={{ ...inputStyle, display: 'block', marginTop: 4 }}
          onChange={event => { setReceivedBy(event.target.value); setError(''); }}>
          <option value="">{receivers || receiversError ? 'Selecciona una persona' : 'Cargando equipo…'}</option>
          {receivers?.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
        </select>
      </label>}
      {card && !recorded && <label style={{ display: 'block', marginTop: 12 }}>
        <input type="checkbox" checked={cardApproved} disabled={busy}
          onChange={event => setCardApproved(event.target.checked)} /> Transacción con tarjeta aprobada
      </label>}
      {recordReceipt && receiversError && <p role="alert">{receiversError}</p>}
      {changedMethod && method === 'transferencia' && recorded &&
        <p>El saldo quedará pendiente de verificar por transferencia.</p>}
      {changedMethod && method === 'otro' && recorded && <p>El pago seguirá registrado con el medio «Otro».</p>}
      {changedMethod && !recorded && !recordReceipt && !recordCard && <p>El saldo seguirá pendiente después de cambiar el medio de pago.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="payment-accounts__confirm-actions">
        <button type="button" style={inputStyle} disabled={busy} onClick={onClose}>Cancelar</button>
        <button type="submit" style={inputStyle} disabled={busy || !changed || (hasDate && !paidOn)
          || (recordReceipt && !receivers?.some(person => String(person.id) === receivedBy))}>
          {busy ? 'Guardando…' : 'Guardar cambios'}
        </button>
      </div>
    </form>
  </dialog>;
}
