import { useEffect, useRef, useState } from 'react';
import { api } from '../utils/api.js';
import { authSession } from '../utils/browser-session.js';

const clp = value => `$${value.toLocaleString('es-CL')}`;
const receiptTypes = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

function readReceipt(file) {
  if (!file) return null;
  if (!receiptTypes.includes(file.type) || file.size > 5 * 1024 * 1024) {
    throw new Error('Adjunta un PDF, JPG, PNG o WEBP de hasta 5 MB.');
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ type: file.type, base64: String(reader.result).split(',')[1] });
    reader.onerror = () => reject(new Error('No se pudo leer el comprobante.'));
    reader.readAsDataURL(file);
  });
}

export default function CreditRefundDialog({ credit, colors, inputStyle, today, onClose, onSaved, onStale }) {
  const dialog = useRef(null);
  const sending = useRef(false);
  const pending = useRef(null);
  const [responsibles, setResponsibles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [amount, setAmount] = useState(String(credit.amount));
  const [method, setMethod] = useState('transferencia');
  const [refundedOn, setRefundedOn] = useState(today);
  const [responsible, setResponsible] = useState('');
  const [reason, setReason] = useState('Transferencia en exceso por error del cliente');
  const [file, setFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const validAmount = Number.isInteger(Number(amount)) && Number(amount) > 0 && Number(amount) <= credit.amount;

  useEffect(() => {
    dialog.current.showModal();
    const controller = new AbortController();
    api.get('/payment-proofs/accounts/installments/receivers', { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        setResponsibles(data.receivers);
        if (!data.receivers.length) setError('No hay responsables disponibles en esta tienda.');
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err.response?.data?.error || 'No se pudo cargar el equipo. Vuelve a abrir el formulario.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function save(event) {
    event.preventDefault();
    if (sending.current || stale || !validAmount || !responsible || !reason.trim()) return;
    sending.current = true;
    const session = authSession.token;
    setSaving(true);
    setError('');
    try {
      pending.current ||= {
        requestId: crypto.randomUUID(), proofId: credit.id, expectedBalance: credit.amount,
        amount: Number(amount), method, refundedOn, responsibleId: Number(responsible),
        reason: reason.trim(), receipt: await readReceipt(file),
      };
      if (!authSession.isCurrent(session)) return;
      const { data } = await api.post('/payment-proofs/accounts/refunds', pending.current, { timeout: 30000 });
      if (authSession.isCurrent(session)) await onSaved(data);
    } catch (err) {
      if (!authSession.isCurrent(session)) return;
      const status = err.response?.status;
      if (pending.current && (!status || status >= 500)) {
        setUncertain(true);
        setError('No se pudo confirmar el registro. Reintenta para consultar o completar la misma devolución.');
      } else {
        pending.current = null;
        setUncertain(false);
        setError(err.response?.data?.error || err.message);
        if (status === 409) {
          setStale(true);
          await onStale();
        }
      }
    } finally {
      sending.current = false;
      if (authSession.isCurrent(session)) setSaving(false);
    }
  }

  async function close() {
    if (sending.current) return;
    onClose();
    if (uncertain) await onStale();
  }

  return <dialog ref={dialog} className="payment-accounts__confirm" aria-labelledby="refund-title"
    style={{ background:colors.bgPanel, color:colors.textPrimary, borderColor:colors.border }}
    onCancel={event => { event.preventDefault(); void close(); }}>
    <form onSubmit={save}>
      <h3 id="refund-title">Registrar devolución</h3>
      <p>{credit.customerName} · {credit.order_label}</p>
      <p>Saldo disponible <strong>{clp(credit.amount)}</strong></p>
      <p>Registra aquí una devolución de dinero ya realizada.</p>
      <fieldset disabled={saving || uncertain || stale} style={{ padding:0, border:0, margin:0 }}>
        <div style={{ display:'grid', gap:10 }}>
          <label>Monto a devolver ($)
            <input required type="number" min="1" max={credit.amount} step="1" value={amount}
              onChange={e => setAmount(e.target.value)} style={{ ...inputStyle, display:'block' }} />
          </label>
          <label>Medio de devolución
            <select value={method} onChange={e => setMethod(e.target.value)} style={{ ...inputStyle, display:'block' }}>
              <option value="transferencia">Transferencia</option>
              <option value="efectivo">Efectivo</option>
              <option value="otro">Otro</option>
            </select>
          </label>
          <label>Fecha de devolución
            <input required type="date" max={today} value={refundedOn} onChange={e => setRefundedOn(e.target.value)}
              style={{ ...inputStyle, display:'block' }} />
          </label>
          <label>{method === 'efectivo' ? 'Responsable de la devolución y caja' : 'Responsable de la devolución'}
            <select required disabled={loading} value={responsible} onChange={e => setResponsible(e.target.value)}
              style={{ ...inputStyle, display:'block' }}>
              <option value="">{loading ? 'Cargando responsables…' : 'Seleccionar responsable'}</option>
              {responsibles.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
            </select>
          </label>
          <label>Motivo
            <textarea required maxLength={500} rows={2} value={reason} onChange={e => setReason(e.target.value)}
              style={{ ...inputStyle, display:'block', width:'100%', boxSizing:'border-box' }} />
          </label>
          <label>Comprobante de devolución (opcional)
            <input type="file" accept={receiptTypes.join(',')} onChange={e => setFile(e.target.files?.[0] || null)}
              style={{ display:'block', maxWidth:'100%' }} />
            <small>PDF, JPG, PNG o WEBP, hasta 5 MB.</small>
          </label>
        </div>
      </fieldset>
      <p>Saldo a favor restante <strong>{validAmount ? clp(credit.amount - Number(amount)) : '—'}</strong></p>
      {error && <p role="alert" style={{ color:colors.dangerSoft }}>{error}</p>}
      <div style={{ display:'flex', gap:8, justifyContent:'flex-end' }}>
        <button type="button" disabled={saving} onClick={close} style={inputStyle}>{stale || uncertain ? 'Cerrar' : 'Cancelar'}</button>
        <button type="submit" disabled={saving || loading || stale || !validAmount || !responsible || !reason.trim()}
          style={{ ...inputStyle, color:colors.green }}>
          {saving ? 'Guardando…' : uncertain ? 'Reintentar registro' : 'Registrar devolución'}
        </button>
      </div>
    </form>
  </dialog>;
}
