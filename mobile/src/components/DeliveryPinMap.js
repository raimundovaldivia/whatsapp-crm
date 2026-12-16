import React, { useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { C } from '../theme';

function validPoint(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0);
}

function mapDocument(lat, lng, city) {
  const point = validPoint(lat, lng) ? [lat, lng] : null;
  const center = String(city || '').toLowerCase().includes('coquimbo') ? [-29.955, -71.337] : [-29.9027, -71.2519];
  return `<!doctype html>
<html lang="es"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>
html, body, #map { height: 100%; margin: 0; }
.pin { width: 24px; height: 24px; background: #2563eb; border: 2px solid white;
  border-radius: 50% 50% 50% 0; transform: rotate(-45deg); box-shadow: 0 2px 5px #0006; }
</style></head><body><div id="map" aria-label="Mapa para ubicar la entrega"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const post = data => window.ReactNativeWebView.postMessage(JSON.stringify(data));
if (typeof L === 'undefined') {
  post({ error: true });
} else {
  const initial = ${JSON.stringify(point)};
  const map = L.map('map').setView(initial || ${JSON.stringify(center)}, initial ? 16 : 13);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>', maxZoom: 19
  }).addTo(map);
  const icon = L.divIcon({ className: '', html: '<div class="pin"></div>', iconSize: [28, 28], iconAnchor: [14, 27] });
  let marker;
  function report(location) {
    const { lat, lng } = location.wrap();
    post({ lat, lng });
  }
  function place(location) {
    if (marker) marker.setLatLng(location);
    else {
      marker = L.marker(location, { icon, draggable: true, autoPan: true, title: 'Pin de entrega' }).addTo(map);
      marker.on('dragend', () => report(marker.getLatLng()));
    }
  }
  if (initial) place(initial);
  map.on('click', ({ latlng }) => { place(latlng.wrap()); report(latlng); });
}
</script></body></html>`;
}

export default function DeliveryPinMap({ lat, lng, city, onPick }) {
  const document = useRef(null);
  if (!document.current) document.current = { html: mapDocument(lat, lng, city) };
  const [error, setError] = useState(false);

  function receive(event) {
    let message;
    try { message = JSON.parse(event.nativeEvent.data); } catch { return; }
    if (!message) return;
    if (message.error) { setError(true); return; }
    const { lat: latitude, lng: longitude } = message;
    if (validPoint(latitude, longitude)) onPick(`${latitude.toFixed(6)}, ${longitude.toFixed(6)}`);
  }

  return <>
    <Text style={{ color: C.muted, fontSize: 12 }}>Arrastra el pin o toca el mapa para ubicar la entrega.</Text>
    {error ? <Text style={{ color: C.muted, fontSize: 12 }}>Puedes ingresar las coordenadas debajo.</Text> :
      <View style={{ height: 240, borderRadius: 10, overflow: 'hidden', marginVertical: 8 }}>
        <WebView source={document.current} nestedScrollEnabled
          originWhitelist={['*']}
          onShouldStartLoadWithRequest={({ url }) => url.startsWith('about:blank') || url.startsWith('data:text/html')}
          onMessage={receive} onError={() => setError(true)} />
      </View>}
  </>;
}
