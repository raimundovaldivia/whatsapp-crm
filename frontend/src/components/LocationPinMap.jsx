import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

const FALLBACK_CENTER = [-29.9027, -71.2519];

export function validPoint(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '') return null;
  const point = [Number(lat), Number(lng)];
  if (!point.every(Number.isFinite) || Math.abs(point[0]) > 90 || Math.abs(point[1]) > 180
    || point.every(value => value === 0)) return null;
  return point;
}

export function readCoordinates(text) {
  const pair = text.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/)
    || text.trim().match(/^([+-]?\d+(?:[.,]\d+)?)\s*(?:;|\s)\s*([+-]?\d+(?:[.,]\d+)?)$/);
  return pair ? validPoint(pair[1].replace(',', '.'), pair[2].replace(',', '.')) : null;
}

export function LocationPinMap({ point, onMove, disabled, colors, city }) {
  const element = useRef(null);
  const map = useRef(null);
  const marker = useRef(null);
  const initialPoint = useRef(point);
  const center = useRef(String(city || '').toLowerCase().includes('coquimbo') ? [-29.955, -71.337] : FALLBACK_CENTER);
  const interaction = useRef({ onMove, disabled });
  interaction.current = { onMove, disabled };

  useEffect(() => {
    const instance = L.map(element.current).setView(initialPoint.current || center.current, initialPoint.current ? 16 : 13);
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
    const resize = new ResizeObserver(() => instance.invalidateSize({ animate: false }));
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

