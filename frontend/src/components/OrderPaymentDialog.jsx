import { useEffect, useId, useRef, useState } from 'react';
import { useTheme } from '../theme.js';
import { collectionDate } from '../utils/account-collection.mjs';
import './PaymentAccountsPanel.css';

export default function OrderPaymentDialog({ order, onSave, onClose }) {
  const { colors } = useTheme();
  const dialog = useRef(null);
  const saving = useRef(false);
  const titleId = useId();
  const originalDate = collectionDate(order.payment_date);
  const today = collectionDate(new Date());
  const recorded = order.status?.toLowerCase() === 'paid';
  const [method, setMethod] = useState(order.payment_method);
  const [paidOn, setPaidOn] = useState(originalDate || today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changedMethod = method !== order.payment_method;
  const hasDate = recorded && (method !== 'transferencia' || !changedMethod);
  const changed = changedMethod || (hasDate && paidOn !== originalDate);
  const inputStyle = { background: colors.bgInput, color: colors.textPrimary,
    border: '1px solid ' + colors.border, borderRadius: 8, padding: '8px 10px', font: 'inherit' };

  useEffect(() => { if (!dialog.current.open) dialog.current.showModal(); }, []);

  async function submit(event) {
    event.preventDefault();
    if (saving.current || !changed) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await onSave({ method, paidOn: hasDate ? paidOn : null, keepPending: !recorded });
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
        <select value={method} disabled={busy} style={{ ...inputStyle, display: 'block', marginTop: 4 }}
          onChange={event => { setMethod(event.target.value); setError(''); }}>
          <option value="efectivo">Efectivo</option>
          <option value="transferencia">Transferencia</option>
          <option value="otro">Otro</option>
        </select>
      </label>
      {hasDate && <label style={{ display: 'block', marginTop: 12 }}>Fecha de pago
        <input type="date" required max={today} value={paidOn} disabled={busy}
          style={{ ...inputStyle, display: 'block', marginTop: 4 }}
          onChange={event => { setPaidOn(event.target.value); setError(''); }} />
      </label>}
      {changedMethod && method === 'transferencia' && recorded &&
        <p>El saldo quedará pendiente de verificar por transferencia.</p>}
      {changedMethod && method === 'otro' && recorded && <p>El pago seguirá registrado con el medio «Otro».</p>}
      {changedMethod && !recorded && <p>El saldo seguirá pendiente después de cambiar el medio de pago.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="payment-accounts__confirm-actions">
        <button type="button" style={inputStyle} disabled={busy} onClick={onClose}>Cancelar</button>
        <button type="submit" style={inputStyle} disabled={busy || !changed || (hasDate && !paidOn)}>
          {busy ? 'Guardando…' : 'Guardar cambios'}
        </button>
      </div>
    </form>
  </dialog>;
}
