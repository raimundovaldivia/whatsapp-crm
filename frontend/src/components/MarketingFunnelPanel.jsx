import { lazy, Suspense, useEffect, useState } from 'react';

const RepurchaseDashboard = lazy(() => import('./RepurchaseDashboard.jsx'));
import { useTheme } from '../theme.js';
import { dashboardAPI, metaAPI } from '../utils/api.js';
import './MarketingFunnelPanel.css';

const number = new Intl.NumberFormat('es-CL');
const money = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 });
const multiple = new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 });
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

function AcquisitionReport({ acquisition, start, end }) {
  const [meta, setMeta] = useState(null);
  const [manualSpend, setManualSpend] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    metaAPI.insights({ since: start, until: end }, controller.signal)
      .then(({ insights }) => {
        if (controller.signal.aborted) return;
        const amount = insights?.spend == null || insights.spend === '' ? NaN : Number(insights.spend);
        const spend = insights?.account_currency === 'CLP' && Number.isFinite(amount) && amount >= 0 ? amount : null;
        setMeta({ spend, account: insights?.account_name, currency: insights?.account_currency });
      })
      .catch(() => { if (!controller.signal.aborted) setMeta({ spend: null }); });
    return () => controller.abort();
  }, [start, end]);

  const { all, ads } = acquisition;
  const spend = meta?.spend ?? (manualSpend ? Number(manualSpend) : null);
  const ticket = group => group.ordersWithAmount ? money.format(group.revenue / group.ordersWithAmount) : '—';
  const revenue = ads.converted && !ads.ordersWithAmount ? '—' : money.format(ads.revenue);
  const completeRevenue = ads.converted === ads.ordersWithAmount;
  const cost = count => spend != null && count ? money.format(spend / count) : '—';

  return <section className="marketing-card marketing-report">
    <h2>Rendimiento de nuevos leads</h2>
    <p>Personas que escribieron por primera vez en el período y aún no habían recibido un pedido. Las ventas consideran la primera entrega, aunque siga pendiente de pago.</p>
    <div className="marketing-metrics marketing-acquisition-metrics">
      <Metric label="Ticket promedio de nuevos leads" value={ticket(all)} detail={`${number.format(all.ordersWithAmount)} primeras entregas con monto`} />
      <Metric label="Nuevos leads de Meta" value={number.format(ads.leads)} detail={`${number.format(ads.converted)} con primera entrega · ${rate(ads.converted, ads.leads)} de conversión`} />
      <Metric label="Ticket promedio desde Meta" value={ticket(ads)} detail={`${number.format(ads.ordersWithAmount)} primeras entregas con monto`} />
      <Metric label="Ventas de primeras entregas desde Meta" value={revenue} detail={`${number.format(ads.ordersWithAmount)} de ${number.format(ads.converted)} entregas con monto`} accent />
      <Metric label="Gasto en Meta" value={spend == null ? '—' : money.format(spend)} detail={meta?.spend != null ? (meta.account || 'Cuenta publicitaria conectada') : manualSpend ? 'Monto ingresado para este cálculo' : meta ? 'Sin gasto disponible en CLP' : 'Consultando Meta…'} />
      <Metric label="Costo por nuevo lead de Meta" value={cost(ads.leads)} detail="Gasto ÷ nuevos leads atribuidos" />
      <Metric label="Costo por nuevo cliente de Meta" value={cost(ads.converted)} detail="Gasto ÷ nuevos leads con primera entrega" />
      <Metric label="ROAS de primeras entregas" value={spend > 0 && completeRevenue ? `${multiple.format(ads.revenue / spend)}×` : '—'} detail="Ventas atribuidas ÷ gasto total de la cuenta" />
    </div>
    {meta && meta.spend === null && <label className="marketing-period marketing-manual-spend">
      Gasto del período en CLP
      <input inputMode="numeric" value={manualSpend} onChange={event => setManualSpend(event.target.value.replace(/[^0-9]/g, '').slice(0, 12))} placeholder="Ingresar monto" />
    </label>}
    {meta?.currency && meta.currency !== 'CLP' && <p>Meta reporta el gasto en {meta.currency}. Ingresa su equivalente en CLP para calcular el retorno.</p>}
    {!completeRevenue && <p>Faltan montos en algunas primeras entregas atribuidas a Meta. El ROAS estará disponible cuando estén registrados.</p>}
  </section>;
}

const responseDate = new Intl.DateTimeFormat('es-CL', {
  dateStyle: 'short', timeZone: 'America/Santiago',
});

