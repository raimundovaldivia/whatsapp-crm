import { useEffect, useId, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { AddressDetailFields, addressDetails } from './ClientAddressFields.jsx';
import { api } from '../utils/api.js';
import * as ui from '../ui.js';

const FALLBACK_CENTER = [-29.9027, -71.2519];

function validPoint(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '') return null;
  const point = [Number(lat), Number(lng)];
  if (!point.every(Number.isFinite) || Math.abs(point[0]) > 90 || Math.abs(point[1]) > 180
    || point.every(value => value === 0)) return null;
  return point;
}

function readCoordinates(text) {
  const pair = text.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/)
    || text.trim().match(/^([+-]?\d+(?:[.,]\d+)?)\s*(?:;|\s)\s*([+-]?\d+(?:[.,]\d+)?)$/);
  return pair ? validPoint(pair[1].replace(',', '.'), pair[2].replace(',', '.')) : null;
}

function LocationPinMap({ point, onMove, disabled, colors }) {
  const element = useRef(null);
  const map = useRef(null);
  const marker = useRef(null);
  const initialPoint = useRef(point);
  const interaction = useRef({ onMove, disabled });
  interaction.current = { onMove, disabled };

  useEffect(() => {
    const instance = L.map(element.current).setView(initialPoint.current || FALLBACK_CENTER, initialPoint.current ? 16 : 13);
    map.current = instance;
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      maxZoom: 19, referrerPolicy: 'origin',
    }).addTo(instance);

    function move({ latlng }) {
      if (interaction.current.disabled) return;
      const { lat, lng } = latlng.wrap();
      interaction.current.onMove(`${lat.toFixed(6)}, ${lng.toFixed(6)}`);
    }

    instance.on('click', move);
    const resize = new ResizeObserver(() => instance.invalidateSize({ pan: false }));
    resize.observe(element.current);
    return () => {
      resize.disconnect();
      instance.remove();
      map.current = null;
      marker.current = null;
    };
  }, []);

  const latitude = point?.[0];
  const longitude = point?.[1];
  useEffect(() => {
    const instance = map.current;
    if (latitude == null || longitude == null) {
      marker.current?.remove();
      marker.current = null;
      return;
    }
    const location = [latitude, longitude];
    if (!marker.current) {
      const icon = L.divIcon({
        className: '',
        html: '<div style="width:24px;height:24px;background:#2563eb;border:2px solid white;border-radius:50% 50% 50% 0;transform:rotate(-45deg);box-shadow:0 2px 5px #0006"></div>',
        iconSize: [28, 28],
        iconAnchor: [14, 27],
      });
      const pin = L.marker(location, { draggable: true, icon, title: 'Pin de entrega', autoPan: true });
      pin.on('dragend', () => {
        const { lat, lng } = pin.getLatLng().wrap();
        interaction.current.onMove(`${lat.toFixed(6)}, ${lng.toFixed(6)}`);
      });
      marker.current = pin.addTo(instance);
    } else {
      marker.current.setLatLng(location);
    }
    if (!instance.getBounds().contains(location)) instance.panTo(location);
  }, [latitude, longitude]);

  useEffect(() => {
    if (disabled) marker.current?.dragging.disable();
    else marker.current?.dragging.enable();
  }, [disabled, latitude, longitude]);

  return <div ref={element} aria-label="Mapa para ubicar la entrega"
    style={{ height: 'clamp(180px, 38vh, 340px)', borderRadius: 10, border: `1px solid ${colors.border}`, overflow: 'hidden' }} />;
}

