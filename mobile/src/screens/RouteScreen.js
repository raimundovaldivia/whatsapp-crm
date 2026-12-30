/**
 * RouteScreen — Mapa y lista de paradas de una ruta.
 *
 * Recibe solo routeId por navegación y carga la ruta del backend. Se recarga
 * al volver desde StopScreen, así los estados marcados se reflejan sin pasar
 * callbacks (que React Navigation no puede serializar).
 *
 * El mapa se muestra solo si hay paradas con coordenadas (las agrega la
 * optimización con Google Maps). Sin coordenadas, la lista ocupa toda la
 * pantalla en vez de mostrar un mapa vacío de otra ciudad.
 */
import React, { useState, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, Modal, TextInput, RefreshControl,
  Image, Alert, ScrollView, ActivityIndicator, Linking,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import DraggableFlatList, { ScaleDecorator } from 'react-native-draggable-flatlist';
import * as ImagePicker from 'expo-image-picker';
import { getRoute, createExpense, getSavedSession, updateLoadChecklist, reviewRouteLoadExtras, startRoute, reorderRouteStops, resolveCashCollection } from '../services/api';
import { cashCollectionStatus, navigationDestination, routeStops as stopsOf } from '../utils/routeMap';
import { stopLabel, loadStopLabelMode, saveStopLabelMode } from '../utils/stopLabel';
import { enqueueExpense, flushExpenses, pendingCount, onQueueChange, legacyExpenses, recoverLegacyExpenses } from '../utils/expenseQueue';
import { C, R, shadowSoft } from '../theme';
import RouteLoadSummary, { loadCount } from '../components/RouteLoadSummary';
import PhoneSearch from '../components/PhoneSearch';
import { matchesPhone, phoneDigits } from '../utils/phoneSearch.mjs';
import { buildRouteManifest } from '../utils/routeLoad.mjs';
import { getLoadExtras, isNewStop } from '../utils/routeLoadExtras.mjs';
import { useRouteRefresh } from '../utils/useRouteRefresh';

const CLP = n => `$${Math.round(Number(n) || 0).toLocaleString('es-CL')}`;
const EXPENSE_CATS = ['Combustible', 'Peaje', 'Comida', 'Mantención', 'Otro'];

const STOP_COLORS = {
  pending:   C.orange,
  entregado: C.green,
  partial:   '#f59e0b',
  cancelled: C.red,
  postponed: '#a78bfa',   // reprogramado: el cliente pidió otro día
  not_delivered: C.blue,   // visita cerrada sin modificar el pedido
};

const PAY_LABEL = { efectivo: '💵 Efectivo', transferencia: '🏦 Transferencia', mixto: '💵🏦 Mixto', otro: 'Otro' };

const stopKeyOf = stop => `${stop.source}_${stop.id}`;

function cashCollectionsByOrder(stops, visits) {
  const stopKeysByOrder = new Map();
  for (const stop of stops) {
    for (const order of stop.visitOrders || [stop]) {
      stopKeysByOrder.set(stopKeyOf(order), stopKeyOf(stop));
    }
  }

  const visitsByStop = new Map();
  const ordersWithoutDelivery = new Map();
  for (const visit of visits) {
    const order = { source: visit.source, id: visit.order_id };
    const orderKey = stopKeyOf(order);
    const stopKey = stopKeysByOrder.get(orderKey);
    if (stopKey) {
      const stopVisits = visitsByStop.get(stopKey) || [];
      stopVisits.push(visit);
      visitsByStop.set(stopKey, stopVisits);
    } else {
      if (!ordersWithoutDelivery.has(orderKey)) {
        ordersWithoutDelivery.set(orderKey, {
          ...order, customerName: visit.customer_name, orderName: visit.order_label, cashVisits: [],
        });
      }
      ordersWithoutDelivery.get(orderKey).cashVisits.push(visit);
    }
  }
  return { visitsByStop, ordersWithoutDelivery: [...ordersWithoutDelivery.values()] };
}

function routeWithStopOrder(route, orderedStops) {
  const optimizedRoute = orderedStops.flatMap((stop, index) =>
    (stop.visitOrders || [stop]).map(order => ({ ...order, stopNumber: index + 1 })));
  const ordersByKey = new Map((Array.isArray(route?.orders) ? route.orders : []).map(order => [stopKeyOf(order), order]));
  const orders = optimizedRoute.map(stop => ({ ...(ordersByKey.get(stopKeyOf(stop)) || stop), stopNumber: stop.stopNumber }));
  return { ...route, orders, optimized_route: optimizedRoute, delivery_stops: orderedStops };
}
const isPriorityRetry = stop => stop?.isRetry === true || stop?.deliveryPriority === 'retry' || Number(stop?.dispatchCount || 0) > 0;
const retryDetail = stop => {
  const attempts = Number(stop?.previousAttempts ?? stop?.dispatchCount ?? 0) || 0;
  const reason = stop?.priorityReason || stop?.deliveryNote || 'Pendiente de una ruta anterior';
  return `${attempts ? `${attempts} intento${attempts === 1 ? '' : 's'} anterior${attempts === 1 ? '' : 'es'} · ` : ''}${reason}`;
};

// Orden de despacho: suma cantidad por producto de las paradas de la ruta.
// Devuelve [[nombre, cantidad], ...] de mayor a menor.
function buildChecklist(stops) {
  const totals = new Map();
  for (const st of stops) {
    for (const it of (st.items || [])) {
      if (it?.loadItem === false) continue;
      const name = String(it?.name || it?.title || it?.product_name || '').trim();
      const quantity = Number(it?.quantity);
      if (!name || !Number.isFinite(quantity) || quantity <= 0) continue;
      totals.set(name, (totals.get(name) || 0) + quantity);
    }
  }
  return [...totals].sort((a, b) => b[1] - a[1]);
}

export default function RouteScreen({ route: navRoute, navigation }) {
  const { routeId } = navRoute.params;
  const insets = useSafeAreaInsets();

  const [route,   setRoute]   = useState(null);
  const [loading, setLoading] = useState(true);
  const [error,   setError]   = useState(null);
  const [showManifest, setShowManifest] = useState(false);
  const [checkBusy, setCheckBusy] = useState('');
  const [extrasBusy, setExtrasBusy] = useState(false);
  const loadSequence = useRef(0);
  const [startBusy, setStartBusy] = useState(false);
  const [savingOrder, setSavingOrder] = useState(false);
  const [phoneSearch, setPhoneSearch] = useState(navRoute.params.phoneSearch || '');
  const [cashVisit, setCashVisit] = useState(null);
  const [visitAmount, setVisitAmount] = useState('');
  const [visitBusy, setVisitBusy] = useState(false);
  // Rótulo de paradas: números (1, 2, 3…) o letras (A, B, C… como Google Maps).
  const [labelMode, setLabelMode] = useState('numbers');
  useFocusEffect(useCallback(() => { loadStopLabelMode().then(setLabelMode); }, []));
  function toggleLabelMode() {
    const next = labelMode === 'letters' ? 'numbers' : 'letters';
    setLabelMode(next);
    saveStopLabelMode(next);
  }
  // Rendición de gastos (petróleo, peaje, etc.)
  const [expOpen,  setExpOpen]  = useState(false);
  const [expAmt,   setExpAmt]   = useState('');
  const [expCat,   setExpCat]   = useState('Combustible');
  const [expNote,  setExpNote]  = useState('');
  const [expPhoto, setExpPhoto] = useState(null); // { uri, base64 }
  const [expSaving, setExpSaving] = useState(false);
  const [expPending, setExpPending] = useState(0);   // gastos guardados en el teléfono sin subir
  useFocusEffect(useCallback(() => {
    let alive = true;
    pendingCount().then(n => alive && setExpPending(n));
    const off = onQueueChange(n => alive && setExpPending(n));
    legacyExpenses().then(items => {
      if (!alive || !items.length) return;
      Alert.alert('Gastos anteriores', `Encontramos ${items.length} gastos de la versión anterior. Confirma que son tuyos y que no estén registrados antes de recuperarlos.`, [
        { text: 'Revisar después', style: 'cancel' },
        { text: 'Son míos, recuperar', onPress: () => recoverLegacyExpenses().then(() => flushExpenses()).catch(() => Alert.alert('No se pudo recuperar', 'Los gastos anteriores se conservaron. Intenta nuevamente.')) },
      ]);
    }).catch(() => {});
    flushExpenses().then(r => {
      if (!alive) return;
      if (r.uploaded > 0) Alert.alert('Gastos subidos', `Se subieron ${r.uploaded} gasto(s) que estaban pendientes ✅`);
      if (r.rejected?.length) Alert.alert('Gasto rechazado', `El servidor rechazó un gasto pendiente: ${r.rejected[0]}. Vuelve a cargarlo.`);
    }).catch(() => {});
    return () => { alive = false; off(); };
  }, []));

  async function takeExpensePhoto() {
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) { Alert.alert('Permiso', 'Necesito permiso de cámara para la foto.'); return; }
      const r = await ImagePicker.launchCameraAsync({ quality: 0.4, base64: true });
      if (!r.canceled && r.assets?.[0]) setExpPhoto({ uri: r.assets[0].uri, base64: r.assets[0].base64 });
    } catch (e) { Alert.alert('Cámara', 'No se pudo abrir la cámara.'); }
  }
  function resetExpense() { setExpAmt(''); setExpCat('Combustible'); setExpNote(''); setExpPhoto(null); }
  async function saveExpense() {
    const amt = parseInt(String(expAmt).replace(/\D/g, '')) || 0;
    if (amt <= 0) { Alert.alert('Monto', 'Ingresa el monto del gasto.'); return; }
    setExpSaving(true);
    const payload = { clientRequestId: `expense_${Date.now()}_${Math.random().toString(36).slice(2, 14)}`, amount: amt, category: expCat, note: expNote, routeId,
      photoBase64: expPhoto?.base64 || null, photoMime: 'image/jpeg' };
    try {
      const session = await getSavedSession();
      payload._session = session;
      await createExpense(payload, session);
      setExpOpen(false); resetExpense();
      await load();
      Alert.alert('Listo', 'Gasto registrado ✅');
    } catch (e) {
      const st = e.response?.status;
      if (st === 401) return;
      if (st === 400) { Alert.alert('No se pudo guardar', e.response?.data?.error || 'Revisa el monto o la foto.'); return; }
      // Sin señal / timeout / error del servidor → no perder el gasto: queda en el teléfono
      let n;
      try { const { _session, ...expense } = payload; n = await enqueueExpense(expense, _session); }
      catch { Alert.alert('No se pudo guardar', 'El gasto sigue en el formulario. Libera espacio e intenta de nuevo.'); return; }
      setExpOpen(false); resetExpense();
      Alert.alert('Guardado en el teléfono 📵',
        `No hay conexión ahora. El gasto quedó guardado y se subirá solo cuando vuelva la señal (${n} pendiente${n === 1 ? '' : 's'}).`);
    } finally { setExpSaving(false); }
  }

  const load = useCallback(async () => {
    const request = ++loadSequence.current;
    try {
      const r = await getRoute(routeId);
      if (request !== loadSequence.current) return;
      setRoute(r);
      setError(null);
      if (r?.name) navigation.setOptions({ title: r.name });
    } catch (err) {
      if (request === loadSequence.current && err.response?.status !== 401) {
        setError(err.response?.data?.error || err.message);
      }
    } finally {
      if (request === loadSequence.current) setLoading(false);
    }
  }, [routeId, navigation]);

  useRouteRefresh(load, !!checkBusy || extrasBusy || startBusy || savingOrder);

  async function recordCashVisit(amount) {
    if (visitBusy || !cashVisit) return;
    setVisitBusy(true);
    try {
      await resolveCashCollection(cashVisit.id, amount);
      setCashVisit(null);
      await load();
    } catch (err) {
      Alert.alert('No se pudo registrar el cobro', err.response?.data?.error || 'Revisa tu conexión y vuelve a intentar.');
    } finally {
      setVisitBusy(false);
    }
  }

  if (loading && !route) {
    return (
      <View style={s.center}>
        <ActivityIndicator size="large" color={C.green} />
      </View>
    );
  }
  if (error && !route) {
    return (
      <View style={s.center}>
        <Text style={s.errorText}>{error}</Text>
        <TouchableOpacity style={s.retryBtn} onPress={load}><Text style={s.retryText}>Reintentar</Text></TouchableOpacity>
      </View>
    );
  }

  const stops      = stopsOf(route);
  const query = phoneDigits(phoneSearch);
  const visibleStops = query ? stops.filter(stop => matchesPhone(stop.phone, query)) : stops;
  const cashVisits = route?.cash_collections || [];
  const { visitsByStop, ordersWithoutDelivery } = cashCollectionsByOrder(stops, cashVisits);
  const routeRows = query ? visibleStops : [...visibleStops, ...ordersWithoutDelivery];
  const noMatches = <Text style={s.noMatches}>No hay despachos con ese teléfono</Text>;
  const priorityCount = stops.filter(isPriorityRetry).length;
  const coverageReviewStops = stops.filter(stop => ['outside', 'unlocated'].includes(stop?.coverage?.status));
  const statuses   = route?.stop_statuses && typeof route.stop_statuses === 'object' ? route.stop_statuses : {};
  const pendingStops = stopsOf(route, { byOrder: true }).filter(stop => (statuses[stopKeyOf(stop)] || 'pending') === 'pending');
  const extras = getLoadExtras(route, pendingStops);
  const manifest = buildChecklist(extras.initial);
  const extraLoad = buildRouteManifest(extras.pending);
  const newStops = stops.filter(stop => isNewStop(stop, extras.pendingKeys));
  const routeLoad = buildRouteManifest(pendingStops);
  const payments   = route?.stop_payments && typeof route.stop_payments === 'object' ? route.stop_payments : {};
  const loadChecklist = route?.load_checklist && typeof route.load_checklist === 'object' ? route.load_checklist : {};
  const loadChecklistInvalidated = loadChecklist.__invalidated === true;
  const financial = route?.financial_summary || {};
  const checkedLoad = manifest.filter(([name]) => !!loadChecklist[name]).length;
  const initialComplete = checkedLoad === manifest.length;
  const loadComplete = initialComplete && !extras.pending.length;
  const stateOf    = stop => statuses[stopKeyOf(stop)] || 'pending';
  const colorOf    = stop => STOP_COLORS[stateOf(stop)] || STOP_COLORS.pending;

  const doneCount   = stops.filter(st => stateOf(st) === 'entregado').length;
  const partialCount = stops.filter(st => stateOf(st) === 'partial').length;
  const failedCount = stops.filter(st => stateOf(st) === 'cancelled').length;
  const postponedCount = stops.filter(st => stateOf(st) === 'postponed').length;
  const notDeliveredCount = stops.filter(st => stateOf(st) === 'not_delivered').length;
  const allDone     = (stops.length > 0 || cashVisits.length > 0) && doneCount + partialCount + failedCount + postponedCount + notDeliveredCount === stops.length;

  // Próxima parada pendiente: se resalta para que el chofer no tenga que buscar
  const nextPending = stops.find(st => stateOf(st) === 'pending');

  function openStopDetail(stop) {
    if (stop?.source === 'return' || stop?.isReturn) {
      navigation.navigate('Returns');
      return;
    }
    const notes = route?.stop_notes && typeof route.stop_notes === 'object' ? route.stop_notes : {};
    const stopKey = stopKeyOf(stop);
    navigation.navigate('Stop', {
      stop: { ...stop, note: notes[stopKey] || '' },
      routeId,
      stopKey,
      recordedStatus: stateOf(stop),
      orderStatuses: statuses,
      recordedPayment: payments[stopKey],
      isFirstPurchase: route?.firstPurchaseStopKeys?.includes(stopKey) === true,
      stopNumber: stop.stopNumber,
      stopLabel:  stopLabel(stop.stopNumber, labelMode),
      totalStops: stops.length,
    });
  }

  function renderCashVisit(visit, showOrderLabel) {
    const status = cashCollectionStatus(visit);
    return (
      <View key={visit.id} style={s.cashVisit}>
        <Text style={s.moneyTitle}>Cobro en efectivo{showOrderLabel ? ` · ${visit.order_label}` : ''}</Text>
        <Text style={s.mutedVisit}>{status}</Text>
        {visit.status !== 'transfer_review' && visit.status !== 'paid_by_transfer' && (
          <TouchableOpacity accessibilityRole="link" onPress={() => Linking.openURL(
            `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(visit.destination)}`
          ).catch(() => Alert.alert('No se pudo abrir el mapa'))}>
            <Text style={s.cashDirections}>Cómo llegar</Text>
          </TouchableOpacity>
        )}
        {visit.status === 'pending' && route.status !== 'cancelled' && (
          <TouchableOpacity style={s.mapsBtn} accessibilityRole="button" onPress={() => {
            setVisitAmount(String(visit.scheduled_balance));
            setCashVisit(visit);
          }}>
            <Text style={s.mapsBtnText}>Registrar visita</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  function openRouteMap() {
    navigation.navigate('RouteMap', { routeId, routeName: route?.name || 'Mapa de la ruta', labelMode });
  }

  async function handleDragEnd({ data, from, to }) {
    if (from === to || savingOrder || query) return;
    const deliveryStops = data.filter(stop => !stop.cashVisits);
    if (deliveryStops.length !== stops.length ||
        deliveryStops.every((stop, index) => stopKeyOf(stop) === stopKeyOf(stops[index]))) return;
    const previousRoute = route;
    const orderedStops = deliveryStops.map((stop, index) => ({ ...stop, stopNumber: index + 1 }));
    setRoute(current => routeWithStopOrder(current, orderedStops));
    setSavingOrder(true);
    ++loadSequence.current;
    try {
      const saved = await reorderRouteStops(routeId, orderedStops.flatMap(stop => (stop.visitOrders || [stop]).map(stopKeyOf)));
      setRoute(current => ({
        ...current,
        orders: saved.orders,
        optimized_route: saved.optimizedRoute,
      }));
    } catch (err) {
      setRoute(previousRoute);
      Alert.alert('No se pudo guardar el orden', err.response?.data?.error || 'Revisa tu conexión e intenta nuevamente.');
    } finally {
      setSavingOrder(false);
    }
  }

  async function toggleLoad(itemName) {
    const next = !loadChecklist[itemName];
    setCheckBusy(itemName);
    ++loadSequence.current;
    try {
      await updateLoadChecklist(routeId, itemName, next);
    } catch (err) {
      Alert.alert('No se pudo guardar', err.response?.data?.error || 'Revisa tu conexión e intenta nuevamente.');
    } finally {
      await load();
      setCheckBusy('');
    }
  }

  async function markExtrasReviewed() {
    if (extrasBusy || checkBusy || startBusy) return;
    setExtrasBusy(true);
    ++loadSequence.current;
    try {
      await reviewRouteLoadExtras(routeId, extras.review);
    } catch (err) {
      Alert.alert('No se pudo guardar la revisión', err.response?.data?.error || 'Revisa tu conexión e intenta nuevamente.');
    } finally {
      await load();
      setExtrasBusy(false);
    }
  }

  const extraCard = newStops.length > 0 ? (
    <View style={s.extraCard}>
      <Text accessibilityRole="header" style={s.manifestTitle}>
        {newStops.length === 1 ? '1 parada con pedidos nuevos' : `${newStops.length} paradas con pedidos nuevos`}
      </Text>
      {newStops.map(stop => (
        <TouchableOpacity key={stopKeyOf(stop)} style={s.extraStopRow} onPress={() => openStopDetail(stop)}>
          <Text style={s.extraStopName}>{stopLabel(stop.stopNumber, labelMode)}. {stop.customerName || stop.orderName}</Text>
          <Text style={s.newLabel}>Nuevo</Text>
        </TouchableOpacity>
      ))}
      {extraLoad.totalPackages > 0
        ? <RouteLoadSummary load={extraLoad} embedded title="Productos extra por revisar" />
        : <Text style={s.manifestProgress}>Estos pedidos no agregan productos a la carga.</Text>}
      <TouchableOpacity
        accessibilityRole="button"
        disabled={extrasBusy || !!checkBusy || startBusy}
        style={s.extraReviewButton}
        onPress={markExtrasReviewed}>
        <Text style={s.extraReviewText}>{extrasBusy ? 'Guardando…' : 'Marcar adicionales como revisados'}</Text>
      </TouchableOpacity>
    </View>
  ) : null;

  function confirmStartRoute() {
    if (!loadComplete || checkBusy || extrasBusy || startBusy) return;
    Alert.alert(
      '¿Carga completa?',
      `Confirmas que llevas ${loadCount(routeLoad.totalPackages)} bultos o piezas para ${stops.length} paradas. Al continuar, los pedidos quedarán en camino.`,
      [
        { text: 'Seguir revisando', style: 'cancel' },
        { text: 'Iniciar reparto', onPress: async () => {
          setStartBusy(true);
          ++loadSequence.current;
          try {
            const started = await startRoute(routeId);
            if (started?.route) setRoute(current => ({ ...current, ...started.route }));
            const notices = started?.customerNotifications;
            if (notices) {
              const detail = notices.failed
                ? `${notices.sent} clientes avisados. ${notices.failed} aviso${notices.failed === 1 ? '' : 's'} no pudo enviarse; revisa esas paradas en el chat.`
                : `${notices.sent} clientes fueron avisados de que su pedido ya está con el repartidor.`;
              Alert.alert('Reparto iniciado', notices.queued ? `${detail} ${notices.queued} avisos en cola.` : detail);
            }
          } catch (err) {
            Alert.alert('No se pudo iniciar', err.response?.data?.error || 'Revisa tu conexión e intenta nuevamente.');
            await load();
          } finally { setStartBusy(false); }
        } },
      ]
    );
  }

  if (route?.status === 'sent') {
    return (
      <View style={s.container}>
        <ScrollView contentContainerStyle={s.preStartContent} keyboardShouldPersistTaps="handled"
          refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
          <PhoneSearch value={phoneSearch} onChangeText={setPhoneSearch} />
          {!!query && (visibleStops.length ? visibleStops.map(stop => (
            <TouchableOpacity key={stopKeyOf(stop)} onPress={() => openStopDetail(stop)}
              style={s.coverageStopBtn} accessibilityRole="button">
              <Text style={s.coverageStopText}>{stop.customerName || stop.orderName} · {stop.phone}</Text>
              <Text style={s.coverageStopLink}>Ver entrega</Text>
            </TouchableOpacity>
          )) : noMatches)}
          <View style={s.preStartHero}>
            <Text style={s.preStartIcon}>📦</Text>
            <Text style={s.preStartTitle}>Consolidación de carga</Text>
            <Text style={s.preStartText}>Revisa y marca cada producto antes de comenzar el reparto.</Text>
          </View>

          {cashVisits.filter(visit => visit.status === 'transfer_review').map(visit => (
            <View key={visit.id} style={s.stopCard}>
              <View style={s.stopBody}>
                <Text style={s.stopName}>{visit.customer_name}</Text>
                {renderCashVisit(visit, true)}
              </View>
            </View>
          ))}

          <View style={s.preStartStats}>
            <View style={s.preStartStat}><Text style={s.preStartStatValue}>{stops.length}</Text><Text style={s.preStartStatLabel}>Paradas</Text></View>
            <View style={s.preStartStat}><Text style={s.preStartStatValue}>{loadCount(routeLoad.totalPackages)}</Text><Text style={s.preStartStatLabel}>Bultos/piezas</Text></View>
            <View style={s.preStartStat}><Text style={[s.preStartStatValue, loadComplete && { color: C.green }]}>{checkedLoad}/{manifest.length}</Text><Text style={s.preStartStatLabel}>Revisados</Text></View>
          </View>

          <TouchableOpacity onPress={openRouteMap} style={s.mapsBtn} accessibilityRole="button">
            <Text style={s.mapsBtnText}>Ver mapa de la ruta</Text>
          </TouchableOpacity>

          {priorityCount > 0 && (
            <View style={s.priorityNotice}>
              <Text style={s.priorityNoticeTitle}>⚠️ {priorityCount} entrega{priorityCount === 1 ? '' : 's'} con prioridad</Text>
              <Text style={s.priorityNoticeText}>Son pedidos pendientes de rutas anteriores. Deben realizarse antes que las entregas nuevas y ya aparecen al inicio del recorrido.</Text>
            </View>
          )}

          {coverageReviewStops.length > 0 && (
            <View style={s.coverageNotice}>
              <Text style={s.coverageNoticeTitle}>📍 {coverageReviewStops.length} dirección{coverageReviewStops.length === 1 ? '' : 'es'} por verificar</Text>
              <Text style={s.coverageNoticeText}>Están fuera del rango o no pudieron ubicarse. Ábrelas para confirmar y corregir la dirección antes de salir.</Text>
              {coverageReviewStops.map(stop => (
                <TouchableOpacity key={stopKeyOf(stop)} onPress={() => openStopDetail(stop)} style={s.coverageStopBtn}>
                  <Text style={s.coverageStopText}>{stop.customerName || stop.orderName} · {stop.coverage?.status === 'outside' ? `${stop.coverage.distanceKm} km` : 'sin ubicar'}</Text>
                  <Text style={s.coverageStopLink}>Revisar →</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}

          <RouteLoadSummary load={routeLoad} />
          {extraCard}

          <View style={[s.manifestCard, { marginHorizontal: 0 }]}>
            <View style={s.manifestHead}>
              <View>
                <Text style={s.manifestTitle}>Checklist obligatorio</Text>
                <Text style={s.manifestProgress}>{initialComplete ? 'Carga inicial revisada' : `${manifest.length - checkedLoad} de ${manifest.length} productos iniciales por revisar`}</Text>
              </View>
            </View>
            {manifest.map(([name, qty]) => {
              const checked = !!loadChecklist[name];
              return (
                <TouchableOpacity key={name} style={s.manifestRow} onPress={() => toggleLoad(name)} disabled={!!checkBusy || extrasBusy || startBusy} activeOpacity={0.75}>
                  <View style={[s.loadCheck, checked && s.loadCheckOn]}><Text style={s.loadCheckText}>{checked ? '✓' : ''}</Text></View>
                  <Text style={[s.manifestName, checked && s.manifestNameDone]}>{name}</Text>
                  <View style={s.quantityBadge}><Text style={s.quantityBadgeText}>{qty}</Text></View>
                </TouchableOpacity>
              );
            })}
          </View>

          <Text style={s.preStartHint}>Al iniciar, la ruta y sus pedidos cambiarán a “En camino”. Después ya no se podrá modificar esta carga.</Text>
        </ScrollView>
        <View style={s.preStartFooter}>
          <TouchableOpacity
            style={[s.startRouteBtn, (!loadComplete || !!checkBusy || extrasBusy || startBusy) && s.startRouteBtnDisabled]}
            onPress={confirmStartRoute}
            disabled={!loadComplete || !!checkBusy || extrasBusy || startBusy}>
            {startBusy ? <ActivityIndicator color="#052e16" /> : <Text style={s.startRouteBtnText}>{loadComplete ? '▶  Iniciar reparto' : initialComplete ? 'Revisa los productos extra' : `Faltan ${manifest.length - checkedLoad} por revisar`}</Text>}
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={s.container}>
      {/* Lista de paradas (sin mapa embebido: el chofer navega con "Abrir en Maps") */}
      <View style={s.listContainer}>
        <View style={s.listHeader}>
          <Text style={s.listTitle} numberOfLines={1}>
            Paradas ({stops.length}) · ✓{doneCount}/{stops.length}
          </Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TouchableOpacity onPress={toggleLabelMode} style={s.labelBtn} accessibilityLabel="Cambiar numeración de paradas">
              <Text style={[s.labelBtnText, labelMode === 'numbers' && s.labelBtnOn]}>123</Text>
              <Text style={s.labelBtnSep}>|</Text>
              <Text style={[s.labelBtnText, labelMode === 'letters' && s.labelBtnOn]}>ABC</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setExpOpen(true)} style={s.gastoBtn}>
              <Text style={s.gastoBtnText}>💸 Gasto</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={openRouteMap} style={s.mapsBtn}>
              <Text style={s.mapsBtnText}>Mapa</Text>
            </TouchableOpacity>
          </View>
        </View>

        {expPending > 0 && (
          <TouchableOpacity onPress={() => flushExpenses().then(r => r.uploaded ? Alert.alert('Listo', `Se subieron ${r.uploaded} gasto(s) ✅`) : Alert.alert('Sin conexión', 'Todavía no se pueden subir. Se reintenta solo.'))}
            style={s.pendingBar} activeOpacity={0.8}>
            <Text style={s.pendingBarText}>📵 {expPending} gasto{expPending === 1 ? '' : 's'} guardado{expPending === 1 ? '' : 's'} en el teléfono, sin subir · toca para reintentar</Text>
          </TouchableOpacity>
        )}

        <View style={s.phoneSearch}>
          <PhoneSearch value={phoneSearch} onChangeText={setPhoneSearch} disabled={savingOrder} />
        </View>
        <DraggableFlatList
          data={routeRows}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={query ? noMatches : null}
          keyExtractor={stopKeyOf}
          onDragEnd={handleDragEnd}
          activationDistance={8}
          autoscrollThreshold={70}
          autoscrollSpeed={150}
          dragItemOverflow
          contentContainerStyle={{ paddingBottom: insets.bottom + 48 }}
          refreshing={loading && !savingOrder}
          onRefresh={savingOrder ? undefined : load}
          ListHeaderComponent={query ? null : (
            <>
              {extraCard}
              <View style={s.reorderHint}>
                <Text style={s.reorderHintIcon}>↕</Text>
                <Text style={s.reorderHintText}>Mantén presionada una parada y arrástrala para cambiar el orden.</Text>
                {savingOrder ? <ActivityIndicator size="small" color={C.green} /> : null}
              </View>
              {priorityCount > 0 && (
                <View style={s.priorityNotice}>
                  <Text style={s.priorityNoticeTitle}>⚠️ Primero: {priorityCount} reintento{priorityCount === 1 ? '' : 's'} prioritario{priorityCount === 1 ? '' : 's'}</Text>
                  <Text style={s.priorityNoticeText}>Estas entregas vienen de rutas anteriores y están ubicadas al comienzo del recorrido.</Text>
                </View>
              )}
              {coverageReviewStops.length > 0 && (
                <View style={s.coverageNotice}>
                  <Text style={s.coverageNoticeTitle}>📍 {coverageReviewStops.length} dirección{coverageReviewStops.length === 1 ? '' : 'es'} por verificar</Text>
                  <Text style={s.coverageNoticeText}>El repartidor puede abrir cada parada y corregirla desde el detalle.</Text>
                </View>
              )}
              <View style={s.moneyCard}>
                <View style={s.moneyHead}><Text style={s.moneyTitle}>💰 Resumen del recorrido</Text><Text style={s.moneyValue}>{CLP(financial.routeValue)}</Text></View>
                <View style={s.moneyGrid}>
                  <View style={s.moneyItem}><Text style={s.moneyLabel}>Efectivo recibido</Text><Text style={[s.moneyNumber, { color: C.green }]}>{CLP(financial.cashCollected)}</Text></View>
                  <View style={s.moneyItem}><Text style={s.moneyLabel}>Transferencias</Text><Text style={[s.moneyNumber, { color: C.blue }]}>{CLP(financial.transferCollected)}</Text></View>
                  <View style={s.moneyItem}><Text style={s.moneyLabel}>Gastos ({financial.expenseCount || 0})</Text><Text style={[s.moneyNumber, { color: C.orange }]}>-{CLP(financial.expensesTotal)}</Text></View>
                  <View style={s.moneyItem}><Text style={s.moneyLabel}>Efectivo neto</Text><Text style={[s.moneyNumber, { color: Number(financial.netCash) >= 0 ? C.green : C.red }]}>{CLP(financial.netCash)}</Text></View>
                </View>
              </View>
              {manifest.length > 0 && (
                <View style={[s.manifestCard, loadChecklistInvalidated && { borderColor: C.orange }]}>
                  <TouchableOpacity style={s.manifestHead} onPress={() => setShowManifest(v => !v)} activeOpacity={0.7}>
                    <View>
                      <Text style={s.manifestTitle}>{loadChecklistInvalidated ? '⚠️ Checklist de carga desactivado' : `📦 Control de carga · ${checkedLoad}/${manifest.length}`}</Text>
                      <Text style={s.manifestProgress}>{loadCount(routeLoad.totalPackages)} bultos/piezas pendientes{!loadChecklistInvalidated && checkedLoad === manifest.length ? ' · carga completa ✅' : ''}</Text>
                    </View>
                    <Text style={s.manifestToggle}>{showManifest ? 'Ocultar' : 'Ver carga'}</Text>
                  </TouchableOpacity>
                  {loadChecklistInvalidated && (
                    <Text style={[s.manifestProgress, { paddingHorizontal: 14, paddingBottom: 10, color: C.orange }]}>Se agregó una parada después de iniciar. Esta lista muestra la carga actual, pero ya no certifica el control inicial.</Text>
                  )}
                  {showManifest && <RouteLoadSummary load={routeLoad} embedded />}
                  {showManifest && manifest.map(([name, qty]) => {
                    const checked = !!loadChecklist[name];
                    return (
                      <TouchableOpacity key={name} style={s.manifestRow} disabled activeOpacity={1}>
                        <View style={[s.loadCheck, checked && s.loadCheckOn]}><Text style={s.loadCheckText}>{checked ? '✓' : ''}</Text></View>
                        <Text style={[s.manifestName, checked && s.manifestNameDone]}>{name}</Text>
                        <Text style={s.manifestQty}>{qty}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}
            </>
          )}
          renderItem={({ item: stop, drag, isActive }) => {
            if (stop.cashVisits) {
              return (
                <View style={s.stopCard}>
                  <View style={s.stopBody}>
                    <Text style={s.stopName}>{stop.customerName}</Text>
                    <Text style={s.stopAddr}>{stop.orderName}</Text>
                    {stop.cashVisits.map(visit => renderCashVisit(visit, false))}
                  </View>
                </View>
              );
            }
            const visits = visitsByStop.get(stopKeyOf(stop)) || [];
            const state  = stateOf(stop);
            const color  = colorOf(stop);
            const isDone = state !== 'pending';
            const isNew = isNewStop(stop, extras.pendingKeys);
            const isNext = nextPending && stopKeyOf(nextPending) === stopKeyOf(stop);
            const pay    = payments[stopKeyOf(stop)];
            return (
              <ScaleDecorator>
                <View style={visits.length ? s.stopCardWithCash : undefined}>
                  <TouchableOpacity
                    style={[s.stopCard, stop?.coverage?.status === 'outside' && s.stopOutside, isDone && s.stopDone, visits.length > 0 && s.stopCardCashHeader, isNext && s.stopNext, isActive && s.stopDragging, isNew && s.newStop]}
                    onPress={() => !isActive && openStopDetail(stop)}
                    onLongPress={!query && !savingOrder ? drag : undefined}
                    delayLongPress={220}
                    disabled={savingOrder}
                    accessibilityHint={query ? undefined : 'Mantén presionado para mover esta parada'}
                    activeOpacity={0.75}>
                    {!query && <View style={s.dragHandle}>
                      <Text style={s.dragHandleText}>☰</Text>
                    </View>}
                    <View style={[s.stopNum, { backgroundColor: color }]}>
                      <Text style={[s.stopNumText, labelMode === 'letters' && String(stopLabel(stop.stopNumber, labelMode)).length > 1 && { fontSize: 12 }]}>{stopLabel(stop.stopNumber, labelMode)}</Text>
                    </View>
                    <View style={s.stopBody}>
                      <Text style={[s.stopName, isDone && s.textDone]} numberOfLines={1}>
                        {stop.customerName}
                      </Text>
                      {isNew && <Text style={s.newLabel}>Nuevo</Text>}
                      {!!query && <Text style={s.stopAddr}>{stop.phone}</Text>}
                      <Text style={s.stopAddr} numberOfLines={2}>{[stop.fullAddress || navigationDestination(stop) || 'Sin dirección', stop.address2].filter(Boolean).join(' · ')}</Text>
                      {stop?.coverage?.status === 'outside' ? <Text style={s.coverageChip}>⚠ Fuera de cobertura · {stop.coverage.distanceKm} km</Text> : null}
                      {stop?.coverage?.status === 'unlocated' ? <Text style={s.coverageChip}>⚠ Dirección sin ubicar</Text> : null}
                      {stop.visitOrders && <Text style={s.stopHistory}>{stop.visitOrders.length} pedidos · {stop.orderName}</Text>}
                      {stop.isReturn ? <Text style={s.stopHistory}>↩️ Cambio/devolución · abre para confirmar retiro y reemplazo</Text> : null}
                      {!isDone && stop.prepaid && <Text style={s.stopPay}>Ya pagado · Saldo $0</Text>}
                      {isPriorityRetry(stop) && (
                        <View style={s.retryChip}>
                          <Text style={s.retryChipTitle}>⚠ PRIORIDAD · REINTENTO</Text>
                          <Text style={s.retryChipText} numberOfLines={2}>{retryDetail(stop)}</Text>
                        </View>
                      )}
                      {Array.isArray(stop.attemptHistory) && stop.attemptHistory.length > 0 ? (
                        <Text style={s.stopHistory} numberOfLines={1}>↩️ {stop.attemptHistory.length} intento{stop.attemptHistory.length === 1 ? '' : 's'} anterior{stop.attemptHistory.length === 1 ? '' : 'es'} · revisar motivo</Text>
                      ) : null}
                      {stop.durationText ? (
                        <Text style={s.stopTime}>{stop.distanceText} · {stop.durationText}</Text>
                      ) : null}
                      {isDone && pay ? (
                        <Text style={s.stopPay}>{pay === 'prepaid' ? 'Pagado antes de la entrega' : PAY_LABEL[pay] || pay}</Text>
                      ) : null}
                    </View>
                    <View style={[s.badge, { backgroundColor: color + '22', borderColor: color + '44' }]}>
                      <Text style={[s.badgeText, { color }]}>
                        {state === 'entregado' ? 'Entregado' : state === 'partial' ? 'Entrega parcial' : state === 'cancelled' ? 'Cancelado' : state === 'postponed' ? 'Reprogramado' : state === 'not_delivered' ? 'Sin entrega' : isNext ? 'Siguiente' : 'Pendiente'}
                      </Text>
                    </View>
                  </TouchableOpacity>
                  {visits.length > 0 && (
                    <View style={s.stopCashBody}>
                      {visits.map(visit => renderCashVisit(visit, true))}
                    </View>
                  )}
                </View>
              </ScaleDecorator>
            );
          }}
          ListFooterComponent={query ? null : <>
            {allDone && !cashVisits.some(visit => ['pending', 'transfer_review'].includes(visit.status)) && (
            <View style={s.summary}>
              <Text style={s.summaryText}>
                🎉 Ruta completada: {doneCount} entregados{partialCount ? ` · ${partialCount} parciales` : ''}{failedCount ? ` · ${failedCount} cancelados` : ''}{postponedCount ? ` · ${postponedCount} reprogramados` : ''}{notDeliveredCount ? ` · ${notDeliveredCount} sin entrega` : ''}
              </Text>
            </View>
            )}
          </>}
        />
      </View>

      <Modal visible={!!cashVisit} transparent animationType="slide" onRequestClose={() => { if (!visitBusy) setCashVisit(null); }}>
        <View style={s.modalWrap}>
          <View style={s.modalCard}>
            <Text style={s.modalTitle}>Cobro a {cashVisit?.customer_name}</Text>
            <Text style={s.fieldLabel}>Monto recibido en efectivo</Text>
            <TextInput style={s.input} value={visitAmount} onChangeText={setVisitAmount}
              keyboardType="number-pad" editable={!visitBusy} accessibilityLabel="Monto recibido en efectivo" />
            <TouchableOpacity style={s.mapsBtn} disabled={visitBusy || !/^[1-9][0-9]*$/.test(visitAmount) || Number(visitAmount) > cashVisit?.scheduled_balance}
              onPress={() => Alert.alert('Confirmar cobro', `¿Recibiste ${CLP(visitAmount)} en efectivo?`, [
                { text:'Volver', style:'cancel' }, { text:'Confirmar', onPress:() => recordCashVisit(Number(visitAmount)) },
              ])}>
              <Text style={s.mapsBtnText}>{visitBusy ? 'Guardando…' : 'Confirmar efectivo recibido'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={s.mapsBtn} disabled={visitBusy}
              onPress={() => Alert.alert('Cerrar visita', '¿Confirmas que no recibiste efectivo?', [
                { text:'Volver', style:'cancel' }, { text:'Sin cobro', onPress:() => recordCashVisit(0) },
              ])}>
              <Text style={s.mapsBtnText}>Cerrar sin cobro</Text>
            </TouchableOpacity>
            <TouchableOpacity style={s.mapsBtn} disabled={visitBusy} onPress={() => setCashVisit(null)}>
              <Text style={s.mapsBtnText}>Volver</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Modal: rendir gasto */}
      <Modal visible={expOpen} transparent animationType="slide" onRequestClose={() => setExpOpen(false)}>
        <View style={s.modalWrap}>
          <View style={s.modalCard}>
            <ScrollView>
              <Text style={s.modalTitle}>💸 Rendir gasto</Text>

              <Text style={s.fieldLabel}>Monto</Text>
              <TextInput style={s.input} value={expAmt} onChangeText={setExpAmt}
                placeholder="$" placeholderTextColor={C.muted} keyboardType="number-pad" />

              <Text style={s.fieldLabel}>Categoría</Text>
              <View style={s.catRow}>
                {EXPENSE_CATS.map(c => (
                  <TouchableOpacity key={c} onPress={() => setExpCat(c)}
                    style={[s.catChip, expCat === c && s.catChipOn]}>
                    <Text style={[s.catChipTxt, expCat === c && s.catChipTxtOn]}>{c}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <Text style={s.fieldLabel}>Nota (opcional)</Text>
              <TextInput style={[s.input, { minHeight: 50, textAlignVertical: 'top' }]} value={expNote}
                onChangeText={setExpNote} placeholder="Ej: petróleo estación Copec" placeholderTextColor={C.muted} multiline />

              <TouchableOpacity style={s.photoBtn} onPress={takeExpensePhoto}>
                <Text style={s.photoBtnTxt}>{expPhoto ? '📷 Cambiar foto' : '📷 Tomar foto (boleta)'}</Text>
              </TouchableOpacity>
              {expPhoto ? <Image source={{ uri: expPhoto.uri }} style={s.photoPreview} /> : null}

              <View style={s.modalActions}>
                <TouchableOpacity style={s.cancelBtn} onPress={() => { setExpOpen(false); }} disabled={expSaving}>
                  <Text style={s.cancelTxt}>Cancelar</Text>
                </TouchableOpacity>
                <TouchableOpacity style={s.saveBtn} onPress={saveExpense} disabled={expSaving}>
                  <Text style={s.saveTxt}>{expSaving ? 'Guardando…' : 'Guardar gasto'}</Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  extraCard: { marginVertical: 10, padding: 14, gap: 8, backgroundColor: C.card, borderRadius: R.lg, borderWidth: 1, borderColor: '#67e8f9' },
  extraStopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44, gap: 12 },
  extraStopName: { color: C.text, flex: 1, fontWeight: '700' },
  newLabel: { color: '#67e8f9', fontWeight: '800' },
  newStop: { borderColor: '#67e8f9', borderWidth: 1 },
  extraReviewButton: { borderRadius: 10, backgroundColor: '#164e63', padding: 12 },
  extraReviewText: { color: '#cffafe', textAlign: 'center', fontWeight: '800' },
  phoneSearch: { marginHorizontal: 14, marginVertical: 8 },
  noMatches: { color: C.muted, textAlign: 'center', padding: 20 },
  container:    { flex: 1, backgroundColor: C.bg },
  center:       { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  errorText:    { color: C.red, fontSize: 14, textAlign: 'center' },
  retryBtn:     { backgroundColor: C.card, borderRadius: 10, paddingHorizontal: 20, paddingVertical: 10, borderWidth: 1, borderColor: C.border },
  retryText:    { color: C.text, fontWeight: '600' },

  manifestCard: { backgroundColor: C.card, borderRadius: R.lg, borderWidth: 1, borderColor: C.borderSoft, marginHorizontal: 12, marginTop: 10, marginBottom: 10, overflow: 'hidden', ...shadowSoft },
  manifestHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 11 },
  manifestTitle:{ color: C.text, fontWeight: '700', fontSize: 14 },
  manifestProgress:{ color: C.muted, fontSize: 11, marginTop: 3 },
  manifestToggle:{ color: C.green, fontWeight: '600', fontSize: 13 },
  manifestRow:  { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.border },
  manifestName: { color: C.muted, fontSize: 14, flex: 1, marginRight: 10 },
  manifestNameDone:{ color: C.green, textDecorationLine: 'line-through' },
  manifestQty:  { color: C.text, fontWeight: '800', fontSize: 15 },
  loadCheck:    { width: 25, height: 25, borderRadius: 7, borderWidth: 2, borderColor: C.border, alignItems: 'center', justifyContent: 'center' },
  loadCheckOn:  { backgroundColor: C.green, borderColor: C.green },
  loadCheckText:{ color: '#052e16', fontSize: 16, fontWeight: '900' },
  quantityBadge:{ minWidth: 42, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, backgroundColor: C.bg, alignItems: 'center' },
  quantityBadgeText:{ color: C.text, fontWeight: '900', fontSize: 16 },
  preStartContent:{ padding: 16, paddingBottom: 28 },
  preStartHero:{ alignItems: 'center', paddingVertical: 22, paddingHorizontal: 18, backgroundColor: C.bgSoft, borderRadius: R.xl, borderWidth: 1, borderColor: C.borderSoft, marginBottom: 14 },
  preStartIcon:{ fontSize: 42, marginBottom: 8 },
  preStartTitle:{ color: C.text, fontSize: 23, fontWeight: '900', textAlign: 'center' },
  preStartText:{ color: C.muted, fontSize: 14, lineHeight: 20, textAlign: 'center', marginTop: 7 },
  preStartStats:{ flexDirection: 'row', gap: 8, marginBottom: 6 },
  preStartStat:{ flex: 1, backgroundColor: C.card, borderWidth: 1, borderColor: C.borderSoft, borderRadius: R.md, paddingVertical: 13, alignItems: 'center', ...shadowSoft },
  preStartStatValue:{ color: C.text, fontSize: 19, fontWeight: '900' },
  preStartStatLabel:{ color: C.muted, fontSize: 11, marginTop: 2 },
  preStartHint:{ color: C.muted, fontSize: 12, lineHeight: 18, textAlign: 'center', paddingHorizontal: 10, marginTop: 6 },
  preStartFooter:{ padding: 14, borderTopWidth: 1, borderTopColor: C.borderSoft, backgroundColor: C.card },
  startRouteBtn:{ minHeight: 56, borderRadius: R.md, backgroundColor: C.green, alignItems: 'center', justifyContent: 'center' },
  startRouteBtnDisabled:{ backgroundColor: C.border },
  startRouteBtnText:{ color: C.inkOnAccent, fontSize: 16, fontWeight: '900' },

  priorityNotice:{ backgroundColor: '#2A210D', borderWidth: 1, borderColor: '#8A6113', borderRadius: R.md, padding: 13, marginHorizontal: 12, marginBottom: 10 },
  priorityNoticeTitle:{ color: '#fbbf24', fontSize: 14, fontWeight: '900' },
  priorityNoticeText:{ color: '#fde68a', fontSize: 12, lineHeight: 18, marginTop: 4 },
  coverageNotice:{ backgroundColor: '#3a180d', borderWidth: 1, borderColor: '#ef444477', borderRadius: R.md, padding: 13, marginHorizontal: 12, marginBottom: 10 },
  coverageNoticeTitle:{ color: '#fca5a5', fontSize: 14, fontWeight: '900' },
  coverageNoticeText:{ color: '#fecaca', fontSize: 12, lineHeight: 18, marginTop: 4, marginBottom: 5 },
  coverageStopBtn:{ flexDirection: 'row', alignItems: 'center', gap: 8, borderTopWidth: 1, borderTopColor: '#ef444433', paddingVertical: 9 },
  coverageStopText:{ flex: 1, color: C.text, fontSize: 12, fontWeight: '700' },
  coverageStopLink:{ color: '#fca5a5', fontSize: 12, fontWeight: '900' },
  retryChip:{ backgroundColor: '#3a2a10', borderRadius: 8, borderWidth: 1, borderColor: '#f59e0b66', paddingHorizontal: 8, paddingVertical: 6, marginTop: 7 },
  retryChipTitle:{ color: '#fbbf24', fontSize: 10, fontWeight: '900' },
  retryChipText:{ color: '#fde68a', fontSize: 11, lineHeight: 15, marginTop: 2 },

  moneyCard:    { backgroundColor: C.card, borderRadius: R.lg, borderWidth: 1, borderColor: C.green + '55', marginHorizontal: 12, marginTop: 10, padding: 15, gap: 11, ...shadowSoft },
  moneyHead:    { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cashVisit:    { gap: 6, marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: C.borderSoft },
  cashDirections: { color: C.blue, fontSize: 13, paddingVertical: 4 },
  stopCardWithCash: { marginHorizontal: 12, marginTop: 9, backgroundColor: C.card, borderWidth: 1, borderColor: C.borderSoft, borderRadius: R.md, ...shadowSoft },
  stopCardCashHeader: { marginHorizontal: 0, marginTop: 0, borderWidth: 0, ...shadowSoft, elevation: 0, shadowOpacity: 0 },
  stopCashBody: { paddingHorizontal: 14, paddingBottom: 14 },
  mutedVisit:   { color: C.muted, fontSize: 13 },
  moneyTitle:   { color: C.text, fontSize: 14, fontWeight: '800' },
  moneyValue:   { color: C.text, fontSize: 16, fontWeight: '900' },
  moneyGrid:    { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  moneyItem:    { width: '48%', flexGrow: 1, backgroundColor: C.bgSoft, borderRadius: R.sm, padding: 11, borderWidth: 1, borderColor: C.borderSoft },
  moneyLabel:   { color: C.muted, fontSize: 10 },
  moneyNumber:  { color: C.text, fontSize: 15, fontWeight: '800', marginTop: 3 },

  listContainer:{ flex: 1 },
  listHeader:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: C.borderSoft, backgroundColor: C.bgSoft },
  listTitle:    { color: C.text, fontWeight: '700', fontSize: 15 },
  mapsBtn:      { backgroundColor: C.blue + '22', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: C.blue + '44' },
  mapsBtnText:  { color: C.blue, fontSize: 12, fontWeight: '600' },
  pendingBar:     { backgroundColor: '#3a2a10', borderBottomWidth: 1, borderBottomColor: '#fb923c55', paddingHorizontal: 14, paddingVertical: 8 },
  pendingBarText: { color: '#fbbf24', fontSize: 12, fontWeight: '600' },
  labelBtn:     { flexDirection: 'row', alignItems: 'center', backgroundColor: C.card, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 6, borderWidth: 1, borderColor: C.border, gap: 4 },
  labelBtnText: { color: C.muted, fontSize: 11, fontWeight: '700', letterSpacing: 0.5 },
  labelBtnOn:   { color: C.text },
  labelBtnSep:  { color: C.border, fontSize: 11 },
  gastoBtn:     { backgroundColor: C.orange + '22', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: C.orange + '55' },
  gastoBtnText: { color: C.orange, fontSize: 12, fontWeight: '700' },
  reorderHint:  { flexDirection: 'row', alignItems: 'center', gap: 9, marginHorizontal: 12, marginTop: 10, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: C.blue + '12', borderWidth: 1, borderColor: C.blue + '35', borderRadius: R.md },
  reorderHintIcon:{ color: C.blue, fontSize: 21, fontWeight: '900' },
  reorderHintText:{ flex: 1, color: C.muted, fontSize: 12, lineHeight: 17 },

  modalWrap:    { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  modalCard:    { backgroundColor: C.card, borderTopLeftRadius: 26, borderTopRightRadius: 26, padding: 20, maxHeight: '90%', borderTopWidth: 1, borderColor: C.border },
  modalTitle:   { color: C.text, fontSize: 18, fontWeight: '800', marginBottom: 14 },
  fieldLabel:   { color: C.muted, fontSize: 13, fontWeight: '600', marginBottom: 6, marginTop: 10 },
  input:        { backgroundColor: C.bgSoft, borderWidth: 1, borderColor: C.border, borderRadius: R.md, padding: 13, color: C.text, fontSize: 16 },
  catRow:       { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  catChip:      { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 20, paddingHorizontal: 14, paddingVertical: 8 },
  catChipOn:    { backgroundColor: C.orange + '22', borderColor: C.orange },
  catChipTxt:   { color: C.muted, fontSize: 13, fontWeight: '600' },
  catChipTxtOn: { color: C.orange },
  photoBtn:     { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 14, alignItems: 'center', marginTop: 14 },
  photoBtnTxt:  { color: C.blue, fontSize: 14, fontWeight: '600' },
  photoPreview: { width: '100%', height: 180, borderRadius: 12, marginTop: 10, resizeMode: 'cover' },
  modalActions: { flexDirection: 'row', gap: 10, marginTop: 18 },
  cancelBtn:    { flex: 1, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: C.border, alignItems: 'center' },
  cancelTxt:    { color: C.muted, fontWeight: '600' },
  saveBtn:      { flex: 2, padding: 14, borderRadius: 12, backgroundColor: C.green, alignItems: 'center' },
  saveTxt:      { color: '#04210f', fontWeight: '800', fontSize: 15 },

  stopCard:     { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 14, marginHorizontal: 12, marginTop: 9, backgroundColor: C.card, borderWidth: 1, borderColor: C.borderSoft, borderRadius: R.md, gap: 12, ...shadowSoft },
  stopDragging: { opacity: 0.96, borderColor: C.green, backgroundColor: C.bgSoft, transform: [{ scale: 1.01 }] },
  dragHandle:   { width: 22, minHeight: 38, alignItems: 'center', justifyContent: 'center' },
  dragHandleText:{ color: C.muted, fontSize: 20, fontWeight: '900' },
  stopDone:     { opacity: 0.55 },
  stopNext:     { backgroundColor: '#202010', borderLeftWidth: 3, borderLeftColor: C.orange, borderColor: C.orange + '55' },
  stopOutside:  { borderColor: '#ef444477', backgroundColor: '#2b1616' },
  stopNum:      { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  stopNumText:  { color: '#fff', fontWeight: '800', fontSize: 14 },
  stopBody:     { flex: 1, gap: 2 },
  stopName:     { color: C.text, fontWeight: '700', fontSize: 15 },
  textDone:     { textDecorationLine: 'line-through', color: C.muted },
  stopAddr:     { color: C.muted, fontSize: 12 },
  coverageChip: { color: '#fca5a5', fontSize: 11, fontWeight: '800', marginTop: 3 },
  stopHistory:  { color: '#c4b5fd', fontSize: 11, fontWeight: '700', marginTop: 2 },
  stopTime:     { color: C.blue, fontSize: 11 },
  stopPay:      { color: C.muted, fontSize: 11, marginTop: 2 },
  badge:        { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 },
  badgeText:    { fontSize: 11, fontWeight: '700' },

  summary:      { backgroundColor: C.card, margin: 16, borderRadius: 12, padding: 16, alignItems: 'center' },
  summaryText:  { color: C.text, fontWeight: '700', fontSize: 14, textAlign: 'center' },
});