function CustomerFeedbackReport({ start, end }) {
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    dashboardAPI.getCustomerFeedback(start, end, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult(data); })
      .catch(() => { if (!controller.signal.aborted) setResult({ error: true }); });
    return () => controller.abort();
  }, [start, end, attempt]);

  const summary = result?.summary;
  const replies = result?.feedback?.filter(entry => entry.status === 'replied') || [];
  return <section className="marketing-card marketing-report" aria-labelledby="customer-feedback-heading">
    <h2 id="customer-feedback-heading">Encuesta de primera compra</h2>
    <p>Resultados de las encuestas enviadas en el período seleccionado.</p>
    {!result && <p role="status">Cargando encuestas.</p>}
    {result?.error && <div role="alert">
      <p>No fue posible cargar las encuestas.</p>
      <button type="button" onClick={() => { setResult(null); setAttempt(value => value + 1); }}>Reintentar</button>
    </div>}
    {summary && <div className="marketing-metrics marketing-acquisition-metrics">
      <Metric label="Enviadas" value={number.format(summary.sent)} detail={`${number.format(summary.awaiting)} sin respuesta`} />
      <Metric label="Respuestas" value={number.format(summary.responses)} detail={`${rate(summary.responses, summary.sent)} de participación`} />
      <Metric label="Nota promedio" value={summary.average_score == null ? '—' : `${multiple.format(summary.average_score)}/5`} detail={`${number.format(summary.scored)} respuestas con nota`} accent />
      <Metric label="Evaluaciones negativas" value={number.format(summary.negative)} detail="Notas de 1 a 3 o comentarios negativos" />
    </div>}
    {!!replies.length && <div className="marketing-table-scroll">
      <table aria-label="Evaluaciones de primera compra">
        <thead><tr>
          <th scope="col">Fecha</th><th scope="col">Cliente / pedido</th><th scope="col">Evaluación</th><th scope="col">Comentario</th>
        </tr></thead>
        <tbody>{replies.map(entry => <tr key={entry.id}>
          <td>{responseDate.format(new Date(entry.replied_at))}</td>
          <th scope="row">{entry.customer_name || entry.customer_phone}{entry.order_label && <small> · {entry.order_label}</small>}</th>
          <td>{entry.score != null ? `${entry.score}/5` : entry.sentiment === 'negative' ? 'Negativa' : 'Positiva'}</td>
          <td style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{entry.feedback_text}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {summary && summary.responses > replies.length && <p>Se muestran las {replies.length} respuestas más recientes de {summary.responses}.</p>}
    {summary?.responses === 0 && <p role="status">Aún no hay respuestas registradas para este período.</p>}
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

export default function MarketingFunnelPanel({ initialPeriod = '30', showRepurchase = false, canSendFollowup = false }) {
  const { colors } = useTheme();
  const [section, setSection] = useState('acquisition');
  const [period, setPeriod] = useState(initialPeriod);
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (section !== 'acquisition') return;
    const controller = new AbortController();
    dashboardAPI.getMarketingFunnel(period, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult({ period, reload, data }); })
      .catch(() => { if (!controller.signal.aborted) setResult({ period, reload, error: true }); });
    return () => controller.abort();
  }, [period, reload, section]);

  const current = result?.period === period && result.reload === reload ? result : null;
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
        <div><h1>Dashboard</h1><p>Conversaciones, primeras entregas y recompra</p></div>
        {section === 'acquisition' && <label className="marketing-period">Período
          <select value={period} onChange={event => setPeriod(event.target.value)}>
            <option value="week">Esta semana (domingo a hoy)</option>
            {[7, 30, 90].map(value => <option key={value} value={value}>Últimos {value} días</option>)}
          </select>
        </label>}
      </header>
      {showRepurchase && <nav aria-label="Secciones del Dashboard" className="repurchase-nav">
        <button type="button" aria-pressed={section === 'acquisition'} onClick={() => setSection('acquisition')}>Adquisición</button>
        <button type="button" aria-pressed={section === 'repurchase'} onClick={() => setSection('repurchase')}>Recompra</button>
      </nav>}
      {section === 'repurchase' ? <Suspense fallback={<p role="status">Cargando recompra…</p>}>
        <RepurchaseDashboard canSendFollowup={canSendFollowup} />
      </Suspense> : <>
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
        {data.acquisition && <AcquisitionReport key={`${data.start}:${data.end}`} acquisition={data.acquisition} start={data.start} end={data.end} />}
        <CustomerFeedbackReport key={`${data.start}:${data.end}`} start={data.start} end={data.end} />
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
      </>}
    </div>
  </main>;
}
