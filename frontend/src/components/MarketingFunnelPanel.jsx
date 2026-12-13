import { lazy, Suspense, useEffect, useState } from 'react';

const RepurchaseDashboard = lazy(() => import('./RepurchaseDashboard.jsx'));
const CustomerStatisticsPanel = lazy(() => import('./CustomerStatisticsPanel.jsx'));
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

function EggLifetime({ eggs, source, setSource, type, setType }) {
  const types = [['all', 'Todos'], ['personal', 'Personas naturales'], ['empresa', 'Empresas'], ['unknown', 'Sin clasificar']];
  const segment = eggs[source]?.[type] ?? eggs.history[type];
  const recovered = segment.recovery ?? { count: 0, days: 0 };
  const { all, complete } = segment;
  const average = (a, b) => b ? multiple.format(a / b) : '—';
  const rows = [['Total del grupo', all], ['Una compra', segment.once], ['Dos o más compras', segment.repeat], ['Cantidad completa', complete]];
  return <section className="marketing-card marketing-report">
    <h2>Solo huevos · Valor acumulado</h2>
    <div style={{display:'flex', flexWrap:'wrap', gap:12}}>
      <label className="marketing-period">Grupo
        <select value={source} onChange={e => setSource(e.target.value)}>
          <option value="history">Histórico hasta la fecha de cierre</option>
          {eggs.recent && <option value="recent">Primera compra en el período</option>}
          <option value="ads">Nuevos clientes de Meta del período</option>
        </select>
      </label>
      <label className="marketing-period">Tipo de cliente
        <select value={type} onChange={e => setType(e.target.value)}>
          {types.map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </label>
    </div>
    {eggs.recent && <div className="marketing-table-scroll"><table>
      <thead><tr><th>Comparación</th><th>Clientes</th><th>Huevos por cliente</th><th>LTV en ventas</th></tr></thead>
      <tbody>{[['Histórico al cierre', eggs.history[type].all], ['Primera compra en el período', eggs.recent[type].all]].map(([label, row]) =>
        <tr key={label}><th scope="row">{label}</th><td>{number.format(row.customers)}</td>
          <td>{average(row.units, row.customers)}{row.missing > 0 && ' (parcial)'}</td>
          <td>{row.customers ? money.format(row.revenue / row.customers) : '—'}</td></tr>)}</tbody>
    </table></div>}
    <p>El detalle corresponde al grupo elegido. Las compras se agrupan por fecha de pedido y se acumulan hasta el cierre seleccionado. Los clientes recientes han tenido menos tiempo para recomprar.</p>
    <p>Compradores identificados que solo pidieron huevos en sus compras pagadas o entregadas con total positivo. Se excluyen historiales sin detalle de productos o con montos desconocidos. Meta incluye nuevos clientes con primera entrega atribuida en el período.</p>
    <div className="marketing-metrics marketing-acquisition-metrics">
      <Metric label="LTV en huevos por cliente" value={average(all.units, all.customers)} detail={number.format(all.units) + ' huevos contabilizados · ' + number.format(all.customers) + ' clientes'} accent />
      <Metric label="Huevos por pedido" value={average(all.units, all.orders)} detail={number.format(all.orders) + ' pedidos'} />
      <Metric label="LTV en ventas" value={all.customers ? money.format(all.revenue / all.customers) : '—'} detail={money.format(all.revenue) + ' en pedidos'} />
      <Metric label="Clientes que recompraron" value={rate(segment.repeat.customers, all.customers)} detail={number.format(segment.repeat.customers) + ' con dos o más compras'} />
    </div>
    {all.missing > 0 && <p role="status">Conteo parcial · {all.missing} líneas sin cantidad verificable en {all.customers - complete.customers} clientes. La fila «Cantidad completa» incluye solo historiales con todas las unidades conocidas.</p>}
    <div className="marketing-table-scroll"><table>
      <thead><tr><th>Historial</th><th>Clientes</th><th>Pedidos</th><th>Huevos</th><th>Huevos por pedido</th><th>Huevos por cliente</th><th>Ventas</th><th>LTV en ventas</th></tr></thead>
      <tbody>{rows.map(([label, g]) => <tr key={label}>
        <th scope="row">{label}</th><td>{number.format(g.customers)}</td><td>{number.format(g.orders)}</td><td>{number.format(g.units)}</td>
        <td>{average(g.units, g.orders)}</td><td>{average(g.units, g.customers)}</td><td>{money.format(g.revenue)}</td><td>{g.customers ? money.format(g.revenue / g.customers) : '—'}</td>
      </tr>)}</tbody>
    </table></div>
    {eggs.recent && <>
      <h3>Recuperación del CAC · Simulación</h3>
      <div className="marketing-metrics marketing-acquisition-metrics">
        <Metric label="Clientes que cubrieron el CAC" value={rate(recovered.count, complete.customers)}
          detail={recovered.count + ' de ' + complete.customers + ' con cantidades completas'} />
        <Metric label="Tiempo promedio hasta recuperar el CAC" value={recovered.count ? average(recovered.days, recovered.count) + ' días' : '—'}
          detail="Solo quienes lo cubrieron · Primera compra = día 0" />
      </div>
      <p>Desde la primera compra hasta acumular $11.000 en ventas menos $150 por huevo, con IVA incluido. Se usan fechas de pedido y el estado de pago actual. No se descuentan despacho ni otros gastos. No mide la fecha de cobro.</p>
    </>}
    <h3>Adquisición por huevo</h3>
    <div className="marketing-metrics marketing-acquisition-metrics">
      {[11000, 12000].map(cac => <Metric key={cac} label={'CAC supuesto de ' + money.format(cac)}
        value={all.units ? '$' + average(cac * all.customers, all.units) + ' por huevo' : '—'}
        detail={all.customers ? 'LTV/CAC · ' + average(all.revenue, all.customers * cac) + '× en ventas' : 'Sin compradores'} />)}
    </div>
    <p>El costo por huevo divide el CAC por los huevos acumulados por cliente hasta el cierre. Si faltan unidades, puede estar sobreestimado. Las ventas incluyen los cargos del pedido y no descuentan costos.</p>
  </section>;
}

function LifetimeReport({ lifetime, spend, recent }) {
  const types = [['personal', 'Personas naturales'], ['empresa', 'Empresas'], ['unknown', 'Sin clasificar']];
  const groups = [['history', 'Histórico'], ['ads', 'Meta del período']].flatMap(([key, name]) => [
    [name + ' · Total', lifetime[key]],
    ...types.filter(([type]) => lifetime.segments?.[type])
      .map(([type, label]) => [name + ' · ' + label, lifetime.segments[type][key]]),
  ]);
  if (recent) groups.splice(4, 0, ['Primera entrega del período · Total', recent.all],
    ...types.map(([key, label]) => ['Primera entrega del período · ' + label, recent[key]]));
  return <>
    <h2>Valor acumulado por cliente (LTV)</h2>
    <p>Ventas entregadas hasta el cierre ÷ compradores identificados, incluidas las recompras y entregas pendientes de pago. El histórico incluye todas las entregas al cierre. El período identifica primeras entregas y nuevos clientes atribuidos a Meta. Los clientes recientes han tenido menos tiempo para volver a comprar.</p>
    <div className="marketing-table-scroll">
      <table>
        <thead><tr><th>Grupo</th><th>Clientes</th><th>Entregas</th><th>Ventas conocidas</th><th>LTV</th><th>Con CAC $11.000</th><th>Con CAC $12.000</th><th>Con CAC de Meta</th></tr></thead>
        <tbody>{groups.map(([label, group]) => {
          const ltv = group.customers ? group.revenue / group.customers : null;
          const ratio = cac => ltv != null && cac > 0 ? multiple.format(ltv / cac) + '×' : '—';
          return <tr key={label}>
            <th scope="row">{label}</th>
            <td>{number.format(group.customers)}</td><td>{number.format(group.deliveries)}</td>
            <td>{money.format(group.revenue)}</td>
            <td>{ltv == null ? '—' : money.format(ltv)}{group.missing > 0 && <small> · Parcial ({group.missing} sin monto)</small>}</td>
            <td>{ratio(11000)}</td><td>{ratio(12000)}</td>
            <td>{group === lifetime.ads && group.customers ? ratio(spend / group.customers) : '—'}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    <p>Si faltan montos, el promedio y sus múltiplos son parciales. LTV/CAC indica pesos vendidos por peso de adquisición. Faltan descontar costos de producto y despacho para evaluar rentabilidad. El tipo corresponde a la ficha actual del cliente. El CAC de Meta solo se muestra en el total porque el gasto de la cuenta no está separado por tipo de cliente.</p>
  </>;
}

function AcquisitionReport({ acquisition, lifetime, recent, start, end }) {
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
    {lifetime && <LifetimeReport recent={recent} lifetime={lifetime} spend={spend} />}
    {meta && meta.spend === null && <label className="marketing-period marketing-manual-spend">
      Gasto del período en CLP
      <input inputMode="numeric" value={manualSpend} onChange={event => setManualSpend(event.target.value.replace(/[^0-9]/g, '').slice(0, 12))} placeholder="Ingresar monto" />
    </label>}
    {meta?.currency && meta.currency !== 'CLP' && <p>Meta reporta el gasto en {meta.currency}. Ingresa su equivalente en CLP para calcular el retorno.</p>}
    {!completeRevenue && <p>Faltan montos en algunas primeras entregas atribuidas a Meta. El ROAS estará disponible cuando estén registrados.</p>}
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

export default function MarketingFunnelPanel({ initialPeriod = '30', showRepurchase = false, showCustomerStatistics = false, canSendFollowup = false }) {
  const { colors } = useTheme();
  const [selectedSection, setSection] = useState('acquisition');
  const section = selectedSection === 'customers' && !showCustomerStatistics ? 'acquisition' : selectedSection;
  const [source, setSource] = useState('history');
  const [type, setType] = useState('all');
  const [period, setPeriod] = useState(initialPeriod);
  const [custom, setCustom] = useState(false);
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Santiago' }).format(new Date());
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const invalid = !from || !to || from > to || to > today || Date.parse(to) - Date.parse(from) >= 90 * 86400000;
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
          <select value={custom ? "custom" : period} onChange={event => { const value = event.target.value; setCustom(value === "custom"); if (value !== "custom") setPeriod(value); }}>
            <option value="week">Esta semana (domingo a hoy)</option>
            <option value="1">Hoy</option>
            {[3, 7, 14, 30, 60, 90].map(value => <option key={value} value={value}>Últimos {value} días</option>)}
            <option value="custom">Elegir fechas</option>
          </select>
        </label>}
      </header>
      {section === 'acquisition' && <form className="marketing-period" style={{display:'flex', flexWrap:'wrap', gap:10, marginBottom:12}}
        onSubmit={event => { event.preventDefault(); if (custom && invalid) return; if (custom) setPeriod({ from, to }); setReload(n => n + 1); }}>
        {custom && <>
          <label>Desde <input type="date" required max={today} value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label>Hasta <input type="date" required max={today} value={to} onChange={e => setTo(e.target.value)} /></label>
          {invalid && <span role="alert">Elige hasta 90 días, sin fechas futuras.</span>}
        </>}
        <button type="submit" disabled={custom && invalid}>{custom ? 'Aplicar fechas' : 'Actualizar'}</button>
      </form>}
      {(showRepurchase || showCustomerStatistics) && <nav aria-label="Secciones del Dashboard" className="repurchase-nav">
        <button type="button" aria-pressed={section === 'acquisition'} onClick={() => setSection('acquisition')}>Adquisición</button>
        {showRepurchase && <button type="button" aria-pressed={section === 'repurchase'} onClick={() => setSection('repurchase')}>Recompra</button>}
        {showCustomerStatistics && <button type="button" aria-pressed={section === 'customers'} onClick={() => setSection('customers')}>Clientes y zonas</button>}
      </nav>}
      {section === 'repurchase' && <Suspense fallback={<p role="status">Cargando recompra…</p>}>
        <RepurchaseDashboard canSendFollowup={canSendFollowup} />
      </Suspense>}
      {section === 'customers' && <Suspense fallback={<p role="status">Cargando clientes y zonas…</p>}>
        <CustomerStatisticsPanel embedded />
      </Suspense>}
      {section === 'acquisition' && <>
      {!current && <p role="status" className="marketing-card marketing-report">Cargando métricas…</p>}
      {current?.error && <div className="marketing-card marketing-report" role="alert">
        <p>No fue posible cargar las métricas.</p><button type="button" onClick={() => setReload(value => value + 1)}>Reintentar</button>
      </div>}
      {data && <>
        <p className="marketing-range">{data.start.split("-").reverse().join("/")} al {data.end.split("-").reverse().join("/")} · Hora de Chile</p>
        <div className="marketing-metrics">
          <Metric label="Contactos que escribieron" value={number.format(metrics.contacts)} detail={`${number.format(metrics.existingCustomers)} ya eran clientes`} />
          <Metric label="Leads que escribieron" value={number.format(metrics.leads)} detail={`${number.format(metrics.newLeads)} escribieron por primera vez`} />
          <Metric label="Nuevos clientes" value={number.format(metrics.converted)} detail="Primera entrega, pagada o pendiente" accent />
          <Metric label="Tasa de conversión" value={rate(metrics.converted, metrics.leads)} detail="Primeras entregas ÷ leads" />
          <Metric label="Clientes que recompraron" value={number.format(metrics.repeatBuyers)} detail="Ya eran clientes cuando escribieron y recibieron otro pedido en el período" />
        </div>
        {data.eggs && <EggLifetime eggs={data.eggs} source={source} setSource={setSource} type={type} setType={setType} />}
        {data.acquisition && <AcquisitionReport recent={data.recent} key={`${data.start}:${data.end}`} lifetime={data.lifetime} acquisition={data.acquisition} start={data.start} end={data.end} />}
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
              <p>Una etapa por lead, tomada de su último chat con mensaje recibido en el período. La primera entrega tiene prioridad. Las etapas del chat muestran el estado actual.</p>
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
