import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import { api } from '../utils/api.js';
import { useTheme } from '../theme.js';

/**
 * ProductSelect - dropdown estilizado para seleccionar productos
 */
function ProductSelect({ value, onChange, options, placeholder = '- Seleccionar producto -', colors }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const selected = options.find(o => String(o.value) === String(value));

  return (
    <div ref={ref} style={{ position: 'relative', width: '100%' }}>
      {/* Trigger */}
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        style={{
          width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '8px 12px', borderRadius: '8px',
          border: `1px solid ${open ? colors.green : colors.border}`,
          backgroundColor: colors.bgCard,
          color: selected ? colors.textPrimary : colors.textSecondary,
          fontSize: '13px', cursor: 'pointer', textAlign: 'left',
          transition: 'border-color 0.15s',
          boxShadow: open ? `0 0 0 2px ${colors.green}22` : 'none',
        }}>
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={14} color={colors.textSecondary} style={{ flexShrink: 0, marginLeft: '6px', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }} />
      </button>

      {/* Dropdown panel */}
      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 100,
          backgroundColor: colors.bgCard,
          border: `1px solid ${colors.border}`,
          borderRadius: '10px',
          boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
          overflow: 'hidden',
          maxHeight: '220px', overflowY: 'auto',
        }}>
          {/* Opci�n vac�a */}
          <button
            type="button"
            onClick={() => { onChange('', ''); setOpen(false); }}
            style={{
              width: '100%', display: 'flex', alignItems: 'center', gap: '10px',
              padding: '9px 14px', background: 'none', border: 'none',
              cursor: 'pointer', textAlign: 'left', fontSize: '12px',
              color: colors.textSecondary,
              borderBottom: `1px solid ${colors.border}`,
            }}>
            {placeholder}
          </button>

          {options.map(o => {
            const isActive = String(o.value) === String(value);
            return (
              <button
                key={o.value}
                type="button"
                onClick={() => { onChange(String(o.value), o.label); setOpen(false); }}
                style={{
                  width: '100%', display: 'flex', alignItems: 'center', gap: '10px',
                  padding: '10px 14px', background: isActive ? `${colors.green}18` : 'none',
                  border: 'none', borderBottom: `1px solid ${colors.border}`,
                  cursor: 'pointer', textAlign: 'left', fontSize: '13px',
                  color: isActive ? colors.green : colors.textPrimary,
                  fontWeight: isActive ? 600 : 400,
                  transition: 'background 0.1s',
                }}
                onMouseEnter={e => { if (!isActive) e.currentTarget.style.backgroundColor = colors.bgHover; }}
                onMouseLeave={e => { if (!isActive) e.currentTarget.style.backgroundColor = 'transparent'; }}>
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {o.label}
                </span>
                {isActive && <Check size={13} color={colors.green} style={{ flexShrink: 0 }} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
export default function ContactPricesModal({ contact, onClose, children }) {
  const { colors } = useTheme();
  const [priceList, setPriceList] = useState([]);
  const [priceLoading, setPriceLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [availableProducts, setAvailableProducts] = useState([]);
  const [newPriceProductId, setNewPriceProductId] = useState('');
  const [newPriceProductTitle, setNewPriceProductTitle] = useState('');
  const [newPriceValue, setNewPriceValue] = useState('');
  const [priceSaving, setPriceSaving] = useState(false);
  const [error, setError] = useState('');
  const pricesUrl = `/contacts/${encodeURIComponent(contact.phone)}/prices`;

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    Promise.all([api.get(pricesUrl, options), api.get('/products', options)])
      .then(([prices, products]) => {
        if (controller.signal.aborted) return;
        setPriceList(prices.data.data || []);
        setAvailableProducts(products.data.products || products.data.data || []);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setLoadFailed(true);
        setError('No se pudieron cargar los precios y productos del cliente.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setPriceLoading(false);
      });
    return () => controller.abort();
  }, [pricesUrl]);

  const price = Number(newPriceValue);
  const canSave = !priceLoading && !loadFailed && !priceSaving && Boolean(newPriceProductId && newPriceValue)
    && Number.isFinite(price) && price >= 0;

  const saveSpecialPrice = async () => {
    if (!canSave) return;
    setPriceSaving(true);
    setError('');
    try {
      const { data } = await api.put(pricesUrl, {
        product_id: newPriceProductId,
        product_title: newPriceProductTitle,
        custom_price: price,
      });
      const saved = data.data;
      setPriceList(current => [
        ...current.filter(p => p.product_id !== saved.product_id),
        saved,
      ].sort((a, b) => (a.product_title || '').localeCompare(b.product_title || '', 'es')));
      setNewPriceProductId('');
      setNewPriceProductTitle('');
      setNewPriceValue('');
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar el precio.');
    } finally {
      setPriceSaving(false);
    }
  };

  const deleteSpecialPrice = async (productId) => {
    if (priceSaving) return;
    setPriceSaving(true);
    setError('');
    try {
      await api.delete(`${pricesUrl}/${encodeURIComponent(productId)}`);
      setPriceList(current => current.filter(p => p.product_id !== productId));
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo eliminar el precio.');
    } finally {
      setPriceSaving(false);
    }
  };

  return (
    <div role="dialog" aria-modal="true" aria-label="Precios especiales" style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
      <div style={{ backgroundColor: colors.bgPanel, borderRadius: '14px', border: `1px solid ${colors.border}`, width: '500px', maxWidth: '95vw', maxHeight: '85vh', overflow: 'auto', padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ color: colors.textPrimary, fontSize: '16px', fontWeight: 700 }}>?? Precios especiales</div>
            <div style={{ color: colors.textSecondary, fontSize: '12px', marginTop: '2px' }}>{contact.name} � {contact.phone}</div>
          </div>
          <button aria-label="Cerrar" disabled={priceSaving} onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary }}>
            <X size={18} />
          </button>
        </div>

        {children}
        {error && <div role="alert" style={{ color: colors.danger }}>{error}</div>}
        {/* Lista de precios actuales */}
        {priceLoading ? (
          <div style={{ textAlign: 'center', padding: '24px', color: colors.textSecondary, fontSize: '13px' }}>Cargando...</div>
        ) : loadFailed ? null : priceList.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '16px', color: colors.textSecondary, fontSize: '13px' }}>Sin precios especiales configurados</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {priceList.map(p => (
              <div key={p.product_id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', backgroundColor: colors.bgApp, borderRadius: '8px', padding: '8px 12px', border: `1px solid ${colors.border}` }}>
                <div>
                  <div style={{ color: colors.textPrimary, fontSize: '13px', fontWeight: 500 }}>{p.product_title || p.product_id}</div>
                  <div style={{ color: colors.amberStrong, fontSize: '14px', fontWeight: 700 }}>${Number(p.custom_price).toLocaleString('es-CL')}</div>
                </div>
                <button aria-label={`Eliminar precio de ${p.product_title || p.product_id}`} disabled={priceSaving}
                  onClick={() => deleteSpecialPrice(p.product_id)}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.danger, fontSize: '18px', lineHeight: 1 }}>�</button>
              </div>
            ))}
          </div>
        )}

        {/* Agregar precio */}
        <div style={{ borderTop: `1px solid ${colors.border}`, paddingTop: '14px' }}>
          <div style={{ color: colors.textSecondary, fontSize: '11px', fontWeight: 600, textTransform: 'uppercase', marginBottom: '8px' }}>Agregar / actualizar precio</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {/* Selector de producto */}
            {availableProducts.length > 0 ? (
              <ProductSelect
                value={newPriceProductId}
                onChange={(val, label) => { setNewPriceProductId(val); setNewPriceProductTitle(label); }}
                options={availableProducts.map(p => ({ value: String(p.id || p.external_id), label: p.title || p.name }))}
                placeholder="- Seleccionar producto -"
                colors={colors}
              />
            ) : (
              !priceLoading && !loadFailed && <div style={{ color: colors.textSecondary, fontSize: '13px' }}>No hay productos disponibles</div>
            )}
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                aria-label="Precio unitario"
                value={newPriceValue}
                onChange={e => setNewPriceValue(e.target.value)}
                placeholder="Precio especial (ej: 9500)"
                type="number"
                min="0"
                style={{ flex: 1, padding: '7px 10px', borderRadius: '7px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, color: colors.textPrimary, fontSize: '13px' }} />
              <button onClick={saveSpecialPrice} disabled={!canSave}
                style={{ padding: '7px 18px', borderRadius: '7px', backgroundColor: colors.amberStrong, border: 'none', color: '#000', fontSize: '13px', fontWeight: 700, cursor: canSave ? 'pointer' : 'not-allowed', opacity: canSave ? 1 : 0.5 }}>
                {priceSaving ? '...' : 'Guardar'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
