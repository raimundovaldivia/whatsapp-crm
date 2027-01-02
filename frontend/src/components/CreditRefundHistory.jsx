import { useState } from 'react';
import { api } from '../utils/api.js';

const clp = value => Number(value).toLocaleString('es-CL', { style:'currency', currency:'CLP' });
const methods = { transferencia: 'Transferencia', efectivo: 'Efectivo', otro: 'Otro' };
const extensions = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export function CreditRefundReceipt({ id, buttonStyle }) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  async function download() {
    setDownloading(true);
    setError('');
    try {
      const { data } = await api.get(`/payment-proofs/accounts/refunds/${id}/receipt`, { responseType:'blob' });
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = url;
      link.download = `comprobante-devolucion-${id}.${extensions[data.type] || 'bin'}`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      setError('No se pudo descargar el comprobante.');
    } finally {
      setDownloading(false);
    }
  }
  return <>
    <button type="button" style={buttonStyle} disabled={downloading} onClick={download}>
      {downloading ? 'Descargando…' : 'Comprobante de devolución'}
    </button>
    {error && <small role="alert">{error}</small>}
  </>;
}

export function CreditRefundTable({ rows, colors, buttonStyle }) {
  if (!rows.length) return <p style={{ color:colors.textSecondary }}>No hay devoluciones registradas para esta vista.</p>;
  const cell = { textAlign:'left', padding:'8px', borderBottom:`1px solid ${colors.border}` };
  return <div style={{ overflowX:'auto' }}>
    <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'13px' }}>
      <thead><tr>
        {['Fecha', 'Cliente', 'Pedido de origen', 'Egreso', 'Medio', 'Responsable', 'Motivo', 'Comprobante'].map(label =>
          <th key={label} scope="col" style={cell}>{label}</th>
        )}
      </tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td style={cell}><time dateTime={row.refunded_on}>{row.refunded_on.split('-').reverse().join('/')}</time></td>
        <td style={cell}>{row.customer_name || 'Cliente'}</td>
        <td style={cell}>{row.order_label}</td>
        <td style={cell}>−{clp(row.amount)}</td>
        <td style={cell}>{methods[row.method]}</td>
        <td style={cell}>{row.responsible_name}</td>
        <td style={cell}>{row.reason}</td>
        <td style={cell}>{row.has_receipt ? <CreditRefundReceipt id={row.id} buttonStyle={buttonStyle} /> : '—'}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}
