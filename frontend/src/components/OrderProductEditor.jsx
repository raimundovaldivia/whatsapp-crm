import { useEffect, useState } from 'react';
import { api } from '../utils/api.js';

export default function OrderProductEditor({ product, customerPhone, customerName, colors, onSaved, onSpecialPriceSaved, onClose }) {
  const canEditSpecialPrice = Boolean(customerPhone && (
    product._specialPrice || (product.customer_type === 'empresa' && product.is_business)
  ));
  const [editingSpecialPrice, setEditingSpecialPrice] = useState(canEditSpecialPrice);
  const [specialPrice, setSpecialPrice] = useState(String(product.price ?? ''));
  const [form, setForm] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (editingSpecialPrice) return;
    let cancelled = false;
    setForm(null);
    api.get('/products').then(({ data }) => {
      if (cancelled) return;
      const current = (data.products || data.data || []).find(p => String(p.id) === String(product.id));
      if (!current) throw new Error('El producto ya no está disponible. Cierra y vuelve a abrir la orden.');
      setForm({ title: current.title || '', price: String(current.price ?? ''), description: current.description || '' });
    }).catch(e => { if (!cancelled) setError(e.response?.data?.error || e.message); });
    return () => { cancelled = true; };
  }, [product.id, editingSpecialPrice]);

  const save = async e => {
    e.preventDefault();
    if (saving || (!editingSpecialPrice && !form)) return;
    const enteredPrice = editingSpecialPrice ? specialPrice : form.price;
    const price = Number(enteredPrice);
    if (!enteredPrice.trim() || !Number.isSafeInteger(price) || price < 0) {
      setError('Ingresa un precio válido en pesos, igual o mayor a cero.');
      return;
    }
    if (!editingSpecialPrice && !form.title.trim()) {
      setError('Escribe un nombre para el producto.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      if (editingSpecialPrice) {
        const { data } = await api.put(`/products/order-options/${product.id}/customer-price`, {
          phone: customerPhone, price,
        });
        onSpecialPriceSaved(data.price);
        return;
      }
      const { data } = await api.put(`/products/${product.id}`, {
        title: form.title.trim(), price, description: form.description.trim(),
      });
      onSaved(data.product);
    } catch (e) {
      setError(e.response?.data?.error || e.message);
    } finally { setSaving(false); }
  };
  const inputStyle = { width:'100%', boxSizing:'border-box', padding:'10px', borderRadius:'8px', border:`1px solid ${colors.border}`, background:colors.bgSub, color:colors.textPrimary, fontSize:'14px' };
  return (
    <div style={{ position:'fixed', inset:0, zIndex:1100, background:'rgba(0,0,0,.65)', display:'flex', alignItems:'center', justifyContent:'center', padding:'16px' }}>
      <section role="dialog" aria-modal="true" aria-labelledby="order-product-editor-title" style={{ width:'100%', maxWidth:'460px', maxHeight:'85vh', overflowY:'auto', padding:'20px', borderRadius:'14px', background:colors.bgPanel, border:`1px solid ${colors.border}`, color:colors.textPrimary }}>
        <h3 id="order-product-editor-title" style={{ margin:'0 0 10px' }}>{editingSpecialPrice
          ? (product._specialPrice ? 'Editar precio especial' : 'Fijar precio especial')
          : 'Editar producto del catálogo'}</h3>
        {editingSpecialPrice ? (
          <p style={{ fontSize:'13px', color:colors.textSecondary }}>{product.title} · {customerName}. Este precio se aplicará a esta orden y a futuras compras de este cliente.</p>
        ) : (
          <p style={{ fontSize:'13px', color:colors.textSecondary }}>
            {product._specialPrice
              ? `Este cliente tiene un precio especial de $${Number(product.price).toLocaleString('es-CL')}. Los cambios se guardan en el catálogo general.`
              : 'Los cambios se guardan en el catálogo y se aplican a esta orden y a nuevas ventas.'}
          </p>
        )}
        {canEditSpecialPrice && (
          <button type="button" disabled={saving} onClick={() => { setError(''); setEditingSpecialPrice(!editingSpecialPrice); }}
            style={{ marginBottom:'12px', padding:0, border:0, background:'none', color:colors.green, cursor:'pointer', fontSize:'13px' }}>
            {editingSpecialPrice ? 'Editar producto del catálogo' : 'Precio especial del cliente'}
          </button>
        )}
        {!editingSpecialPrice && !form && !error && <p>Cargando producto…</p>}
        <form onSubmit={save} style={{ display:'grid', gap:'12px' }}>
          {editingSpecialPrice ? (
            <label>Precio especial del cliente (CLP)<input autoFocus required type="number" min="0" step="1" disabled={saving}
              value={specialPrice} onChange={e => setSpecialPrice(e.target.value)} style={inputStyle} /></label>
          ) : form && <>
            <label>Nombre del producto<input autoFocus required disabled={saving} value={form.title} onChange={e => setForm(f => ({ ...f, title:e.target.value }))} style={inputStyle} /></label>
            <label>Precio del catálogo (CLP)<input required type="number" min="0" step="1" disabled={saving} value={form.price} onChange={e => setForm(f => ({ ...f, price:e.target.value }))} style={inputStyle} /></label>
            <label>Descripción<textarea rows={3} disabled={saving} value={form.description} onChange={e => setForm(f => ({ ...f, description:e.target.value }))} style={{ ...inputStyle, resize:'vertical' }} /></label>
          </>}
          {error && <div role="alert" style={{ color:colors.red, fontSize:'13px' }}>{error}</div>}
          <div style={{ display:'flex', justifyContent:'flex-end', gap:'8px' }}>
            <button type="button" disabled={saving} onClick={onClose} style={{ padding:'9px 14px', borderRadius:'8px', border:`1px solid ${colors.border}`, background:'none', color:colors.textSecondary, cursor:'pointer' }}>Cancelar</button>
            <button type="submit" disabled={saving || (!editingSpecialPrice && !form)} style={{ padding:'9px 14px', borderRadius:'8px', border:0, background:colors.green, color:'#fff', fontWeight:700, cursor:saving?'wait':'pointer' }}>
              {saving ? 'Guardando…' : editingSpecialPrice ? 'Guardar precio especial' : 'Guardar en el catálogo'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
