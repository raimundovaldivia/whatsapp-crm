/**
 * api.js — Cliente HTTP de la app de despachos
 *
 * Habla con /api/delivery/* y /api/auth/* del backend del CRM. Un usuario con
 * rol 'repartidor' no tiene acceso a nada más (lo bloquea el middleware).
 */
import axios from 'axios';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEFAULT_API_URL, API_TIMEOUT_MS, LOGIN_TIMEOUT_MS } from '../config';

const STORAGE_KEYS = {
  TOKEN:    'crm_token',
  BASE_URL: 'crm_base_url',
  USER:     'crm_user',
};

let _client = null;

// ── Sesión expirada ──────────────────────────────────────────────────
// El token JWT dura 7 días. Cuando el backend responde 401, la app tiene que
// volver al login sola: antes quedaba mostrando "Token inválido" en cada
// pantalla sin salida. App.js se suscribe acá.
const sessionListeners = new Set();
export function onSessionExpired(fn) {
  sessionListeners.add(fn);
  return () => sessionListeners.delete(fn);
}
async function handleUnauthorized() {
  await clearSession();
  sessionListeners.forEach(fn => { try { fn(); } catch {} });
}

async function getClient() {
  if (_client) return _client;
  const baseURL = (await AsyncStorage.getItem(STORAGE_KEYS.BASE_URL)) || DEFAULT_API_URL;
  const token   = await AsyncStorage.getItem(STORAGE_KEYS.TOKEN);
  _client = axios.create({
    baseURL,
    timeout: API_TIMEOUT_MS,
    headers: { 'X-Resel-Address-Format': '2', 'X-Resel-Prepaid-Delivery': '1', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  _client.interceptors.response.use(
    r => r,
    async err => {
      if (err.response?.status === 401) await handleUnauthorized();
      throw err;
    }
  );
  return _client;
}

export function resetClient() {
  _client = null;
}

// ── Auth ─────────────────────────────────────────────────────────────

/**
 * Inicia sesión contra el backend.
 *
 * El backend responde { success, data: { token, user, organization } }.
 * La versión anterior leía `res.data.token` (siempre undefined) y por eso el
 * login nunca pasaba. Se acepta también la forma plana por si cambia.
 */
export async function login(baseUrl, email, password) {
  const url = (baseUrl || DEFAULT_API_URL).replace(/\/$/, '');

  // El servidor puede tardar en responder durante un reinicio o una interrupción de red
  // y puede cortar por timeout; se reintenta una vez, para entonces ya está
  // despierto y responde. Solo se reintenta ante fallo de red/timeout, nunca
  // ante credenciales incorrectas (401).
  let res;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      res = await axios.post(
        `${url}/api/auth/login`,
        { email, password },
        { timeout: LOGIN_TIMEOUT_MS }
      );
      break;
    } catch (err) {
      const isNetworkOrTimeout = !err.response; // sin respuesta = red/timeout, no credenciales
      if (attempt === 1 && isNetworkOrTimeout) continue;
      throw err;
    }
  }

  const payload = res.data?.data || res.data || {};
  const token   = payload.token;
  const user    = payload.user || null;

  if (!token) {
    throw new Error(res.data?.error || 'El servidor no devolvió un token');
  }

  await AsyncStorage.multiSet([
    [STORAGE_KEYS.TOKEN,    token],
    [STORAGE_KEYS.BASE_URL, url],
    [STORAGE_KEYS.USER,     JSON.stringify(user || {})],
  ]);
  resetClient();

  return { token, user, organization: payload.organization || null };
}

async function clearSession() {
  await AsyncStorage.multiRemove([STORAGE_KEYS.TOKEN, STORAGE_KEYS.USER]);
  resetClient();
}

export async function logout() {
  await clearSession();
}

export async function getSavedSession() {
  const [[, token], [, baseUrl], [, userJson]] = await AsyncStorage.multiGet([
    STORAGE_KEYS.TOKEN, STORAGE_KEYS.BASE_URL, STORAGE_KEYS.USER,
  ]);
  let user = null;
  try { user = userJson ? JSON.parse(userJson) : null; } catch {}
  return { token, baseUrl: baseUrl || DEFAULT_API_URL, user };
}

/** Valida el token guardado contra el backend. Devuelve el usuario o null. */
export async function validateSession() {
  const client = await getClient();
  const res = await client.get('/api/auth/me');
  const user = res.data?.data?.user || null;
  if (user) await AsyncStorage.setItem(STORAGE_KEYS.USER, JSON.stringify(user));
  return user;
}

// ── Rutas asignadas (repartidor) ──────────────────────────────────────

/**
 * Rutas activas del repartidor ('sent' o 'in_progress').
 * Devuelve { routes: [...], route: <la más reciente> }.
 */
export async function getActiveRoutes(expectedSession = null, signal) {
  const client = expectedSession ? await driverLocationClient(expectedSession) : await getClient();
  const res = await client.get('/api/delivery/routes/active', { signal, params: { includeCashCollections: '1' } });
  return {
    routes: res.data?.routes || (res.data?.route ? [res.data.route] : []),
    route:  res.data?.route  || null,
  };
}

/**
 * Historial de rutas del repartidor (terminadas o canceladas).
 * Devuelve { routes: [...] } — para revisar rutas pasadas y corregir una parada.
 */
export async function getRouteHistory() {
  const client = await getClient();
  const res = await client.get('/api/delivery/routes/history');
  return res.data?.routes || [];
}

/** Detalle de una ruta (para refrescar paradas al volver a la pantalla). */
export async function getRoute(routeId) {
  const client = await getClient();
  const res = await client.get(`/api/delivery/routes/${routeId}`);
  return res.data?.route || null;
}

export async function resolveCashCollection(id, amount) {
  const client = await getClient();
  const res = await client.patch(`/api/delivery/cash-collections/${id}`, { amount });
  return res.data;
}

export async function reviewRouteLoadExtras(routeId, orders) {
  const client = await getClient();
  await client.patch(`/api/delivery/routes/${routeId}/load-extras`, { orders });
}

export async function updateLoadChecklist(routeId, itemName, checked) {
  const client = await getClient();
  const res = await client.patch(`/api/delivery/routes/${routeId}/load-checklist`, { itemName, checked });
  return res.data?.loadChecklist || {};
}

/** Guarda el orden manual que el repartidor eligió para las paradas. */
export async function reorderRouteStops(routeId, stopKeys) {
  const client = await getClient();
  const res = await client.patch(`/api/delivery/routes/${routeId}/reorder`, { stopKeys });
  return {
    orders: res.data?.orders || [],
    optimizedRoute: res.data?.optimizedRoute || [],
  };
}

export async function startRoute(routeId) {
  const client = await getClient();
  const res = await client.patch(`/api/delivery/routes/${routeId}/start`);
  return {
    route: res.data?.route || null,
    customerNotifications: res.data?.customerNotifications || null,
  };
}

/** Actualiza la ubicación visible en los enlaces temporales de la ruta. */
async function driverLocationClient(expected) {
  const current = await getSavedSession();
  if (!expected.token || current.token !== expected.token || current.baseUrl !== expected.baseUrl
    || current.user?.id !== expected.user?.id || current.user?.organization_id !== expected.user?.organization_id) {
    throw Object.assign(new Error('La sesión cambió'), { code: 'SESSION_CHANGED' });
  }
  // Fix the identity for the request even if another login resets the shared client.
  return axios.create({ baseURL: expected.baseUrl, timeout: 10000,
    headers: { Authorization: `Bearer ${expected.token}`, 'X-Resel-Address-Format': '2' } });
}

export async function updateDriverLocation(routeId, location, expectedSession = null, signal) {
  const client = expectedSession ? await driverLocationClient(expectedSession) : await getClient();
  const res = await client.patch(`/api/delivery/routes/${routeId}/location`, {
    latitude: location.latitude,
    longitude: location.longitude,
    accuracy: location.accuracy,
  }, { signal });
  return res.data?.location || null;
}

export async function registerPushToken(expoToken) {
  const client = await getClient();
  await client.post('/api/push/register', { token: expoToken, platform: 'expo' });
}

export async function unregisterPushToken(expoToken) {
  const client = await getClient();
  await client.post('/api/push/unregister', { token: expoToken });
}

/**
 * Marcar una parada como entregada, cancelada o pendiente.
 *
 * El stopKey va en el BODY, no en la URL: los pedidos Shopify tienen IDs con
 * barras ("gid://shopify/Order/123") y Express no los matchea como parámetro.
 *
 * @param {number} routeId
 * @param {string} stopKey        "shopify_<id>" o "bot_<id>"
 * @param {string} status         'entregado' | 'partial' | 'cancelled' | 'pending' | 'postponed' | 'not_delivered'
 * @param {string} [paymentMethod] 'efectivo' | 'transferencia' | 'otro' — solo al entregar.
 *        Si es transferencia, el pedido queda en "Por cobrar" en el CRM
 *        hasta que llegue el comprobante.
 */
export async function updateStopStatus(routeId, stopKey, status, paymentMethod, note, extras, deliverAfter, paymentBreakdown, partialDelivery, expectPrepaid = false, visit = null) {
  const client = await getClient();
  const body = { stopKey, status };
  if (visit) Object.assign(body, visit);
  if (expectPrepaid) body.expectPrepaid = true;
  if (paymentMethod) body.paymentMethod = paymentMethod;
  if (paymentBreakdown) {
    body.paymentCashAmount = paymentBreakdown.cash;
    body.paymentTransferAmount = paymentBreakdown.transfer;
  }
  if (note && note.trim()) body.note = note.trim();
  if (Array.isArray(extras) && extras.length) body.extras = extras;
  if (deliverAfter) body.deliverAfter = deliverAfter;   // 'postponed' o 'partial': YYYY-MM-DD
  if (partialDelivery) body.deliveredQuantities = partialDelivery.deliveredQuantities;
  const res = await client.patch(`/api/delivery/routes/${routeId}/stops`, body);
  return res.data;
}

export async function correctStopPayment(routeId, stopKey, previousPaymentMethod, paymentMethod) {
  const client = await getClient();
  const res = await client.patch(`/api/delivery/routes/${routeId}/correct-stop-payment`, {
    stopKey, previousPaymentMethod, paymentMethod,
  });
  return res.data;
}

/** Corrige la dirección del pedido y de la parada asignada al repartidor. */
export async function updateStopAddress(routeId, stopKey, location) {
  const client = await getClient();
  const res = await client.patch(`/api/delivery/routes/${routeId}/stops/address`, {
    stopKey, ...location,
  });
  return res.data?.stop || null;
}

/** Estado de la ventana de 24 h para poder avisar que el pedido va en camino. */
export async function getEnRouteNotificationStatus(routeId, stopKey) {
  const client = await getClient();
  const res = await client.get(`/api/delivery/routes/${routeId}/en-route-status`, { params: { stopKey } });
  return res.data;
}

/** Envía desde Diva el aviso operativo "tu pedido va en camino". */
export async function sendEnRouteNotification(routeId, stopKey) {
  const client = await getClient();
  const res = await client.post(`/api/delivery/routes/${routeId}/notify-en-route`, { stopKey });
  return res.data;
}

export async function getDeliveryChats() {
  const client = await getClient();
  const res = await client.get('/api/delivery/chats');
  return Array.isArray(res.data.chats) ? res.data.chats : [];
}

/** Chat central del cliente asociado a una parada de la ruta. */
export async function getStopChat(routeId, stopKey, line) {
  const client = await getClient();
  const res = await client.get(`/api/delivery/routes/${routeId}/stops/chat`, { params: { stopKey, line } });
  return res.data;
}

/** Envía un mensaje desde el número oficial del negocio, nunca desde el teléfono del repartidor. */
export async function sendStopChatMessage(routeId, stopKey, text, line) {
  const client = await getClient();
  const res = await client.post(`/api/delivery/routes/${routeId}/stops/chat`, { stopKey, text, line });
  return res.data;
}

/** Envía una foto o documento por el chat oficial de una parada. */
export async function sendStopChatMedia(routeId, stopKey, media, line) {
  const client = await getClient();
  const res = await client.post(`/api/delivery/routes/${routeId}/stops/chat/media`, { stopKey, ...media, line }, { timeout: 120000 });
  return res.data;
}

// Catálogo para venta en ruta ("bandejas extras"). Devuelve { enabled, products }.
export async function getSellCatalog() {
  const client = await getClient();
  const res = await client.get('/api/delivery/catalog');
  return res.data;
}

// Rendir un gasto (petróleo, peaje, etc.) con foto opcional en base64.
export async function createExpense({ amount, category, note, routeId, photoBase64, photoMime, clientRequestId }, expectedSession = null) {
  const client = await getClient();
  if (expectedSession) {
    const current = await getSavedSession();
    if (current.token !== expectedSession.token || current.baseUrl !== expectedSession.baseUrl || current.user?.id !== expectedSession.user?.id) throw new Error('La sesión cambió');
  }
  const res = await client.post('/api/delivery/expenses',
    { amount, category, note, routeId, photoBase64, photoMime, clientRequestId },
    { timeout: 120000 });   // fotos de 1-3 MB con señal de calle: darle tiempo
  return res.data;
}

// Gastos del repartidor autenticado dentro de un rango de fechas local.
export async function getExpenses(from, to) {
  const client = await getClient();
  const res = await client.get('/api/delivery/expenses', { params: { from, to } });
  return res.data;
}

// ── Resumen del día ───────────────────────────────────────────────────
export async function getDailySummary() {
  const client = await getClient();
  const res = await client.get('/api/delivery/summary');
  return res.data;
}

// ── Módulos activables + edición de items entregados ───────────────────
// Feature-flags de la tienda. El editor de productos entregados solo aparece
// si modules.edit_delivered_items === true.
export async function getModules() {
  const client = await getClient();
  const res = await client.get('/api/settings/modules');
  return res.data?.modules || {};
}

// Lee los items de un pedido para editarlos en la parada.
// Devuelve { items: [{name, quantity, price, extra}], total }.
export async function getOrderItems(source, id, routeId) {
  const client = await getClient();
  const res = await client.get(`/api/delivery/routes/${routeId}/order-items`, { params: { source, id } });
  return res.data;
}

// Guarda los items editados. El total se recalcula en el backend.
// Los items con quantity 0 los descarta el servidor. Devuelve { total, items }.
export async function setOrderItems(source, id, items, routeId) {
  const client = await getClient();
  const res = await client.patch(`/api/delivery/routes/${routeId}/order-items`, { source, id, items });
  return res.data;
}

export async function getReturnTasks() { const client=await getClient(); return (await client.get('/api/delivery/returns')).data; }
export async function updateReturnTask(id,body) { const client=await getClient(); return (await client.post(`/api/delivery/returns/${id}/actions`,body)).data; }
