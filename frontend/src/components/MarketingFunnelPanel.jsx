import { useEffect, useState } from 'react';
import { useTheme } from '../theme.js';
import { dashboardAPI } from '../utils/api.js';
import './MarketingFunnelPanel.css';

const number = new Intl.NumberFormat('es-CL');
const percent = new Intl.NumberFormat('es-CL', { style: 'percent', maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat('es-CL', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const formatDate = value => date.format(new Date(`${value}T00:00:00Z`));
const rate = (part, total) => total ? percent.format(part / total) : '—';

const CHANNELS = { whatsapp: 'WhatsApp', instagram: 'Instagram', facebook: 'Facebook', unknown: 'Sin canal' };
const SOURCES = { meta_ad: 'Anuncio de Meta', unattributed: 'Sin atribución de anuncio' };

function Metric({ label, value, detail, accent = false }) {
  return <div className={`marketing-card marketing-metric${accent ? ' marketing-metric-accent' : ''}`}>
    <span>{label}</span>
    <strong>{value}</strong>
    <small>{detail}</small>
  </div>;
}

function Bar({ count, total, converted = false }) {
  return <div className="marketing-bar" aria-hidden="true">
    <div className={converted ? 'marketing-fill-converted' : ''} style={{ width: `${total ? count / total * 100 : 0}%` }} />
  </div>;
}

function Breakdown({ title, rows, labels }) {
  return <section className="marketing-card marketing-report">
    <h2>{title}</h2>
    <div className="marketing-table-scroll">
      <table aria-label={title}>
        <thead><tr><th scope="col">{title === 'Por canal' ? 'Canal' : 'Origen'}</th><th scope="col">Leads</th><th scope="col">Primera entrega</th><th scope="col">Conversión</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.key}>
          <th scope="row">{labels[row.key] || row.key}</th>
          <td>{number.format(row.leads)}</td><td>{number.format(row.converted)}</td><td>{rate(row.converted, row.leads)}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </section>;
}

function DailyTrend({ days }) {
  const max = Math.max(1, ...days.map(day => day.leads));
  return <section className="marketing-card marketing-report">
    <h2>Evolución por día de contacto</h2>
    <p>Las primeras entregas se asignan al día en que el lead escribió, aunque haya recibido el pedido después.</p>
    <div className="marketing-legend"><span>Leads</span><span>Primera entrega</span></div>
    <div className="marketing-chart" aria-hidden="true">
      {days.map(day => <div key={day.date} className="marketing-chart-day"
        title={`${formatDate(day.date)} · ${day.leads} leads · ${day.converted} primeras entregas`}>
        <div style={{ height: `${day.leads / max * 100}%` }} />
        <div style={{ height: `${day.converted / max * 100}%` }} />
      </div>)}
    </div>
    <div className="marketing-chart-dates"><span>{formatDate(days[0].date)}</span><span>{formatDate(days.at(-1).date)}</span></div>
    <details>
      <summary>Ver datos diarios</summary>
      <div className="marketing-table-scroll">
        <table aria-label="Evolución diaria">
          <thead><tr><th scope="col">Día</th><th scope="col">Leads</th><th scope="col">Primera entrega</th><th scope="col">Conversión</th></tr></thead>
          <tbody>{days.map(day => <tr key={day.date}>
            <th scope="row">{formatDate(day.date)}</th>
            <td>{number.format(day.leads)}</td><td>{number.format(day.converted)}</td><td>{rate(day.converted, day.leads)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  </section>;
}

export default function MarketingFunnelPanel() {
  const { colors } = useTheme();
  const [days, setDays] = useState(30);
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    dashboardAPI.getMarketingFunnel(days, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult({ days, reload, data }); })
      .catch(() => { if (!controller.signal.aborted) setResult({ days, reload, error: true }); });
    return () => controller.abort();
  }, [days, reload]);

  const current = result?.days === days && result.reload === reload ? result : null;
  const data = current?.data;
  const metrics = data?.summary;
  const funnel = metrics ? [
    ['Leads que escribieron', metrics.leads], ['Con pedido registrado', metrics.ordered], ['Con primera entrega', metrics.converted],
  ] : [];
  const theme = {
    '--marketing-bg': colors.bgApp, '--marketing-card': colors.bgPanel, '--marketing-track': colors.bgSub,
    '--marketing-line': colors.borderStrong, '--marketing-text': colors.textPrimary,
    '--marketing-muted': colors.textSecondary, '--marketing-green': colors.green,
    '--marketing-blue': colors.blue, '--marketing-accent': colors.bgAccent,
  };

  return <main className="marketing-panel" style={theme}>
    <div className="marketing-container">
      <header className="marketing-header">
        <div><h1>Marketing</h1><p>Conversaciones, primeras entregas y recompra</p></div>
        <label className="marketing-period">Período
          <select value={days} onChange={event => setDays(Number(event.target.value))}>
            {[7, 30, 90].map(value => <option key={value} value={value}>Últimos {value} días</option>)}
          </select>
        </label>
      </header>
      {!current && <p role="status" className="marketing-card marketing-report">Cargando métricas…</p>}
      {current?.error && <div className="marketing-card marketing-report" role="alert">
        <p>No fue posible cargar las métricas.</p><button type="button" onClick={() => setReload(value => value + 1)}>Reintentar</button>
      </div>}
      {data && <>
        <p className="marketing-range">{formatDate(data.start)} al {formatDate(data.end)} · Hora de Chile</p>
        <div className="marketing-metrics">
          <Metric label="Contactos que escribieron" value={number.format(metrics.contacts)} detail={`${number.format(metrics.existingCustomers)} ya eran clientes`} />
          <Metric label="Leads que escribieron" value={number.format(metrics.leads)} detail={`${number.format(metrics.newLeads)} escribieron por primera vez`} />
          <Metric label="Nuevos clientes" value={number.format(metrics.converted)} detail="Primera entrega, pagada o pendiente" accent />
          <Metric label="Tasa de conversión" value={rate(metrics.converted, metrics.leads)} detail="Primeras entregas ÷ leads" />
          <Metric label="Clientes que recompraron" value={number.format(metrics.repeatBuyers)} detail="Ya eran clientes cuando escribieron y recibieron otro pedido en el período" />
        </div>
        {!metrics.contacts ? <p className="marketing-card marketing-report" role="status">No hay mensajes entrantes en este período.</p> : <>
          <div className="marketing-columns">
            <section className="marketing-card marketing-report">
              <h2>Embudo de conversión</h2>
              <p>Contactos sin una entrega previa al momento de escribir durante el período.</p>
              <ol className="marketing-stages">
                {funnel.map(([label, count], index) => <li key={label}>
                  <div><span>{label}</span><strong>{number.format(count)} <small>{rate(count, metrics.leads)}</small></strong></div>
                  <Bar count={count} total={metrics.leads} converted={index === 2} />
                </li>)}
              </ol>
            </section>
            <section className="marketing-card marketing-report">
              <h2>Etapa actual de los leads</h2>
              <p>Una etapa por lead, tomada de su último chat con mensaje recibido en el período. La primera entrega tiene prioridad.</p>
              <ul className="marketing-stages marketing-stages-compact">
                {data.stages.map(stage => <li key={stage.key}>
                  <div><span>{stage.label}</span><strong>{number.format(stage.count)} <small>{rate(stage.count, metrics.leads)}</small></strong></div>
                  <Bar count={stage.count} total={metrics.leads} converted={stage.key === 'delivered'} />
                </li>)}
              </ul>
            </section>
          </div>
          <DailyTrend days={data.daily} />
          <div className="marketing-columns">
            <Breakdown title="Por canal" rows={data.channels} labels={CHANNELS} />
            <Breakdown title="Por origen" rows={data.sources} labels={SOURCES} />
          </div>
        </>}
      </>}
    </div>
  </main>;
}
