import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { getRoute } from '../services/api';
import { cashCollectionStops, routeStops, stopCoordinates, navigationDestination, navigationUrl } from '../utils/routeMap';
import { stopLabel } from '../utils/stopLabel';
import { C, R, shadowSoft } from '../theme';
import { getLoadExtras, isNewStop } from '../utils/routeLoadExtras.mjs';
import { useRouteRefresh } from '../utils/useRouteRefresh';

const DELIVERY_STATUS = {
  pending: 'Pendiente',
  entregado: 'Entregado',
  partial: 'Entrega parcial',
  cancelled: 'Cancelado',
  postponed: 'Reprogramado',
  not_delivered: 'Sin entrega',
};

const currency = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });
const quantities = new Intl.NumberFormat('es-CL', { maximumFractionDigits: 3 });

function orderPopupDetails(order, statuses) {
  const total = order.totalPrice == null || order.totalPrice === '' ? NaN : Number(order.totalPrice);
  const items = (Array.isArray(order.items) ? order.items : [])
    .flatMap(item => {
      const name = String(item?.name || item?.title || item?.product_name || '').trim();
      if (!name) return [];
      const quantity = Number(item?.quantity);
      return [Number.isFinite(quantity) && quantity > 0 ? `${quantities.format(quantity)} × ${name}` : name];
    });

  return {
    reference: String(order.orderName || 'Pedido'),
    status: DELIVERY_STATUS[statuses[`${order.source}_${order.id}`]] || DELIVERY_STATUS.pending,
    items,
    total: Number.isFinite(total) && total >= 0 && order.source !== 'return' ? currency.format(total) : null,
  };
}

function mapHtml(stops, statuses, labelMode, pendingKeys) {
  const points = stops
    .map((stop, index) => ({
      ...stopCoordinates(stop),
      isNew: isNewStop(stop, pendingKeys),
      cashCollection: stop.source === 'cash_collection',
      collectionStatus: stop.collectionStatus,
      orderName: String(stop.orderName || ''),
      orders: stop.source === 'cash_collection' ? [] : (stop.visitOrders?.length ? stop.visitOrders : [stop])
        .map(order => orderPopupDetails(order, statuses)),
      label: stop.source === 'cash_collection' ? '$' : String(stopLabel(stop.stopNumber || index + 1, labelMode)),
      name: String(stop.customerName || `Parada ${index + 1}`),
      address: [stop.fullAddress || navigationDestination(stop) || 'Sin dirección', stop.address2, stop.addressDescription].filter(Boolean).join(' · '),
      status: statuses[`${stop.source}_${stop.id}`] || 'pending',
    }))
    .filter(point => Number.isFinite(point.lat) && Number.isFinite(point.lng));
  const safePoints = JSON.stringify(points).replace(/</g, '\\u003c');
  return `<!doctype html>
<html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>
html,body,#map{height:100%;margin:0;background:#0f172a} .leaflet-control-attribution{font-size:9px}
.pin{width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font:800 12px system-ui;border:2px solid #fff;box-shadow:0 2px 7px #0008;background:#fb923c}
.pin.cash{background:#92400e;font-size:16px}.pin.done{background:#22c55e}.pin.partial{background:#f59e0b}.pin.failed{background:#f87171}.pin.postponed{background:#a78bfa}.leaflet-popup-content{font:13px system-ui;line-height:1.35}.leaflet-popup-content b{font-size:14px}
.pin.new{background:#155e75;border-color:#67e8f9}.popup-new{color:#155e75;font-weight:800}.popup-order{border-top:1px solid #e2e8f0;margin-top:8px;padding-top:8px}.popup-status{color:#475569}.popup-items{padding-left:17px;margin:4px 0 6px}.popup-total{font-weight:700}
</style></head><body><div id="map"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const points=${safePoints};
const map=L.map('map',{zoomControl:true});
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap'}).addTo(map);
const coords=[];
points.forEach(p=>{
  coords.push([p.lat,p.lng]);
  const state=p.cashCollection?'cash':p.status==='entregado'?'done':p.status==='partial'?'partial':p.status==='cancelled'||p.status==='not_delivered'?'failed':p.status==='postponed'?'postponed':'';
  const icon=L.divIcon({className:'',html:'<div class="pin '+state+(p.isNew?' new':'')+'">'+p.label+(p.isNew?'+':'')+'</div>',iconSize:[30,30],iconAnchor:[15,15]});
  const heading=p.cashCollection?p.name:p.label+'. '+p.name;
  const detail=p.cashCollection
    ? '<div class="popup-order">'+escapeHtml([p.collectionStatus==='transfer_review'?'Transferencia en revisión · No cobrar':'Cobro en efectivo',p.orderName].filter(Boolean).join(' · '))+'</div>'
    : p.orders.map(orderPopup).join('');
  L.marker([p.lat,p.lng],{icon,zIndexOffset:p.cashCollection?1000:p.isNew?500:0}).addTo(map)
    .bindPopup('<b>'+escapeHtml(heading)+'</b><div>'+escapeHtml(p.address)+'</div>'+(p.isNew?'<div class="popup-new">Pedido nuevo por revisar</div>':'')+detail,{maxHeight:220});
});
function orderPopup(order) {
  const items=order.items.length
    ? '<ul class="popup-items">'+order.items.map(item=>'<li>'+escapeHtml(item)+'</li>').join('')+'</ul>'
    : '';
  const total=order.total?'<div class="popup-total">Total del pedido: '+escapeHtml(order.total)+'</div>':'';
  return '<div class="popup-order"><b>'+escapeHtml(order.reference)+'</b><div class="popup-status">'
    +escapeHtml(order.status)+'</div>'+items+total+'</div>';
}
window.centerRoute=function(){if(coords.length){map.invalidateSize();map.fitBounds(coords,{padding:[32,32],maxZoom:15});}};
window.centerRoute();
window.addEventListener('resize',window.centerRoute);
function escapeHtml(value){return value.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));}
</script></body></html>`;
}

