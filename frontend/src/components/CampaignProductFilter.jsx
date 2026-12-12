import { useEffect, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { api } from '../utils/api.js';
import { useTheme } from '../theme.js';

const fold = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const eggSizes = ['M', 'L', 'XL', 'Jumbo'];

function eggSizeFromTitle(title) {
  const text = fold(title);
  if (!/\b(?:huevos?|cajas?|bandejas?)\b/.test(text)) return null;
  const sizes = eggSizes.filter(size => new RegExp(`\\b${size.toLowerCase()}\\b`).test(text));
  return sizes.length === 1 ? sizes[0] : null;
}

export default function CampaignProductFilter({ products, productTypes, term, disabled, onApply, onClear }) {
  const { colors } = useTheme();
  const dialog = useRef(null);
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [catalog, setCatalog] = useState(null);
  const [typeOptions, setTypeOptions] = useState([]);
  const [checkedTypes, setCheckedTypes] = useState(new Set());
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [checked, setChecked] = useState(new Set());
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setCatalog(null);
    setError('');
    api.get('/contacts/product-filter-options').then(({ data }) => {
      if (!current) return;
      const options = [...data.products].sort((a, b) =>
        Number(a.inactive) - Number(b.inactive) || a.title.localeCompare(b.title, 'es', { numeric: true }));
      setCatalog(options);
      const types = data.types || [];
      setTypeOptions(types);
      setCheckedTypes(previous => new Set(types.filter(type => previous.has(type.id)).map(type => type.id)));
      setChecked(previous => new Set(options.filter(p => previous.has(p.id)).map(p => p.id)));
    }).catch(err => {
      if (current) setError(err.response?.data?.error || 'No se pudo cargar el catálogo.');
    });
    return () => { current = false; };
  }, [open, attempt]);

  function showPicker() {
    setChecked(new Set(products.map(p => p.id)));
    setCheckedTypes(new Set(productTypes.map(type => type.id)));
    setTypeOptions([]);
    setSearch('');
    setCatalog(null);
    setError('');
    setOpen(true);
    dialog.current.showModal();
  }

  function toggle(id) {
    setChecked(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleType(id) {
    setCheckedTypes(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSize(ids) {
    setChecked(previous => {
      const next = new Set(previous);
      if (ids.every(id => previous.has(id))) ids.forEach(id => next.delete(id));
      else ids.forEach(id => next.add(id));
      return next;
    });
  }

  async function apply() {
    setApplying(true);
    try {
      const chosen = catalog.filter(p => checked.has(p.id));
      const chosenTypes = typeOptions.filter(type => checkedTypes.has(type.id));
      if (!chosen.length && !chosenTypes.length) onClear();
      else await onApply(chosen, chosenTypes);
      dialog.current.close();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo aplicar el filtro. Vuelve a intentarlo.');
    } finally {
      setApplying(false);
    }
  }

  const words = fold(search).trim().split(/\s+/);
  const visible = catalog?.filter(p => words.every(word => fold(p.title).includes(word)));
  const idsBySize = new Map(eggSizes.map(size => [size, []]));
  for (const product of catalog || []) {
    idsBySize.get(eggSizeFromTitle(product.title))?.push(product.id);
  }
  const titles = [...productTypes.map(type => type.label), ...products.map(product => product.title)];
  const active = titles.length > 0 || Boolean(term);
  const label = productTypes.length ? productTypes.map(type => type.label).join(', ') +
    (products.length ? ` + ${products.length}` : '') :
    products.length > 1 ? `${products.length} productos` : titles[0] || term || 'Productos';
  const control = { background: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: 7, padding: '7px 10px', font: 'inherit' };
  return <div style={{ display: 'flex', gap: 4, maxWidth: '100%', alignItems: 'center', fontSize: 13 }}>
    <button type="button" aria-haspopup="dialog" disabled={disabled} onClick={showPicker}
      title={active ? (titles.join(', ') || term) : 'Filtrar por productos comprados'}
      style={{ ...control, display: 'flex', alignItems: 'center', gap: 6, maxWidth: 250, borderColor: active ? colors.green : colors.border }}>
      <span style={{ overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{label}</span><ChevronDown size={14} />
    </button>
    {active && <button type="button" aria-label="Quitar filtro de productos" title="Quitar filtro de productos" disabled={disabled}
      onClick={onClear} style={control}><X size={12} /></button>}
    <dialog ref={dialog} aria-label="Filtrar por productos comprados" onClose={() => setOpen(false)}
      onCancel={e => { if (applying) e.preventDefault(); }}
      style={{ ...control, padding: 16, width: 'min(420px, calc(100vw - 32px))', boxSizing: 'border-box', maxHeight: '85vh', borderRadius: 12 }}>
      {open && <div style={{ display: 'grid', gap: 10 }}>
        <strong style={{ fontSize: 16 }}>Compras por producto o tipo</strong>
        {catalog && typeOptions.length > 0 && (
          <div role="group" aria-label="Tipo de producto" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <span>Tipo de producto</span>
            {typeOptions.map(type => <button key={type.id} type="button" aria-pressed={checkedTypes.has(type.id)}
              disabled={applying || disabled} onClick={() => toggleType(type.id)}
              style={{ ...control, borderColor: checkedTypes.has(type.id) ? colors.green : colors.border }}>
              {type.label}
            </button>)}
          </div>
        )}
        {catalog && [...idsBySize.values()].some(ids => ids.length > 0) && (
          <div role="group" aria-label="Seleccionar por calibre de huevo" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <span>Calibre</span>
            {[...idsBySize].filter(([, ids]) => ids.length > 0).map(([size, ids]) => {
              const selectedCount = ids.filter(id => checked.has(id)).length;
              const pressed = selectedCount === ids.length ? true : selectedCount > 0 ? 'mixed' : false;
              return <button key={size} type="button" aria-pressed={pressed} disabled={applying || disabled}
                title={`${selectedCount} de ${ids.length} productos seleccionados`}
                onClick={() => toggleSize(ids)} style={{ ...control, borderColor: pressed ? colors.green : colors.border }}>
                {size}
              </button>;
            })}
          </div>
        )}
        <input autoFocus type="search" aria-label="Buscar en el catálogo" placeholder="Buscar producto…"
          value={search} onChange={e => setSearch(e.target.value)} style={control} />
        {error && <div role="alert">{error} {!catalog && <button type="button" onClick={() => setAttempt(n => n + 1)}>Reintentar</button>}</div>}
        {!catalog && !error && <div role="status">Cargando productos…</div>}
        {catalog && <div role="group" aria-label="Productos del catálogo" style={{ maxHeight: '44vh', overflowY: 'auto' }}>
          {visible.map(p => <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 2px', cursor: 'pointer' }}>
            <input type="checkbox" checked={checked.has(p.id)} onChange={() => toggle(p.id)} disabled={applying} />
            <span>{p.title}{p.business ? ' · Empresa' : ''}{p.inactive ? ' · Inactivo' : ''}</span>
          </label>)}
          {!visible.length && <span>{catalog.length ? 'Sin coincidencias.' : 'El catálogo está vacío.'}</span>}
        </div>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span aria-live="polite" style={{ flex: 1 }}>{checked.size + checkedTypes.size} seleccionados</span>
          <button type="button" disabled={applying} onClick={() => dialog.current.close()} style={control}>Cancelar</button>
          <button type="button" disabled={!catalog || applying || disabled || (!checked.size && !checkedTypes.size && !active)} onClick={apply}
            style={{ ...control, color: colors.green }}>{applying ? 'Filtrando…' : 'Filtrar'}</button>
        </div>
      </div>}
    </dialog>
  </div>;
}
