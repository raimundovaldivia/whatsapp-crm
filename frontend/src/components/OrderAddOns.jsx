import { useEffect, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { api } from '../utils/api.js';
import * as ui from '../ui.js';

const availableStatuses = new Set(['draft', 'sent', 'nuevo', 'por_despachar', 'asignado_ruta', 'no_entregado']);
const unpaidShopifyStatuses = new Set(['', 'pending', 'unpaid']);
const money = value => '$' + Number(value).toLocaleString('es-CL');
const emptyLine = () => ({ productId: '', quantity: 1 });

export function canAddToScheduledOrder(order) {
  const row = order.raw;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
  const status = order.source === 'bot' ? row.status : row.crm_status || 'nuevo';
  return order.phone !== '—' && order.items.length > 0 && String(row.delivery_date || '').slice(0, 10) >= today
    && availableStatuses.has(status) && !row.delivered_at && !row.payment_marked_at && row.payment_method !== 'mixto'
    && (order.source === 'bot' || (unpaidShopifyStatuses.has(String(row.financial_status || '').toLowerCase())
      && !row.raw_json?.cancelledAt && !['fulfilled', 'partial'].includes(String(row.fulfillment_status || '').toLowerCase())));
}

export default function OrderAddOns({ order, colors, onClose, onOpenOffer, onSaved }) {
  const [mode, setMode] = useState('offer');
  const [catalog, setCatalog] = useState(null);
  const [lines, setLines] = useState([{ id: 0, ...emptyLine() }]);
  const [nextLineId, setNextLineId] = useState(1);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api.get('/products/order-options', { params: { phone: order.phone }, signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) {
          setCatalog((data.products || []).filter(p => Number(p.stock) === -1 || Number(p.stock) > 0));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCatalog([]);
          setError('No se pudo cargar el catálogo. Cierra la ventana y vuelve a intentarlo.');
        }
      });
    return () => controller.abort();
  }, [order.phone]);

  function editLines(next) {
    setLines(next);
    setPreview(null);
    setError('');
  }

  function updateLine(id, fields) {
    editLines(lines.map(line => line.id === id ? { ...line, ...fields } : line));
  }

  const request = {
    source: order.source,
    id: order.rawId,
    mode,
    products: lines.map(({ productId, quantity }) => ({ productId, quantity: Number(quantity) })),
  };
  const ready = request.products.every(({ productId, quantity }) => {
    const item = catalog?.find(p => String(p.id) === productId);
    return item && Number.isInteger(quantity) && quantity >= 1 && quantity <= 1000 &&
      (Number(item.stock) === -1 || quantity <= Number(item.stock));
  });

  async function handleSubmit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (!preview) {
        const { data } = await api.post('/orders/add-on/preview', request);
        setPreview(data.data);
      } else if (mode === 'offer') {
        const { data } = await api.post('/orders/add-on/preview', request);
        if (data.data.signature !== preview.signature || data.data.message !== preview.message ||
            data.data.conversationId !== preview.conversationId) {
          setPreview(data.data);
          throw new Error('La oferta cambió. Revisa el mensaje actualizado antes de abrir el chat.');
        }
        await onOpenOffer(preview.conversationId, preview.message);
        onClose();
      } else {
        const { data } = await api.patch('/orders/add-on', { ...request, signature: preview.signature });
        onSaved(data);
      }
    } catch (err) {
      if (err.response?.status === 409) setPreview(null);
      setError(err.response?.data?.error || err.message || 'No se pudo completar la acción.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={ui.modalOverlay}>
      <form onSubmit={handleSubmit} role="dialog" aria-modal="true" aria-labelledby="order-add-ons-title"
        onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }}
        style={ui.modalCard(colors, { display: 'grid', gap: 14 })}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
          <div>
            <h2 id="order-add-ons-title" style={{ margin: '0 0 4px', fontSize: 18 }}>Extras del pedido</h2>
            <div style={{ color: colors.textSecondary, fontSize: 13 }}>
              {order.orderName || order.shopifyName || '#' + order.rawId} · {order.customerName}
            </div>
          </div>
          <button type="button" aria-label="Cerrar" disabled={busy} onClick={onClose} style={ui.btn(colors, 'ghost')}>
            <X size={18} />
          </button>
        </div>

        <div role="group" aria-label="Acción" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {[['offer', 'Ofrecer por WhatsApp'], ['add', 'Agregar productos confirmados']].map(([value, label]) => (
            <button key={value} type="button" aria-pressed={mode === value} disabled={busy}
              onClick={() => { setMode(value); setPreview(null); setError(''); }}
              style={ui.btn(colors, mode === value ? 'primary' : 'secondary')}>{label}</button>
          ))}
        </div>

        {catalog === null && <div role="status">Cargando catálogo…</div>}
        {catalog?.length === 0 && !error && <div>No hay productos con stock para este cliente.</div>}
        {catalog?.length > 0 && lines.map(({ id, productId, quantity }, index) => {
          const selected = catalog.find(p => String(p.id) === productId);
          const max = Number(selected?.stock) > 0 ? Math.min(1000, Number(selected.stock)) : 1000;
          return (
            <div key={id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 80px auto', gap: 8 }}>
              <select aria-label={'Producto ' + (index + 1)} value={productId} disabled={busy} required
                onChange={event => updateLine(id, { productId: event.target.value, quantity: 1 })} style={ui.select(colors)}>
                <option value="">Elegir producto</option>
                {catalog.map(p => (
                  <option key={p.id} value={String(p.id)} disabled={lines.some(line => line.id !== id && line.productId === String(p.id))}>
                    {p.title}
                  </option>
                ))}
              </select>
              <input type="number" aria-label={'Cantidad del producto ' + (index + 1)} value={quantity} min="1" max={max}
                disabled={busy} required onChange={event => updateLine(id, { quantity: event.target.value })} style={ui.input(colors)} />
              <button type="button" aria-label={'Quitar producto ' + (index + 1)} disabled={busy || lines.length === 1}
                onClick={() => editLines(lines.filter(line => line.id !== id))} style={ui.btn(colors, 'ghost', { padding: 8 })}>
                <Trash2 size={15} />
              </button>
            </div>
          );
        })}
        {catalog?.length > lines.length && lines.length < 5 && (
          <button type="button" disabled={busy} onClick={() => {
            editLines([...lines, { id: nextLineId, ...emptyLine() }]);
            setNextLineId(nextLineId + 1);
          }} style={ui.btn(colors, 'secondary', { justifySelf: 'start' })}><Plus size={14} /> Otro producto</button>
        )}

        {preview && (
          <div style={ui.card(colors, { fontSize: 13, lineHeight: 1.6 })}>
            {mode === 'offer' ? (
              <div style={{ whiteSpace: 'pre-wrap' }}>{preview.message}</div>
            ) : (
              <>
                {preview.items.map(item => <div key={item.productId}>{item.quantity} × {item.title} · {money(item.line_total)}</div>)}
                <div style={{ marginTop: 8 }}>Total anterior {money(preview.originalTotal)}</div>
                <div>Extras {money(preview.extraTotal)}</div>
                <strong>Nuevo total {money(preview.total)}</strong>
                <div style={{ marginTop: 6, color: colors.textSecondary }}>Guarda los extras una vez confirmados por el cliente.</div>
              </>
            )}
          </div>
        )}
        {error && <span role="alert" style={{ color: colors.dangerSoft, fontSize: 13 }}>{error}</span>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" disabled={busy} onClick={onClose} style={ui.btn(colors)}>Cerrar</button>
          <button type="submit" disabled={busy || !ready} style={ui.btn(colors, 'primary')}>
            {busy ? 'Procesando…' : !preview ? 'Ver vista previa' : mode === 'offer' ? 'Abrir borrador en el chat' : 'Guardar en este pedido'}
          </button>
        </div>
      </form>
    </div>
  );
}
