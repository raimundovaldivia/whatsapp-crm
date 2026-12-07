import { lazy, Suspense, useEffect, useState } from 'react';
import api from '../utils/api.js';
import { useTheme } from '../theme.js';

const BroadcastPanel = lazy(() => import('./ReengagementPanel.jsx').then(module => ({ default: module.BroadcastPanel })));
const percent = new Intl.NumberFormat('es-CL', { style: 'percent', maximumFractionDigits: 1 });
const riskLabels = { due: 'En fecha o vencida', risk: 'En riesgo', high: 'Riesgo alto' };
const sources = { history: 'Historial', declared: 'Declarada', format: 'Formato comparable' };
const holdLabels = { opt_out: 'Baja comercial', order: 'Pedido activo o reciente', already_contacted: 'Ya contactado por esta compra', reply: 'Respuesta reciente', recent_campaign: 'Campaña reciente', queued: 'En cola de Evolution' };

export default function RepurchaseDashboard({ canSendFollowup }) {
  const { colors } = useTheme();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState('ready');
  const [selected, setSelected] = useState(new Set());
  const [audience, setAudience] = useState(null);
  const [preferencePhone, setPreferencePhone] = useState('');
  const [days, setDays] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [limit, setLimit] = useState(50);

  useEffect(() => {
    const controller = new AbortController();
    api.get('/dashboard/repurchase', { signal: controller.signal }).then(({ data: response }) => {
      if (!controller.signal.aborted) setData(response.data);
    }).catch(() => {
      if (!controller.signal.aborted) setError('No se pudo cargar la recompra.');
    });
    return () => controller.abort();
  }, [refresh]);

  async function savePreference(event) {
    event.preventDefault();
    setSaving(true);
    setNotice('');
    try {
      const response = await api.put('/dashboard/repurchase/interval', { phone: preferencePhone, days: days === '' ? null : Number(days) });
      setData(response.data.data);
      setNotice('Frecuencia guardada.');
    } catch (error) {
      setNotice(error.response?.data?.error || 'No se pudo guardar la frecuencia.');
    } finally {
      setSaving(false);
    }
  }

  function changeFilter(value) {
    setFilter(value);
    setSelected(new Set());
    setLimit(50);
  }

  if (audience) return <div className="repurchase-composer">
    <Suspense fallback={<p role="status">Preparando revisión de Evolution…</p>}>
      <BroadcastPanel colors={colors} repurchase frequencyAudience={audience} onBack={() => {
        setAudience(null); setSelected(new Set()); setRefresh(value => value + 1);
      }} />
    </Suspense>
  </div>;

  if (error) return <section role="alert" className="marketing-card marketing-report">
    <p>{error}</p><button type="button" onClick={() => { setError(''); setData(null); setRefresh(value => value + 1); }}>Reintentar</button>
  </section>;
  if (!data) return <p role="status" className="marketing-card marketing-report">Calculando recompra…</p>;

  const ready = data.queue.filter(row => !row.holdReason);
  const atRisk = data.queue.filter(row => row.risk !== 'due');
  const rows = filter === 'ready' ? ready : filter === 'risk' ? atRisk : data.queue;
  const page = rows.slice(0, limit);
  const eligiblePage = page.filter(row => !row.holdReason);
  const pageSelected = eligiblePage.length > 0 && eligiblePage.every(row => selected.has(row.phone));
  const chosen = rows.filter(row => selected.has(row.phone) && !row.holdReason).map(row => row.phone);
  const cohortRate = data.cohort.eligible ? percent.format(data.cohort.repeated / data.cohort.eligible) : '—';

  return <>
    <p className="marketing-range">Al {data.day} · Hora de Chile</p>
    <div className="marketing-metrics repurchase-metrics">
      <div className="marketing-card marketing-report">
        <span>Recompra a 30 días</span><strong>{cohortRate}</strong>
        <small>{data.cohort.repeated} de {data.cohort.eligible} clientes con 30 días completos desde la primera entrega de huevos</small>
      </div>
      <button className="marketing-card marketing-report" aria-pressed={filter === 'ready'} onClick={() => changeFilter('ready')}>
        <span>Para contactar hoy</span><strong>{ready.length}</strong><small>Clientes elegibles según su frecuencia</small>
      </button>
      <button className="marketing-card marketing-report" aria-pressed={filter === 'risk'} onClick={() => changeFilter('risk')}>
        <span>Recurrentes en riesgo</span><strong>{atRisk.length}</strong><small>{atRisk.filter(row => row.risk === 'high').length} en riesgo alto · Incluye pausados</small>
      </button>
      <div className="marketing-card marketing-report">
        <span>Resultados de Evolution · 30 días</span><strong>{data.results.sent} enviados</strong>
        <small>{data.results.replies} con respuesta · {data.results.buyers} clientes con otra entrega en 7 días</small>
      </div>
    </div>

    <section className="marketing-card marketing-report">
      <div className="repurchase-actions">
        <h2>Cola de recompra</h2>
        <label>Mostrar <select value={filter} onChange={event => changeFilter(event.target.value)}>
          <option value="ready">Para contactar hoy</option>
          <option value="risk">En riesgo y riesgo alto</option>
          <option value="all">Todos en seguimiento</option>
        </select></label>
        {canSendFollowup && <button type="button" disabled={!chosen.length} onClick={() => setAudience(chosen)}>
          Preparar con IA por Evolution{chosen.length > 0 && ' (' + chosen.length + ')'}
        </button>}
      </div>
      {rows.length === 0 ? <p>No hay clientes para esta vista.</p> : <div className="repurchase-table">
        <table>
          <thead><tr>
            {canSendFollowup && <th scope="col"><input type="checkbox" aria-label="Seleccionar clientes visibles"
              checked={pageSelected} disabled={!eligiblePage.length} onChange={() => setSelected(previous => {
                const next = new Set(previous);
                for (const row of eligiblePage) {
                  if (pageSelected) next.delete(row.phone);
                  else next.add(row.phone);
                }
                return next;
              })} /></th>}
            {['Cliente', 'Última entrega', 'Producto', 'Frecuencia', 'Atraso', 'Estado'].map(label => <th key={label} scope="col">{label}</th>)}
          </tr></thead>
          <tbody>{page.map(row => <tr key={row.phone}>
            {canSendFollowup && <td><input type="checkbox" aria-label={'Seleccionar a ' + row.name}
              disabled={!!row.holdReason} checked={selected.has(row.phone)} onChange={event => {
                const checked = event.target.checked;
                setSelected(previous => { const next = new Set(previous); if (checked) next.add(row.phone); else next.delete(row.phone); return next; });
              }} /></td>}
            <td><strong>{row.name}</strong><small>{row.phone}</small></td>
            <td>{row.lastDelivery}</td><td>{row.product}</td>
            <td>Cada {row.interval} días<small>{sources[row.source]}</small></td>
            <td>{row.daysLate ? row.daysLate + ' d' : 'Hoy'}</td>
            <td><strong>{riskLabels[row.risk]}</strong><small>{row.holdReason ? holdLabels[row.holdReason] : 'Elegible'}</small></td>
          </tr>)}</tbody>
        </table>
      </div>}
      {rows.length > limit && <button type="button" onClick={() => setLimit(value => value + 50)}>Ver más</button>}
    </section>

    <details className="marketing-card marketing-report">
      <summary>Registrar frecuencia declarada</summary>
      <form className="repurchase-actions" onSubmit={savePreference}>
        <label>Cliente <select required value={preferencePhone} onChange={event => {
          const phone = event.target.value;
          setPreferencePhone(phone); setDays(data.customers.find(customer => customer.phone === phone)?.declared ?? '');
          setNotice('');
        }}>
          <option value="">Seleccionar cliente</option>
          {data.customers.map(customer => <option key={customer.phone} value={customer.phone}>{customer.name} · {customer.phone}</option>)}
        </select></label>
        <label>Cada cuántos días <input type="number" min="1" max="180" step="1" value={days} onChange={event => setDays(event.target.value)} /></label>
        <button type="submit" disabled={!preferencePhone || saving}>Guardar frecuencia</button>
      </form>
      {notice && <p role="status">{notice}</p>}
    </details>
  </>;
}
