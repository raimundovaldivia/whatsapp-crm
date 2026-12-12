import { useEffect, useState } from 'react';
import { api } from '../utils/api.js';

const initialFilters = { search: '', commune: '', zone: '', state: '', page: 1 };
const descriptions = { confirmed: 'Confirmada', suggested: 'Sugerida', unassigned: 'Sin zona' };
const number = new Intl.NumberFormat('es-CL');

export default function CustomerZoneDirectory({ colors }) {
  const [open, setOpen] = useState(false);
  const [filters, setFilters] = useState(initialFilters);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api.get('/dashboard/customer-zones', { params: filters, signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setData(data.data); })
      .catch(failure => {
        if (!controller.signal.aborted) setError(failure.response?.data?.error || 'No se pudieron cargar las zonas.');
      });
    return () => controller.abort();
  }, [open, filters, refresh]);

  async function save(request, success) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const { data } = await request();
      setMessage(success(data));
      setRefresh(current => current + 1);
    } catch (failure) {
      setError(failure.response?.data?.error || 'No se pudo guardar la zona.');
    } finally {
      setBusy(false);
    }
  }

  function filter(patch) {
    setFilters(current => ({ ...current, page: 1, ...patch }));
  }

  const style = { padding: '6px 9px', borderRadius: 7, border: `1px solid ${colors.border}`, color: colors.textPrimary, background: colors.bgPanel };
  const cell = { padding: '8px 10px', borderBottom: `1px solid ${colors.border}`, textAlign: 'left' };
  const pages = Math.max(1, Math.ceil((data?.total || 0) / (data?.pageSize || 30)));

  return (
    <section style={{ padding: 14, marginBottom: 16, borderRadius: 12, border: `1px solid ${colors.border}`, background: colors.bgPanel }}>
      <button type="button" style={style} aria-expanded={open} onClick={() => setOpen(value => !value)}>Zonas de todos los clientes</button>
      {open && <div style={{ display: 'grid', gap: 10, marginTop: 10, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 13 }}>
          <button type="button" style={style} disabled={busy} onClick={() => save(
            () => api.post('/dashboard/customer-zones/refresh'),
            result => `Se revisaron ${number.format(result.updated)} fichas y se guardaron las zonas disponibles.`
          )}>Calcular y guardar zonas</button>
          {data && <span>{number.format(data.summary.confirmed)} confirmadas · {number.format(data.summary.suggested)} sugeridas · {number.format(data.summary.unassigned)} sin zona</span>}
        </div>
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
        {!data && !error && <p role="status">Cargando zonas de clientes…</p>}
        {data && <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <input type="search" aria-label="Buscar cliente por nombre" placeholder="Buscar cliente" style={style}
              value={filters.search} maxLength={100} onChange={event => filter({ search: event.target.value })} />
            <select aria-label="Comuna del cliente" style={style} value={filters.commune} onChange={event => filter({ commune: event.target.value, zone: '' })}>
              <option value="">Todas las comunas</option><option value="unknown">Sin comuna</option>
              {data.deliveryZones.map(group => <option key={group.name}>{group.name}</option>)}
            </select>
            <select aria-label="Zona del cliente" style={style} value={filters.zone} onChange={event => filter({ zone: event.target.value })}>
              <option value="">Todas las zonas</option><option value="unknown">Sin zona</option>
              {data.deliveryZones.filter(group => !filters.commune || group.name === filters.commune).map(group => (
                <optgroup key={group.name} label={group.name}>
                  {group.sectors.map(zone => <option key={zone.id} value={zone.id}>{zone.name}</option>)}
                </optgroup>
              ))}
            </select>
            <select aria-label="Estado de la zona" style={style} value={filters.state} onChange={event => filter({ state: event.target.value })}>
              <option value="">Todos los estados</option>
              {Object.entries(descriptions).map(([state, title]) => <option key={state} value={state}>{title}</option>)}
            </select>
          </div>
          {data.customers.length ? <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead><tr>{['Cliente', 'Comuna', 'Zona', 'Estado', ''].map(label => <th key={label} scope="col" style={cell}>{label}</th>)}</tr></thead>
              <tbody>{data.customers.map(customer => <tr key={customer.id}>
                <td style={cell}>{customer.name}</td><td style={cell}>{customer.commune || 'Sin comuna'}</td>
                <td style={cell}>{customer.zone?.name || '—'}</td><td style={cell}>{descriptions[customer.state]}</td>
                <td style={cell}>{customer.state === 'suggested' && <button type="button" style={style} disabled={busy}
                  onClick={() => save(() => api.patch(`/dashboard/customer-zones/${customer.id}`, { zoneId: customer.zone.id }), () => 'Zona confirmada.')}>Confirmar</button>}</td>
              </tr>)}</tbody>
            </table>
          </div> : <p>No hay clientes con estos filtros.</p>}
          {pages > 1 && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" style={style} disabled={filters.page <= 1} onClick={() => filter({ page: filters.page - 1 })}>Anterior</button>
            <span>{filters.page} de {pages}</span>
            <button type="button" style={style} disabled={filters.page >= pages} onClick={() => filter({ page: filters.page + 1 })}>Siguiente</button>
          </div>}
        </>}
      </div>}
    </section>
  );
}
