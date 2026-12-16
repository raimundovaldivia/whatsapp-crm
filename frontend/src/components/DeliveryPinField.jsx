import { useLayoutEffect, useId, useRef, useState } from 'react';
import { LocationPinMap, readCoordinates, validPoint } from './LocationPinMap.jsx';

const defaultColors = {
  border: '#cdd5dc', textPrimary: '#172533', textSecondary: '#526170',
  bgCard: '#fff', blue: '#1d4ed8', red: '#b91c1c',
};

function PinDialog({ value, city, colors, onChange, onClose }) {
  const dialog = useRef(null);
  const title = useId();
  const coordinatesId = useId();
  const [coordinates, setCoordinates] = useState(() => validPoint(value?.lat, value?.lng)?.join(', ') || '');
  const point = readCoordinates(coordinates);

  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  return <dialog ref={dialog} aria-labelledby={title}
    onClick={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); onClose(); }}
    style={{ width: 'min(560px, calc(100% - 24px))', maxHeight: 'calc(100dvh - 24px)', padding: 16,
      borderRadius: 12, border: `1px solid ${colors.border}`, background: colors.bgCard, color: colors.textPrimary }}>
    <div style={{ display: 'grid', gap: 10 }}>
      <h2 id={title} style={{ margin: 0, fontSize: 18 }}>Ajustar pin en el mapa</h2>
      <p style={{ margin: 0, fontSize: 13, color: colors.textSecondary }}>
        Arrastra el pin o toca el mapa para marcar el punto de entrega.
      </p>
      <LocationPinMap point={point} onMove={setCoordinates} colors={colors} city={city} />
      <label htmlFor={coordinatesId}>Latitud, longitud</label>
      <input id={coordinatesId} value={coordinates} placeholder="-29.905, -71.251"
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
        onChange={event => setCoordinates(event.target.value)}
        style={{ border: `1px solid ${colors.border}`, borderRadius: 6, padding: 8, background: colors.bgCard, color: colors.textPrimary }} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
        {value && <button type="button" onClick={() => { onChange(null); onClose(); }}>Quitar pin</button>}
        <button type="button" onClick={onClose}>Cancelar</button>
        <button type="button" disabled={!point}
          onClick={() => { onChange({ lat: point[0], lng: point[1] }); onClose(); }}>Usar este punto</button>
      </div>
    </div>
  </dialog>;
}

export default function DeliveryPinField({ value, city, colors = defaultColors, onChange, disabled }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" disabled={disabled}
      style={{ textAlign: 'left', color: colors.blue, background: 'transparent', border: 0, padding: '6px 0', cursor: 'pointer' }}
      onClick={() => setOpen(true)}>
      {value ? 'Ajustar pin en el mapa' : 'Marcar punto de entrega en el mapa (opcional)'}
    </button>
    {open && <PinDialog value={value} city={city} colors={colors} onChange={onChange} onClose={() => setOpen(false)} />}
  </>;
}
