import { useState } from 'react';
import { api } from '../utils/api.js';

const PAGE_SIZE = 50;
const count = new Intl.NumberFormat('es-CL');
const date = new Intl.DateTimeFormat('es-CL', { dateStyle: 'long', timeZone: 'UTC' });

function exportPhones(coverage) {
  const lines = ['Teléfono;Tipo;Baja comercial', ...coverage.contacts.map(({ phone, type, optOut }) =>
    [phone, type === 'customer' ? 'Cliente' : 'Lead', optOut ? 'Sí' : 'No'].join(';'))];
  const url = URL.createObjectURL(new Blob(['\uFEFF', lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `telefonos-sin-campana-${coverage.weekStart}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function WeeklyCampaignCoverage({ colors }) {
  const [coverage, setCoverage] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);

  async function checkCoverage() {
    setLoading(true);
    setError('');
    setCoverage(null);
    try {
      const { data } = await api.get('/reengagement/campaigns/weekly-coverage');
      setCoverage(data);
      setPage(0);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo cargar la cobertura semanal.');
    } finally {
      setLoading(false);
    }
  }

  const total = coverage?.contacts.length ?? 0;
  const customers = coverage?.contacts.filter(contact => contact.type === 'customer').length ?? 0;
  const pageStart = page * PAGE_SIZE;
  const visible = coverage?.contacts.slice(pageStart, pageStart + PAGE_SIZE);

  return (
    <section aria-label="Cobertura semanal" style={{
      padding: '12px 16px', marginBottom: 12, border: `1px solid ${colors.border}`,
      borderRadius: 9, background: colors.bgCard, color: colors.textPrimary, fontSize: 12,
    }}>
      <button type="button" onClick={checkCoverage} disabled={loading}>
        {loading ? 'Consultando…' : coverage ? 'Actualizar teléfonos sin campaña' : 'Ver teléfonos sin campaña esta semana'}
      </button>
      {error && <p role="alert">{error}</p>}
      {coverage && <>
        <p role="status">
          <strong>{count.format(total)} teléfonos sin campaña</strong>
          {' · '}{count.format(customers)} clientes · {count.format(total - customers)} leads
        </p>
        <p style={{ color: colors.textSecondary }}>
          Desde el {date.format(new Date(`${coverage.weekStart}T00:00:00Z`))}, hora de Chile.
          {' '}{count.format(coverage.covered)} cubiertos, incluidos los pendientes de campañas activas.
          {coverage.uncertain > 0 && ` ${count.format(coverage.uncertain)} por confirmar quedaron fuera de esta lista.`}
        </p>
        {total > 0 && <>
          <button type="button" onClick={() => exportPhones(coverage)}>Descargar todos los teléfonos (CSV)</button>
          <table style={{ width: '100%', marginTop: 10, textAlign: 'left' }}>
            <thead><tr><th scope="col">Teléfono</th><th scope="col">Tipo</th><th scope="col">Baja comercial</th></tr></thead>
            <tbody>
              {visible.map(({ phone, type, optOut }) => <tr key={phone}>
                <td>{phone}</td><td>{type === 'customer' ? 'Cliente' : 'Lead'}</td><td>{optOut ? 'Sí' : '—'}</td>
              </tr>)}
            </tbody>
          </table>
          {total > PAGE_SIZE && <nav aria-label="Páginas de teléfonos" style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Anterior</button>
            <span>{pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, total)} de {count.format(total)}</span>
            <button type="button" disabled={pageStart + PAGE_SIZE >= total} onClick={() => setPage(page + 1)}>Siguiente</button>
          </nav>}
        </>}
      </>}
    </section>
  );
}
