import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { getRoute } from '../services/api';
import { cashCollectionCoordinates, cashCollectionsByOrder, cashCollectionStatus, routeStops, stopCoordinates, navigationDestination, navigationUrl } from '../utils/routeMap';
import { stopLabel } from '../utils/stopLabel';
import { C, R, shadowSoft } from '../theme';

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

function mapHtml(stops, statuses, labelMode) {
  const points = stops
    .map((stop, index) => ({
      ...stopCoordinates(stop),
      label: String(stopLabel(stop.stopNumber || index + 1, labelMode)),
      name: String(stop.customerName || `Parada ${index + 1}`),
      address: [stop.fullAddress || navigationDestination(stop) || 'Sin dirección', stop.address2, stop.addressDescription].filter(Boolean).join(' · '),
      orderKey: `${stop.source}_${stop.id}`,
      orders: stop.cashVisits ? [] : (stop.visitOrders?.length ? stop.visitOrders : [stop])
        .map(order => orderPopupDetails(order, statuses)),
      cash: stop.collections.map(visit => `${visit.order_label} · ${cashCollectionStatus(visit)}`),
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
.pin.cash{background:#fbbf24;color:#422006;width:38px}.pin.done{background:#22c55e}.pin.partial{background:#f59e0b}.pin.failed{background:#f87171}.pin.postponed{background:#a78bfa}.leaflet-popup-content{font:13px system-ui;line-height:1.35}.leaflet-popup-content b{font-size:14px}
.popup-order{border-top:1px solid #e2e8f0;margin-top:8px;padding-top:8px}.popup-status{color:#475569}.popup-items{padding-left:17px;margin:4px 0 6px}.popup-total{font-weight:700}
</style></head><body><div id="map"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const points=${safePoints};
const map=L.map('map',{zoomControl:true});
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap'}).addTo(map);
const coords=[];
points.forEach(p=>{
  coords.push([p.lat,p.lng]);
  const state=p.status==='entregado'?'done':p.status==='partial'?'partial':p.status==='cancelled'||p.status==='not_delivered'?'failed':p.status==='postponed'?'postponed':'';
  const cash=p.cash.length>0;
  const pinClass=cash?'cash':state;
  const width=cash?38:30;
  const icon=L.divIcon({className:'',html:'<div class="pin '+pinClass+'">'+(cash?'$ ':'')+escapeHtml(p.label)+'</div>',iconSize:[width,30],iconAnchor:[width/2,15]});
  const popup=document.createElement('div');
  const title=document.createElement('b');
  title.textContent=p.label+'. '+p.name;
  popup.append(title);
  const lines=cash?['Cobro en efectivo',...p.cash,p.address]:[p.address];
  lines.forEach(text=>{const line=document.createElement('div');line.textContent=text;popup.append(line);});
  p.orders.forEach(order=>popup.append(orderPopup(order)));
  if(cash){
    const button=document.createElement('button');
    button.type='button';
    button.textContent='Ver pedido';
    button.addEventListener('click',()=>window.ReactNativeWebView?.postMessage(p.orderKey));
    popup.append(button);
  }
  L.marker([p.lat,p.lng],{icon,zIndexOffset:cash?1000:0}).addTo(map).bindPopup(popup,{maxHeight:220});
});
function popupText(tag, text, className) {
  const element=document.createElement(tag);
  element.textContent=text;
  if(className) element.className=className;
  return element;
}
function orderPopup(order) {
  const section=document.createElement('div');
  section.className='popup-order';
  section.append(popupText('b',order.reference),popupText('div',order.status,'popup-status'));
  if(order.items.length){
    const items=document.createElement('ul');
    items.className='popup-items';
    order.items.forEach(item=>items.append(popupText('li',item)));
    section.append(items);
  }
  if(order.total) section.append(popupText('div','Total del pedido: '+order.total,'popup-total'));
  return section;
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
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const stops = useMemo(() => {
    const deliveries = routeStops(deliveryRoute);
    const visits = (deliveryRoute?.cash_collections || []).filter(visit => visit.status !== 'paid_by_transfer');
    const { visitsByStop, ordersWithoutDelivery } = cashCollectionsByOrder(deliveries, visits);
    return [...deliveries, ...ordersWithoutDelivery].map(stop => {
      const collections = stop.cashVisits || visitsByStop.get(`${stop.source}_${stop.id}`) || [];
      const visit = collections[0];
      const coordinates = collections.map(cashCollectionCoordinates).find(Boolean);
      return {
        ...stop,
        ...(coordinates || {}),
        collections,
        fullAddress: stop.fullAddress || visit?.destination,
      };
    });
  }, [deliveryRoute]);
  const statuses = deliveryRoute?.stop_statuses && typeof deliveryRoute.stop_statuses === 'object' ? deliveryRoute.stop_statuses : {};
  const located = stops.filter(stop => stopCoordinates(stop));
  const html = useMemo(() => mapHtml(stops, statuses, labelMode), [stops, statuses, labelMode]);
  const next = stops.find(stop => {
    if (stop.collections.some(visit => visit.status === 'pending')) return true;
    return !stop.cashVisits && (statuses[`${stop.source}_${stop.id}`] || 'pending') === 'pending';
  });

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
          <Text style={s.summaryTitle}>{stops.length} paradas en orden</Text>
          <Text style={s.summaryText}>{located.length === stops.length ? 'Todas ubicadas en el mapa' : `${located.length} ubicadas · ${stops.length - located.length} sin coordenadas`}</Text>
        </View>
        <TouchableOpacity style={s.centerBtn} disabled={!located.length} onPress={() => webRef.current?.injectJavaScript('window.centerRoute && window.centerRoute(); true;')}><Text style={s.centerBtnText}>Centrar</Text></TouchableOpacity>
      </View>
      <Text style={s.mapHint}>Toca un pin para ver el pedido. Los pines con $ indican cobros en efectivo.</Text>
      {!located.length ? <View style={s.center}>
        <Text style={s.summaryTitle}>Sin ubicaciones para mostrar</Text>
        <Text style={s.emptyText}>Esta ruta no tiene coordenadas válidas. Puedes abrir la dirección de la siguiente parada en Google Maps.</Text>
      </View> : <WebView
        ref={webRef}
        source={{ html }}
        onMessage={({ nativeEvent }) => {
          const selectedOrderKey = nativeEvent.data;
          if (stops.some(stop => stop.collections.length && `${stop.source}_${stop.id}` === selectedOrderKey)) {
            navigation.popTo('Route', { routeId, selectedOrderKey }, { merge: true });
          }
        }}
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
            <Text style={s.nextName} numberOfLines={1}>{stopLabel(next.stopNumber, labelMode)}. {next.customerName}</Text>
            <Text style={s.nextAddress} numberOfLines={1}>{[next.fullAddress || navigationDestination(next) || 'Sin dirección registrada', next.address2].filter(Boolean).join(' · ')}</Text>
          </View>
          <TouchableOpacity style={s.navigateBtn} onPress={navigateNext}><Text style={s.navigateText}>Abrir navegación</Text></TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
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
