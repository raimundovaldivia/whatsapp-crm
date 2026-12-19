import { useEffect, useId, useRef, useState } from 'react';
import { Zap } from 'lucide-react';
import { api, conversationsAPI } from '../utils/api.js';

const currency = new Intl.NumberFormat('es-CL', {
  style: 'currency', currency: 'CLP', maximumFractionDigits: 0,
});

const formatOptions = [
  ['caja', 'Cajas'],
  ['bandeja', 'Bandejas'],
  ['otro', 'Otros productos'],
];
const eggSizes = ['Jumbo', 'XL', 'L', 'M', 'S', 'Extra'];
const eggSizePattern = /\b(jumbo|xl|l|m|s|extra)\b/i;

export default function QuickReplies({ conversation, colors, disabled, onInsert }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState('');
  const [error, setError] = useState('');
  const [products, setProducts] = useState(null);
  const [selected, setSelected] = useState([]);
  const [format, setFormat] = useState('');
  const [sizes, setSizes] = useState([]);
  const root = useRef(null);
  const trigger = useRef(null);
  const request = useRef(null);
  const panelId = useId();

  const availableFormats = new Set(products?.map(product => product.format));
  const availableSizes = new Set(products?.map(product => product.size));
  const visibleProducts = (products ?? []).filter(product =>
    (!format || product.format === format) && (!sizes.length || sizes.includes(product.size)));
  const selectedProducts = visibleProducts.filter(product => selected.includes(product.id));

  function close() {
    request.current?.abort();
    request.current = null;
    setOpen(false);
    setLoading('');
    setError('');
    setProducts(null);
  }

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!open) return;
    function outside(event) {
      if (!root.current?.contains(event.target)) close();
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  function insert(text) {
    if (onInsert(text)) close();
    else setError('El mensaje supera los 4096 caracteres. Reduce el borrador o selecciona menos productos.');
  }

  async function load(type) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(type);
    setError('');
    setProducts(null);
    try {
      if (type === 'transfer') {
        const { text } = await conversationsAPI.getPaymentOptions(conversation.id, {
          params: { view: 'transfer' }, signal: controller.signal,
        });
        if (!controller.signal.aborted) insert(text);
      } else {
        const { data } = await api.get('/products/order-options', {
          params: { phone: conversation.phone_number, view: 'available-prices' }, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setProducts(data.products.map(product => {
          const pack = product.title.match(/\b(caja|bandeja|maple)s?\b/i)?.[1].toLowerCase();
          const format = pack === 'maple' ? 'bandeja' : pack ?? 'otro';
          const grade = product.title.match(eggSizePattern)?.[1].toLowerCase();
          const size = pack && eggSizes.find(value => value.toLowerCase() === grade);
          return { ...product, format, size };
        }));
        setSelected(data.products.map(product => product.id));
        setFormat('');
        setSizes([]);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const status = err.response?.status;
        const message = status === 403 ? 'Tu cuenta no tiene acceso al catálogo de pedidos.'
          : [400, 409].includes(status) ? err.response.data?.error : '';
        setError(message || 'No pudimos cargar la respuesta. Intenta de nuevo.');
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading('');
      }
    }
  }

  function insertProducts() {
    const lines = selectedProducts
      .map(product => `• ${product.title} — ${currency.format(product.price)}`);
    insert(['*Productos disponibles*', 'Precio por presentación', ...lines].join('\n'));
  }

  function selectVisible(checked) {
    const visibleIds = new Set(visibleProducts.map(product => product.id));
    setSelected(current => [
      ...current.filter(id => !visibleIds.has(id)),
      ...(checked ? visibleIds : []),
    ]);
  }

  const actionStyle = {
    padding: '8px 10px', borderRadius: '7px', border: `1px solid ${colors.border}`,
    backgroundColor: colors.bgInput, color: colors.textPrimary, cursor: 'pointer',
  };

  return (
    <div ref={root} onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.stopPropagation();
        close();
        trigger.current?.focus();
      }
    }}>
      <button ref={trigger} type="button" aria-label="Respuestas rápidas" aria-expanded={open}
        aria-controls={open ? panelId : undefined} title="Respuestas rápidas" disabled={disabled}
        onClick={() => open ? close() : setOpen(true)}
        style={{ ...actionStyle, width: '42px', height: '42px', borderRadius: '50%', padding: 0,
          display: 'grid', placeItems: 'center', color: open ? colors.green : colors.textSecondary }}>
        <Zap size={18} aria-hidden="true" />
      </button>
      {open && (
        <div id={panelId} role="group" aria-label="Respuestas rápidas" aria-busy={Boolean(loading)}
          style={{ position: 'absolute', zIndex: 5, left: 0, bottom: 'calc(100% + 8px)',
            width: 'min(360px, 100%)', boxSizing: 'border-box', display: 'grid', gap: '8px',
            padding: '10px', borderRadius: '10px', border: `1px solid ${colors.borderStrong}`,
            backgroundColor: colors.bgPanel, color: colors.textPrimary, boxShadow: '0 4px 20px #0005', fontSize: '13px',
            maxHeight: '70dvh', overflowY: 'auto' }}>
          <button type="button" style={actionStyle} disabled={disabled || Boolean(loading)} onClick={() => load('transfer')}>
            Datos de transferencia
          </button>
          <button type="button" style={actionStyle} disabled={disabled || Boolean(loading)} onClick={() => load('products')}>
            Productos y precios
          </button>
          {loading && <span role="status">Cargando…</span>}
          {error && <span role="alert" style={{ color: colors.red }}>{error}</span>}
          {products?.length === 0 && <span role="status">No hay productos disponibles para este cliente.</span>}
          {products?.length > 0 && (
            <>
              {availableFormats.size > 1 && (
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  Formato
                  <select value={format} onChange={event => setFormat(event.target.value)} style={{ ...actionStyle, flex: 1 }}>
                    <option value="">Todos</option>
                    {formatOptions.filter(([value]) => availableFormats.has(value)).map(([value, label]) => (
                      <option key={value} value={value}>{label}</option>
                    ))}
                  </select>
                </label>
              )}
              {eggSizes.some(value => availableSizes.has(value)) && (
                <fieldset style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                  <legend style={{ padding: 0, marginBottom: '4px' }}>Tamaños</legend>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                    <button type="button" aria-pressed={!sizes.length} onClick={() => setSizes([])}
                      style={{ ...actionStyle, borderColor: !sizes.length ? colors.green : colors.border }}>
                      Todos
                    </button>
                    {eggSizes.filter(value => availableSizes.has(value)).map(value => {
                      const active = sizes.includes(value);
                      return (
                        <button key={value} type="button" aria-pressed={active}
                          style={{ ...actionStyle, borderColor: active ? colors.green : colors.border }}
                          onClick={() => setSizes(current => active
                            ? current.filter(grade => grade !== value) : [...current, value])}>
                          {value}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              )}
              {visibleProducts.length > 0 ? (
                <>
                  <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input type="checkbox" checked={selectedProducts.length === visibleProducts.length}
                      ref={input => {
                        if (input) input.indeterminate = selectedProducts.length > 0
                          && selectedProducts.length < visibleProducts.length;
                      }}
                      onChange={event => selectVisible(event.target.checked)} />
                    Seleccionar todos los visibles
                  </label>
                  <div style={{ display: 'grid', gap: '8px', maxHeight: 'min(230px, 30vh)', overflowY: 'auto' }}>
                    {visibleProducts.map(product => (
                      <label key={product.id} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <input type="checkbox" checked={selected.includes(product.id)}
                          onChange={event => {
                            const { checked } = event.target;
                            setSelected(current => checked
                              ? [...current, product.id] : current.filter(id => id !== product.id));
                          }} />
                        <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{product.title}</span>
                        <strong style={{ whiteSpace: 'nowrap' }}>{currency.format(product.price)}</strong>
                      </label>
                    ))}
                  </div>
                </>
              ) : <span role="status">No hay productos con estos filtros.</span>}
              <button type="button" style={actionStyle} disabled={disabled || !selectedProducts.length} onClick={insertProducts}>
                Insertar en el mensaje
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