export default function RouteMapScreen({ route: navRoute, navigation }) {
  const { routeId, routeName, labelMode = 'numbers' } = navRoute.params || {};
  const insets = useSafeAreaInsets();
  const webRef = useRef(null);
  const [deliveryRoute, setDeliveryRoute] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const value = await getRoute(routeId);
      setDeliveryRoute(value);
      setError('');
      navigation.setOptions({ title: value?.name || routeName || 'Mapa de la ruta' });
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo cargar la ruta');
    } finally { setLoading(false); }
  }, [routeId, routeName, navigation]);
  useRouteRefresh(load);

  const deliveries = routeStops(deliveryRoute);
  const cashStops = cashCollectionStops(deliveryRoute);
  const stops = [...deliveries, ...cashStops];
  const statuses = deliveryRoute?.stop_statuses && typeof deliveryRoute.stop_statuses === 'object' ? deliveryRoute.stop_statuses : {};
  const located = stops.filter(stop => stopCoordinates(stop));
  const pendingOrders = routeStops(deliveryRoute, { byOrder: true }).filter(order =>
    (statuses[`${order.source}_${order.id}`] || 'pending') === 'pending');
  const { pendingKeys } = getLoadExtras(deliveryRoute, pendingOrders);
  const html = useMemo(() => mapHtml(stops, statuses, labelMode, pendingKeys),
    [JSON.stringify(stops), JSON.stringify(statuses), labelMode, JSON.stringify([...pendingKeys])]);
  const next = deliveries.find(stop => !statuses[`${stop.source}_${stop.id}`] || statuses[`${stop.source}_${stop.id}`] === 'pending') || cashStops.find(stop => stop.collectionStatus === 'pending');
  const nextIsCash = next?.source === 'cash_collection';

  function navigateNext() {
    const url = navigationUrl(next);
    if (!url) return Alert.alert('Sin ubicación', 'La siguiente parada no tiene coordenadas ni una dirección válida.');
    Linking.openURL(url).catch(() => Alert.alert('No se pudo abrir Maps', 'Revisa que Google Maps esté instalado.'));
  }

  if (loading && !deliveryRoute) return <View style={s.center}><ActivityIndicator size="large" color={C.green} /></View>;
  if (error && !deliveryRoute) return <View style={s.center}><Text style={s.error}>{error}</Text><TouchableOpacity style={s.retry} onPress={load}><Text style={s.retryText}>Reintentar</Text></TouchableOpacity></View>;

  return (
    <View style={[s.container, { paddingBottom: insets.bottom }]}> 
      <View style={s.summary}>
        <View style={{ flex: 1 }}>
          <Text style={s.summaryTitle}>{stops.length} paradas{cashStops.length > 0 && ` · ${cashStops.length} ${cashStops.length === 1 ? 'cobro' : 'cobros'} en efectivo`}</Text>
          <Text style={s.summaryText}>{located.length === stops.length ? 'Todas ubicadas en el mapa' : `${located.length} ubicadas · ${stops.length - located.length} sin coordenadas`}</Text>
        </View>
        <TouchableOpacity style={s.centerBtn} disabled={!located.length} onPress={() => webRef.current?.injectJavaScript('window.centerRoute && window.centerRoute(); true;')}><Text style={s.centerBtnText}>Centrar</Text></TouchableOpacity>
      </View>
      {!!pendingKeys.size && <Text style={s.newLegend}>+ Pedido nuevo por revisar</Text>}
      <Text style={s.mapHint}>Toca un pin para ver el pedido. Usa «Abrir navegación» para ver el recorrido por calles.</Text>
      {!located.length ? <View style={s.center}>
        <Text style={s.summaryTitle}>Sin ubicaciones para mostrar</Text>
        <Text style={s.emptyText}>Esta ruta no tiene coordenadas válidas. Puedes abrir la dirección de la siguiente parada en Google Maps.</Text>
      </View> : <WebView
        ref={webRef}
        source={{ html }}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled
        style={s.map}
        startInLoadingState
        renderLoading={() => <View style={s.mapLoading}><ActivityIndicator color={C.green} /><Text style={s.loadingText}>Cargando mapa…</Text></View>}
      />}
      {next && (
        <View style={s.footer}>
          <View style={{ flex: 1 }}>
            <Text style={s.nextLabel}>SIGUIENTE PARADA</Text>
            <Text style={s.nextName} numberOfLines={1}>{nextIsCash ? '$' : `${stopLabel(next.stopNumber, labelMode)}.`} {next.customerName}</Text>
            <Text style={s.nextAddress} numberOfLines={1}>{[next.fullAddress || navigationDestination(next) || 'Sin dirección registrada', next.address2].filter(Boolean).join(' · ')}</Text>
          </View>
          <TouchableOpacity style={s.navigateBtn} onPress={navigateNext}><Text style={s.navigateText}>Abrir navegación</Text></TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  newLegend: { backgroundColor: '#164e63', color: '#cffafe', paddingHorizontal: 16, paddingVertical: 7, fontWeight: '700' },
  container: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24, backgroundColor: C.bg },
  error: { color: '#f87171', textAlign: 'center' },
  retry: { borderWidth: 1, borderColor: C.border, borderRadius: 10, paddingHorizontal: 18, paddingVertical: 10 },
  retryText: { color: C.text, fontWeight: '700' },
  summary: { minHeight: 66, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, borderBottomWidth: 1, borderBottomColor: C.borderSoft, backgroundColor: C.card },
  summaryTitle: { color: C.text, fontSize: 15, fontWeight: '800' },
  summaryText: { color: C.muted, fontSize: 11, marginTop: 3 },
  centerBtn: { borderWidth: 1, borderColor: C.blue + '66', backgroundColor: C.blue + '1f', paddingHorizontal: 13, paddingVertical: 8, borderRadius: R.sm },
  centerBtnText: { color: C.blue, fontSize: 12, fontWeight: '700' },
  mapHint: { color: C.muted, fontSize: 11, paddingHorizontal: 16, paddingVertical: 7 },
  emptyText: { color: C.muted, textAlign: 'center', lineHeight: 20 },
  map: { flex: 1, backgroundColor: C.bg },
  mapLoading: { ...StyleSheet.absoluteFillObject, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', gap: 10 },
  loadingText: { color: C.muted, fontSize: 12 },
  footer: { minHeight: 88, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 15, paddingVertical: 12, backgroundColor: C.card, borderTopWidth: 1, borderTopColor: C.borderSoft, ...shadowSoft },
  nextLabel: { color: C.muted, fontSize: 10, fontWeight: '700', letterSpacing: .7 },
  nextName: { color: C.text, fontSize: 14, fontWeight: '800', marginTop: 3 },
  nextAddress: { color: C.muted, fontSize: 11, marginTop: 3 },
  navigateBtn: { backgroundColor: C.blue, borderRadius: R.md, paddingHorizontal: 17, paddingVertical: 12 },
  navigateText: { color: '#082f49', fontSize: 13, fontWeight: '900' },
});