export function DeliveryLocationDialog({ order, routeId, colors, onSaved, onClose }) {
  const [manual, setManual] = useState(true);
  const [coordinates, setCoordinates] = useState(() => validPoint(order.lat, order.lng)?.join(', ') || '');
  const [details, setDetails] = useState(() => addressDetails(order));
  const [street, setStreet] = useState(order.address ?? order.fullAddress ?? '');
  const [city, setCity] = useState(order.city || '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const dialog = useRef(null);
  const titleId = useId();
  const input = { ...ui.input(colors), width: '100%', minWidth: 0, boxSizing: 'border-box' };

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  async function save(event) {
    event.preventDefault();
    if (saving) return;
    if (manual && !readCoordinates(coordinates)) {
      setError('Marca el punto de entrega en el mapa o ingresa coordenadas válidas.');
      return;
    }
    setSaving(true);
    setError('');
    let data;
    try {
      const endpoint = routeId ? `/delivery/routes/${routeId}/stops/address` : '/delivery/orders/address';
      const target = routeId ? { stopKey: `${order.source}_${order.id}` } : { source: order.source, id: order.id };
      const location = manual ? { coordinates: coordinates.trim() } : { address: street.trim(), city: city.trim(), updateContact: true };
      ({ data } = await api.patch(endpoint, { ...target, ...location, ...details }, { timeout: 90000 }));
    } catch (e) {
      setError(e.response?.data?.error || 'No se pudo guardar la ubicación. Intenta nuevamente.');
      setSaving(false);
      return;
    }
    onClose();
    onSaved(data.stop, data.optimization);
  }

  return <dialog ref={dialog} aria-labelledby={titleId}
    onClick={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
    style={{ width: 'min(580px, calc(100% - 24px))', maxHeight: 'calc(100dvh - 24px)', boxSizing: 'border-box',
      padding: 'clamp(12px, 3vw, 20px)', border: `1px solid ${colors.border}`, borderRadius: 14, color: colors.textPrimary, background: colors.bgCard }}>
    <form onSubmit={save} style={{ display: 'grid', gap: 10 }}>
      <div>
        <h2 id={titleId} style={{ margin: '0 0 4px', fontSize: 18 }}>Editar ubicación de entrega</h2>
        <div style={{ color: colors.textSecondary, fontSize: 13 }}>{[order.customerName, order.fullAddress].filter(Boolean).join(' · ')}</div>
      </div>
      <select aria-label="Cómo ubicar el despacho" style={input} value={manual ? 'point' : 'address'} disabled={saving}
        onChange={event => { setManual(event.target.value === 'point'); setError(''); }}>
        <option value="point">Ajustar pin en el mapa</option>
        <option value="address">Editar calle y ciudad</option>
      </select>
      {manual ? <>
        <p style={{ color: colors.textSecondary, fontSize: 13, margin: 0 }}>Arrastra el pin o toca el mapa para marcar el punto de entrega.</p>
        <LocationPinMap point={readCoordinates(coordinates)} onMove={setCoordinates} disabled={saving} colors={colors} />
        <label style={{ color: colors.textSecondary, fontSize: 12 }}>
          Latitud, longitud
          <input value={coordinates} disabled={saving} style={input} placeholder="-29.905, -71.251"
            onChange={event => setCoordinates(event.target.value)} />
        </label>
      </> : <>
        <input required aria-label="Calle y número" placeholder="Calle y número" maxLength={300} style={input}
          value={street} disabled={saving} onChange={event => setStreet(event.target.value)} />
        <input aria-label="Ciudad" placeholder="Ciudad" maxLength={100} style={input}
          value={city} disabled={saving} onChange={event => setCity(event.target.value)} />
      </>}
      <AddressDetailFields details={details} onChange={setDetails} style={input} disabled={saving} />
      {error && <span role="alert" style={{ color: colors.red, fontSize: 13 }}>{error}</span>}
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" disabled={saving} style={ui.btn(colors, 'secondary')} onClick={onClose}>Cancelar</button>
        <button disabled={saving} style={ui.btn(colors, 'primary')}>{saving ? (routeId ? 'Guardando y recalculando…' : 'Guardando…') : 'Guardar ubicación'}</button>
      </div>
    </form>
  </dialog>;
}

export default function DeliveryLocationEditor({ order, routeId, colors, onSaved, disabled = false }) {
  const [editing, setEditing] = useState(false);
  return <div style={{ flex: 1, minWidth: 0, fontSize: 12, color: colors.textMuted }}>
    {order.fullAddress && <span>{order.fullAddress} </span>}
    {order.address2 && <div>Casa / Depto. · {order.address2}</div>}
    {order.addressDescription && <div>Referencia · {order.addressDescription}</div>}
    {order.manualLocation && <span>{order.lat}, {order.lng} </span>}
    <button type="button" disabled={disabled} style={{ background: 'none', border: 0, color: colors.blue, padding: 0, cursor: 'pointer', fontSize: 12 }}
      onClick={event => { event.stopPropagation(); setEditing(true); }}>
      {order.fullAddress || order.manualLocation ? 'Editar ubicación' : '+ Agregar ubicación'}
    </button>
    {editing && <DeliveryLocationDialog order={order} routeId={routeId} colors={colors} onSaved={onSaved} onClose={() => setEditing(false)} />}
  </div>;
}
