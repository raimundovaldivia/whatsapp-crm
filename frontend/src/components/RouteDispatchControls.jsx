import { useRef, useState } from 'react';
import { api } from '../utils/api.js';
import * as ui from '../ui.js';

export default function RouteDispatchControls({ route, loadReady, colors, onUpdated }) {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [payment, setPayment] = useState('');
  const [note, setNote] = useState('');
  const [notified, setNotified] = useState({});
  const stops = route.delivery_stops || (Array.isArray(route.optimized_route) && route.optimized_route.length
    ? route.optimized_route : (route.orders || []));
  const cashOnly = stops.length === 0 && route.cash_collections?.some(visit => visit.status === 'pending');
  const finished = new Set(['entregado', 'partial', 'cancelled', 'postponed', 'not_delivered']);

  async function run(action) {
    if (running.current) return;
    running.current = true; setBusy(true); setError(''); setMessage('');
    try { await action(); }
    catch (e) {
      if (e.response?.status === 409) {
        try {
          const { data } = await api.get(`/delivery/routes/${route.id}`);
          if (data.route) onUpdated(data.route);
          setSelected(null);
        } catch {}
      }
      setError(e.response?.data?.message || e.response?.data?.error || 'No se pudo guardar. Revisa el estado antes de reintentar.'); }
    finally { running.current = false; setBusy(false); }
  }

  const start = () => run(async () => {
    const { data } = await api.patch(`/delivery/routes/${route.id}/start`);
    onUpdated(data.route);
    const notices = data.customerNotifications;
    setMessage(cashOnly ? 'Ruta de cobro iniciada.' : `Reparto iniciado. En cola: ${notices?.queued || 0}. Enviados: ${notices?.sent || 0}. Fallidos: ${notices?.failed || 0}.`);
    if (notices?.failed) setError('La ruta comenzó, pero algunos avisos fallaron. Revisa el chat de esos clientes.');
  });

  const notify = stopKey => run(async () => {
    const { data } = await api.post(`/delivery/routes/${route.id}/notify-en-route`, { stopKey });
    if (!data.sent && !data.queued) throw new Error('Aviso no enviado');
    setNotified(previous => ({ ...previous, [stopKey]: data.queued ? 'En cola' : 'Aviso enviado' }));
    setMessage(data.queued ? 'El aviso de pedido en camino quedó en cola.' : 'Aviso de pedido en camino enviado a WhatsApp.');
  });

  const deliver = event => {
    event.preventDefault();
    return run(async () => {
      const visit = stops.find(stop => `${stop.source}_${stop.id}` === selected);
      const { data } = await api.patch(`/delivery/routes/${route.id}/stops`, {
        ...(visit?.visitOrderKeys?.length ? { visitOrderKeys: visit.visitOrderKeys, expectedDue: visit.amountDue } : {}),
        stopKey: selected, status: 'entregado', note,
        ...(stops.find(stop => `${stop.source}_${stop.id}` === selected)?.prepaid
          ? { expectPrepaid: true }
          : payment ? { paymentMethod: payment } : {}),
      });
      const summarized = { ...route, status: data.routeStatus, stop_statuses: data.stopStatuses,
        stop_payments: data.stopPayments, stop_payment_amounts: data.stopPaymentAmounts };
      try {
        const response = await api.get(`/delivery/routes/${route.id}`);
        onUpdated(response.data.route || summarized);
      } catch {
        onUpdated(summarized);
      }
      setSelected(null); setNote(''); setPayment('');
      setMessage(data.routeStatus === 'completed' ? 'Entrega registrada. Ruta completada.' : 'Entrega registrada.');
      if (data.customerFollowup?.status === 'failed') setError('La entrega quedó registrada, pero falló el mensaje de seguimiento al cliente. Revisa su chat.');
    });
  };

  if (route.status === 'completed' && !message && !error) return null;
  return <section aria-label="Operar reparto" style={{ marginBottom: 16, padding: 14, border: `1px solid ${colors.border}`, borderRadius: 10 }}>
    <h3 style={{ margin: '0 0 8px', fontSize: 14, color: colors.textPrimary }}>Operar reparto</h3>
    {route.status === 'sent' && <>
      <p style={{ color: colors.textSecondary, fontSize: 12 }}>{cashOnly ? 'Esta ruta solo tiene visitas para cobrar en efectivo.' : 'Al iniciar, los pedidos pasan a En camino y se avisa por WhatsApp a los clientes de esta ruta.'}</p>
      <button disabled={busy || !loadReady} onClick={start} style={ui.btn(colors, 'primary')}>{cashOnly ? 'Iniciar ruta de cobro' : 'Iniciar reparto y avisar'}</button>
      {!loadReady && <p style={{ color: colors.textMuted, fontSize: 12 }}>Completa la revisión de todos los productos de la carga para iniciar.</p>}
    </>}
    {route.status === 'in_progress' && stops.map((stop, index) => {
      const key = `${stop.source}_${stop.id}`;
      if (finished.has(route.stop_statuses?.[key])) return null;
      return <div key={key} style={{ padding: '10px 0', borderBottom: `1px solid ${colors.border}` }}>
        <div style={{ color: colors.textPrimary, fontWeight: 600 }}>{index + 1}. {stop.orderName || `#${stop.id}`} · {stop.customerName}</div>
        <p style={{ color: colors.textSecondary, fontSize: 12 }}>{[stop.fullAddress || stop.address, stop.address2, stop.addressDescription].filter(Boolean).join(' · ')}</p>
        {stop.visitOrders && <p style={{ color: colors.textSecondary, fontSize: 12 }}>
          {stop.visitOrderKeys.length} pedidos pendientes · Saldo ${Number(stop.amountDue || 0).toLocaleString('es-CL')}
        </p>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button disabled={busy || notified[key]} onClick={() => notify(key)} style={ui.btn(colors, 'secondary')}>
            {notified[key] || 'Avisar que va en camino'}
          </button>
          <button disabled={busy} onClick={() => { setSelected(key); setPayment(''); setNote(''); }} style={ui.btn(colors, 'primary')}>
            {stop.visitOrderKeys?.length > 1 ? 'Registrar entrega de todos los pedidos' : 'Registrar entrega'}
          </button>
        </div>
        {selected === key && <form onSubmit={deliver} style={{ display: 'grid', gap: 10, marginTop: 12 }}>
          {stop.prepaid ? <strong>Ya pagado · Saldo $0</strong> : <label style={{ color: colors.textSecondary }}>Pago de esta entrega
            <select aria-label="Pago de esta entrega" value={payment} onChange={e => setPayment(e.target.value)} disabled={busy} style={{ ...ui.input(colors), width: '100%' }}>
              <option value="">Pago pendiente / sin cobro</option>
              <option value="efectivo">Efectivo recibido</option>
              <option value="transferencia">Transferencia por verificar</option>
            </select>
          </label>}
          <label style={{ color: colors.textSecondary }}>Nota de entrega
            <textarea aria-label="Nota de entrega" value={note} maxLength={500} onChange={e => setNote(e.target.value)} disabled={busy} style={{ ...ui.input(colors), width: '100%' }} />
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" disabled={busy} style={ui.btn(colors, 'primary')}>Confirmar entrega</button>
            <button type="button" disabled={busy} onClick={() => setSelected(null)} style={ui.btn(colors, 'secondary')}>Volver</button>
          </div>
        </form>}
      </div>;
    })}
    {busy && <p role="status">Guardando…</p>}
    {message && <p role="status" style={{ color: colors.textPrimary, fontSize: 13 }}>{message}</p>}
    {error && <p role="alert" style={{ color: colors.red, fontSize: 13 }}>{error}</p>}
  </section>;
}
