import CustomerZoneDirectory from './CustomerZoneDirectory.jsx';
import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../utils/api.js';
import { useTheme } from '../theme.js';

const number = new Intl.NumberFormat('es-CL', { maximumFractionDigits: 1 });
const currency = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });
const day = date => date?.split('-').reverse().join('/') || '—';
const genderLabels = { woman: 'Mujeres', man: 'Hombres', nonbinary: 'No binarias', other: 'Otra identidad', undisclosed: 'Prefieren no responder', unknown: 'Sin dato' };

function DataTable({ columns, rows, empty, colors }) {
  if (!rows.length) return <p style={{ color: colors.textSecondary, margin: 0 }}>{empty}</p>;
  const cell = { padding: '9px 12px', borderBottom: `1px solid ${colors.border}`, textAlign: 'left' };
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead><tr>{columns.map(label => <th key={label} scope="col" style={{ ...cell, color: colors.textSecondary, whiteSpace: 'nowrap' }}>{label}</th>)}</tr></thead>
        <tbody>
          {rows.map(({ key, values }) => <tr key={key}>{values.map((value, index) => <td key={columns[index]} style={cell}>{value}</td>)}</tr>)}
        </tbody>
      </table>
    </div>
  );
}

export default function CustomerStatisticsPanel({ embedded = false }) {
  const { colors } = useTheme();
  const [days, setDays] = useState('30');
  const [commune, setCommune] = useState('');
  const [zone, setZone] = useState('');
  const [clientType, setClientType] = useState('');
  const [favoriteDraft, setFavoriteDraft] = useState('');
  const [favoriteQuery, setFavoriteQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api.get('/dashboard/customers', {
      params: { days, commune, zone, clientType, favoriteQuery },
      signal: controller.signal,
    }).then(response => {
      if (!controller.signal.aborted) setData(response.data.data);
    }).catch(error => {
      if (!controller.signal.aborted) setError(error.response?.data?.error || 'No se pudieron cargar las estadísticas.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [days, commune, zone, clientType, favoriteQuery, refresh]);

  const field = { display: 'grid', gap: 4, fontSize: 12, color: colors.textSecondary };
  const control = { padding: '7px 10px', border: `1px solid ${colors.border}`, borderRadius: 8, background: colors.bgPanel, color: colors.textPrimary };
  const panel = { padding: 16, background: colors.bgPanel, border: `1px solid ${colors.border}`, borderRadius: 12, minWidth: 0 };
  const heading = { margin: '0 0 10px', fontSize: 15 };
  const totals = data?.totals;
  return (
    <div style={embedded ? { minWidth: 0 } : { flex: 1, minHeight: 0, overflow: 'auto', padding: '20px 24px', background: colors.bg, color: colors.textPrimary }}>
      <div style={{ display: 'flex', alignItems: 'end', flexWrap: 'wrap', gap: 12, marginBottom: 18 }}>
        <label style={field}>Período
          <select style={control} value={days} onChange={event => setDays(event.target.value)}>
            {[7, 30, 90, 365].map(period => <option key={period} value={period}>Últimos {period} días</option>)}
          </select>
        </label>
        <label style={field}>Comuna
          <select style={control} value={commune} onChange={event => { setCommune(event.target.value); setZone(''); }}>
            <option value="">Todas</option><option>La Serena</option><option>Coquimbo</option><option value="unknown">Sin comuna</option>
          </select>
        </label>
        <label style={field}>Zona
          <select style={control} value={zone} onChange={event => setZone(event.target.value)}>
            <option value="">Todas</option><option value="unknown">Sin zona</option>
            {(data?.deliveryZones || []).filter(group => !commune || group.name === commune).map(group => (
              <optgroup key={group.name} label={group.name}>
                {group.sectors.map(sector => <option key={sector.id} value={sector.id}>{sector.name}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <label style={field}>Tipo de cliente
          <select style={control} value={clientType} onChange={event => setClientType(event.target.value)}>
            <option value="">Todos</option><option value="personal">Particulares</option><option value="empresa">Empresas</option><option value="unknown">Sin clasificar</option>
          </select>
        </label>
        <form style={{ display: 'flex', alignItems: 'end', gap: 6 }} onSubmit={event => {
          event.preventDefault();
          setFavoriteQuery(favoriteDraft.trim());
        }}>
          <label style={field}>Producto habitual para recompra
            <input style={control} value={favoriteDraft} maxLength={80}
              onChange={event => setFavoriteDraft(event.target.value)} placeholder="Ej. caja XL" />
          </label>
          <button type="submit" style={control}>Filtrar</button>
        </form>
        <button type="button" style={{ ...control, display: 'inline-flex', gap: 6, alignItems: 'center' }} disabled={loading} onClick={() => setRefresh(value => value + 1)}>
          <RefreshCw size={14} /> Actualizar
        </button>
      </div>
      <CustomerZoneDirectory colors={colors} />
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status" style={{ color: colors.textSecondary }}>Cargando estadísticas de clientes…</p>}
      {!loading && !error && totals && (
        <div style={{ display: 'grid', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 12 }}>
            {[
              ['Clientes con compra', number.format(totals.customers)],
              ['Clientes nuevos', number.format(totals.newCustomers)],
              ['Clientes recurrentes', number.format(totals.returningCustomers)],
              ['Pedidos', number.format(totals.orders)],
              ['Total de pedidos', currency.format(totals.revenue)],
              ['Ticket promedio', currency.format(totals.averageTicket)],
              ['Mediana entre compras', data.medianInterval === null ? '—' : `${number.format(data.medianInterval)} días`],
            ].map(([label, value]) => (
              <div key={label} style={panel}>
                <div style={{ fontSize: 12, color: colors.textSecondary }}>{label}</div>
                <strong style={{ display: 'block', marginTop: 4, fontSize: 20 }}>{value}</strong>
              </div>
            ))}
          </div>
          <small style={{ color: colors.textSecondary }}>
            {day(data.from)} al {day(data.to)} · Un cliente es nuevo si hizo su primera compra registrada en el período.
            {totals.anonymousOrders > 0 && ` Hay ${number.format(totals.anonymousOrders)} pedidos sin teléfono que solo cuentan en los totales de pedidos.`}
          </small>

          <section style={panel}>
            <h2 style={heading}>Pedidos por comuna y zona</h2>
            <DataTable colors={colors} empty="No hay pedidos para estos filtros."
              columns={['Comuna', 'Zona', 'Clientes', 'Nuevos', 'Recurrentes', 'Pedidos', 'Con zona sugerida', 'Total', 'Ticket promedio', 'Entregados', 'Con 2+ intentos', 'Producto más pedido']}
              rows={data.zones.map(row => ({ key: `${row.commune}:${row.zone}`, values: [
                row.commune, row.zone, row.customers, row.newCustomers, row.returningCustomers,
                row.orders, row.suggestedZoneOrders ?? 0, currency.format(row.revenue), currency.format(row.averageTicket), row.delivered, row.multipleAttempts, row.favorite || '—',
              ] }))}
            />
          </section>

          <section style={panel}>
            <h2 style={heading}>Productos más pedidos</h2>
            <DataTable colors={colors} empty="No hay productos para estos filtros."
              columns={['Producto', 'Pedidos', 'Unidades del formato']}
              rows={data.products.map(row => ({ key: row.name, values: [row.name, row.orders, number.format(row.units)] }))}
            />
          </section>

          {Object.values(data.demographics).some(Boolean) && (
            <section style={panel}>
              <h2 style={heading}>Género informado por clientes con compra</h2>
              <DataTable colors={colors} columns={['Respuesta', 'Clientes']} rows={Object.entries(data.demographics)
                .map(([key, value]) => ({ key, values: [genderLabels[key], number.format(value)] }))} />
              <p style={{ color: colors.textSecondary, fontSize: 12 }}>Usa las respuestas voluntarias registradas en Clientes. Las empresas se excluyen de este conteo.</p>
            </section>
          )}

          <section style={panel}>
            <h2 style={heading}>Recompras próximas o atrasadas ({number.format(data.dueCount)})</h2>
            {favoriteQuery && <p style={{ fontSize: 12, color: colors.textSecondary }}>Producto habitual filtrado por «{favoriteQuery}».</p>}
            <p style={{ color: colors.textSecondary, fontSize: 12 }}>Estimaciones a partir del historial, hasta tres días antes de la próxima compra. Se excluyen clientes con pedido vigente o que pidieron dejar de recibir mensajes.</p>
            <DataTable colors={colors} empty="No hay clientes próximos a recomprar con estos filtros."
              columns={['Cliente', 'Comuna', 'Zona', 'Producto habitual', 'Última compra', 'Próxima compra estimada', 'Cada cuánto compra']}
              rows={data.due.map((row, index) => ({ key: index, values: [
                row.name, row.commune || 'Sin comuna', row.zone || 'Sin zona', row.favorite || '—',
                day(row.lastPurchase), day(row.nextPurchase), `${number.format(row.intervalDays)} días`,
              ] }))}
            />
            {data.dueCount > data.due.length && <small>Se muestran las 30 fechas más antiguas.</small>}
          </section>
        </div>
      )}
    </div>
  );
}
