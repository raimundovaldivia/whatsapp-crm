import { navigationDestination, navigationUrl } from '../utils/routeMap';
import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, TextInput,
  Linking, Alert, ActivityIndicator, Platform, ScrollView,
} from 'react-native';
import {
  correctStopPayment, updateStopStatus, getRoute, getSellCatalog, getModules, getOrderItems, setOrderItems,
  getEnRouteNotificationStatus, sendEnRouteNotification, updateStopAddress,
} from '../services/api';
import DeliveryPinMap from '../components/DeliveryPinMap';
import { C, R, shadowSoft } from '../theme';

const CLP = n => `$${Math.round(Number(n) || 0).toLocaleString('es-CL')}`;

const isPriorityRetry = stop => stop?.isRetry === true || stop?.deliveryPriority === 'retry' || Number(stop?.dispatchCount || 0) > 0;
const ATTEMPT_LABEL = {
  postponed: 'Reprogramado',
  not_delivered: 'Sin entrega',
  cancelled: 'Cancelado',
  entregado: 'Entregado',
};

export default function StopScreen({ route: navRoute, navigation }) {
  // onComplete es opcional y legacy: RouteScreen se refresca sola al volver.
  const { stop, routeId, stopKey, stopNumber, stopLabel, totalStops, onComplete, isFirstPurchase } = navRoute.params;
  const { recordedStatus, recordedPayment, orderStatuses = {} } = navRoute.params;
  const isGroup = Array.isArray(stop.visitOrders);
  const [amountDue, setAmountDue] = useState(Number(stop.amountDue) || 0);
  const alreadyDelivered = ['entregado', 'partial'].includes(recordedStatus);
  const alertedStopKey = useRef(null);
  const [loading, setLoading] = useState(false);
  const [done,    setDone]    = useState(alreadyDelivered);
  const [status,  setStatus]  = useState(recordedStatus);
  // Al entregar hay que registrar cómo pagó el cliente: se pregunta acá mismo,
  // con botones grandes, en vez de un Alert encadenado.
  const [askingPayment, setAskingPayment] = useState(false);
  const [prepaid, setPrepaid] = useState(stop.prepaid === true);
  const [deliveryStatus, setDeliveryStatus] = useState('entregado');
  const [partialMode, setPartialMode] = useState(false);
  const [partialItems, setPartialItems] = useState([]);
  const [partialDate, setPartialDate] = useState(null);
  // Motivo por el que la parada no se entregó.
  const [outcomeMode, setOutcomeMode] = useState(null); // choose | cancel | postpone | other
  const [outcomeReason, setOutcomeReason] = useState('');
  const [postponeDate,   setPostponeDate]   = useState(null); // YYYY-MM-DD
  const [paidWith,      setPaidWith]      = useState(recordedPayment);
  const [cashEditor, setCashEditor] = useState(null);
  const [cashReceipt, setCashReceipt] = useState(null);
  useEffect(() => {
    if (!alreadyDelivered || recordedPayment !== 'efectivo' || isGroup) return;
    let active = true;
    getRoute(routeId).then(route => {
      const amounts = route.stop_payment_amounts?.[stopKey];
      if (active && amounts?.cashDeclared) setCashReceipt({ cash: amounts.cash, balance: amounts.cashBalance });
    }).catch(() => {});
    return () => { active = false; };
  }, [alreadyDelivered, recordedPayment, isGroup, routeId, stopKey]);
  const [splitPayment,  setSplitPayment]  = useState(false);
  const [splitCash,     setSplitCash]     = useState('');
  // Nota que el repartidor puede dejar en la parada (ej: "dejé con conserje").
  const [note, setNote] = useState(navRoute.params?.stop?.note || '');
  // Total mostrado en pantalla; puede cambiar si el repartidor edita los productos.
  const [orderTotal, setOrderTotal] = useState(Number(navRoute.params?.stop?.totalPrice) || 0);
  const [currentItems, setCurrentItems] = useState(Array.isArray(navRoute.params?.stop?.items) ? navRoute.params.stop.items : []);
  const [addressInfo, setAddressInfo] = useState({
    address: stop?.address || '', city: stop?.city || '', fullAddress: stop?.fullAddress || '',
    address2: stop?.address2 || '', addressDescription: stop?.addressDescription || '',
    lat: stop?.lat ?? null, lng: stop?.lng ?? null, coverage: stop?.coverage || null,
    manualLocation: !!stop?.manualLocation,
  });
  const [editingAddress, setEditingAddress] = useState(false);
  const [addressDraft, setAddressDraft] = useState(stop?.address || '');
  const [cityDraft, setCityDraft] = useState(stop?.city || '');
  const [unitDraft, setUnitDraft] = useState('');
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [useCoordinates, setUseCoordinates] = useState(false);
  const [coordinatesDraft, setCoordinatesDraft] = useState('');
  const [savingAddress, setSavingAddress] = useState(false);

  // Venta extra en ruta ("bandejas extras") — solo si la tienda lo activó.
  const [sellEnabled, setSellEnabled] = useState(false);
  const [catalog,     setCatalog]     = useState([]);
  const [showPicker,  setShowPicker]  = useState(false);
  const [extras,      setExtras]      = useState({}); // id → { title, price, quantity }

  // Editar productos entregados — solo si la tienda activó el módulo.
  const [editItemsEnabled, setEditItemsEnabled] = useState(false);
  const [showItemsEditor,  setShowItemsEditor]  = useState(false);
  const [editItems,        setEditItems]        = useState([]); // [{ name, quantity, price, extra }]
  const [loadingItems,     setLoadingItems]     = useState(false);
  const [savingItems,      setSavingItems]      = useState(false);
  const [enRouteWindow,    setEnRouteWindow]    = useState({ loading: true, available: false, message: '' });
  const [sendingEnRoute,   setSendingEnRoute]   = useState(false);
  const [enRouteSent,      setEnRouteSent]      = useState(false);

  useEffect(() => {
    if (alreadyDelivered || isFirstPurchase !== true || !stopKey || alertedStopKey.current === stopKey) return;
    alertedStopKey.current = stopKey;
    Alert.alert('Cliente nuevo', 'Este es su primer pedido con nosotros.', [{ text: 'Entendido' }]);
  }, [alreadyDelivered, isFirstPurchase, stopKey]);

  useEffect(() => {
    getSellCatalog()
      .then(d => { setSellEnabled(!!d?.enabled); setCatalog(Array.isArray(d?.products) ? d.products : []); })
      .catch(() => { setSellEnabled(false); });
  }, []);

  // Feature-flag: ¿está activado el editor de productos entregados?
  useEffect(() => {
    getModules()
      .then(m => setEditItemsEnabled(!!m?.edit_delivered_items))
      .catch(() => setEditItemsEnabled(false));
  }, []);

  useEffect(() => {
    if (!stop?.phone) {
      setEnRouteWindow({ loading: false, available: false, message: 'Este pedido no tiene teléfono registrado.' });
      return;
    }
    let active = true;
    getEnRouteNotificationStatus(routeId, stopKey)
      .then(data => {
        if (active) setEnRouteWindow({ loading: false, available: !!data?.available, message: data?.message || '' });
      })
      .catch(err => {
        if (!active) return;
        const message = err.response?.data?.message || err.response?.data?.error || 'No se pudo comprobar la ventana de WhatsApp.';
        setEnRouteWindow({ loading: false, available: false, message });
      });
    return () => { active = false; };
  }, [routeId, stopKey, stop?.phone]);

  const extrasList  = Object.values(extras).filter(e => e.quantity > 0);
  const extrasTotal = extrasList.reduce((s, e) => s + e.price * e.quantity, 0);
  const extrasArray = extrasList.map(e => ({ name: e.title, quantity: e.quantity, price: e.price }));
  const partialOrderedSubtotal = partialItems.reduce((sum, item) => sum + item.orderedQuantity * item.price, 0);
  const partialDeliveredSubtotal = partialItems.reduce((sum, item) => sum + item.deliveredQuantity * item.price, 0);
  const partialDeliveredUnits = partialItems.reduce((sum, item) => sum + item.deliveredQuantity, 0);
  const partialOrderedUnits = partialItems.reduce((sum, item) => sum + item.orderedQuantity, 0);
  const partialDeliveredTotal = Math.round(orderTotal * (
    partialOrderedSubtotal > 0
      ? partialDeliveredSubtotal / partialOrderedSubtotal
      : partialOrderedUnits > 0 ? partialDeliveredUnits / partialOrderedUnits : 0
  ));
  const partialPendingTotal = Math.max(0, Math.round(orderTotal - partialDeliveredTotal));
  const paymentOrderTotal = isGroup ? amountDue : deliveryStatus === 'partial' ? partialDeliveredTotal : orderTotal;

  function bumpExtra(p, delta) {
    setExtras(prev => {
      const cur = prev[p.id] || { title: p.title, price: p.price, quantity: 0 };
      const quantity = Math.max(0, cur.quantity + delta);
      return { ...prev, [p.id]: { ...cur, title: p.title, price: p.price, quantity } };
    });
  }

  // Origen y número del pedido (para leer/guardar sus items). Preferimos los
  // campos del stop; si faltan, partimos el stopKey por el primer "_"
  // (ej: "bot_123" o "shopify_gid://shopify/Order/123").
  const orderSource = stop?.source || (stopKey && stopKey.indexOf('_') >= 0 ? stopKey.slice(0, stopKey.indexOf('_')) : null);
  const orderId     = (stop?.id != null && stop?.id !== '')
    ? stop.id
    : (stopKey && stopKey.indexOf('_') >= 0 ? stopKey.slice(stopKey.indexOf('_') + 1) : null);

  // Total en vivo del editor.
  const editTotal = editItems.reduce((sum, it) => sum + (Number(it.price) || 0) * (Number(it.quantity) || 0), 0);

  async function openItemsEditor() {
    if (!orderSource || orderId == null) {
      Alert.alert('Sin pedido', 'No se pudo determinar el pedido para editar sus productos.');
      return;
    }
    setLoadingItems(true);
    try {
      const data  = await getOrderItems(orderSource, orderId, routeId);
      const items = Array.isArray(data?.items) ? data.items : [];
      setEditItems(items.map(it => ({
        name:     it.name,
        quantity: Number(it.quantity) || 0,
        price:    Number(it.price) || 0,
        extra:    it.extra,
      })));
      setShowItemsEditor(true);
    } catch (err) {
      if (err.response?.status === 401) return; // la app vuelve al login sola
      const msg = err.response?.data?.error
        || (err.code === 'ECONNABORTED' ? 'Sin conexión. Intenta de nuevo cuando tengas señal.' : err.message);
      Alert.alert('No se pudieron cargar los productos', msg);
    } finally {
      setLoadingItems(false);
    }
  }

  function bumpItemQty(index, delta) {
    setEditItems(prev => prev.map((it, i) =>
      i === index ? { ...it, quantity: Math.max(0, (Number(it.quantity) || 0) + delta) } : it
    ));
  }

  function removeItem(index) {
    setEditItems(prev => prev.filter((_, i) => i !== index));
  }

  async function saveItems() {
    setSavingItems(true);
    try {
      const payload = editItems.map(it => ({
        name:     it.name,
        quantity: Number(it.quantity) || 0,
        price:    Number(it.price) || 0,
        ...(it.extra !== undefined ? { extra: it.extra } : {}),
      }));
      const resp = await setOrderItems(orderSource, orderId, payload, routeId);
      const newTotal = resp?.total;
      setShowItemsEditor(false);
      setEditItems([]);
      if (typeof newTotal === 'number') setOrderTotal(newTotal);
      if (Array.isArray(resp?.items)) setCurrentItems(resp.items);
      let confirmation = typeof newTotal === 'number'
        ? `Nuevo total: ${CLP(newTotal)}`
        : 'Los cambios se guardaron.';
      if (resp?.notification && !resp.notification.sent && resp.notification.reason !== 'NO_CHANGES') {
        confirmation += resp.notification.reason === 'WINDOW_EXPIRED' || resp.notification.reason === 'NO_INBOUND'
          ? '\n\nNo se avisó al cliente porque la ventana de WhatsApp está cerrada.'
          : '\n\nEl aviso al cliente no pudo enviarse.';
      }
      Alert.alert('Productos actualizados', confirmation);
    } catch (err) {
      if (err.response?.status === 401) return; // la app vuelve al login sola
      const msg = err.response?.data?.error
        || (err.code === 'ECONNABORTED' ? 'Sin conexión. Intenta de nuevo cuando tengas señal.' : err.message);
      Alert.alert('No se pudo guardar', msg);
    } finally {
      setSavingItems(false);
    }
  }

  function cancelItemsEditor() {
    setShowItemsEditor(false);
    setEditItems([]);
  }

  function openPartialDelivery() {
    const items = currentItems;
    const clean = items.map((item, index) => ({
      index,
      name: item.name || item.title || `Producto ${index + 1}`,
      price: Math.max(0, Number(item.price) || 0),
      orderedQuantity: Math.max(0, Math.round(Number(item.quantity) || 0)),
      deliveredQuantity: Math.max(0, Math.round(Number(item.quantity) || 0)),
    })).filter(item => item.orderedQuantity > 0);
    if (!clean.length) {
      Alert.alert('Sin productos', 'Esta parada no tiene productos válidos para dividir la entrega.');
      return;
    }
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    setPartialItems(clean);
    setPartialDate(fmt(tomorrow));
    setDeliveryStatus('partial');
    setPartialMode(true);
  }

  function bumpPartialQty(index, delta) {
    setPartialItems(prev => prev.map((item, itemIndex) => itemIndex === index
      ? { ...item, deliveredQuantity: Math.max(0, Math.min(item.orderedQuantity, item.deliveredQuantity + delta)) }
      : item));
  }

  async function reviewDelivery(nextStatus) {
    setLoading(true);
    try {
      if (!stop.isReturn) {
        const route = await getRoute(routeId);
        const current = isGroup
          ? route?.delivery_stops?.find(visit => `${visit.source}_${visit.id}` === stopKey)
          : route?.orders?.find(order => `${order.source}_${order.id}` === stopKey);
        if (isGroup) {
          const keys = current?.visitOrderKeys || [];
          if (keys.length !== stop.visitOrderKeys.length || !keys.every(key => stop.visitOrderKeys.includes(key))) {
            Alert.alert('La parada cambió', 'Vuelve a la ruta para revisar los pedidos vigentes.',
              [{ text: 'Volver a la ruta', onPress: () => navigation.goBack() }]);
            return;
          }
          setAmountDue(Number(current.amountDue) || 0);
          setCurrentItems(current.items || []);
          setOrderTotal(Number(current.totalPrice) || 0);
        }
        if (!current) throw new Error('La parada ya no pertenece a esta ruta.');
        setPrepaid(current.prepaid === true);
        if (current.prepaid && extrasTotal > 0) {
          Alert.alert('El pedido ya fue pagado', 'Registra los productos adicionales en otro pedido.', [
            { text: 'Volver', style: 'cancel' },
            { text: 'Quitar adicionales de esta entrega', onPress: () => setExtras({}) },
          ]);
          return;
        }
      }
      setDeliveryStatus(nextStatus);
      setPartialMode(false);
      setAskingPayment(true);
    } catch (err) {
      Alert.alert('No se pudo revisar la parada', err.response?.data?.error || 'Actualiza la ruta antes de confirmar la entrega.');
    } finally {
      setLoading(false);
    }
  }

  function continuePartialDelivery() {
    const hasDelivered = partialItems.some(item => item.deliveredQuantity > 0);
    const hasPending = partialItems.some(item => item.deliveredQuantity < item.orderedQuantity);
    if (!hasDelivered || !hasPending) {
      Alert.alert('Revisa las cantidades', 'Debe quedar al menos un producto entregado y uno pendiente.');
      return;
    }
    if (!partialDate) {
      Alert.alert('Falta la fecha', 'Indica cuándo se entregará lo pendiente.');
      return;
    }
    reviewDelivery('partial');
  }

  function openMaps() {
    const destination = navigationDestination({ ...stop, ...addressInfo });
    if (!destination) return Alert.alert('Sin ubicación', 'Este pedido no tiene coordenadas ni una dirección válida.');
    const addr = encodeURIComponent(destination);
    const url  = Platform.OS === 'ios'
      ? `maps://maps.apple.com/?daddr=${addr}&dirflg=d`
      : `google.navigation:q=${addr}&mode=d`;
    Linking.openURL(url).catch(() =>
      Linking.openURL(navigationUrl({ ...stop, ...addressInfo })).catch(() => Alert.alert('No se pudo abrir el mapa', 'Revisa la conexión e intenta nuevamente.'))
    );
  }

  async function saveAddress() {
    if (useCoordinates && !coordinatesDraft.trim()) return Alert.alert('Faltan las coordenadas', 'Pega la latitud y la longitud.');
    if (!useCoordinates && !addressDraft.trim()) return Alert.alert('Falta la dirección', 'Escribe la calle y número correctos.');
    setSavingAddress(true);
    try {
      const location = useCoordinates ? { coordinates: coordinatesDraft.trim() }
        : { address: addressDraft.trim(), city: cityDraft.trim(), updateContact: true };
      const updated = await updateStopAddress(routeId, stopKey, { ...location, address2: unitDraft.trim(), addressDescription: descriptionDraft.trim() });
      if (updated) setAddressInfo({
        address: updated.address || '', city: updated.city || '', fullAddress: updated.fullAddress || '',
        address2: updated.address2 || '', addressDescription: updated.addressDescription || '',
        lat: updated.lat ?? null, lng: updated.lng ?? null, coverage: updated.coverage || null,
        manualLocation: !!updated.manualLocation,
      });
      setEditingAddress(false);
      Alert.alert('Dirección actualizada', updated?.coverage?.status === 'outside'
        ? 'Se guardó, pero sigue fuera del rango configurado. Confírmala con el cliente o el equipo.'
        : 'Se guardó la ubicación de esta parada.');
    } catch (err) {
      Alert.alert('No se pudo guardar', err.response?.data?.error || 'Revisa la conexión e intenta nuevamente.');
    } finally {
      setSavingAddress(false);
    }
  }

  const phoneDigits = (stop.phone || '').replace(/\D/g, '');

  function callCustomer() {
    if (!phoneDigits) {
      Alert.alert('Sin teléfono', 'Este pedido no tiene número de teléfono registrado.');
      return;
    }
    Linking.openURL(`tel:${phoneDigits}`);
  }

  function openCustomerChat() {
    if (!phoneDigits) return;
    navigation.navigate('CustomerChat', { routeId, stopKey, stop });
  }

  function confirmEnRouteNotification() {
    Alert.alert(
      'Avisar que vas en camino',
      `Diva le enviará un mensaje a ${stop.customerName || 'este cliente'} desde el WhatsApp del negocio.`,
      [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Enviar aviso', onPress: notifyEnRoute },
      ]
    );
  }

  async function notifyEnRoute() {
    setSendingEnRoute(true);
    try {
      const notice = await sendEnRouteNotification(routeId, stopKey);
      setEnRouteSent(notice?.queued ? 'queued' : 'sent');
      if (notice?.queued) Alert.alert('Aviso en cola', 'El aviso de pedido en camino quedó en la cola de WhatsApp.');
      else Alert.alert('Aviso enviado', 'Diva le informó al cliente que su pedido va en camino.');
    } catch (err) {
      if (err.response?.status === 401) return;
      const expired = err.response?.data?.error === 'WINDOW_EXPIRED';
      const message = err.response?.data?.message || err.response?.data?.error || 'No se pudo enviar el aviso.';
      if (expired) setEnRouteWindow({ loading: false, available: false, message });
      Alert.alert(expired ? 'Se cerró la ventana' : 'No se pudo enviar', message);
    } finally {
      setSendingEnRoute(false);
    }
  }

  /** Envía el estado al backend y cierra la parada. */
  async function submit(newStatus, paymentMethod, deliverAfter, overrideNote, paymentBreakdown) {
    setLoading(true);
    try {
      const finalNote = overrideNote === undefined ? note : overrideNote;
      const partialDelivery = newStatus === 'partial'
        ? { deliveredQuantities: partialItems.map(item => item.deliveredQuantity) }
        : null;
      const resp = await updateStopStatus(
        routeId, stopKey, newStatus, paymentMethod, finalNote, extrasArray,
        newStatus === 'partial' ? partialDate : deliverAfter,
        paymentBreakdown, partialDelivery, prepaid && ['entregado', 'partial'].includes(newStatus),
        isGroup ? { visitOrderKeys: stop.visitOrderKeys, expectedDue: amountDue } : null
      );
      setStatus(newStatus);
      setPaidWith(resp?.prepaid ? 'prepaid' : paymentMethod || null);
      const amounts = resp?.stopPaymentAmounts?.[stopKey];
      if (amounts?.cashDeclared) setCashReceipt({ cash: amounts.cash, balance: amounts.cashBalance });
      setCashEditor(null);
      setDone(true);
      setAskingPayment(false);
      if (typeof onComplete === 'function') onComplete(newStatus);
      // Transferencia: avisar al repartidor si el cobro salió solo o quedó pendiente
      const ac = resp?.autoCharge;
      if (['transferencia', 'mixto'].includes(paymentMethod) && ac?.attempted) {
        const detail = ac.ok
          ? '💸 Se le envió al cliente el mensaje de cobro por WhatsApp.'
          : ac.reason === 'ventana_24h' ? '⏳ El cliente no ha escrito en 24 h: el cobro quedó en "Por cobrar" para mandarlo desde el CRM.'
          : ac.reason === 'cobrado_recien' ? 'ℹ️ Ya se le cobró hace poco; no se repite.'
          : '⚠️ No se pudo enviar el cobro automático; quedó en "Por cobrar".';
        Alert.alert('Entrega registrada', detail);
        return;
      }
      const followup = resp?.customerFollowup;
      if (['cancelled', 'postponed', 'not_delivered'].includes(newStatus) && followup) {
        const detail = followup.status === 'sent'
          ? 'Diva ya escribió al cliente en el mismo chat para resolver o reprogramar la entrega.'
          : followup.reason === 'ALREADY_PROCESSED'
            ? 'El seguimiento de esta incidencia ya había sido enviado.'
            : 'La incidencia quedó registrada, pero no se pudo enviar el mensaje automático. Abre el chat de la parada para continuar la coordinación.';
        Alert.alert('Seguimiento del cliente', detail, [{ text: 'OK', onPress: () => navigation.goBack() }]);
        return;
      }
      if (!['entregado', 'partial'].includes(newStatus)) {
        setTimeout(() => navigation.goBack(), 1400);
      }
    } catch (err) {
      if (err.response?.status === 401) return; // la app vuelve al login sola
      const msg = err.response?.data?.error
        || (err.code === 'ECONNABORTED' ? 'Sin conexión. Intenta de nuevo cuando tengas señal.' : err.message);
      Alert.alert('No se pudo guardar', msg);
    } finally {
      setLoading(false);
    }
  }

  async function openCashCorrection() {
    setLoading(true);
    try {
      const route = await getRoute(routeId);
      const current = route.orders?.find(order => `${order.source}_${order.id}` === stopKey);
      const amounts = route.stop_payment_amounts?.[stopKey];
      if (!current) throw new Error('Actualiza la ruta antes de corregir el cobro.');
      const total = Math.round(Number(current.paymentOrderTotal ?? current.totalPrice) || 0);
      setCashEditor({ mode: 'correction', total, input: String(amounts?.cash ?? total) });
    } catch (err) {
      Alert.alert('No se pudo abrir el cobro', err.response?.data?.error || err.message);
    } finally {
      setLoading(false);
    }
  }

  async function submitCashAmount() {
    const cash = Number(cashEditor.input);
    if (cashEditor.mode === 'delivery') {
      await submit(deliveryStatus, 'efectivo', null, undefined, { cash, transfer: 0 });
      return;
    }
    setLoading(true);
    try {
      const result = await correctStopPayment(routeId, stopKey, paidWith, 'efectivo', {
        paymentCashAmount: cash, expectedTotal: cashEditor.total,
      });
      setPaidWith('efectivo');
      setCashReceipt({ cash: result.cash, balance: result.cashBalance });
      setCashEditor(null);
    } catch (err) {
      Alert.alert('No se pudo corregir el cobro', err.response?.data?.error || err.message);
    } finally {
      setLoading(false);
    }
  }

  function cashAmountForm() {
    const cash = Number(cashEditor.input);
    const valid = cashEditor.input !== '' && Number.isSafeInteger(cash) && cash <= cashEditor.total
      && (!isGroup || cash === cashEditor.total);
    return (
      <View style={s.splitBox}>
        <Text style={s.splitTitle}>Efectivo recibido</Text>
        <TextInput accessibilityLabel="Monto recibido en efectivo" keyboardType="number-pad"
          value={cashEditor.input} onChangeText={input => setCashEditor(prev => ({ ...prev, input: input.replace(/\D/g, '') }))}
          editable={!loading} style={s.splitInput} />
        <Text style={s.splitSummaryText}>Saldo pendiente {CLP(Math.max(0, cashEditor.total - cash))}</Text>
        {isGroup && <Text style={s.splitLabel}>Para un pago parcial, abre el pedido individual.</Text>}
        <TouchableOpacity style={[s.payBtn, s.payCash, (!valid || loading) && s.btnDisabled]}
          disabled={!valid || loading} onPress={submitCashAmount}>
          <Text style={s.payBtnText}>Guardar efectivo</Text>
        </TouchableOpacity>
        <TouchableOpacity disabled={loading} onPress={() => setCashEditor(null)}>
          <Text style={s.payCancel}>Cancelar</Text>
        </TouchableOpacity>
      </View>
    );
  }

  function confirmPaymentCorrection() {
    if (paidWith === 'transferencia' && !isGroup && !stop.isReturn) {
      void openCashCorrection();
      return;
    }
    const method = paidWith === 'efectivo' ? 'transferencia' : 'efectivo';
    const label = method === 'efectivo' ? 'Efectivo' : 'Transferencia';
    Alert.alert(
      `Cambiar a ${label.toLowerCase()}`,
      method === 'efectivo'
        ? 'Si recibiste el pago en efectivo, el pedido quedará pagado y saldrá de Por cobrar.'
        : 'El pedido quedará por cobrar hasta que se verifique la transferencia.',
      [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Guardar', onPress: async () => {
          setLoading(true);
          try {
            const result = await correctStopPayment(routeId, stopKey, paidWith, method);
            setPaidWith(result.paymentMethod);
            setCashReceipt(null);
          } catch (err) {
            Alert.alert('No se pudo corregir el pago', err.response?.data?.error || err.message);
          } finally {
            setLoading(false);
          }
        } },
      ],
    );
  }

  /** Opciones rápidas para reprogramar (fecha local del teléfono). */
  function postponeOptions() {
    const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const label = d => d.toLocaleDateString('es-CL', { weekday: 'short', day: 'numeric', month: 'short' });
    const out = [];
    for (const [name, days] of [['Mañana', 1], ['Pasado mañana', 2], ['En 3 días', 3]]) {
      const d = new Date(); d.setDate(d.getDate() + days);
      out.push({ key: fmt(d), name, sub: label(d) });
    }
    // Próximo lunes
    const mon = new Date(); const delta = ((8 - mon.getDay()) % 7) || 7; mon.setDate(mon.getDate() + delta);
    out.push({ key: fmt(mon), name: 'Próximo lunes', sub: label(mon) });
    // Próxima semana (7 días)
    const wk = new Date(); wk.setDate(wk.getDate() + 7);
    if (!out.some(o => o.key === fmt(wk))) out.push({ key: fmt(wk), name: 'En una semana', sub: label(wk) });
    return out;
  }

  function confirmPostpone() {
    if (!postponeDate) { Alert.alert('Falta la fecha', 'Elige para qué día lo pidió el cliente.'); return; }
    submit('postponed', null, postponeDate);
  }

  function confirmReasonedOutcome(kind) {
    const reason = outcomeReason.trim();
    if (!reason) {
      Alert.alert('Falta el motivo', kind === 'cancelled'
        ? 'Escribe por qué el cliente canceló definitivamente el pedido.'
        : 'Escribe qué ocurrió con esta entrega.');
      return;
    }
    submit(kind, null, null, reason);
  }

  return (
    <ScrollView style={s.container} contentContainerStyle={s.content}>
      {/* Parada número */}
      <View style={s.badge}>
        <Text style={s.badgeText}>Parada {stopLabel || stopNumber} de {totalStops}</Text>
      </View>

      {isPriorityRetry(stop) && (
        <View style={s.priorityCard}>
          <Text style={s.priorityTitle}>⚠️ PRIORIDAD · REINTENTO DE ENTREGA</Text>
          <Text style={s.priorityText}>Este pedido quedó pendiente en una ruta anterior y debe atenderse antes que las entregas nuevas.</Text>
          <Text style={s.priorityReason}>{stop.priorityReason || stop.deliveryNote || 'No se completó la entrega anterior'}</Text>
          {Number(stop.previousAttempts ?? stop.dispatchCount ?? 0) > 0 && (
            <Text style={s.priorityAttempts}>Intentos anteriores: {Number(stop.previousAttempts ?? stop.dispatchCount)}</Text>
          )}
        </View>
      )}

      {/* Nombre */}
      <Text style={s.customerName}>{stop.customerName}</Text>

      {addressInfo.coverage?.status === 'outside' && (
        <View style={s.coverageAlert}>
          <Text style={s.coverageTitle}>⚠️ DIRECCIÓN FUERA DE COBERTURA</Text>
          <Text style={s.coverageText}>{addressInfo.coverage.distanceKm} km desde {addressInfo.coverage.centerName || 'el punto más cercano'} · rango máximo {addressInfo.coverage.radiusKm} km.</Text>
          <Text style={s.coverageText}>Verifica la dirección con el cliente y corrígela aquí antes de navegar.</Text>
        </View>
      )}
      {addressInfo.coverage?.status === 'unlocated' && (
        <View style={s.coverageAlert}>
          <Text style={s.coverageTitle}>⚠️ DIRECCIÓN SIN UBICAR</Text>
          <Text style={s.coverageText}>El mapa no pudo reconocerla. Revísala y corrígela antes de continuar.</Text>
        </View>
      )}

      {/* Dirección */}
      <View style={s.infoCard}>
        <Text style={s.infoLabel}>📍 Dirección</Text>
        {editingAddress ? (
          <>
            <TouchableOpacity style={s.editAddressBtn} disabled={savingAddress} onPress={() => setUseCoordinates(!useCoordinates)}>
              <Text style={s.editAddressText}>{useCoordinates ? 'Editar calle y ciudad' : 'Ajustar pin en el mapa'}</Text>
            </TouchableOpacity>
            {useCoordinates ? <>
              <DeliveryPinMap lat={addressInfo.lat} lng={addressInfo.lng} city={cityDraft} onPick={setCoordinatesDraft} />
              <Text style={s.infoLabel}>Latitud, longitud</Text>
              <TextInput style={s.addressInput} value={coordinatesDraft} onChangeText={setCoordinatesDraft}
                accessibilityLabel="Latitud, longitud" placeholder="-29.905, -71.251" placeholderTextColor={C.muted} />
            </> : <>
              <TextInput style={s.addressInput} value={addressDraft} onChangeText={setAddressDraft}
                placeholder="Calle y número" placeholderTextColor={C.muted} autoFocus />
              <TextInput style={s.addressInput} value={cityDraft} onChangeText={setCityDraft}
                placeholder="Ciudad" placeholderTextColor={C.muted} />
            </>}
            <TextInput style={s.addressInput} value={unitDraft} onChangeText={setUnitDraft} maxLength={150}
              accessibilityLabel="Casa / Depto." placeholder="Casa / Depto. (opcional)" placeholderTextColor={C.muted} />
            <TextInput style={s.addressInput} value={descriptionDraft} onChangeText={setDescriptionDraft} maxLength={500} multiline
              accessibilityLabel="Descripción de la dirección" placeholder="Descripción o referencia para llegar" placeholderTextColor={C.muted} />
            <View style={s.addressActions}>
              <TouchableOpacity style={s.addressCancel} onPress={() => setEditingAddress(false)} disabled={savingAddress}><Text style={s.addressCancelText}>Cancelar</Text></TouchableOpacity>
              <TouchableOpacity style={s.addressSave} onPress={saveAddress} disabled={savingAddress}><Text style={s.addressSaveText}>{savingAddress ? 'Guardando…' : 'Guardar ubicación'}</Text></TouchableOpacity>
            </View>
          </>
        ) : (
          <>
            <Text style={s.infoValue}>{addressInfo.address || addressInfo.fullAddress || 'Sin dirección escrita'}</Text>
            {addressInfo.city ? <Text style={s.infoCity}>{addressInfo.city}</Text> : null}
            {!!addressInfo.address2 && <Text style={s.infoValue}>Casa / Depto. · {addressInfo.address2}</Text>}
            {!!addressInfo.addressDescription && <Text style={s.infoValue}>Referencia · {addressInfo.addressDescription}</Text>}
            {addressInfo.manualLocation && <Text style={s.infoCity}>📍 {addressInfo.lat}, {addressInfo.lng}</Text>}
            {['bot', 'shopify', 'return'].includes(stop?.source) && <TouchableOpacity onPress={() => {
              setAddressDraft(addressInfo.address || addressInfo.fullAddress || '');
              setCityDraft(addressInfo.city || '');
              setUnitDraft(addressInfo.address2 || '');
              setDescriptionDraft(addressInfo.addressDescription || '');
              setUseCoordinates(true);
              setCoordinatesDraft(addressInfo.lat != null && addressInfo.lng != null ? `${addressInfo.lat}, ${addressInfo.lng}` : '');
              setEditingAddress(true);
            }} style={s.editAddressBtn}>
              <Text style={s.editAddressText}>✏️ Editar ubicación</Text>
            </TouchableOpacity>}
          </>
        )}
      </View>

      {/* Teléfono */}
      {stop.phone ? (
        <View style={s.infoCard}>
          <Text style={s.infoLabel}>📞 Teléfono</Text>
          <Text style={s.infoValue}>{stop.phone}</Text>
        </View>
      ) : null}

      {/* Productos */}
      {currentItems.length > 0 && (
        <View style={s.infoCard}>
          <Text style={s.infoLabel}>📦 Productos</Text>
          {currentItems.map((item, i) => (
            <Text key={i} style={s.infoValue}>
              {item.title || item.name}
              {item.quantity > 1 ? ` × ${item.quantity}` : ''}
            </Text>
          ))}
        </View>
      )}

      {/* Total */}
      {orderTotal > 0 && (
        <View style={s.infoCard}>
          <Text style={s.infoLabel}>💰 Total</Text>
          <Text style={[s.infoValue, { color: C.green, fontWeight: '700' }]}>
            ${Math.round(orderTotal).toLocaleString('es-CL')}
          </Text>
        </View>
      )}

      {/* N° Pedido */}
      {prepaid && !done && <View style={s.infoCard}>
        <Text style={[s.infoValue, { color: C.green, fontWeight: '700' }]}>Ya pagado · Saldo $0</Text>
      </View>}
      <View style={s.infoCard}>
        <Text style={s.infoLabel}>🧾 Pedido</Text>
        {isGroup ? stop.visitOrders.map(order => {
          const key = `${order.source}_${order.id}`;
          const orderStatus = orderStatuses[key] || 'pending';
          return <TouchableOpacity key={key}
            accessibilityRole="button"
            style={{ paddingVertical: 8 }}
            onPress={() => navigation.push('Stop', {
              ...navRoute.params, stop: order, stopKey: key, isFirstPurchase: false,
              recordedStatus: orderStatus, recordedPayment: null,
            })}>
            <Text style={s.infoValue}>{order.orderName} · {CLP(order.totalPrice)} ›</Text>
            {orderStatus !== 'pending' && <Text style={s.infoLabel}>{ATTEMPT_LABEL[orderStatus] || orderStatus}</Text>}
          </TouchableOpacity>;
        }) : <Text style={s.infoValue}>{stop.orderName}</Text>}
        {isGroup && !done && <Text style={s.infoValue}>Saldo de la parada: {CLP(amountDue)}</Text>}
      </View>

      {Array.isArray(stop.attemptHistory) && stop.attemptHistory.length > 0 && (
        <View style={[s.infoCard, s.historyCard]}>
          <Text style={s.infoLabel}>↩️ Historial de intentos</Text>
          {stop.attemptHistory.map((attempt, index) => (
            <View key={`${attempt.routeId}_${index}`} style={s.historyRow}>
              <Text style={s.historyTitle}>{ATTEMPT_LABEL[attempt.status] || attempt.status} · {attempt.routeName || 'Ruta anterior'}</Text>
              {attempt.note ? <Text style={s.historyNote}>{attempt.note}</Text> : null}
            </View>
          ))}
          <Text style={s.historyHint}>Este pedido ya salió antes. Revisa el motivo antes de visitar al cliente.</Text>
        </View>
      )}

      {/* ─── Acciones ─── */}
      {cashEditor ? cashAmountForm() : done ? (
        <View style={s.doneBox}>
          <Text style={s.doneIcon}>{status === 'entregado' ? '✅' : status === 'partial' ? '📦' : status === 'postponed' ? '📅' : status === 'cancelled' ? '🚫' : '📵'}</Text>
          <Text style={s.doneText}>
            {status === 'entregado' ? '¡Entregado!' : status === 'partial' ? 'Entrega parcial registrada' : status === 'postponed' ? 'Reprogramado' : status === 'cancelled' ? 'Pedido cancelado' : 'Parada cerrada sin entrega'}
          </Text>
          {status === 'partial' && <Text style={s.donePay}>Se creó un nuevo pedido solo con lo pendiente</Text>}
          {status === 'postponed' && <Text style={s.donePay}>Vuelve a "por despachar" para la ruta de ese día</Text>}
          {status === 'cancelled' && <Text style={s.donePay}>El pedido quedó cancelado definitivamente</Text>}
          {status === 'not_delivered' && <Text style={s.donePay}>El pedido no fue modificado</Text>}
          {paidWith === 'efectivo' && <Text style={s.donePay}>{cashReceipt
            ? `Efectivo recibido ${CLP(cashReceipt.cash)} · Saldo pendiente ${CLP(cashReceipt.balance)}`
            : 'Efectivo registrado'}</Text>}
          {['tarjeta_debito', 'tarjeta_credito'].includes(paidWith) && (
            <Text style={s.donePay}>💳 {paidWith === 'tarjeta_debito' ? 'Tarjeta de débito' : 'Tarjeta de crédito'} · Pago registrado</Text>
          )}
          {paidWith === 'prepaid' && <Text style={s.donePay}>Pagado antes de la entrega</Text>}
          {paidWith === 'transferencia' && <Text style={s.donePay}>🏦 Por transferencia — queda pendiente el comprobante</Text>}
          {paidWith === 'mixto' && <Text style={s.donePay}>💵🏦 Pago mixto registrado — la transferencia queda pendiente de conciliación</Text>}
          {['entregado', 'partial'].includes(status) ? (
            <>
              {!isGroup && !stop.isReturn && ['efectivo', 'transferencia'].includes(paidWith) && (
                <TouchableOpacity style={s.partialActionBtn} onPress={openCashCorrection} disabled={loading}>
                  <Text style={s.partialActionTitle}>Corregir efectivo recibido</Text>
                </TouchableOpacity>
              )}
              {['efectivo', 'transferencia'].includes(paidWith) && (
                <TouchableOpacity style={s.partialActionBtn} onPress={confirmPaymentCorrection} disabled={loading}>
                  {loading ? <ActivityIndicator color={C.muted} /> : <Text style={s.partialActionTitle}>Cambiar método de pago</Text>}
                </TouchableOpacity>
              )}
              <TouchableOpacity style={s.partialActionBtn} onPress={() => navigation.goBack()} disabled={loading}>
                <Text style={s.partialActionTitle}>Volver a la ruta</Text>
              </TouchableOpacity>
            </>
          ) : <Text style={s.doneSub}>Volviendo a la ruta...</Text>}
        </View>
      ) : partialMode ? (
        <View style={s.payBox}>
          <Text style={s.payTitle}>¿Qué se entregó?</Text>
          <Text style={s.outcomeHelp}>Marca la cantidad entregada. La diferencia quedará en un pedido nuevo para la fecha elegida.</Text>
          {partialItems.map((item, index) => (
            <View key={`${item.index}_${item.name}`} style={s.partialRow}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={s.editName} numberOfLines={2}>{item.name}</Text>
                <Text style={s.editPrice}>Pedido: {item.orderedQuantity} · Pendiente: {item.orderedQuantity - item.deliveredQuantity}</Text>
              </View>
              <TouchableOpacity style={s.stepBtn} onPress={() => bumpPartialQty(index, -1)}><Text style={s.stepTxt}>−</Text></TouchableOpacity>
              <View style={s.partialQtyBox}>
                <Text style={s.partialQtyLabel}>Entregado</Text>
                <Text style={s.stepQty}>{item.deliveredQuantity}</Text>
              </View>
              <TouchableOpacity style={s.stepBtn} onPress={() => bumpPartialQty(index, 1)}><Text style={s.stepTxt}>+</Text></TouchableOpacity>
            </View>
          ))}
          <View style={s.partialTotals}>
            <Text style={s.partialDelivered}>Entregado: {CLP(partialDeliveredTotal)}</Text>
            <Text style={s.partialPending}>Pendiente: {CLP(partialPendingTotal)}</Text>
          </View>
          <Text style={s.splitLabel}>¿Cuándo se entrega lo pendiente?</Text>
          <View style={s.postponeGrid}>
            {postponeOptions().map(option => (
              <TouchableOpacity key={option.key} onPress={() => setPartialDate(option.key)}
                style={[s.postponeChip, partialDate === option.key && s.postponeChipOn]} activeOpacity={0.8}>
                <Text style={[s.postponeChipName, partialDate === option.key && { color: '#fff' }]}>{option.name}</Text>
                <Text style={s.postponeChipSub}>{option.sub}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <TouchableOpacity style={[s.payBtn, s.partialConfirmBtn, loading && s.btnDisabled]}
            onPress={continuePartialDelivery} disabled={loading} activeOpacity={0.85}>
            <Text style={s.payBtnText}>{prepaid ? 'Revisar entrega parcial' : 'Continuar al pago'}</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => { setPartialMode(false); setDeliveryStatus('entregado'); }} disabled={loading} activeOpacity={0.7}>
            <Text style={s.payCancel}>← Cancelar entrega parcial</Text>
          </TouchableOpacity>
        </View>
      ) : outcomeMode === 'postpone' ? (
        /* ── Entregar después: ¿para qué día? ── */
        <View style={s.payBox}>
          <Text style={s.payTitle}>¿Para cuándo lo pidió {stop.customerName?.split(' ')[0] || 'el cliente'}?</Text>
          <View style={s.postponeGrid}>
            {postponeOptions().map(o => (
              <TouchableOpacity key={o.key} onPress={() => setPostponeDate(o.key)}
                style={[s.postponeChip, postponeDate === o.key && s.postponeChipOn]} activeOpacity={0.8}>
                <Text style={[s.postponeChipName, postponeDate === o.key && { color: '#fff' }]}>{o.name}</Text>
                <Text style={s.postponeChipSub}>{o.sub}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <Text style={s.postponeHint}>Si dijo una hora o un detalle ("después de las 18", "dejar con el conserje"), escríbelo en la nota de arriba.</Text>
          <TouchableOpacity style={[s.payBtn, s.postponeBtn, (!postponeDate || loading) && s.btnDisabled]}
            onPress={confirmPostpone} disabled={!postponeDate || loading} activeOpacity={0.85}>
            <Text style={s.payIcon}>📅</Text>
            <Text style={s.payBtnText}>{loading ? 'Guardando…' : 'Confirmar reprogramación'}</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => { setOutcomeMode('choose'); setPostponeDate(null); }} disabled={loading} activeOpacity={0.7}>
            <Text style={s.payCancel}>← Volver a los motivos</Text>
          </TouchableOpacity>
        </View>
      ) : outcomeMode === 'cancel' || outcomeMode === 'other' ? (
        <View style={s.payBox}>
          <Text style={s.payTitle}>{outcomeMode === 'cancel' ? 'Cancelación definitiva' : 'Otro motivo'}</Text>
          <Text style={s.outcomeHelp}>
            {outcomeMode === 'cancel'
              ? 'Este pedido quedará cancelado. Escribe el motivo indicado por el cliente.'
              : 'La parada se cerrará sin cambiar el pedido. Escribe qué ocurrió.'}
          </Text>
          <TextInput
            style={s.reasonInput}
            value={outcomeReason}
            onChangeText={setOutcomeReason}
            placeholder={outcomeMode === 'cancel' ? 'Ej: cliente ya no necesita el pedido' : 'Ej: dirección incorrecta'}
            placeholderTextColor={C.muted}
            multiline
            maxLength={500}
            autoFocus
          />
          <TouchableOpacity
            style={[s.payBtn, outcomeMode === 'cancel' ? s.cancelOrderBtn : s.noDeliveryBtn, (!outcomeReason.trim() || loading) && s.btnDisabled]}
            onPress={() => confirmReasonedOutcome(outcomeMode === 'cancel' ? 'cancelled' : 'not_delivered')}
            disabled={!outcomeReason.trim() || loading}
            activeOpacity={0.85}>
            {loading ? <ActivityIndicator color="#fff" /> : (
              <Text style={s.payBtnText}>{outcomeMode === 'cancel' ? 'Confirmar cancelación' : 'Cerrar parada'}</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => { setOutcomeMode('choose'); setOutcomeReason(''); }} disabled={loading} activeOpacity={0.7}>
            <Text style={s.payCancel}>← Volver a los motivos</Text>
          </TouchableOpacity>
        </View>
      ) : outcomeMode === 'choose' ? (
        <View style={s.payBox}>
          <Text style={s.payTitle}>¿Por qué no se entregó?</Text>
          <Text style={s.outcomeHelp}>Elige el motivo correcto. Cada opción realiza una acción distinta.</Text>

          <TouchableOpacity style={[s.outcomeBtn, s.cancelOutcomeBtn]} onPress={() => setOutcomeMode('cancel')} activeOpacity={0.85}>
            <Text style={s.outcomeIcon}>🚫</Text>
            <View style={s.outcomeBody}>
              <Text style={s.outcomeTitle}>Cancelación definitiva</Text>
              <Text style={s.outcomeSub}>Cancela el pedido y pide el motivo</Text>
            </View>
          </TouchableOpacity>

          <TouchableOpacity style={[s.outcomeBtn, s.postponeOutcomeBtn]} onPress={() => setOutcomeMode('postpone')} activeOpacity={0.85}>
            <Text style={s.outcomeIcon}>📅</Text>
            <View style={s.outcomeBody}>
              <Text style={s.outcomeTitle}>Cambiar fecha de entrega</Text>
              <Text style={s.outcomeSub}>Reprograma el pedido automáticamente</Text>
            </View>
          </TouchableOpacity>

          <TouchableOpacity style={[s.outcomeBtn, s.noResponseOutcomeBtn]}
            onPress={() => submit('not_delivered', null, null, 'Cliente no responde')}
            disabled={loading} activeOpacity={0.85}>
            <Text style={s.outcomeIcon}>📵</Text>
            <View style={s.outcomeBody}>
              <Text style={s.outcomeTitle}>Cliente no responde</Text>
              <Text style={s.outcomeSub}>Cierra la parada sin modificar el pedido</Text>
            </View>
          </TouchableOpacity>

          <TouchableOpacity style={[s.outcomeBtn, s.otherOutcomeBtn]} onPress={() => setOutcomeMode('other')} activeOpacity={0.85}>
            <Text style={s.outcomeIcon}>⚠️</Text>
            <View style={s.outcomeBody}>
              <Text style={s.outcomeTitle}>Otro motivo</Text>
              <Text style={s.outcomeSub}>Registra lo ocurrido sin modificar el pedido</Text>
            </View>
          </TouchableOpacity>

          <TouchableOpacity onPress={() => setOutcomeMode(null)} disabled={loading} activeOpacity={0.7}>
            <Text style={s.payCancel}>← Volver</Text>
          </TouchableOpacity>
        </View>
      ) : askingPayment && prepaid ? (
        <View style={s.payBox}>
          <Text style={s.payTitle}>Este pedido ya fue pagado</Text>
          <Text style={s.paySub}>Confirma la entrega sin cobrar al cliente.</Text>
          <TouchableOpacity style={[s.payBtn, s.payCash]} disabled={loading}
            onPress={() => submit(deliveryStatus)}>
            <Text style={s.payBtnText}>{deliveryStatus === 'partial' ? 'Confirmar entrega parcial' : 'Confirmar entrega'}</Text>
          </TouchableOpacity>
          <TouchableOpacity disabled={loading} onPress={() => { setAskingPayment(false); setPartialMode(deliveryStatus === 'partial'); }}>
            <Text style={s.payCancel}>Volver</Text>
          </TouchableOpacity>
        </View>
      ) : askingPayment ? (
        /* ── Paso 2: ¿cómo pagó? ── */
        <View style={s.payBox}>
          <Text style={s.payTitle}>¿Cómo pagó {stop.customerName?.split(' ')[0] || 'el cliente'}?</Text>
          {(paymentOrderTotal > 0 || extrasTotal > 0) && (
            <Text style={s.paySub}>
              {deliveryStatus === 'partial' ? 'Total entregado a cobrar' : 'Total a cobrar'}: {CLP(paymentOrderTotal + extrasTotal)}
              {extrasTotal > 0 ? ` (incluye +${CLP(extrasTotal)} extra)` : ''}
            </Text>
          )}

          <TouchableOpacity
            style={[s.payBtn, s.payCash, loading && s.btnDisabled]}
            onPress={() => {
              if (stop.isReturn) { void submit(deliveryStatus, 'efectivo'); return; }
              const total = Math.round(paymentOrderTotal + extrasTotal);
              setCashEditor({ mode: 'delivery', total, input: String(total) });
            }}
            disabled={loading}
            activeOpacity={0.85}>
            {loading ? <ActivityIndicator color="#fff" /> : (
              <>
                <Text style={s.payIcon}>💵</Text>
                <Text style={s.payBtnText}>Efectivo</Text>
              </>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            style={[s.payBtn, s.payTransfer, loading && s.btnDisabled]}
            onPress={() => Alert.alert('Confirmar transferencia', 'Si el cliente pagó en efectivo, elige Efectivo. Registrar transferencia puede generar un aviso de cobro.', [
              { text: 'Volver', style: 'cancel' },
              { text: 'Confirmar', onPress: () => submit(deliveryStatus, 'transferencia') },
            ])}
            disabled={loading}
            activeOpacity={0.85}>
            {loading ? <ActivityIndicator color="#fff" /> : (
              <>
                <Text style={s.payIcon}>🏦</Text>
                <Text style={s.payBtnText}>Transferencia</Text>
              </>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            style={[s.payBtn, s.payMixed, loading && s.btnDisabled]}
            onPress={() => Alert.alert('Pago con tarjeta', 'Selecciona el tipo de tarjeta de la transacción aprobada.', [
              { text: 'Cancelar', style: 'cancel' },
              { text: 'Débito', onPress: () => submit(deliveryStatus, 'tarjeta_debito') },
              { text: 'Crédito', onPress: () => submit(deliveryStatus, 'tarjeta_credito') },
            ])}
            disabled={loading}
            activeOpacity={0.85}>
            <Text style={s.payIcon}>💳</Text>
            <Text style={s.payBtnText}>Tarjeta</Text>
          </TouchableOpacity>

          {!splitPayment ? (
            <TouchableOpacity
              style={[s.payBtn, s.payMixed, loading && s.btnDisabled]}
              onPress={() => { setSplitPayment(true); setSplitCash(''); }}
              disabled={loading}
              activeOpacity={0.85}>
              <Text style={s.payIcon}>💵 + 🏦</Text>
              <Text style={s.payBtnText}>Efectivo + transferencia</Text>
            </TouchableOpacity>
          ) : (() => {
            const total = Math.round(paymentOrderTotal + extrasTotal);
            const cash = Math.round(Number(splitCash) || 0);
            const transfer = Math.max(0, total - cash);
            const valid = cash > 0 && transfer > 0;
            return (
              <View style={s.splitBox}>
                <Text style={s.splitTitle}>Divide el total de {CLP(total)}</Text>
                <Text style={s.splitLabel}>Monto recibido en efectivo</Text>
                <TextInput
                  style={s.splitInput}
                  value={splitCash}
                  onChangeText={value => setSplitCash(value.replace(/\D/g, ''))}
                  keyboardType="number-pad"
                  placeholder="Ej: 10000"
                  placeholderTextColor={C.muted}
                />
                <View style={s.splitSummary}>
                  <Text style={s.splitSummaryText}>💵 Efectivo: {CLP(cash)}</Text>
                  <Text style={s.splitSummaryText}>🏦 Transferencia: {CLP(transfer)}</Text>
                </View>
                {!valid && <Text style={s.splitError}>Ambos montos deben ser mayores a $0.</Text>}
                <TouchableOpacity
                  style={[s.payBtn, s.payMixed, (!valid || loading) && s.btnDisabled]}
                  onPress={() => submit(deliveryStatus, 'mixto', null, undefined, { cash, transfer })}
                  disabled={!valid || loading}>
                  {loading ? <ActivityIndicator color="#fff" /> : <Text style={s.payBtnText}>Confirmar pago mixto</Text>}
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setSplitPayment(false)} disabled={loading}>
                  <Text style={s.payCancel}>Cancelar división</Text>
                </TouchableOpacity>
              </View>
            );
          })()}

          <TouchableOpacity
            style={[s.payBtn, s.payOther, loading && s.btnDisabled]}
            onPress={() => submit(deliveryStatus, 'otro')}
            disabled={loading}
            activeOpacity={0.85}>
            <Text style={[s.payBtnText, { color: C.muted }]}>Otro / no corresponde</Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => { setAskingPayment(false); if (deliveryStatus === 'partial') setPartialMode(true); }}
            disabled={loading}
            activeOpacity={0.7}>
            <Text style={s.payCancel}>← Volver</Text>
          </TouchableOpacity>
        </View>
      ) : (
        /* ── Paso 1: acciones de la parada ── */
        <>
          <TouchableOpacity style={s.navBtn} onPress={openMaps} activeOpacity={0.85}>
            <Text style={s.navBtnText}>🗺  Navegar con Google Maps</Text>
          </TouchableOpacity>

          {!!phoneDigits && (
            <View style={s.contactRow}>
              <TouchableOpacity style={[s.callBtn, { flex: 1 }]} onPress={callCustomer} activeOpacity={0.85}>
                <Text style={s.callBtnText}>📞  Llamar</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[s.callBtn, { flex: 1 }]} onPress={openCustomerChat} activeOpacity={0.85}>
                <Text style={s.callBtnText}>💬  Ver chats</Text>
              </TouchableOpacity>
            </View>
          )}

          <View style={s.enRouteBox}>
            <TouchableOpacity
              style={[
                s.enRouteBtn,
                (!enRouteWindow.available || enRouteWindow.loading || sendingEnRoute || enRouteSent) && s.enRouteBtnDisabled,
              ]}
              onPress={confirmEnRouteNotification}
              disabled={!enRouteWindow.available || enRouteWindow.loading || sendingEnRoute || enRouteSent}
              activeOpacity={0.85}>
              {sendingEnRoute || enRouteWindow.loading
                ? <ActivityIndicator color="#fff" />
                : <Text style={s.enRouteBtnText}>{enRouteSent === 'queued' ? 'Aviso en cola' : enRouteSent ? '✓ Aviso enviado' : '🚚 Avisar con Diva: voy en camino'}</Text>}
            </TouchableOpacity>
            {!enRouteSent && (
              <Text style={[s.enRouteHint, enRouteWindow.available && { color: C.green }]}>
                {enRouteWindow.loading ? 'Comprobando el chat…' : enRouteWindow.message}
              </Text>
            )}
          </View>

          {sellEnabled && prepaid && <Text style={s.sellSummary}>Registra las ventas adicionales en otro pedido.</Text>}
          {!isGroup && sellEnabled && !prepaid && catalog.length > 0 && (
            <View style={s.sellBox}>
              <TouchableOpacity style={s.sellHead} onPress={() => setShowPicker(v => !v)} activeOpacity={0.7}>
                <Text style={s.sellTitle}>🥚 Vender extra{extrasTotal > 0 ? ` · +${CLP(extrasTotal)}` : ''}</Text>
                <Text style={s.sellToggle}>{showPicker ? 'Cerrar' : 'Agregar'}</Text>
              </TouchableOpacity>
              {showPicker && catalog.map(p => {
                const q = extras[p.id]?.quantity || 0;
                return (
                  <View key={p.id} style={s.sellRow}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={s.sellName} numberOfLines={1}>{p.title}</Text>
                      <Text style={s.sellPrice}>{CLP(p.price)}</Text>
                    </View>
                    <TouchableOpacity style={s.stepBtn} onPress={() => bumpExtra(p, -1)}><Text style={s.stepTxt}>−</Text></TouchableOpacity>
                    <Text style={s.stepQty}>{q}</Text>
                    <TouchableOpacity style={s.stepBtn} onPress={() => bumpExtra(p, +1)}><Text style={s.stepTxt}>+</Text></TouchableOpacity>
                  </View>
                );
              })}
              {extrasList.length > 0 && (
                <Text style={s.sellSummary}>{extrasList.map(e => `${e.quantity}× ${e.title}`).join(', ')} = {CLP(extrasTotal)}</Text>
              )}
            </View>
          )}

          {!isGroup && editItemsEnabled && (
            <View style={s.editBox}>
              {!showItemsEditor ? (
                <TouchableOpacity style={s.editOpenBtn} onPress={openItemsEditor} disabled={loadingItems} activeOpacity={0.85}>
                  {loadingItems ? <ActivityIndicator color={C.blue} /> : (
                    <Text style={s.editOpenText}>✏️ Editar productos entregados</Text>
                  )}
                </TouchableOpacity>
              ) : (
                <>
                  <Text style={s.editTitle}>Editar productos</Text>
                  {editItems.length === 0 ? (
                    <Text style={s.editEmpty}>No quedan productos. Al guardar se quitarán todos.</Text>
                  ) : editItems.map((it, i) => (
                    <View key={i} style={s.editRow}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={s.editName} numberOfLines={2}>{it.name}</Text>
                        <Text style={s.editPrice}>{CLP(it.price)}{it.quantity > 0 ? ` · ${CLP((Number(it.price) || 0) * (Number(it.quantity) || 0))}` : ''}</Text>
                      </View>
                      <TouchableOpacity style={s.stepBtn} onPress={() => bumpItemQty(i, -1)}><Text style={s.stepTxt}>−</Text></TouchableOpacity>
                      <Text style={s.stepQty}>{it.quantity}</Text>
                      <TouchableOpacity style={s.stepBtn} onPress={() => bumpItemQty(i, +1)}><Text style={s.stepTxt}>+</Text></TouchableOpacity>
                      <TouchableOpacity style={s.editRemoveBtn} onPress={() => removeItem(i)}><Text style={s.editRemoveTxt}>✕</Text></TouchableOpacity>
                    </View>
                  ))}
                  <Text style={s.editTotal}>Total: {CLP(editTotal)}</Text>
                  <View style={s.editActions}>
                    <TouchableOpacity style={[s.editSaveBtn, savingItems && s.btnDisabled]} onPress={saveItems} disabled={savingItems} activeOpacity={0.85}>
                      {savingItems ? <ActivityIndicator color="#fff" /> : <Text style={s.editSaveTxt}>Guardar</Text>}
                    </TouchableOpacity>
                    <TouchableOpacity style={s.editCancelBtn} onPress={cancelItemsEditor} disabled={savingItems} activeOpacity={0.85}>
                      <Text style={s.editCancelTxt}>Cancelar</Text>
                    </TouchableOpacity>
                  </View>
                </>
              )}
            </View>
          )}

          <View style={s.noteBox}>
            <Text style={s.noteLabel}>📝 Nota (opcional)</Text>
            <TextInput
              style={s.noteInput}
              value={note}
              onChangeText={setNote}
              placeholder="Ej: dejé con el conserje / cliente pidió llamar antes"
              placeholderTextColor={C.muted}
              multiline
              maxLength={500}
            />
          </View>

          <View style={s.statusRow}>
            <TouchableOpacity
              style={[s.statusBtn, s.deliveredBtn, loading && s.btnDisabled]}
              onPress={() => reviewDelivery('entregado')}
              disabled={loading}
              activeOpacity={0.85}>
              <Text style={s.statusIcon}>✓</Text>
              <Text style={s.statusBtnText}>Entregado</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[s.statusBtn, s.failedBtn, loading && s.btnDisabled]}
              onPress={() => setOutcomeMode('choose')}
              disabled={loading}
              activeOpacity={0.85}>
              <Text style={s.statusIcon}>✕</Text>
              <Text style={[s.statusBtnText, { color: C.red }]}>No entregado</Text>
            </TouchableOpacity>
          </View>
          {!isGroup && !stop?.isReturn && (
            <TouchableOpacity
              style={[s.partialActionBtn, loading && s.btnDisabled]}
              onPress={openPartialDelivery}
              disabled={loading}
              activeOpacity={0.85}>
              <Text style={s.partialActionIcon}>◐</Text>
              <View style={{ flex: 1 }}>
                <Text style={s.partialActionTitle}>Entrega parcial</Text>
                <Text style={s.partialActionSub}>Indicar qué se entregó y qué queda pendiente</Text>
              </View>
            </TouchableOpacity>
          )}
        </>
      )}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  container:    { flex: 1, backgroundColor: C.bg },
  content:      { padding: 16, paddingBottom: 48, gap: 12 },

  noteBox:      { marginTop: 4 },
  noteLabel:    { color: C.muted, fontSize: 13, fontWeight: '600', marginBottom: 6 },
  noteInput:    { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 12, color: C.text, fontSize: 15, minHeight: 60, textAlignVertical: 'top' },

  paySub:       { color: C.green, fontSize: 15, fontWeight: '700', textAlign: 'center', marginTop: -6, marginBottom: 6 },

  sellBox:      { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 12, overflow: 'hidden' },
  sellHead:     { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 12 },
  sellTitle:    { color: C.text, fontSize: 15, fontWeight: '700' },
  sellToggle:   { color: C.green, fontSize: 14, fontWeight: '600' },
  sellRow:      { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 1, borderTopColor: C.border },
  sellName:     { color: C.text, fontSize: 14, fontWeight: '600' },
  sellPrice:    { color: C.muted, fontSize: 13 },
  stepBtn:      { width: 34, height: 34, borderRadius: 8, backgroundColor: C.border, alignItems: 'center', justifyContent: 'center' },
  stepTxt:      { color: C.text, fontSize: 20, fontWeight: '800' },
  stepQty:      { color: C.text, fontSize: 16, fontWeight: '800', minWidth: 24, textAlign: 'center' },
  sellSummary:  { color: C.green, fontSize: 13, fontWeight: '600', padding: 12, borderTopWidth: 1, borderTopColor: C.border },

  badge:        { backgroundColor: C.blue + '22', borderRadius: 20, paddingHorizontal: 14, paddingVertical: 6, alignSelf: 'flex-start', borderWidth: 1, borderColor: C.blue + '55' },
  badgeText:    { color: C.blue, fontWeight: '700', fontSize: 13 },

  priorityCard:{ backgroundColor: '#3a2a10', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#f59e0b88' },
  priorityTitle:{ color: '#fbbf24', fontSize: 14, fontWeight: '900' },
  priorityText:{ color: '#fde68a', fontSize: 13, lineHeight: 18, marginTop: 5 },
  priorityReason:{ color: C.text, fontSize: 14, fontWeight: '700', lineHeight: 19, marginTop: 8 },
  priorityAttempts:{ color: '#fbbf24', fontSize: 12, marginTop: 5 },

  coverageAlert:{ backgroundColor: '#3a180d', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#ef444488' },
  coverageTitle:{ color: '#fca5a5', fontSize: 14, fontWeight: '900' },
  coverageText:{ color: '#fecaca', fontSize: 13, lineHeight: 19, marginTop: 5 },

  customerName: { color: C.text, fontSize: 29, fontWeight: '900', letterSpacing: -0.8, marginTop: 4, marginBottom: 8 },

  infoCard:     { backgroundColor: C.card, borderRadius: R.lg, padding: 16, borderWidth: 1, borderColor: C.borderSoft, ...shadowSoft },
  infoLabel:    { color: C.muted, fontSize: 12, fontWeight: '600', marginBottom: 6 },
  infoValue:    { color: C.text, fontSize: 17, fontWeight: '600', lineHeight: 24 },
  editAddressBtn:{ alignSelf: 'flex-start', marginTop: 10, paddingVertical: 6 },
  editAddressText:{ color: C.blue, fontSize: 13, fontWeight: '700' },
  addressInput:{ backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, borderRadius: 10, padding: 12, color: C.text, fontSize: 15, marginTop: 7 },
  addressActions:{ flexDirection: 'row', gap: 8, marginTop: 10 },
  addressCancel:{ flex: 1, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: C.border, alignItems: 'center' },
  addressCancelText:{ color: C.muted, fontWeight: '700' },
  addressSave:{ flex: 2, padding: 12, borderRadius: 10, backgroundColor: C.green, alignItems: 'center' },
  addressSaveText:{ color: C.inkOnAccent, fontWeight: '900' },
  historyCard:  { borderColor: '#a78bfa88', backgroundColor: '#211b36' },
  historyRow:   { paddingVertical: 7, borderTopWidth: 1, borderTopColor: '#a78bfa33' },
  historyTitle: { color: '#c4b5fd', fontSize: 13, fontWeight: '800' },
  historyNote:  { color: C.text, fontSize: 12, lineHeight: 18, marginTop: 3 },
  historyHint:  { color: C.muted, fontSize: 11, lineHeight: 16, marginTop: 5 },
  infoCity:     { color: C.muted, fontSize: 14, marginTop: 2 },

  navBtn:       { backgroundColor: C.blue, borderRadius: R.md, padding: 18, alignItems: 'center', marginTop: 8, ...shadowSoft },
  navBtnText:   { color: '#062B3B', fontWeight: '900', fontSize: 16 },

  contactRow:   { flexDirection: 'row', gap: 10 },
  callBtn:      { backgroundColor: C.cardHigh, borderRadius: R.md, padding: 16, alignItems: 'center', borderWidth: 1, borderColor: C.border, ...shadowSoft },
  callBtnText:  { color: C.text, fontWeight: '700', fontSize: 15 },

  enRouteBox:         { gap: 6 },
  enRouteBtn:         { backgroundColor: C.green, borderRadius: R.md, padding: 17, alignItems: 'center', minHeight: 56, justifyContent: 'center', ...shadowSoft },
  enRouteBtnDisabled: { backgroundColor: C.border, opacity: 0.7 },
  enRouteBtnText:     { color: C.inkOnAccent, fontWeight: '900', fontSize: 16, textAlign: 'center' },
  enRouteHint:        { color: C.muted, fontSize: 12, lineHeight: 17, textAlign: 'center', paddingHorizontal: 8 },

  statusRow:    { flexDirection: 'row', gap: 12, marginTop: 4 },
  postponeRowBtn:  { marginTop: 10, borderRadius: 12, padding: 14, alignItems: 'center', backgroundColor: C.card, borderWidth: 1, borderColor: C.orange + '66' },
  postponeRowText: { color: C.orange, fontWeight: '700', fontSize: 14 },
  postponeGrid:    { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  postponeChip:    { width: '48%', flexGrow: 1, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 12 },
  postponeChipOn:  { backgroundColor: C.orange, borderColor: C.orange },
  postponeChipName:{ color: C.text, fontWeight: '800', fontSize: 15 },
  postponeChipSub: { color: C.muted, fontSize: 12, marginTop: 2, textTransform: 'capitalize' },
  postponeHint:    { color: C.muted, fontSize: 12, marginBottom: 12, lineHeight: 17 },
  postponeBtn:     { backgroundColor: C.orange },
  outcomeHelp:     { color: C.muted, fontSize: 14, lineHeight: 20, textAlign: 'center', marginBottom: 4 },
  outcomeBtn:      { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: C.card, borderWidth: 1, borderRadius: R.md, padding: 16, ...shadowSoft },
  cancelOutcomeBtn:{ borderColor: C.red + '88' },
  postponeOutcomeBtn:{ borderColor: C.orange + '88' },
  noResponseOutcomeBtn:{ borderColor: C.blue + '88' },
  otherOutcomeBtn: { borderColor: C.border },
  outcomeIcon:     { fontSize: 25 },
  outcomeBody:     { flex: 1 },
  outcomeTitle:    { color: C.text, fontSize: 16, fontWeight: '800' },
  outcomeSub:      { color: C.muted, fontSize: 12, lineHeight: 17, marginTop: 2 },
  reasonInput:     { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 14, color: C.text, fontSize: 15, minHeight: 100, textAlignVertical: 'top' },
  cancelOrderBtn:  { backgroundColor: C.red },
  noDeliveryBtn:   { backgroundColor: C.blue },
  statusBtn:    { flex: 1, borderRadius: R.md, padding: 18, alignItems: 'center', gap: 6, ...shadowSoft },
  btnDisabled:  { opacity: 0.5 },
  deliveredBtn: { backgroundColor: C.green },
  failedBtn:    { backgroundColor: C.card, borderWidth: 2, borderColor: C.red },
  statusIcon:   { fontSize: 26 },
  statusBtnText:{ color: '#fff', fontWeight: '800', fontSize: 15 },
  partialActionBtn: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: R.md, padding: 15, backgroundColor: '#3a2a10', borderWidth: 1, borderColor: '#f59e0b88' },
  partialActionIcon:{ color: '#fbbf24', fontSize: 28, fontWeight: '900' },
  partialActionTitle:{ color: '#fbbf24', fontSize: 16, fontWeight: '900' },
  partialActionSub:{ color: '#fde68a', fontSize: 12, marginTop: 2 },

  doneBox:      { alignItems: 'center', padding: 40, gap: 10 },
  doneIcon:     { fontSize: 64 },
  doneText:     { color: C.text, fontSize: 20, fontWeight: '800' },
  donePay:      { color: C.muted, fontSize: 14, textAlign: 'center', paddingHorizontal: 20 },
  doneSub:      { color: C.muted, fontSize: 14 },

  payBox:       { gap: 12, marginTop: 8 },
  payTitle:     { color: C.text, fontSize: 19, fontWeight: '800', textAlign: 'center', marginBottom: 4 },
  payBtn:       { borderRadius: R.lg, padding: 20, alignItems: 'center', gap: 4, ...shadowSoft },
  payCash:      { backgroundColor: C.green },
  payTransfer:  { backgroundColor: C.blue },
  payMixed:     { backgroundColor: '#7c3aed' },
  payOther:     { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, padding: 14 },
  payIcon:      { fontSize: 30 },
  payBtnText:   { color: '#fff', fontWeight: '800', fontSize: 17 },
  payCancel:    { color: C.muted, fontSize: 15, textAlign: 'center', padding: 12 },
  splitBox:     { backgroundColor: C.card, borderWidth: 1, borderColor: '#8b5cf688', borderRadius: R.lg, padding: 14, gap: 9 },
  splitTitle:   { color: C.text, fontSize: 16, fontWeight: '800', textAlign: 'center' },
  splitLabel:   { color: C.muted, fontSize: 13, fontWeight: '600' },
  splitInput:   { backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, borderRadius: 10, padding: 13, color: C.text, fontSize: 18, fontWeight: '800' },
  splitSummary: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  splitSummaryText: { color: C.text, fontSize: 13, fontWeight: '700', flex: 1 },
  splitError:   { color: C.orange, fontSize: 12, textAlign: 'center' },
  partialRow:   { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 11 },
  partialQtyBox:{ minWidth: 58, alignItems: 'center' },
  partialQtyLabel:{ color: C.muted, fontSize: 9, textTransform: 'uppercase', fontWeight: '700' },
  partialTotals:{ flexDirection: 'row', justifyContent: 'space-between', gap: 10, backgroundColor: C.card, borderRadius: 12, padding: 12, borderWidth: 1, borderColor: C.border },
  partialDelivered:{ color: C.green, fontSize: 14, fontWeight: '800' },
  partialPending:{ color: C.orange, fontSize: 14, fontWeight: '800' },
  partialConfirmBtn:{ backgroundColor: C.orange },

  editBox:       { backgroundColor: C.card, borderWidth: 1, borderColor: C.borderSoft, borderRadius: R.lg, padding: 13, gap: 10, ...shadowSoft },
  editOpenBtn:   { alignItems: 'center', paddingVertical: 4 },
  editOpenText:  { color: C.blue, fontSize: 15, fontWeight: '700' },
  editTitle:     { color: C.text, fontSize: 15, fontWeight: '800' },
  editEmpty:     { color: C.muted, fontSize: 13 },
  editRow:       { flexDirection: 'row', alignItems: 'center', gap: 8, borderTopWidth: 1, borderTopColor: C.border, paddingTop: 8 },
  editName:      { color: C.text, fontSize: 14, fontWeight: '600' },
  editPrice:     { color: C.muted, fontSize: 12, marginTop: 2 },
  editRemoveBtn: { width: 34, height: 34, borderRadius: 8, backgroundColor: C.red + '22', alignItems: 'center', justifyContent: 'center' },
  editRemoveTxt: { color: C.red, fontSize: 16, fontWeight: '800' },
  editTotal:     { color: C.green, fontSize: 15, fontWeight: '800', textAlign: 'right', marginTop: 4 },
  editActions:   { flexDirection: 'row', gap: 10, marginTop: 4 },
  editSaveBtn:   { flex: 1, backgroundColor: C.green, borderRadius: 12, padding: 14, alignItems: 'center' },
  editSaveTxt:   { color: '#fff', fontSize: 15, fontWeight: '800' },
  editCancelBtn: { flex: 1, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 14, alignItems: 'center' },
  editCancelTxt: { color: C.muted, fontSize: 15, fontWeight: '700' },
});
