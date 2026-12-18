import { useLayoutEffect, useId, useRef, useState } from 'react';
import { MapPin } from 'lucide-react';
import { LocationPinMap, readCoordinates, validPoint } from './LocationPinMap.jsx';
import { AddressDetailFields, addressDetails } from './ClientAddressFields.jsx';
import { api } from '../utils/api.js';
import * as ui from '../ui.js';

export function DeliveryLocationDialog({ order, routeId, cashCollectionId, colors, onSaved, onClose }) {
  const initialAddress = order.address || order.fullAddress || '';
  const addressPoint = readCoordinates(initialAddress);
  const [manual, setManual] = useState(() => Boolean(addressPoint || order.manualLocation || !initialAddress.trim()));
  const [coordinates, setCoordinates] = useState(() => (validPoint(order.lat, order.lng) || addressPoint)?.join(', ') || '');
  const [details, setDetails] = useState(() => addressDetails(order));
  const [street, setStreet] = useState(() => addressPoint ? '' : initialAddress);
  const [city, setCity] = useState(order.city || '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const dialog = useRef(null);
  const titleId = useId();
  const input = { ...ui.input(colors), width: '100%', minWidth: 0, boxSizing: 'border-box' };

  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  async function save(event) {
    event.preventDefault();
    if (saving) return;
    const point = manual ? readCoordinates(coordinates) : null;
    if (manual && !point) {
      setError('Marca el punto de entrega en el mapa o ingresa coordenadas válidas.');
      return;
    }
    if (!manual && !street.trim()) {
      setError('Ingresa la calle y el número.');
      return;
    }
    setSaving(true);
    setError('');
    let data;
    try {
      const location = manual ? { coordinates: point.join(', ') } : { address: street.trim(), city: city.trim() };
      if (cashCollectionId) {
        const destination = manual ? location.coordinates : [location.address, location.city].filter(Boolean).join(', ');
        ({ data } = await api.patch(`/delivery/cash-collections/${cashCollectionId}/destination`, { destination }));
      } else {
        const endpoint = routeId ? `/delivery/routes/${routeId}/stops/address` : '/delivery/orders/address';
        const target = routeId ? { stopKey: `${order.source}_${order.id}` } : { source: order.source, id: order.id };
        ({ data } = await api.patch(endpoint, { ...target, ...location, ...details }, { timeout: 90000 }));
      }
    } catch (e) {
      setError(e.response?.data?.error || 'No se pudo guardar la ubicación. Intenta nuevamente.');
      setSaving(false);
      return;
    }
    onClose();
    onSaved(cashCollectionId ? data.collection : data.stop, data.optimization);
  }

  return <dialog ref={dialog} aria-labelledby={titleId}
    onClick={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
    style={{ width: 'min(580px, calc(100% - 24px))', maxHeight: 'calc(100dvh - 24px)', boxSizing: 'border-box',
      padding: 'clamp(12px, 3vw, 20px)', border: `1px solid ${colors.border}`, borderRadius: 14, color: colors.textPrimary, background: colors.bgCard }}>
    <form onSubmit={save} style={{ display: 'grid', gap: 10 }}>
      <div>
        <h2 id={titleId} style={{ margin: '0 0 4px', fontSize: 18 }}>{cashCollectionId ? 'Editar dirección del cobro' : 'Editar dirección de entrega'}</h2>
        <div style={{ color: colors.textSecondary, fontSize: 13 }}>{[order.customerName, order.fullAddress].filter(Boolean).join(' · ')}</div>
      </div>
      <div role="group" aria-label="Forma de indicar la ubicación" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {[{ map: false, label: 'Dirección escrita' }, { map: true, label: 'Pin en el mapa' }].map(({ map, label }) => (
          <button key={label} type="button" aria-pressed={manual === map} disabled={saving}
            style={ui.btn(colors, manual === map ? 'primary' : 'secondary')}
            onClick={() => { setManual(map); setError(''); }}>{label}</button>
        ))}
      </div>
      {manual ? <>
        <p style={{ color: colors.textSecondary, fontSize: 13, margin: 0 }}>Arrastra el pin o toca el mapa para marcar el punto de entrega.</p>
        <LocationPinMap point={readCoordinates(coordinates)} onMove={setCoordinates} disabled={saving} colors={colors} city={city} />
        <label style={{ color: colors.textSecondary, fontSize: 12 }}>
          Latitud, longitud
          <input value={coordinates} disabled={saving} style={input} placeholder="-29.905, -71.251"
            onChange={event => setCoordinates(event.target.value)} />
        </label>
      </> : <>
        <label style={{ color: colors.textSecondary, fontSize: 12 }}>
          Calle y número
          <input required maxLength={300} style={input} value={street} disabled={saving}
            onChange={event => setStreet(event.target.value)} />
        </label>
        <label style={{ color: colors.textSecondary, fontSize: 12 }}>
          Ciudad o comuna
          <input maxLength={100} style={input} value={city} disabled={saving}
            onChange={event => setCity(event.target.value)} />
        </label>
      </>}
      {!cashCollectionId && <AddressDetailFields details={details} onChange={setDetails} style={input} disabled={saving} />}
      {error && <span role="alert" style={{ color: colors.red, fontSize: 13 }}>{error}</span>}
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" disabled={saving} style={ui.btn(colors, 'secondary')} onClick={onClose}>Cancelar</button>
        <button disabled={saving} style={ui.btn(colors, 'primary')}>{saving ? (routeId ? 'Guardando y recalculando…' : 'Guardando…') : 'Guardar ubicación'}</button>
      </div>
    </form>
  </dialog>;
}

export default function DeliveryLocationEditor({ order, routeId, colors, onSaved, onEdit, disabled = false }) {
  const [editing, setEditing] = useState(false);
  return <div style={{ flex: 1, minWidth: 0, fontSize: 12, color: colors.textMuted }}>
    {order.fullAddress && <span>{order.fullAddress} </span>}
    {order.address2 && <div>Casa / Depto. · {order.address2}</div>}
    {order.addressDescription && <div>Referencia · {order.addressDescription}</div>}
    {order.manualLocation && <span>{order.lat}, {order.lng} </span>}
    <div>
      <button type="button" disabled={disabled}
        style={{ ...ui.btn(colors, 'secondary'), minHeight: 34, padding: '4px 8px', fontSize: 12,
          marginTop: 5, display: 'inline-flex', alignItems: 'center', gap: 5 }}
        onClick={event => { event.stopPropagation(); if (onEdit) onEdit(); else setEditing(true); }}>
        <MapPin size={13} />
        {order.fullAddress || order.manualLocation ? 'Editar dirección' : 'Agregar dirección'}
      </button>
    </div>
    {editing && <DeliveryLocationDialog order={order} routeId={routeId} colors={colors} onSaved={onSaved} onClose={() => setEditing(false)} />}
  </div>;
}
