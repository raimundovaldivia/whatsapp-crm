const { addressDetails, shippingObject, shopifyAddress, orderDeliveryFee, withOrderDeliveryFee, legacyDriverResponse, readLegacyDriverAddress } = require('../utils/address-details');
const { saveMissingCustomerLocation } = require('../services/customer-delivery-location');
/**
 * delivery.js - API de repartos
 *
 * ADMIN (desde el panel web):
 *   GET  /api/delivery/orders            Pedidos pendientes de despachar para seleccionar
 *   POST /api/delivery/optimize          Optimiza una lista de pedidos con Google Maps
 *   GET  /api/delivery/routes            Lista de rutas creadas (historial)
 *   POST /api/delivery/routes            Crea y guarda una ruta (con pedidos + ruta optimizada)
 *   POST /api/delivery/routes/:id/reoptimize  Recalcula solo las paradas pendientes de una ruta activa
 *   PATCH /api/delivery/routes/:id       Actualiza ruta (enviar, cancelar, cambiar datos)
 *   DELETE /api/delivery/routes/:id      Elimina ruta en borrador
 *
 *   GET  /api/delivery/drivers           Usuarios con rol 'repartidor' (selector al asignar)
 *
 * REPARTIDOR (desde la app mobile - rol 'repartidor', ver middleware/auth.js):
 *   GET  /api/delivery/routes/active     Sus rutas activas (sent o in_progress)
 *   GET  /api/delivery/routes/:id        Detalle de una ruta (refresco de paradas)
 *   PATCH /api/delivery/routes/:id/stops  Marcar parada. Body: { stopKey, status, paymentMethod? }
 *        paymentMethod ('efectivo'|'transferencia'|'otro') se guarda en el pedido
 *        al entregar y alimenta el tab "Por cobrar".
 *
 * Asignaci�n: una ruta tiene driver_user_id (usuario repartidor). El chofer ve
 * las rutas asignadas a �l y las que quedaron sin asignar.
 */

const express = require('express');
const { randomUUID } = require('node:crypto');
const { addLoadExtras, reviewLoadExtras, routeLoadExtras } = require('../services/route-load-extras');
const router  = express.Router();
const axios   = require('axios');
const db          = require('../db/database');
const { getPool } = require('../db/database');
const collection  = require('../services/payment-collection');
const { keyOf: stopKeyFor, groupDeliveryOrders, deliveryVisitStops, customerKey, deliveryBalance } = require('../services/delivery-visits');
const { installmentTotal } = require('../services/order-installments');
const { deliveryPaymentBreakdown, orderIsPaid } = require('../utils/payment-breakdown');
const deliveryNotifications = require('../services/delivery-notifications');
const orderNotices = require('../services/order-notices');
const deliveryTracking = require('../services/delivery-tracking');
const whatsappProvider = require('../services/whatsapp-provider');
const outboundMedia = require('../services/outbound-media');
const push = require('../services/push');
const { normalizeDeliveryItem, deliveryBusinessEggFormats } = require('../services/delivery-egg-formats');
const { attachAttemptHistory } = require('../services/delivery-attempts');
const { getRouteFirstPurchases } = require('../services/route-first-purchases');
const dispatchCoverage = require('../services/dispatch-coverage');
const { crmOrderLabel, normalizeOrderLabel } = require('../utils/order-reference');
const businessDate = require('../services/business-date');
const { requireAuth, requireRole } = require('../middleware/auth');

const { importedShopifyClosed } = require('../services/shopify-dispatch-state');

// La bandeja de reparto no es un espejo del historial de Shopify. Las �rdenes
// importadas requieren una decisi�n log�stica local; los pedidos creados por
// el bot s� entran mientras est�n activos, porque representan la cola operativa
// real. Los reintentos permanecen visibles hasta completar la entrega.
const chileTodaySql = `(CURRENT_TIMESTAMP AT TIME ZONE 'America/Santiago')::date`;
const shopifyDispatchReady = `(
  COALESCE(crm_status, '') IN ('por_despachar', 'no_entregado')
  OR (delivery_date IS NOT NULL AND delivery_date <= ${chileTodaySql})
  OR COALESCE(dispatch_count, 0) > 0
  OR last_attempt_at IS NOT NULL
  OR last_attempt_status IS NOT NULL
)`;
const botDispatchReady = `(
  COALESCE(status, '') IN ('draft', 'sent', 'nuevo', 'por_despachar', 'payment_received', 'no_entregado')
  OR (delivery_date IS NOT NULL AND delivery_date <= ${chileTodaySql})
  OR COALESCE(dispatch_count, 0) > 0
  OR last_attempt_at IS NOT NULL
  OR last_attempt_status IS NOT NULL
)`;

let io;
function setSocketIO(socketIO) { io = socketIO; }

router.use(requireAuth);
router.use('/routes', (req, res, next) => {
  const mobile = /okhttp|CFNetwork|Despachos|Expo\b/i.test(req.get('User-Agent') || '');
  const legacyAddress = mobile && !req.get('X-Resel-Address-Format');
  const legacyPayment = mobile && !req.get('X-Resel-Prepaid-Delivery');
  if (legacyAddress || legacyPayment) {
    if (legacyAddress && req.method === 'PATCH' && req.path.endsWith('/stops/address')) req.body = readLegacyDriverAddress(req.body);
    const json = res.json.bind(res);
    res.json = payload => json(legacyDriverResponse(payload, { legacyAddress, legacyPayment }));
  }
  next();
});
router.use('/returns', require('./order-returns'));
const cashCollectionsRouter = require('./delivery-cash-collections');
const { cashCollectionJson, finishTransferCashRoutes } = require('../services/cash-collection-payments');
router.use('/cash-collections', cashCollectionsRouter);
const { routeItems } = require('../services/delivery-items');
router.get('/routes/:id/order-items', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), routeItems);
router.patch('/routes/:id/order-items', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), routeItems);

function notifyAssignedDriver(orgId, route, message = null) {
  if (!route?.driver_user_id || !push.pushUser) return;
  try {
    let orders = route.orders || [];
    if (typeof orders === 'string') {
      try { orders = JSON.parse(orders); } catch { orders = []; }
    }
    const retryCount = orders.filter(isRetryDelivery).length;
    const outsideCount = orders.filter(order => order?.coverage?.status === 'outside').length;
    const pending = push.pushUser(orgId, route.driver_user_id, {
      title: '?? Nueva ruta asignada',
      body: message || `${route.name || 'Tienes una nueva ruta'} � ${orders.length} paradas${retryCount ? ` � ?? ${retryCount} reintento${retryCount === 1 ? '' : 's'} prioritario${retryCount === 1 ? '' : 's'}` : ''}${outsideCount ? ` � ?? ${outsideCount} direcci�n${outsideCount === 1 ? '' : 'es'} fuera de cobertura por revisar` : ''}`,
      data: { kind: 'delivery_route', routeId: String(route.id), routeName: route.name || 'Ruta' },
    });
    pending?.catch?.(() => {});
  } catch {}
}

function routeStops(route) {
  const optimized = Array.isArray(route?.optimized_route)
    ? route.optimized_route
    : JSON.parse(route?.optimized_route || '[]');
  const stops = optimized.length
    ? optimized
    : (Array.isArray(route?.orders) ? route.orders : JSON.parse(route?.orders || '[]'));
  return stops.map(stop => ({
    ...stop,
    orderName: normalizeOrderLabel(stop?.orderName, stop?.source, stop?.id) || stop?.orderName,
  }));
}

function jsonList(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function jsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function setConversationDeliveryState(client, orgId, stop, routeId, state) {
  const phone = deliveryNotifications.phoneDigits?.(stop?.phone) || String(stop?.phone || '').replace(/\D/g, '');
  if (!phone) return 0;
  const { rowCount } = await client.query(
    `UPDATE conversations
        SET delivery_state = $1,
            delivery_route_id = $2,
            delivery_stop_key = $3,
            updated_at = NOW()
      WHERE organization_id = $4
        AND regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g') = $5`,
    [state, Number(routeId), orderKey(stop), orgId, phone]
  );
  return rowCount || 0;
}

async function claimDeliveryCustomerEvent(orgId, routeId, stopKey, eventType, payload = {}) {
  const { rows: [event] } = await getPool().query(
    `INSERT INTO delivery_customer_events
       (organization_id, route_id, stop_key, event_type, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (organization_id, route_id, stop_key, event_type)
     DO UPDATE SET
       status = 'pending',
       payload = EXCLUDED.payload,
       attempt_count = delivery_customer_events.attempt_count + 1,
       claimed_at = NOW(),
       updated_at = NOW(),
       last_error = NULL
     WHERE delivery_customer_events.status = 'failed'
        OR (delivery_customer_events.status = 'pending'
            AND delivery_customer_events.claimed_at < NOW() - INTERVAL '5 minutes')
     RETURNING id`,
    [orgId, Number(routeId), stopKey, eventType, JSON.stringify(payload)]
  );
  return event?.id || null;
}

async function finishDeliveryCustomerEvent(orgId, eventId, status, error = null) {
  await getPool().query(
    `UPDATE delivery_customer_events
        SET status = $1,
            sent_at = CASE WHEN $1 = 'sent' THEN NOW() ELSE sent_at END,
            last_error = $2,
            updated_at = NOW()
      WHERE id = $3 AND organization_id = $4`,
    [status, error ? String(error).slice(0, 500) : null, eventId, orgId]
  );
}

async function sendDeliveryCustomerEvent(orgId, route, stop, eventType, sender, payload = {}) {
  const stopKey = orderKey(stop);
  const phone = deliveryNotifications.phoneDigits?.(stop?.phone) || String(stop?.phone || '').replace(/\D/g, '');
  if (!phone || stop?.source === 'return') return { stopKey, status: 'skipped', reason: !phone ? 'NO_PHONE' : 'RETURN' };
  const eventId = await claimDeliveryCustomerEvent(orgId, route.id, stopKey, eventType, payload);
  if (!eventId) return { stopKey, status: 'skipped', reason: 'ALREADY_PROCESSED' };
  try {
    const result = await sender({ key: 'delivery-event:' + eventId, deliveryEventId: eventId, routeId: Number(route.id), stopKey });
    if (result?.queued) return { stopKey, status: 'queued', via: 'evolution' };
    await finishDeliveryCustomerEvent(orgId, eventId, 'sent');
    if (result?.message) {
      const conversation = result.conversationId
        ? await db.getConversationById(result.conversationId, orgId).catch(() => null)
        : null;
      io?.to(`org_${orgId}`).emit(`new_message_${orgId}`, { message: result.message, conversation });
    }
    return { stopKey, status: 'sent', via: result?.via || null };
  } catch (error) {
    await finishDeliveryCustomerEvent(orgId, eventId, 'failed', error.code || error.message).catch(() => {});
    console.warn(`[Delivery/customer-event] ${eventType} ${stopKey}:`, error.message);
    return { stopKey, status: 'failed', reason: error.code || error.message };
  }
}

async function notifyConsolidatedRouteCustomers(orgId, route) {
  const statuses = jsonObject(route.stop_statuses);
  const terminal = new Set(['entregado', 'partial', 'cancelled', 'postponed', 'not_delivered']);
  const stops = deliveryVisitStops(routeStops(route).filter(stop => !terminal.has(statuses[orderKey(stop)])));
  const results = [];
  for (let index = 0; index < stops.length; index += 5) {
    const batch = stops.slice(index, index + 5);
    results.push(...await Promise.all(batch.map(stop => sendDeliveryCustomerEvent(
      orgId,
      route,
      stop,
      'load_consolidated',
      async queueRef => {
        const trackingUrl = await deliveryTracking.createTrackingLink(orgId, route.id, orderKey(stop)).catch(error => {
          console.warn('[Delivery tracking] No se pudo crear el enlace:', error.message);
          return null;
        });
        return deliveryNotifications.sendLoadConsolidatedNotification(orgId, { ...stop, trackingUrl, queueRef });
      },
      { routeName: route.name || null }
    ))));
  }
  return {
    sent: results.filter(item => item.status === 'sent').length,
    queued: results.filter(item => item.status === 'queued').length,
    failed: results.filter(item => item.status === 'failed').length,
    skipped: results.filter(item => item.status === 'skipped').length,
    results,
  };
}

// Las rutas antiguas tambi�n recuperan de la orden sus productos y el pago vigente.
function markRouteLoadItems(items) {
  return items.map(item => {
    const name = String(item?.raw_name || item?.name || item?.title || item?.product_name || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    return /^(?:(?:cargo|costo|tarifa|servicio) de )?(?:despacho|envio)(?: a domicilio)?$/.test(name) && item.loadItem !== false
      ? { ...item, loadItem: false }
      : item;
  });
}

async function hydrateRouteItems(pool, route, orgId) {
  if (!route) return route;
  const orders = jsonList(route.orders);
  const optimized = jsonList(route.optimized_route);
  const itemMap = new Map();
  const locationMap = new Map();
  const customerMap = new Map();

  for (const order of orders) {
    if (Array.isArray(order?.items) && order.items.length) itemMap.set(orderKey(order), order.items);
    if (order?.phone || order?.customerName) customerMap.set(orderKey(order), { phone: order.phone, customerName: order.customerName });
  }

  const all = [...orders, ...optimized];
  const botIds = [...new Set(all.filter(item => item?.source === 'bot').map(item => Number(item.id)).filter(Number.isFinite))];
  const shopifyIds = [...new Set(all.filter(item => item?.source === 'shopify').map(item => String(item.id)).filter(Boolean))];
  const [botResult, shopifyResult] = await Promise.all([
    botIds.length
      ? pool.query('SELECT id::text AS id, items, customer_phone, customer_name, shipping_address, status, total_price, (SELECT SUM(i.amount) FROM order_installments i WHERE i.organization_id = orders.organization_id AND i.source = \'bot\' AND i.order_id = orders.id::text) AS installments FROM orders WHERE organization_id = $1 AND id = ANY($2::int[])', [orgId, botIds])
      : { rows: [] },
    shopifyIds.length
      ? pool.query('SELECT shopify_order_id AS id, items, customer_phone, customer_name, shipping_address1, shipping_city, shipping_address2, shipping_address_description, financial_status, raw_json->\'shippingAddress\' AS raw_shipping, total_price, (SELECT SUM(i.amount) FROM order_installments i WHERE i.organization_id = shopify_orders.organization_id AND i.source = \'shopify\' AND i.order_id = shopify_orders.shopify_order_id) AS installments FROM shopify_orders WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[])', [orgId, shopifyIds])
      : { rows: [] },
  ]);

  const paidOrders = new Set();
  const balances = new Map();
  const paymentTotals = new Map();
  for (const [source, rows] of [['bot', botResult.rows], ['shopify', shopifyResult.rows]]) {
    for (const row of rows) {
      const key = source + '_' + row.id;
      const payment = route.stop_payment_amounts?.[key];
      paymentTotals.set(key, Number(row.total_price) || 0);
      const received = (Number(row.installments) || 0) + (payment?.cashDeclared ? Number(payment.cash) || 0 : 0);
      balances.set(key, deliveryBalance(row.total_price, orderIsPaid(source, row), received));
    }
  }
  for (const row of botResult.rows) {
    if (orderIsPaid('bot', row)) paidOrders.add(`bot_${row.id}`);
    const items = jsonList(row.items);
    if (items.length && !itemMap.has(`bot_${row.id}`)) itemMap.set(`bot_${row.id}`, items);
    locationMap.set(`bot_${row.id}`, shippingObject(row.shipping_address));
    customerMap.set(`bot_${row.id}`, { phone: row.customer_phone, customerName: row.customer_name });
  }
  for (const row of shopifyResult.rows) {
    if (orderIsPaid('shopify', row)) paidOrders.add(`shopify_${row.id}`);
    const items = jsonList(row.items);
    if (items.length && !itemMap.has(`shopify_${row.id}`)) itemMap.set(`shopify_${row.id}`, items);
    locationMap.set(`shopify_${row.id}`, shopifyAddress(row));
    customerMap.set(`shopify_${row.id}`, { phone: row.customer_phone, customerName: row.customer_name });
  }

  const addItems = stop => {
    const key = orderKey(stop);
    const pending = (route.stop_statuses?.[key] || 'pending') === 'pending';
    const customer = customerMap.get(orderKey(stop)) || {};
    const location = locationMap.get(orderKey(stop));
    const sameStreet = location && (location.address || location.address1) === stop.address && (!location.city || !stop.city || location.city === stop.city);
    const base = {
      ...stop,
      amountDue: balances.get(key) ?? (Number(stop.totalPrice) || 0),
      paymentOrderTotal: paymentTotals.get(key) ?? (Number(stop.totalPrice) || 0),
      prepaid: pending ? paidOrders.has(key) : route.stop_payments?.[key] === 'prepaid',
      ...(sameStreet && !['completed', 'cancelled'].includes(route.status) ? addressDetails(location) : {}),
      orderName: normalizeOrderLabel(stop?.orderName, stop?.source, stop?.id) || stop?.orderName,
      phone: stop?.phone || customer.phone || null,
      customerName: stop?.customerName || customer.customerName || 'Cliente',
    };
    const items = Array.isArray(stop?.items) && stop.items.length ? stop.items : itemMap.get(key);
    return items?.length ? { ...base, items: markRouteLoadItems(items) } : base;
  };
  const hydrated = {
    ...route,
    orders: orders.map(addItems),
    optimized_route: optimized.map(addItems),
  };
  return {
    ...hydrated,
    delivery_stops: deliveryVisitStops(routeStops(hydrated), hydrated.stop_statuses || {}),
  };
}

function buildLoadManifest(route, extras = {}) {
  const totals = new Map();
  for (const stop of routeStops(route)) {
    const status = (route.stop_statuses || {})[orderKey(stop)] || 'pending';
    if (status !== 'pending' || Object.hasOwn(extras, orderKey(stop))) continue;
    for (const item of (stop.items || [])) {
      if (item?.loadItem === false) continue;
      const name = String(item.name || item.title || item.product_name || '').trim();
      const quantity = Number(item.quantity) || 0;
      if (!name || quantity <= 0) continue;
      totals.set(name, (totals.get(name) || 0) + quantity);
    }
  }
  return [...totals.entries()].map(([name, quantity]) => ({ name, quantity }));
}

async function markOrdersEnRoute(client, orgId, orders) {
  const list = Array.isArray(orders) ? orders : JSON.parse(orders || '[]');
  const shopifyIds = list.filter(o => o.source === 'shopify').map(o => o.id);
  const botIds = list.filter(o => o.source === 'bot').map(o => parseInt(o.id)).filter(Number.isFinite);
  const returnIds = list.filter(o => o.source === 'return').map(o => parseInt(o.id)).filter(Number.isFinite);
  await Promise.all([
    shopifyIds.length && client.query(
      `UPDATE shopify_orders SET crm_status = 'en_camino',
              dispatch_count = COALESCE(dispatch_count, 0) + 1, last_attempt_at = NOW()
         WHERE organization_id = $1 AND shopify_order_id = ANY($2)
           AND delivered_at IS NULL AND COALESCE(crm_status, '') NOT IN ('en_camino', 'entregado', 'cancelled')`,
      [orgId, shopifyIds]
    ),
    botIds.length && client.query(
      `UPDATE orders SET status = CASE WHEN status = 'paid' THEN 'paid' ELSE 'en_camino' END,
              updated_at = NOW(),
              dispatch_count = COALESCE(dispatch_count, 0) + 1, last_attempt_at = NOW()
         WHERE organization_id = $1 AND id = ANY($2)
           AND delivered_at IS NULL AND status NOT IN ('en_camino', 'entregado', 'cancelled')`,
      [orgId, botIds]
    ),
    returnIds.length && client.query(
      `UPDATE order_returns SET status = 'in_progress', updated_at = NOW()
         WHERE organization_id = $1 AND id = ANY($2::int[])
           AND status = 'scheduled'`,
      [orgId, returnIds]
    ),
  ].filter(Boolean));
}

/**
 * Reserva pedidos al enviar una ruta. El estado intermedio evita que vuelvan
 * a aparecer en el selector mientras el chofer consolida la carga.
 * Si otra solicitud alcanz� a reservar uno, se aborta para evitar duplicados.
 */
async function reserveOrdersForRoute(client, orgId, orders, routeId = null, driverUserId = null) {
  const list = dedupeOrders(Array.isArray(orders) ? orders : JSON.parse(orders || '[]'));
  const shopifyIds = list.filter(o => o.source === 'shopify').map(o => String(o.id));
  const botIds = list.filter(o => o.source === 'bot').map(o => parseInt(o.id)).filter(Number.isFinite);
  const returnIds = list.filter(o => o.source === 'return').map(o => parseInt(o.id)).filter(Number.isFinite);
  const [shopifyResult, botResult, returnResult] = await Promise.all([
    shopifyIds.length ? client.query(
      `UPDATE shopify_orders SET crm_status = 'asignado_ruta'
         WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[])
           AND delivered_at IS NULL
           AND COALESCE(crm_status, '') NOT IN ('asignado_ruta','en_camino','entregado','cancelled')
           AND NOT ${importedShopifyClosed}
           AND ${shopifyDispatchReady}
       RETURNING shopify_order_id`,
      [orgId, shopifyIds]
    ) : null,
    botIds.length ? client.query(
      `UPDATE orders SET status = 'asignado_ruta', updated_at = NOW()
         WHERE organization_id = $1 AND id = ANY($2::int[])
           AND delivered_at IS NULL
           AND status NOT IN ('asignado_ruta','en_camino','entregado','paid','cancelled')
           AND ${botDispatchReady}
       RETURNING id`,
      [orgId, botIds]
    ) : null,
    returnIds.length ? client.query(
      `UPDATE order_returns
          SET route_id = $3,
              driver_user_id = COALESCE($4::int, driver_user_id),
              scheduled_date = COALESCE(scheduled_date, ${chileTodaySql}),
              status = 'scheduled', updated_at = NOW()
        WHERE organization_id = $1 AND id = ANY($2::int[])
          AND route_id IS NULL AND status IN ('approved','scheduled')
          AND (scheduled_date IS NULL OR scheduled_date <= ${chileTodaySql})
      RETURNING id`,
      [orgId, returnIds, routeId, driverUserId]
    ) : null,
  ]);
  const reserved = (shopifyResult?.rowCount || 0) + (botResult?.rowCount || 0) + (returnResult?.rowCount || 0);
  if (reserved !== shopifyIds.length + botIds.length + returnIds.length) {
    throw Object.assign(new Error('Uno o m�s pedidos o devoluciones ya est�n asignados a otra ruta. Actualiza la lista e intenta nuevamente.'), { status: 409 });
  }
}

/** Libera pedidos de una ruta cancelada para que vuelvan al selector. */
async function releaseOrdersFromRoute(client, orgId, orders) {
  const list = dedupeOrders(Array.isArray(orders) ? orders : JSON.parse(orders || '[]'));
  const shopifyIds = list.filter(o => o.source === 'shopify').map(o => String(o.id));
  const botIds = list.filter(o => o.source === 'bot').map(o => parseInt(o.id)).filter(Number.isFinite);
  const returnIds = list.filter(o => o.source === 'return').map(o => parseInt(o.id)).filter(Number.isFinite);
  const results = await Promise.all([
    shopifyIds.length && client.query(
      `UPDATE shopify_orders SET crm_status = 'por_despachar'
         WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[])
           AND crm_status IN ('asignado_ruta','en_camino') AND delivered_at IS NULL
       RETURNING shopify_order_id`,
      [orgId, shopifyIds]
    ),
    botIds.length && client.query(
      `UPDATE orders SET status = 'por_despachar', updated_at = NOW()
         WHERE organization_id = $1 AND id = ANY($2::int[])
           AND status IN ('asignado_ruta','en_camino') AND delivered_at IS NULL
       RETURNING id`,
      [orgId, botIds]
    ),
    returnIds.length && client.query(
      `UPDATE order_returns
          SET route_id = NULL,
              status = CASE WHEN status = 'in_progress' THEN 'scheduled' ELSE status END,
              updated_at = NOW()
        WHERE organization_id = $1 AND id = ANY($2::int[])
          AND route_id IS NOT NULL AND status IN ('scheduled','in_progress')
      RETURNING id`,
      [orgId, returnIds]
    ),
  ].filter(Boolean));
  return results.reduce((total, result) => total + (result?.rowCount || 0), 0);
}

// ��� Geocodificaci�n (direcci�n  lat/lng) �����������������������������������
// Convierte direcciones en coordenadas para pintar el mapa. Usa la misma
// GOOGLE_MAPS_API_KEY que la optimizaci�n (Geocoding API) y cachea el resultado
// en geocode_cache para no pagar la misma direcci�n dos veces.

const deliveryGeocoding = require('../services/delivery-geocoding');
const { addressKey } = deliveryGeocoding;

function validGeoPoint(point) {
  const lat = Number(point?.lat);
  const lng = Number(point?.lng);
  return point?.lat !== null && point?.lat !== '' && point?.lng !== null && point?.lng !== ''
    && Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
    && !(lat === 0 && lng === 0);
}

async function geocodeMany(orgId, addresses, retryNegative = false) {
  return deliveryGeocoding.geocodeMany({
    pool: getPool(), axios, apiKey: process.env.GOOGLE_MAPS_API_KEY, orgId, addresses, retryNegative,
    log: code => console.warn('[Geocode]', code),
  });
}

/** Agrega lat/lng a cada pedido seg�n su fullAddress. Muta y devuelve la lista. */
async function attachCoords(orgId, orders) {
  const automatic = orders.filter(order => !order.manualLocation);
  const geo = await geocodeMany(orgId, automatic.map(o => o.fullAddress));
  for (const o of automatic) {
    const c = geo[addressKey(o.fullAddress)];
    o.lat = c?.lat ?? null;
    o.lng = c?.lng ?? null;
  }
  return orders;
}

function manualLocationFields(point) {
  return deliveryGeocoding.validPoint(point) ? { lat: point.lat, lng: point.lng, manualLocation: true } : {};
}

async function getDispatchCoverage(orgId, warehouse = null) {
  const readSetting = key => typeof db.getSetting === 'function'
    ? db.getSetting(orgId, key).catch(() => null)
    : Promise.resolve(null);
  const [radiusKm, pointsRaw] = await Promise.all([
    readSetting('delivery_coverage_radius_km'),
    readSetting('delivery_coverage_points'),
  ]);
  let resolvedWarehouse = warehouse;
  if (!resolvedWarehouse) {
    const [address, latRaw, lngRaw] = await Promise.all([
      readSetting('warehouse_address'),
      readSetting('warehouse_lat'),
      readSetting('warehouse_lng'),
    ]);
    resolvedWarehouse = { address, lat: parseFloat(latRaw), lng: parseFloat(lngRaw) };
  }
  return dispatchCoverage.coverageConfig({ warehouse: resolvedWarehouse, radiusKm, points: pointsRaw });
}

async function attachCoverage(orgId, orders, warehouse = null) {
  const config = await getDispatchCoverage(orgId, warehouse);
  for (const order of orders) order.coverage = dispatchCoverage.classify(order, config);
  return config;
}

// ��� Helpers ����������������������������������������������������������������

// pg entrega DATE como Date (medianoche local del servidor); devolver YYYY-MM-DD sin corrimientos
function dateOnly(v) {
  if (!v) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return String(v).slice(0, 10);
}

function orderKey(order) {
  if (!order || !order.source || order.id == null) return null;
  return `${order.source}_${String(order.id)}`;
}

/** Conserva una sola aparici�n de cada pedido, respetando el primer orden. */
function dedupeOrders(orders) {
  const seen = new Set();
  return (Array.isArray(orders) ? orders : []).filter(order => {
    const key = orderKey(order);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Un pedido pendiente con intentos anteriores debe atenderse antes que uno
 * nuevo. `dispatch_count` aumenta al iniciar una ruta, por lo que al volver a
 * la bandeja identifica de forma confiable una entrega pendiente de reintento.
 */
function isRetryDelivery(order) {
  const attempts = Number(order?.dispatchCount ?? order?.dispatch_count ?? 0) || 0;
  const previousStatus = String(order?.lastAttemptStatus ?? order?.last_attempt_status ?? '').toLowerCase();
  return attempts > 0 || ['no_entregado', 'sin_resolver', 'reprogramado'].includes(previousStatus);
}

function retryReason(order) {
  if (order?.priorityReason) return order.priorityReason;
  if (order?.deliveryNote || order?.delivery_note) return order.deliveryNote || order.delivery_note;
  const status = String(order?.lastAttemptStatus ?? order?.last_attempt_status ?? '').toLowerCase();
  if (status === 'reprogramado') return 'Entrega reprogramada por el cliente';
  if (status === 'sin_resolver') return 'La ruta anterior termin� sin registrar la entrega';
  if (status === 'no_entregado') return 'No se pudo completar la entrega anterior';
  return 'Pedido pendiente de una ruta anterior';
}

function decorateDeliveryPriority(order) {
  const retry = isRetryDelivery(order);
  const attempts = Number(order?.dispatchCount ?? order?.dispatch_count ?? 0) || 0;
  return {
    ...order,
    dispatchCount: attempts,
    isRetry: retry,
    deliveryPriority: retry ? 'retry' : 'normal',
    priorityLabel: retry ? 'PRIORIDAD � REINTENTO DE ENTREGA' : null,
    priorityReason: retry ? retryReason(order) : null,
    previousAttempts: retry ? attempts : 0,
  };
}

/** Partici�n estable: conserva el orden relativo, pero pone reintentos primero. */
function prioritizeOrders(orders) {
  const decorated = dedupeOrders(orders).map(decorateDeliveryPriority);
  return [
    ...decorated.filter(isRetryDelivery),
    ...decorated.filter(order => !isRetryDelivery(order)),
  ];
}

function normalizeShopifyOrder(row) {
  // shipping_address viene de raw_json JSONB (puede ser objeto o null)
  const addr = jsonObject(row.shipping_address);
  const { address: street, city, address2, addressDescription } = shopifyAddress(row);
  const items = jsonList(row.items).map(normalizeDeliveryItem);
  return {
    id: row.id, source: 'shopify',
    ...manualLocationFields(row.manual_delivery_point),
    orderName: row.order_name || `#${row.id}`,      // shopify_name aliaseado como order_name
    customerName: row.customer_name || 'Sin nombre',
    phone: row.phone || addr.phone || '',             // customer_phone aliaseado como phone
    address: street, city, address2, addressDescription, fullAddress: [street, city].filter(Boolean).join(', '),
    items, totalPrice: parseFloat(row.total_price) || 0, status: row.crm_status,
    deliveryDate: dateOnly(row.delivery_date),
    deliveryNote: row.delivery_note || null,
    dispatchCount: parseInt(row.dispatch_count) || 0,
    lastAttemptStatus: row.last_attempt_status || null,
  };
}

function normalizeBotOrder(row, normalizeItem = normalizeDeliveryItem) {
  const addr = shippingObject(row.shipping_address);
  // Fallback 1: contacts table (local DB)
  // Fallback 2: shopify_orders shipping address (m�s completo)
  const shopifyAddr = jsonObject(row.shopify_shipping);

  const street = addr.address || addr.address1
    || row.contact_address
    || shopifyAddr.address1 || shopifyAddr.address
    || '';
  const city = addr.city
    || row.contact_city
    || row.shopify_city
    || shopifyAddr.city
    || '';
  const { address2, addressDescription } = addr.address || addr.address1 ? addr : row.contact_address
    ? { address2: row.contact_address2, addressDescription: row.contact_description } : shopifyAddr;
  const isGeneric = n => !n || ['cliente', 'sin nombre', 'cliente sin nombre'].includes(n.trim().toLowerCase());
  const customerName = isGeneric(row.customer_name)
    ? (row.contact_name || row.customer_name || 'Sin nombre')
    : row.customer_name;
  const items = jsonList(row.items).map(normalizeItem);
  return {
    id: String(row.id), source: 'bot',
    ...manualLocationFields(row.manual_delivery_point),
    orderName: crmOrderLabel(row.id),
    customerName,
    phone: row.phone || '',
    address: street, city, address2, addressDescription, fullAddress: [street, city].filter(Boolean).join(', '),
    items, totalPrice: parseFloat(row.total_price) || 0, status: row.crm_status,
    deliveryDate: dateOnly(row.delivery_date),
    deliveryNote: row.delivery_note || null,
    dispatchCount: parseInt(row.dispatch_count) || 0,
    lastAttemptStatus: row.last_attempt_status || null,
  };
}

function normalizeReturnTask(row) {
  const customer = row.customer && typeof row.customer === 'object' ? row.customer : {};
  const rawAddress = customer.address;
  const { city = '', address, address1, address2, addressDescription, ...details } = typeof rawAddress === 'object' && rawAddress ? rawAddress : {};
  const street = typeof rawAddress === 'string' ? rawAddress
    : [address || address1, ...Object.values(details)].filter(value => typeof value === 'string' && value.trim()).join(', ');
  const fullAddress = [street, city].filter(Boolean).join(', ');
  const affected = jsonList(row.items).map(item => ({
    ...item,
    name: `Retirar: ${item.name || item.title || 'Producto'}`,
    title: `Retirar: ${item.name || item.title || 'Producto'}`,
    price: 0,
    loadItem: false,
  }));
  const routeItems = [...affected];
  if (row.replacement_description) routeItems.push({
    name: `Entregar: ${row.replacement_description}`,
    title: `Entregar: ${row.replacement_description}`,
    quantity: 1,
    price: 0,
    loadItem: true,
  });
  if (row.money_direction !== 'none' && Number(row.money_amount) > 0) routeItems.push({
    name: `${row.money_direction === 'refund' ? 'Devolver' : 'Cobrar'} $${Number(row.money_amount).toLocaleString('es-CL')} � ${row.money_method}`,
    title: `${row.money_direction === 'refund' ? 'Devolver' : 'Cobrar'} $${Number(row.money_amount).toLocaleString('es-CL')} � ${row.money_method}`,
    quantity: 1,
    price: 0,
    loadItem: false,
  });
  const kindLabel = row.kind === 'exchange' ? 'CAMBIO' : row.kind === 'issue' ? 'PROBLEMA' : 'DEVOLUCI�N';
  return {
    id: String(row.id), source: 'return', isReturn: true,
    ...manualLocationFields(row.manual_delivery_point),
    orderName: `? ${kindLabel} #${row.id} � Pedido ${row.order_source === 'bot' ? crmOrderLabel(row.order_id) : row.order_id}`,
    customerName: `? ${kindLabel} � ${customer.name || 'Cliente'}`,
    phone: customer.phone || '', address: street, city, address2, addressDescription, fullAddress,
    items: routeItems, totalPrice: 0, status: row.status,
    deliveryDate: dateOnly(row.scheduled_date), deliveryNote: row.reason || null,
    returnTask: {
      kind: row.kind,
      reason: row.reason,
      pickupRequired: row.pickup_required,
      replacementDescription: row.replacement_description,
      moneyDirection: row.money_direction,
      moneyMethod: row.money_method,
      moneyAmount: Number(row.money_amount) || 0,
    },
  };
}

// ��� ADMIN: Pedidos pendientes para seleccionar ������������������������������

async function pendingDeliveryOrders(pool, orgId, customers = null) {
  const [shopifyRes, botRes, returnRes, catalogRes] = await Promise.all([
    pool.query(`
      SELECT shopify_order_id      AS id,
             shopify_name          AS order_name,
             customer_name,
             customer_phone        AS phone,
             shipping_city,
             shipping_address1, shipping_address2, shipping_address_description,
             manual_delivery_point,
             raw_json->'shippingAddress'   AS shipping_address,
             items,
             total_price,
             crm_status,
             delivery_date,
             delivery_note,
             dispatch_count,
             last_attempt_status
      FROM shopify_orders
      WHERE organization_id = $1
        AND ($2::text[] IS NULL OR RIGHT(REGEXP_REPLACE(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 9) = ANY($2))
        AND (crm_status IS NULL OR crm_status NOT IN ('asignado_ruta', 'en_camino', 'entregado', 'cancelled'))
        AND (delivery_date IS NULL OR delivery_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santiago')::date)
        AND delivered_at IS NULL   -- ya se reparti�: no vuelve a la lista
        AND NOT ${importedShopifyClosed}
        AND ${shopifyDispatchReady}
      ORDER BY synced_at ASC
    `, [orgId, customers]),
    pool.query(`
      SELECT o.id,
             o.customer_name,
             o.shipping_address,
             o.manual_delivery_point,
             o.customer_phone        AS phone,
             o.items,
             o.total_price,
             o.status                AS crm_status,
             o.delivery_date,
             o.delivery_note,
             o.dispatch_count,
             o.last_attempt_status,
             ct.name                 AS contact_name,
             COALESCE(NULLIF(ct.address1, ''), ct.address) AS contact_address,
             ct.address2 AS contact_address2, ct.address_description AS contact_description,
             ct.city                 AS contact_city,
             COALESCE(so.raw_json->'shippingAddress', '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('address1', so.shipping_address1, 'address2', so.shipping_address2, 'addressDescription', so.shipping_address_description)) AS shopify_shipping,
             so.shipping_city                AS shopify_city
      FROM orders o
      LEFT JOIN LATERAL (
        SELECT name, address, address1, address2, address_description, city
        FROM contacts
        WHERE organization_id = o.organization_id
          AND phone = ANY(ARRAY[
                o.customer_phone,
                CASE WHEN o.customer_phone ~ '^569' THEN SUBSTRING(o.customer_phone FROM 3) END,
                CASE WHEN o.customer_phone ~ '^9'   THEN '56' || o.customer_phone END,
                CASE WHEN o.customer_phone ~ '^569' THEN '+' || o.customer_phone END
              ])
        ORDER BY CASE WHEN phone = o.customer_phone THEN 0 ELSE 1 END,
                 updated_at DESC NULLS LAST,
                 id DESC
        LIMIT 1
      ) ct ON true
      LEFT JOIN LATERAL (
        SELECT raw_json, shipping_city, shipping_address1, shipping_address2, shipping_address_description
        FROM shopify_orders
        WHERE organization_id = o.organization_id
          AND customer_phone = ANY(ARRAY[
                o.customer_phone,
                CASE WHEN o.customer_phone ~ '^569' THEN SUBSTRING(o.customer_phone FROM 3) END,
                CASE WHEN o.customer_phone ~ '^9'   THEN '56' || o.customer_phone END,
                CASE WHEN o.customer_phone ~ '^569' THEN '+' || o.customer_phone END
              ])
        ORDER BY shopify_created_at DESC
        LIMIT 1
      ) so ON true
      WHERE o.organization_id = $1
        AND ($2::text[] IS NULL OR RIGHT(REGEXP_REPLACE(COALESCE(o.customer_phone, ''), '[^0-9]', '', 'g'), 9) = ANY($2))
        AND (o.status IS NULL OR o.status NOT IN ('asignado_ruta', 'en_camino', 'entregado', 'cancelled', 'paid'))
        AND (
          o.delivery_date IS NULL
          OR o.delivery_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santiago')::date
          OR o.status = 'no_entregado'
        )
        AND o.delivered_at IS NULL   -- ya se reparti� (aunque quede en 'paid'): no vuelve a la lista
        AND ${botDispatchReady}
      ORDER BY o.created_at ASC
    `, [orgId, customers]),
    customers ? { rows: [] } : pool.query(`
      SELECT id, order_id, kind, status, items, customer, reason, manual_delivery_point,
             replacement_description, pickup_required, money_direction,
             money_method, money_amount, scheduled_date
        FROM order_returns
       WHERE organization_id = $1
         AND route_id IS NULL
         AND status IN ('approved','scheduled')
         AND (scheduled_date IS NULL OR scheduled_date <= ${chileTodaySql})
       ORDER BY scheduled_date NULLS FIRST, created_at ASC
    `, [orgId]),
    pool.query(`
      SELECT id, title, description, is_business, egg_size, pack_units
        FROM products
       WHERE organization_id = $1
    `, [orgId]),
  ]);
  const shopifyOrders = shopifyRes.rows.map(normalizeShopifyOrder);
  const normalizeBotItem = deliveryBusinessEggFormats(catalogRes.rows);
  const botOrders     = botRes.rows.map(row => normalizeBotOrder(row, normalizeBotItem));
  const returnTasks   = returnRes.rows.map(normalizeReturnTask);
  const orders        = prioritizeOrders([...returnTasks, ...shopifyOrders, ...botOrders]);
  return { orders, shopifyOrders, botOrders, returnTasks, botRes };
}

async function includeCustomerOrders(client, orgId, orders, existing = []) {
  const keys = new Set([...orders, ...existing].map(orderKey));
  const day = businessDate.todayISOChile();
  const daysByCustomer = new Map();
  for (const order of orders) {
    const customer = customerKey(order);
    if (!customer) continue;
    if (!daysByCustomer.has(customer)) daysByCustomer.set(customer, new Set());
    daysByCustomer.get(customer).add(order.deliveryDate || day);
  }
  if (!daysByCustomer.size) return orders;
  const { orders: candidates } = await pendingDeliveryOrders(client, orgId, [...daysByCustomer.keys()]);
  const related = candidates.filter(order =>
    !keys.has(orderKey(order)) && daysByCustomer.get(customerKey(order))?.has(order.deliveryDate || day));
  const expanded = [...orders, ...related];
  groupDeliveryOrders([...existing, ...expanded], { strict: true, date: day });
  return expanded;
}

async function lockDeliveryAssignments(client, orgId, orders) {
  if (orders.some(customerKey)) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('delivery-visits:' || $1::text, 0))", [orgId]);
  }
}

async function rejectOtherDeliveryVisits(client, orgId, orders, routeId = null) {
  const customers = [...new Set(orders.map(customerKey).filter(Boolean))];
  if (!customers.length) return;
  const { rows: [conflict] } = await client.query(`
    SELECT r.name, r.id, stop->>'customerName' AS customer, COALESCE(r.stop_statuses->>delivery.key, 'pending') AS status
      FROM delivery_routes r
      CROSS JOIN LATERAL jsonb_array_elements(r.orders) AS stop
      CROSS JOIN LATERAL (SELECT (stop->>'source') || '_' || (stop->>'id') AS key) AS delivery
     WHERE r.organization_id = $1
       AND r.id IS DISTINCT FROM $2::int
       AND r.status IN ('sent', 'in_progress', 'completed')
       AND stop->>'source' IN ('bot', 'shopify')
       AND (
         (r.status IN ('sent', 'in_progress') AND COALESCE(r.stop_statuses->>delivery.key, 'pending') = 'pending')
         OR (r.stop_statuses->>delivery.key IN ('entregado', 'partial')
             AND (COALESCE((r.stop_times->>delivery.key)::timestamptz, r.completed_at, r.sent_at, r.created_at)
                  AT TIME ZONE 'America/Santiago')::date = ${chileTodaySql})
       )
       AND RIGHT(REGEXP_REPLACE(COALESCE(stop->>'phone', ''), '[^0-9]', '', 'g'), 9) = ANY($3::text[])
     LIMIT 1`, [orgId, routeId, customers]);
  if (conflict) {
    const customer = conflict.customer || 'El cliente';
    const route = conflict.name || 'la ruta ' + conflict.id;
    const message = conflict.status === 'pending'
      ? `${customer} ya tiene una parada pendiente en ${route}. Agrega los pedidos a esa ruta.`
      : `${customer} ya recibi� un despacho hoy en ${route}. Programa el siguiente pedido para otro d�a.`;
    throw Object.assign(new Error(message), { status: 409 });
  }
}

router.get('/orders', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const pool = getPool();
  try {
    const { orders, shopifyOrders, botOrders, returnTasks, botRes } = await pendingDeliveryOrders(pool, req.orgId);

    // Las ubicaciones manuales ya est�n cargadas. Buscar solo las autom�ticas.
    await attachCoords(req.orgId, orders).catch(err =>
      console.warn('[Delivery/orders] geocode fall�:', err.message));
    await attachCoverage(req.orgId, orders).catch(err =>
      console.warn('[Delivery/orders] cobertura fall�:', err.message));

    // Debug temporal: qu� encontr� para los pedidos bot sin direcci�n
    const botDebug = botRes.rows.map(r => ({
      id: r.id, phone: r.phone, hasShipping: !!r.shipping_address,
      contactAddr: r.contact_address, contactCity: r.contact_city,
      shopifyCity: r.shopify_city, hasShopifyShipping: !!r.shopify_shipping,
    }));
    console.log('[Delivery] Bot orders debug:', JSON.stringify(botDebug));

    res.json({
      success: true,
      orders,
      total: orders.length,
      _debug: { shopify: shopifyOrders.length, bot: botOrders.length, returns: returnTasks.length, botDetail: botDebug },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ��� Multi-veh�culo: agrupar paradas por cercan�a (k-means balanceado) ��������
//
// Divide las paradas en `k` grupos geogr�ficos para repartir entre k veh�culos.
// k-means cl�sico sobre lat/lng, con un paso de balanceo para que ning�n
// veh�culo quede muy cargado y otro casi vac�o. Determinista (misma entrada 
// mismo resultado) para que "Optimizar" no d� grupos distintos cada vez.

function kmeansBalanced(points, k) {
  const n = points.length;
  if (k <= 1 || n <= k) {
    // Un grupo por punto, o todo en uno
    if (k <= 1) return [points.map((_, i) => i)];
    return points.map((_, i) => [i]);
  }

  const dist2 = (a, b) => (a.lat - b.lat) ** 2 + (a.lng - b.lng) ** 2;

  // Inicializaci�n determinista tipo k-means++ (semilla fija: el punto m�s al
  // noroeste), eligiendo luego los m�s lejanos entre s�.
  const seeds = [];
  let first = 0;
  for (let i = 1; i < n; i++) {
    if (points[i].lat > points[first].lat || (points[i].lat === points[first].lat && points[i].lng < points[first].lng)) first = i;
  }
  seeds.push(first);
  while (seeds.length < k) {
    let best = -1, bestD = -1;
    for (let i = 0; i < n; i++) {
      if (seeds.includes(i)) continue;
      const d = Math.min(...seeds.map(s => dist2(points[i], points[s])));
      if (d > bestD) { bestD = d; best = i; }
    }
    seeds.push(best);
  }
  let centers = seeds.map(i => ({ lat: points[i].lat, lng: points[i].lng }));

  // Cada centro recibe una capacidad exacta. Esto evita grupos vac�os cuando
  // varias direcciones tienen las mismas coordenadas y garantiza que cada
  // punto quede asignado exactamente una vez.
  const targetSizes = Array.from({ length: k }, (_, index) =>
    Math.floor(n / k) + (index < (n % k) ? 1 : 0));
  let groups = Array.from({ length: k }, () => []);
  for (let iter = 0; iter < 20; iter++) {
    groups = Array.from({ length: k }, () => []);
    const assigned = new Set();
    const pairs = [];
    for (let i = 0; i < n; i++) for (let c = 0; c < k; c++) {
      pairs.push({ i, c, distance: dist2(points[i], centers[c]) });
    }
    pairs.sort((a, b) => a.distance - b.distance || a.i - b.i || a.c - b.c);
    for (const pair of pairs) {
      if (assigned.has(pair.i) || groups[pair.c].length >= targetSizes[pair.c]) continue;
      groups[pair.c].push(pair.i);
      assigned.add(pair.i);
    }
    // Recalcular centros
    for (let c = 0; c < k; c++) {
      const group = groups[c];
      centers[c] = {
        lat: group.reduce((sum, index) => sum + points[index].lat, 0) / group.length,
        lng: group.reduce((sum, index) => sum + points[index].lng, 0) / group.length,
      };
    }
  }
  return groups;
}

function routeDestination(stop) {
  return validGeoPoint(stop) ? `${Number(stop.lat)},${Number(stop.lng)}` : stop.fullAddress;
}

async function fetchDirections(stops, warehouse, apiKey, optimize) {
  const originStr = `${warehouse.lat},${warehouse.lng}`;
  const waypoints = stops.map(routeDestination);
  const { data } = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
    params: {
      origin: originStr, destination: originStr,   // ida y vuelta a la bodega
      waypoints: `${optimize ? 'optimize:true|' : ''}${waypoints.join('|')}`,
      key: apiKey, language: 'es', region: 'cl', mode: 'driving',
    },
    timeout: 12000,
  });
  if (data.status !== 'OK') throw new Error(`Google Maps: ${data.status} - ${data.error_message || ''}`);
  return data.routes[0];
}

function decodePolyline(encoded) {
  if (!encoded) return [];
  const path = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let shift = 0, result = 0, byte;
    do { byte = encoded.charCodeAt(index++) - 63; result |= (byte & 0x1f) << shift; shift += 5; } while (byte >= 0x20 && index <= encoded.length);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    shift = 0; result = 0;
    do { byte = encoded.charCodeAt(index++) - 63; result |= (byte & 0x1f) << shift; shift += 5; } while (byte >= 0x20 && index <= encoded.length);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    path.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return path.filter(point => Number.isFinite(point.lat) && Number.isFinite(point.lng));
}

function buildOptimizedRoute(ordered, directions, warehouse) {
  const legs = directions?.legs || [];
  const originStr = `${warehouse.lat},${warehouse.lng}`;
  const routeStops = ordered.map((stop, idx) => ({
    ...decorateDeliveryPriority(stop),
    stopNumber: idx + 1,
    distanceText: legs[idx]?.distance?.text || '',
    durationText: legs[idx]?.duration?.text || '',
    lat: (validGeoPoint(stop) ? Number(stop.lat) : legs[idx]?.end_location?.lat) ?? null,
    lng: (validGeoPoint(stop) ? Number(stop.lng) : legs[idx]?.end_location?.lng) ?? null,
  }));
  const distM = legs.reduce((sum, leg) => sum + (leg.distance?.value || 0), 0);
  const durS = legs.reduce((sum, leg) => sum + (leg.duration?.value || 0), 0);
  return {
    stops: routeStops,
    totalDistance: `${(distM / 1000).toFixed(1)} km`,
    totalDuration: `${Math.round(durS / 60)} min`,
    mapsUrl: `https://www.google.com/maps/dir/${encodeURIComponent(originStr)}/${routeStops.map(s => encodeURIComponent(routeDestination(s))).join('/')}/${encodeURIComponent(originStr)}`,
    path: decodePolyline(directions?.overview_polyline?.points),
  };
}

/** Optimiza una ruta, sin permitir que Maps deje un reintento tras pedidos nuevos. */
async function optimizeOneRoute(stops, warehouse, apiKey) {
  const groups = groupDeliveryOrders(stops);
  const byVisit = new Map(groups.map(group => [orderKey(group[0]), group]));
  const route = await optimizeVisitDirections(groups.map(group => group[0]), warehouse, apiKey);
  return {
    ...route,
    stops: route.stops.flatMap(stop => byVisit.get(orderKey(stop)).map((member, index) =>
      index ? { ...member, stopNumber: stop.stopNumber, lat: stop.lat, lng: stop.lng } : stop)),
  };
}

async function optimizeVisitDirections(stops, warehouse, apiKey) {
  // Directions omite los waypoints vac�os. Sus �ndices se deben leer sobre
  // exactamente la misma lista que recibi�, nunca sobre el manifiesto completo.
  const destinations = stops.filter(stop => routeDestination(stop)?.trim());
  const candidates = destinations.slice(0, 25);
  if (!candidates.length) throw new Error('La ruta no tiene ubicaciones para calcular el recorrido');

  const first = await fetchDirections(candidates, warehouse, apiKey, true);
  const googleOrder = first.waypoint_order?.length ? first.waypoint_order : candidates.map((_, index) => index);
  const googleOptimized = googleOrder.map(index => candidates[index]);
  if (googleOptimized.some(stop => !stop) || new Set(googleOrder).size !== googleOrder.length) {
    throw new Error('Google Maps devolvi� un orden de paradas inv�lido');
  }
  const prioritized = prioritizeOrders(googleOptimized);
  const changed = prioritized.some((stop, index) => orderKey(stop) !== orderKey(googleOptimized[index]));
  const directions = changed ? await fetchDirections(prioritized, warehouse, apiKey, false) : first;
  const route = buildOptimizedRoute(prioritized, directions, warehouse);

  const routedKeys = new Set(route.stops.map(orderKey));
  const pendingDirections = stops.filter(stop => !routedKeys.has(orderKey(stop)));
  if (!pendingDirections.length) return route;

  return {
    ...route,
    stops: prioritizeOrders([...route.stops, ...pendingDirections])
      .map((stop, index) => ({ ...stop, stopNumber: index + 1 })),
    warning: `El recorrido y los tiempos de Google Maps cubren ${route.stops.length} de ${stops.length} paradas. Revisa las que quedaron sin recorrido: ${pendingDirections.map(o => o.orderName || orderKey(o)).join(', ')}.`,
  };
}

// ��� ADMIN: Optimizar ruta(s) con Google Maps ��������������������������������
//
// Origen y destino = bodega (round trip). Con `vehicles` > 1 divide las paradas
// entre veh�culos por cercan�a y optimiza cada ruta por separado.
// Devuelve `routes: [{ vehicle, stops, totalDistance, totalDuration, mapsUrl }]`.

router.post('/optimize', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const { orders: rawOrders, vehicles: vehiclesRaw } = req.body;
  let availability;
  try {
    const pool = getPool();
    availability = await partitionDispatchable(pool, req.orgId, rawOrders || []);
    availability.keep = await includeCustomerOrders(pool, req.orgId, availability.keep);
  } catch (err) {
    console.error('[Delivery/optimize availability]', err.message);
    return res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'No se pudo validar la lista de pedidos' });
  }
  const grouped = groupDeliveryOrders(availability.keep);
  const byVisit = new Map(grouped.map(visit => [orderKey(visit[0]), visit]));
  const orders = grouped.map(visit => visit[0]);
  const expand = route => {
    const stops = route.stops.flatMap(stop => byVisit.get(orderKey(stop)).map((member, index) =>
      index ? { ...member, stopNumber: stop.stopNumber, lat: stop.lat, lng: stop.lng } : stop));
    return { ...route, stops, visits: deliveryVisitStops(stops) };
  };
  const skipped = availability.skip;
  const vehicles = Math.max(1, Math.min(parseInt(vehiclesRaw) || 1, 10));
  if (!orders || orders.length === 0)
    return res.status(400).json({
      success: false,
      error: 'No hay pedidos pendientes de despacho para optimizar. Actualiza la lista.',
      skipped,
    });

  const apiKey = process.env.GOOGLE_MAPS_API_KEY;

  // Bodega: origen y destino de todas las rutas
  const whAddress = await db.getSetting(req.orgId, 'warehouse_address').catch(() => null);
  const whLat = parseFloat(await db.getSetting(req.orgId, 'warehouse_lat').catch(() => null));
  const whLng = parseFloat(await db.getSetting(req.orgId, 'warehouse_lng').catch(() => null));
  const warehouse = (whAddress && Number.isFinite(whLat) && Number.isFinite(whLng))
    ? { address: whAddress, lat: whLat, lng: whLng } : null;
  await attachCoords(req.orgId, orders.filter(order => !validGeoPoint(order))).catch(() => {});
  await attachCoverage(req.orgId, orders, warehouse).catch(err =>
    console.warn('[Delivery/optimize] cobertura fall�:', err.message));

  // Sin API key o sin bodega: no se puede optimizar. Devolver orden simple,
  // dividido en tandas iguales si hay varios veh�culos, para no bloquear el flujo.
  if (!apiKey || !warehouse) {
    const per = Math.ceil(orders.length / vehicles);
    const routes = [];
    for (let v = 0; v < vehicles; v++) {
      const slice = orders.slice(v * per, (v + 1) * per);
      if (slice.length) routes.push(expand({
        vehicle: v + 1,
        stops: slice.map((o, i) => ({ ...o, stopNumber: i + 1 })),
        totalDistance: '', totalDuration: '', mapsUrl: null,
      }));
    }
    return res.json({
      success: true, optimized: false, warehouse, routes, skipped,
      route: routes[0]?.stops || [],   // compat con clientes viejos
      warning: `${skipped.length ? `${skipped.length} pedido${skipped.length === 1 ? '' : 's'} antiguo${skipped.length === 1 ? '' : 's'} o no disponible${skipped.length === 1 ? '' : 's'} se omitieron. ` : ''}${!warehouse
        ? 'Configura la direcci�n de la bodega en Ajustes para optimizar las rutas.'
        : 'Sin GOOGLE_MAPS_API_KEY - orden sin optimizar.'}`,
    });
  }

  try {
    // Agrupar por cercan�a. Solo se pueden clusterizar los que tienen coords.
    const located   = orders.filter(validGeoPoint).map(order => ({ ...order, lat: Number(order.lat), lng: Number(order.lng) }));
    const locatedKeys = new Set(located.map(orderKey));
    const unlocated  = orders.filter(order => !locatedKeys.has(orderKey(order)));
    const wantedGroups = Math.min(vehicles, orders.length);
    const locatedGroupCount = Math.min(wantedGroups, located.length);
    // kmeansBalanced devuelve �ndices EXCLUSIVAMENTE sobre `located`. Convertir
    // primero a objetos evita mezclar esos �ndices con posiciones de `orders`.
    const groupsAsObjs = locatedGroupCount
      ? kmeansBalanced(located, locatedGroupCount).map(group => group.map(index => located[index]))
      : [];
    while (groupsAsObjs.length < wantedGroups) groupsAsObjs.push([]);
    // Las direcciones a�n sin coordenadas tambi�n deben aparecer una sola vez.
    // Se incorporan siempre al grupo menos cargado, sin reutilizar �ndices.
    for (const order of unlocated) {
      let target = 0;
      for (let i = 1; i < groupsAsObjs.length; i++) {
        if (groupsAsObjs[i].length < groupsAsObjs[target].length) target = i;
      }
      groupsAsObjs[target].push(order);
    }

    const routes = [];
    for (let v = 0; v < groupsAsObjs.length; v++) {
      const stops = groupsAsObjs[v];
      if (!stops.length) continue;
      try {
        const r = await optimizeOneRoute(stops, warehouse, apiKey);
        routes.push(expand({ vehicle: v + 1, ...r }));
      } catch (e) {
        console.error(`[Delivery/optimize] veh�culo ${v + 1}:`, e.message);
        routes.push(expand({ vehicle: v + 1, stops: stops.map((o, i) => ({ ...o, stopNumber: i + 1 })), totalDistance: '', totalDuration: '', mapsUrl: null, error: e.message }));
      }
    }

    const failedRoutes = routes.filter(route => route.error).length;
    const warnings = routes.map(route => route.warning).filter(Boolean);
    if (skipped.length) {
      warnings.push(`${skipped.length} pedido${skipped.length === 1 ? '' : 's'} antiguo${skipped.length === 1 ? '' : 's'} o no disponible${skipped.length === 1 ? '' : 's'} se omitieron.`);
    }
    if (failedRoutes) {
      warnings.push(`${failedRoutes} ruta(s) conservaron todas sus paradas, pero Google no pudo optimizar su orden.`);
    }
    res.json({
      success: true, optimized: failedRoutes === 0 && !routes.some(route => route.warning), warehouse, vehicles: routes.length, routes, skipped,
      route: routes[0]?.stops || [],   // compat con clientes viejos
      warning: warnings.join(' ') || null,
    });
  } catch (err) {
    console.error('[Delivery/optimize]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ��� ADMIN: Listar rutas �����������������������������������������������������

router.get('/routes', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  // IMPORTANTE: Esta ruta debe estar antes de /routes/active para no ser interceptada
  const pool = getPool();
  const { status, limit = 20, page = 1 } = req.query;
  try {
    await finishTransferCashRoutes(pool, req.orgId);
    let query = `SELECT id, name, status, driver_name, driver_phone, driver_user_id,
                        total_distance, total_duration, maps_url,
                        created_at, sent_at, started_at, completed_at,
                        jsonb_array_length(orders) AS order_count,
                        orders, optimized_route, load_checklist,
                        stop_statuses, stop_payments, stop_payment_amounts, stop_partial_deliveries,
                        COALESCE((SELECT jsonb_agg(${cashCollectionJson} ORDER BY c.created_at)
                          FROM delivery_cash_collections c
                         WHERE c.organization_id=delivery_routes.organization_id AND c.route_id=delivery_routes.id), '[]') AS cash_collections
                 FROM delivery_routes
                 WHERE organization_id = $1`;
    const params = [req.orgId];
    if (status) { query += ` AND status = $${params.length + 1}`; params.push(status); }
    query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(parseInt(limit), (parseInt(page) - 1) * parseInt(limit));

    const { rows } = await pool.query(query, params);
    // Rutas antiguas pod�an guardar la parada sin copiar sus productos. El
    // panel de auditor�a necesita el mismo manifiesto completo que recibe la
    // app del repartidor, incluso para esas rutas ya existentes.
    const routes = await Promise.all(rows.map(route => hydrateRouteItems(pool, route, req.orgId)));
    if (req.query.includeFirstPurchases === '1') {
      try {
        const summaries = await getRouteFirstPurchases(
          pool, req.orgId, routes, route => route.orders.length ? route.orders : routeStops(route), orderKey
        );
        for (const route of routes) {
          const summary = summaries.get(route.id);
          route.firstPurchases = summary ? { count: summary.count, unverified: summary.unverified } : null;
        }
      } catch (error) {
        console.warn('[Delivery/first-purchases]', error.message);
        for (const route of routes) route.firstPurchasesUnavailable = true;
      }
    }
    res.json({ success: true, routes });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ��� REPARTIDOR: Ruta activa asignada ����������������������������������������
// DEBE estar despu�s de GET /routes para no colisionar (express lo resuelve por orden)

/**
 * Rutas activas para el que consulta.
 *
 * - Repartidor: sus rutas ('driver_user_id' = �l) m�s las que quedaron sin
 *   asignar (para orgs con un solo chofer que no crearon usuario aparte).
 * - Admin/supervisor: todas las activas de la org (para monitoreo).
 *
 * Devuelve `routes` (todas) y `route` (la m�s reciente) - la app anterior
 * solo le�a `route`, as� se mantiene compatible.
 */
router.get('/routes/active', async (req, res) => {
  const pool = getPool();
  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
  try {
    await finishTransferCashRoutes(pool, req.orgId);
    const { rows } = await pool.query(`
      SELECT r.*, u.name AS driver_user_name,
        CASE WHEN $3::boolean THEN COALESCE((
          SELECT jsonb_agg(${cashCollectionJson} ORDER BY c.created_at) FROM delivery_cash_collections c
           WHERE c.organization_id=r.organization_id AND c.route_id=r.id AND c.status='pending'
        ), '[]'::jsonb) ELSE '[]'::jsonb END AS cash_collections
        FROM delivery_routes r
        LEFT JOIN users u ON u.id = r.driver_user_id
       WHERE r.organization_id = $1
         AND (r.status IN ('sent', 'in_progress') OR ($3::boolean AND r.status='completed' AND EXISTS (
           SELECT 1 FROM delivery_cash_collections c WHERE c.organization_id=r.organization_id AND c.route_id=r.id
             AND c.status='pending' AND (c.created_at AT TIME ZONE 'America/Santiago')::date=(NOW() AT TIME ZONE 'America/Santiago')::date
         )))
         AND ($2::int IS NULL OR r.driver_user_id = $2 OR r.driver_user_id IS NULL)
       ORDER BY (r.status='completed'), r.sent_at DESC NULLS LAST, r.created_at DESC
    `, [req.orgId, driverScope, req.query.includeCashCollections === '1']);

    const routes = await Promise.all(rows.map(route => hydrateRouteItems(pool, route, req.orgId)));
    res.json({ success: true, routes, route: routes[0] || null });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Historial de rutas del repartidor: las que ya termin� o se cancelaron.
 * El repartidor ve solo las suyas; admin/supervisor ven todas (monitoreo).
 * Se usa para que el chofer revise rutas pasadas y corrija una parada si se
 * equivoc� (la correccion usa el mismo PATCH /routes/:id/stops).
 * IMPORTANTE: va antes de /routes/:id para que "history" no se tome como id.
 */
router.get('/routes/history', async (req, res) => {
  const pool = getPool();
  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
  const limit = Math.min(parseInt(req.query.limit) || 40, 100);
  try {
    await finishTransferCashRoutes(pool, req.orgId);
    const { rows } = await pool.query(`
      SELECT r.id, r.name, r.status, r.driver_name, r.driver_user_id,
             r.orders, r.optimized_route, r.stop_statuses,
             r.stop_payments, r.stop_payment_amounts, r.stop_notes, r.stop_extras, r.stop_partial_deliveries, r.stop_times,
             r.total_distance, r.total_duration, r.created_at, r.sent_at, r.started_at, r.completed_at,
             u.name AS driver_user_name,
             COALESCE((SELECT jsonb_agg(${cashCollectionJson} ORDER BY c.created_at)
               FROM delivery_cash_collections c WHERE c.organization_id=r.organization_id AND c.route_id=r.id), '[]') AS cash_collections
        FROM delivery_routes r
        LEFT JOIN users u ON u.id = r.driver_user_id
       WHERE r.organization_id = $1
         AND r.status IN ('completed', 'cancelled')
         AND ($2::int IS NULL OR r.driver_user_id = $2)
       ORDER BY COALESCE(r.completed_at, r.sent_at, r.created_at) DESC
       LIMIT $3
    `, [req.orgId, driverScope, limit]);
    const routes = await Promise.all(rows.map(route => hydrateRouteItems(pool, route, req.orgId)));
    res.json({ success: true, routes });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

async function routeFinancialSummary(pool, route, orgId) {
  const orders = Array.isArray(route.orders) ? route.orders : JSON.parse(route.orders || '[]');
  const stops = Array.isArray(route.optimized_route) && route.optimized_route.length
    ? route.optimized_route
    : orders;
  const botIds = orders.filter(order => order.source === 'bot').map(order => Number(order.id)).filter(Number.isFinite);
  const shopIds = orders.filter(order => order.source === 'shopify').map(order => String(order.id));
  const [botResult, shopResult, expenseResult] = await Promise.all([
    botIds.length
      ? pool.query('SELECT id::text AS id, total_price, payment_method, payment_cash_amount, payment_transfer_amount FROM orders WHERE organization_id = $1 AND id = ANY($2::int[])', [orgId, botIds])
      : { rows: [] },
    shopIds.length
      ? pool.query('SELECT shopify_order_id AS id, total_price, payment_method, payment_cash_amount, payment_transfer_amount FROM shopify_orders WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[])', [orgId, shopIds])
      : { rows: [] },
    pool.query(
      'SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::int AS total FROM delivery_expenses WHERE organization_id = $1 AND route_id = $2',
      [orgId, route.id]
    ),
  ]);
  const totals = new Map();
  const orderPayments = new Map();
  botResult.rows.forEach(row => { totals.set(`bot_${row.id}`, Number(row.total_price) || 0); orderPayments.set(`bot_${row.id}`, row); });
  shopResult.rows.forEach(row => { totals.set(`shopify_${row.id}`, Number(row.total_price) || 0); orderPayments.set(`shopify_${row.id}`, row); });
  const statuses = route.stop_statuses || {};
  const payments = route.stop_payments || {};
  const paymentAmounts = route.stop_payment_amounts || {};
  const partials = route.stop_partial_deliveries || {};
  const extras = route.stop_extras || {};
  let routeValue = 0, deliveredValue = 0, cashCollected = 0, transferCollected = 0, otherCollected = 0;
  for (const stop of stops) {
    const key = `${stop.source}_${stop.id}`;
    const partial = partials[key] && typeof partials[key] === 'object' ? partials[key] : null;
    const extraTotal = jsonList(extras[key]).reduce((sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 0), 0);
    const amount = partial
      ? (Number(partial.deliveredTotal) || 0) + (Number(partial.pendingTotal) || 0) + extraTotal
      : (totals.get(key) ?? (Number(stop.totalPrice || stop.total_price) || 0));
    const deliveredAmount = partial ? (Number(partial.deliveredTotal) || 0) + extraTotal : amount;
    routeValue += amount;
    if (!['entregado', 'partial'].includes(statuses[key])) continue;
    deliveredValue += deliveredAmount;
    const method = payments[key] || (paymentAmounts[key]?.visitKey ? null : orderPayments.get(key)?.payment_method);
    const saved = paymentAmounts[key] || orderPayments.get(key) || {};
    const cash = Number(saved.cash ?? saved.payment_cash_amount);
    const transfer = Number(saved.transfer ?? saved.payment_transfer_amount);
    if (method === 'mixto') {
      cashCollected += Number.isFinite(cash) ? cash : 0;
      transferCollected += Number.isFinite(transfer) ? transfer : 0;
    } else if (method === 'efectivo') cashCollected += Number.isFinite(cash) && (cash > 0 || saved.cashDeclared) ? cash : deliveredAmount;
    else if (method === 'transferencia') transferCollected += Number.isFinite(transfer) && transfer > 0 ? transfer : deliveredAmount;
    else if (method !== 'prepaid') otherCollected += deliveredAmount;
  }
  const expense = expenseResult.rows[0] || { count: 0, total: 0 };
  return {
    routeValue: Math.round(routeValue),
    deliveredValue: Math.round(deliveredValue),
    cashCollected: Math.round(cashCollected),
    transferCollected: Math.round(transferCollected),
    otherCollected: Math.round(otherCollected),
    expenseCount: Number(expense.count) || 0,
    expensesTotal: Number(expense.total) || 0,
    netCash: Math.round(cashCollected - (Number(expense.total) || 0)),
  };
}

/**
 * Detalle de una ruta. La app lo usa para refrescar el estado de las paradas
 * al volver a la pantalla (en vez de pasar callbacks por navegaci�n).
 */
router.get('/routes/:id', async (req, res) => {
  const pool = getPool();
  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
  try {
    await finishTransferCashRoutes(pool, req.orgId);
    const { rows: [route] } = await pool.query(`
      SELECT r.*, u.name AS driver_user_name
        FROM delivery_routes r
        LEFT JOIN users u ON u.id = r.driver_user_id
       WHERE r.id = $1 AND r.organization_id = $2
         AND ($3::int IS NULL OR r.driver_user_id = $3 OR r.driver_user_id IS NULL)
    `, [parseInt(req.params.id), req.orgId, driverScope]);
    if (!route) return res.status(404).json({ success: false, error: 'Ruta no encontrada' });
    let hydratedRoute = await hydrateRouteItems(pool, route, req.orgId);
    hydratedRoute = await attachAttemptHistory(pool, hydratedRoute, req.orgId);
    const [summary, cashCollections] = await Promise.all([
      routeFinancialSummary(pool, hydratedRoute, req.orgId),
      pool.query(`SELECT ${cashCollectionJson} AS visit FROM delivery_cash_collections c
        WHERE c.organization_id=$1 AND c.route_id=$2
          AND ($3::boolean OR c.status <> 'paid_by_transfer')
        ORDER BY c.created_at`, [req.orgId, route.id, ['completed', 'cancelled'].includes(route.status)]),
    ]);
    hydratedRoute.cash_collections = cashCollections.rows.map(row => row.visit);
    const collected = hydratedRoute.cash_collections.reduce((sum, visit) => sum + Number(visit.collected_amount), 0);
    hydratedRoute.financial_summary = { ...summary, cashCollected: summary.cashCollected + collected, netCash: summary.netCash + collected };
    try {
      const summaries = await getRouteFirstPurchases(
        pool, req.orgId, [hydratedRoute], current => current.orders.length ? current.orders : routeStops(current), orderKey
      );
      hydratedRoute.firstPurchaseStopKeys = summaries.get(hydratedRoute.id)?.stopKeys || [];
    } catch (error) {
      console.warn('[Delivery/first-purchase-stops]', error.message);
    }
    res.json({ success: true, route: hydratedRoute });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Guarda el orden manual definido por el repartidor en la app m�vil.
 * Se exige una permutaci�n exacta de las paradas actuales para impedir que
 * una actualizaci�n atrasada agregue o quite pedidos de la ruta.
 */
router.patch('/routes/:id/reorder', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  const stopKeys = req.body?.stopKeys;
  if (!Array.isArray(stopKeys) || stopKeys.length > 500 || stopKeys.some(key => typeof key !== 'string' || !key.trim())) {
    return res.status(400).json({ success: false, error: 'El orden de paradas no es v�lido' });
  }
  if (new Set(stopKeys).size !== stopKeys.length) {
    return res.status(400).json({ success: false, error: 'El orden contiene paradas repetidas' });
  }

  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    const { rows: [storedRoute] } = await client.query(
      `SELECT id, status, orders, optimized_route
         FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
        FOR UPDATE`,
      [Number(req.params.id), req.orgId, driverScope]
    );
    if (!storedRoute) throw Object.assign(new Error('Ruta no encontrada o no asignada a ti'), { status: 404 });
    if (!['sent', 'in_progress'].includes(storedRoute.status)) {
      throw Object.assign(new Error('Solo se puede cambiar el orden de una ruta activa'), { status: 409 });
    }

    const currentStops = routeStops(storedRoute);
    const currentKeys = currentStops.map(orderKey);
    const requested = new Set(stopKeys);
    const exactSameStops = currentKeys.length === stopKeys.length
      && currentKeys.every(key => key && requested.has(key));
    if (!exactSameStops) {
      throw Object.assign(new Error('La ruta cambi� mientras la estabas ordenando. Rec�rgala e intenta nuevamente.'), { status: 409 });
    }

    const stopsByKey = new Map(currentStops.map(stop => [orderKey(stop), stop]));
    const ordersByKey = new Map(jsonList(storedRoute.orders).map(order => [orderKey(order), order]));
    const optimizedRoute = stopKeys.map((key, index) => ({ ...stopsByKey.get(key), stopNumber: index + 1 }));
    const orders = stopKeys.map((key, index) => ({ ...(ordersByKey.get(key) || stopsByKey.get(key)), stopNumber: index + 1 }));

    const { rows: [updated] } = await client.query(
      `UPDATE delivery_routes
          SET orders = $3::jsonb, optimized_route = $4::jsonb
        WHERE id = $1 AND organization_id = $2
        RETURNING orders, optimized_route`,
      [storedRoute.id, req.orgId, JSON.stringify(orders), JSON.stringify(optimizedRoute)]
    );
    await client.query('COMMIT');
    res.json({ success: true, orders: updated.orders || [], optimizedRoute: updated.optimized_route || [] });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client?.release();
  }
});

/**
 * Vuelve a calcular una ruta ya enviada sin perder el avance del repartidor.
 * Las paradas terminales conservan su orden relativo al inicio y Google solo
 * recibe las pendientes. El guardado usa una comprobacion optimista para no
 * sobrescribir cambios hechos mientras Directions estaba respondiendo.
 */
const EDITABLE_DELIVERY_ROUTE_STATUSES = ['draft', 'sent', 'in_progress'];

async function reoptimizeDeliveryRoute(orgId, routeId, driverScope = null) {
  if (!Number.isInteger(routeId) || routeId <= 0) {
    throw Object.assign(new Error('La ruta indicada no es v�lida'), { status: 400 });
  }

  const pool = getPool();
  const terminalStatuses = new Set(['entregado', 'partial', 'cancelled', 'postponed', 'not_delivered']);
  let originalRoute;
  try {
    const { rows: [route] } = await pool.query(
      `SELECT id, status, orders, optimized_route, stop_statuses,
              total_distance, total_duration, maps_url
         FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)`,
      [routeId, orgId, driverScope]
    );
    originalRoute = await hydrateRouteItems(pool, route, orgId);
  } catch (err) {
    console.error('[Delivery/reoptimize read]', err.message);
    throw Object.assign(new Error('No se pudo leer la ruta'), { status: 500 });
  }

  if (!originalRoute) throw Object.assign(new Error('Ruta no encontrada'), { status: 404 });
  if (!EDITABLE_DELIVERY_ROUTE_STATUSES.includes(originalRoute.status)) {
    throw Object.assign(new Error('Solo se puede reoptimizar una ruta en borrador, enviada o en reparto'), { status: 409 });
  }

  const originalStops = routeStops(originalRoute);
  const originalKeys = originalStops.map(orderKey);
  if (originalKeys.some(key => !key) || new Set(originalKeys).size !== originalKeys.length) {
    throw Object.assign(new Error('La ruta contiene paradas inv�lidas o repetidas. El orden anterior se mantuvo.'), { status: 409 });
  }
  const originalStatuses = originalRoute.stop_statuses || {};
  const pendingStops = originalStops.filter(stop => !terminalStatuses.has(originalStatuses[orderKey(stop)]));
  const handledStops = originalStops.filter(stop => terminalStatuses.has(originalStatuses[orderKey(stop)]));
  const originalPendingKeys = pendingStops.map(orderKey);
  if (!pendingStops.length) {
    throw Object.assign(new Error('Esta ruta ya no tiene paradas pendientes para reoptimizar'), { status: 409 });
  }

  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  const whAddress = await db.getSetting(orgId, 'warehouse_address').catch(() => null);
  const whLat = parseFloat(await db.getSetting(orgId, 'warehouse_lat').catch(() => null));
  const whLng = parseFloat(await db.getSetting(orgId, 'warehouse_lng').catch(() => null));
  const warehouse = (whAddress && Number.isFinite(whLat) && Number.isFinite(whLng))
    ? { address: whAddress, lat: whLat, lng: whLng }
    : null;
  if (!apiKey || !warehouse) {
    const error = !warehouse
      ? 'No se pudo reoptimizar: falta configurar la direcci�n de la bodega. El orden anterior se mantuvo.'
      : 'No se pudo reoptimizar: Google Maps no est� configurado. El orden anterior se mantuvo.';
    throw Object.assign(new Error(error), { status: 503 });
  }

  let optimizedPending;
  try {
    optimizedPending = await optimizeOneRoute(pendingStops, warehouse, apiKey);
  } catch (err) {
    console.error(`[Delivery/reoptimize] ruta ${routeId}:`, err.message);
    throw Object.assign(new Error('Google Maps no pudo reoptimizar la ruta. El orden anterior se mantuvo.'), { status: 502 });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: [latestRoute] } = await client.query(
      `SELECT id, status, orders, optimized_route, stop_statuses
         FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
        FOR UPDATE`,
      [routeId, orgId, driverScope]
    );
    if (!latestRoute) throw Object.assign(new Error('Ruta no encontrada'), { status: 404 });
    if (latestRoute.status !== originalRoute.status) {
      throw Object.assign(new Error('La ruta cambi� de estado mientras se optimizaba. El orden anterior se mantuvo.'), { status: 409 });
    }

    const latestStops = routeStops(latestRoute);
    const latestStatuses = latestRoute.stop_statuses || {};
    const latestKeys = latestStops.map(orderKey);
    const latestPendingKeys = latestStops
      .filter(stop => !terminalStatuses.has(latestStatuses[orderKey(stop)]))
      .map(orderKey);
    const routeUnchanged = latestKeys.length === originalKeys.length
      && latestKeys.every((key, index) => key === originalKeys[index]
        && routeDestination(latestStops[index]) === routeDestination(originalStops[index])
        && latestStops[index].fullAddress === originalStops[index].fullAddress
        && latestStops[index].manualLocation === originalStops[index].manualLocation)
      && latestPendingKeys.length === originalPendingKeys.length
      && latestPendingKeys.every((key, index) => key === originalPendingKeys[index]);
    if (!routeUnchanged) {
      throw Object.assign(new Error('La ruta cambi� mientras se optimizaba. Actual�zala e intenta nuevamente.'), { status: 409 });
    }

    const optimizedKeys = optimizedPending.stops.map(orderKey);
    if (optimizedKeys.length !== originalPendingKeys.length
      || new Set(optimizedKeys).size !== optimizedKeys.length
      || optimizedKeys.some(key => !originalPendingKeys.includes(key))) {
      throw Object.assign(new Error('Google devolvi� un recorrido incompleto. El orden anterior se mantuvo.'), { status: 502 });
    }

    const optimizedRoute = [...handledStops, ...optimizedPending.stops]
      .map((stop, index) => ({ ...stop, stopNumber: index + 1 }));
    const ordersByKey = new Map(jsonList(latestRoute.orders).map(stop => [orderKey(stop), stop]));
    const orders = optimizedRoute.map((stop, index) => ({
      ...(ordersByKey.get(orderKey(stop)) || stop),
      stopNumber: index + 1,
    }));
    const { rows: [updated] } = await client.query(
      `UPDATE delivery_routes
          SET orders = $3::jsonb,
              optimized_route = $4::jsonb,
              total_distance = $5,
              total_duration = $6,
              maps_url = $7
        WHERE id = $1 AND organization_id = $2
        RETURNING orders, optimized_route, total_distance, total_duration, maps_url`,
      [
        routeId,
        orgId,
        JSON.stringify(orders),
        JSON.stringify(optimizedRoute),
        optimizedPending.totalDistance || null,
        optimizedPending.totalDuration || null,
        optimizedPending.mapsUrl || null,
      ]
    );
    await client.query('COMMIT');

    const changed = originalPendingKeys.some((key, index) => key !== optimizedKeys[index]);
    return {
      success: true,
      optimized: true,
      changed,
      pendingStops: pendingStops.length,
      preservedStops: handledStops.length,
      route: updated,
    };
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('[Delivery/reoptimize save]', err.message);
    if (err.status) throw err;
    throw Object.assign(new Error('No se pudo guardar la ruta reoptimizada. El orden anterior se mantuvo.'), { status: 500 });
  } finally {
    client?.release();
  }
}

router.post('/routes/:id/reoptimize', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  try {
    res.json(await reoptimizeDeliveryRoute(req.orgId, Number(req.params.id)));
  } catch (error) {
    res.status(error.status || 500).json({ success: false, error: error.message });
  }
});

router.patch('/routes/:id/load-checklist', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  // Conserva la clave completa: los reemplazos pueden superar 160 caracteres.
  // M�s abajo se exige que coincida exactamente con un producto de esta ruta.
  const itemName = typeof req.body?.itemName === 'string' ? req.body.itemName.trim() : '';
  const checked = req.body?.checked;
  if (!itemName || itemName === '__routeLoadExtras' || typeof checked !== 'boolean') return res.status(400).json({ success: false, error: 'Falta producto o estado de carga' });
  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
  const pool = getPool();
  try {
    const { rows: [storedRoute] } = await pool.query(
      `SELECT id, status, orders, optimized_route, load_checklist
         FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)`,
      [Number(req.params.id), req.orgId, driverScope]
    );
    if (!storedRoute) return res.status(404).json({ success: false, error: 'Ruta no encontrada o no asignada a ti' });
    const route = await hydrateRouteItems(pool, storedRoute, req.orgId);
    if (route.status !== 'sent') return res.status(409).json({ success: false, error: 'La carga solo se puede modificar antes de iniciar el reparto' });
    const stops = routeStops(route);
    const names = new Set(stops.flatMap(stop => (stop.items || []).map(item => String(item.name || item.title || item.product_name || '').trim())).filter(Boolean));
    if (!names.has(itemName)) return res.status(400).json({ success: false, error: 'Ese producto no pertenece a la carga de esta ruta' });
    const { rows: [updated] } = await pool.query(
      `UPDATE delivery_routes
          SET load_checklist = COALESCE(load_checklist, '{}'::jsonb) || jsonb_build_object($1::text, $2::boolean)
        WHERE id = $3 AND organization_id = $4 AND status = 'sent' AND orders = $5::jsonb
        RETURNING load_checklist`,
      [itemName, checked, route.id, req.orgId, JSON.stringify(jsonList(storedRoute.orders))]
    );
    if (!updated) return res.status(409).json({ success: false, error: 'La ruta cambi�. Actualiza la carga e intenta nuevamente.' });
    res.json({ success: true, loadChecklist: updated.load_checklist || {} });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/routes/:id/load-extras', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  const orders = req.body?.orders;
  if (!Array.isArray(orders) || !orders.length || orders.length > 500 ||
      orders.some(order => typeof order?.key !== 'string' || order.key.length > 200 ||
        typeof order.revision !== 'string' || order.revision.length > 64)) {
    return res.status(400).json({ success: false, error: 'Faltan pedidos v�lidos para revisar' });
  }
  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    const { rows: [route] } = await client.query(
      `SELECT id, status, orders, stop_statuses, load_checklist FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
        FOR UPDATE`,
      [Number(req.params.id), req.orgId, driverScope]
    );
    if (!route) throw Object.assign(new Error('Ruta no encontrada o no asignada a ti'), { status: 404 });
    if (!['sent', 'in_progress'].includes(route.status)) {
      throw Object.assign(new Error('La ruta ya no est� activa'), { status: 409 });
    }
    const activeKeys = new Set(jsonList(route.orders).filter(order =>
      (route.stop_statuses?.[orderKey(order)] || 'pending') === 'pending').map(orderKey));
    const checklist = reviewLoadExtras(route.load_checklist, orders, activeKeys);
    if (!checklist) {
      throw Object.assign(new Error('Los pedidos adicionales cambiaron. Actualiza la ruta y vuelve a revisarlos.'), { status: 409 });
    }
    await client.query(
      `UPDATE delivery_routes SET load_checklist = $3::jsonb WHERE id = $1 AND organization_id = $2`,
      [route.id, req.orgId, JSON.stringify(checklist)]
    );
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'No se pudo guardar la revisi�n de carga' });
  } finally {
    client?.release();
  }
});

router.patch('/routes/:id/start', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
  let client;
  let started;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    const { rows: [storedRoute] } = await client.query(
      `SELECT * FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
        FOR UPDATE`,
      [Number(req.params.id), req.orgId, driverScope]
    );
    if (!storedRoute) throw Object.assign(new Error('Ruta no encontrada o no asignada a ti'), { status: 404 });
    const route = await hydrateRouteItems(client, storedRoute, req.orgId);
    if (route.status === 'in_progress') {
      started = route;
    } else {
      if (route.status !== 'sent') throw Object.assign(new Error('La ruta no est� lista para comenzar'), { status: 409 });

      const statuses = route.stop_statuses || {};
      const pendingOrders = jsonList(route.orders).filter(order => !['entregado', 'partial', 'cancelled', 'postponed', 'not_delivered'].includes(statuses[orderKey(order)]));
      const eligible = await partitionDispatchable(client, req.orgId, pendingOrders, { allowAssigned: true });
      if (eligible.skip.length) {
        const labels = eligible.skip.map(order => normalizeOrderLabel(order.orderName, order.source, order.id) || orderKey(order));
        throw Object.assign(new Error(`Revisa estas paradas con el administrador antes de iniciar el reparto: ${labels.join(', ')}.`), { status: 409, skipped: eligible.skip });
      }

      await lockDeliveryAssignments(client, req.orgId, pendingOrders);
      await rejectOtherDeliveryVisits(client, req.orgId, pendingOrders, route.id);
      const expanded = await includeCustomerOrders(client, req.orgId, pendingOrders);
      if (expanded.length > pendingOrders.length) {
        const present = new Set(pendingOrders.map(orderKey));
        const extra = expanded.filter(order => !present.has(orderKey(order)));
        const allOrders = [...jsonList(route.orders), ...extra];
        const stops = filterStops(routeStops(route), allOrders);
        await reserveOrdersForRoute(client, req.orgId, extra, route.id, route.driver_user_id);
        const checklist = addLoadExtras(route.load_checklist, extra.map(orderKey), randomUUID());
        await client.query(`UPDATE delivery_routes SET orders = $3, optimized_route = $4, load_checklist = $5::jsonb
          WHERE id = $1 AND organization_id = $2`, [route.id, req.orgId, JSON.stringify(allOrders), JSON.stringify(stops), JSON.stringify(checklist)]);
        await client.query('COMMIT');
        return res.status(409).json({ success: false, refreshRoute: true, error: 'Se agregaron pedidos nuevos a paradas existentes. Actualiza la ruta y revisa la carga antes de salir.' });
      }
      const checklist = route.load_checklist && typeof route.load_checklist === 'object' ? route.load_checklist : {};
      const extras = routeLoadExtras(checklist);
      const unreviewed = pendingOrders.some(order => extras[orderKey(order)]?.reviewed === false);
      if (unreviewed) {
        throw Object.assign(new Error('Revisa y confirma los productos adicionales antes de iniciar el reparto.'), { status: 409 });
      }
      const missingItems = buildLoadManifest(route, extras).filter(item => checklist[item.name] !== true);
      if (missingItems.length) {
        throw Object.assign(new Error('Completa todo el checklist de carga antes de iniciar el reparto'), { status: 409, missingItems });
      }

      const { rows: [startedRow] } = await client.query(
        `UPDATE delivery_routes
            SET status = 'in_progress', started_at = COALESCE(started_at, NOW())
          WHERE id = $1 AND organization_id = $2
          RETURNING *`,
        [route.id, req.orgId]
      );
      started = { ...startedRow, orders: route.orders, optimized_route: route.optimized_route };
      await markOrdersEnRoute(client, req.orgId, pendingOrders);
    }
    for (const stop of routeStops(started)) {
      await setConversationDeliveryState(client, req.orgId, stop, started.id, 'in_transit');
    }
    await client.query('COMMIT');
    client.release();
    client = null;
    let customerNotifications;
    try {
      customerNotifications = await notifyConsolidatedRouteCustomers(req.orgId, started);
    } catch (notificationError) {
      console.error('[Delivery/start] La ruta inici�, pero fall� el proceso de avisos:', notificationError.message);
      customerNotifications = { sent: 0, failed: routeStops(started).length, skipped: 0, results: [], error: 'NOTIFICATION_PROCESS_FAILED' };
    }
    res.json({ success: true, route: started, customerNotifications });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({
      success: false,
      error: err.message,
      ...(err.missingItems ? { missingItems: err.missingItems } : {}),
      ...(err.skipped ? { skipped: err.skipped } : {}),
    });
  } finally {
    client?.release();
  }
});

function deliveryChatDriverScope(req) {
  return ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
}

function isDeliveryChatAvailable(route, stopKey) {
  return route.status === 'in_progress' || (
    route.status === 'completed'
    && ['cancelled', 'postponed', 'not_delivered'].includes(jsonObject(route.stop_statuses)[stopKey])
    && route.completed_at
    && Date.now() - new Date(route.completed_at).getTime() <= 7 * 24 * 60 * 60 * 1000
  );
}

async function getOwnedActiveStop(req, routeId, stopKey) {
  const driverScope = deliveryChatDriverScope(req);
  const { rows: [route] } = await getPool().query(`
    SELECT id, status, orders, stop_statuses, driver_user_id, completed_at
      FROM delivery_routes
     WHERE id = $1 AND organization_id = $2
       AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
     LIMIT 1`, [Number(routeId), req.orgId, driverScope]);
  if (!route) throw Object.assign(new Error('Ruta no encontrada o no asignada a ti'), { status: 404 });
  const orders = Array.isArray(route.orders) ? route.orders : JSON.parse(route.orders || '[]');
  const stop = orders.find(item => `${item.source}_${item.id}` === stopKey);
  if (!stop) throw Object.assign(new Error('El pedido no pertenece a la ruta'), { status: 404 });
  if (!isDeliveryChatAvailable(route, stopKey)) {
    throw Object.assign(new Error('El chat est� disponible durante el reparto y por 7 d�as cuando queda una entrega por resolver'), { status: 409 });
  }
  return { ...stop, driver_user_id: route.driver_user_id || driverScope };
}

async function conversationForStop(orgId, stop, { create = false } = {}) {
  const window = await deliveryNotifications.getCustomerServiceWindow(orgId, stop.phone);
  let conversation = window.conversationId
    ? await db.getConversationById(window.conversationId, orgId)
    : null;

  if (!conversation && create) {
    const config = await whatsappProvider.configForConversation(orgId, null);
    conversation = await db.upsertConversation(
      orgId,
      stop.phone,
      stop.customerName || stop.customer_name || 'Cliente',
      config?.id || null
    );
  }

  return { window, conversation };
}

async function evolutionChatRoute(orgId, stop, { create = false, window = null } = {}) {
  const config = typeof db.getEvolutionWhatsappChannel === 'function'
    ? await db.getEvolutionWhatsappChannel(orgId)
    : null;
  if (!config) return null;
  const conversation = create
    ? await db.upsertConversation(
        orgId,
        stop.phone,
        stop.customerName || stop.customer_name || 'Cliente',
        config.id
      )
    : null;
  return { window, conversation, config, available: true, channel: 'evolution', fallback: true };
}

async function primaryDeliveryChatChannel(orgId) {
  const [channels, official] = await Promise.all([db.listWhatsappChannels(orgId), db.getWhatsappConfig(orgId)]);
  const endsIn6413 = phone => String(phone || '').replace(/\D/g, '').endsWith('6413');
  const channel = channels.find(item => !item.assigned_user_id && endsIn6413(item.phone_number));
  const officialPhone = official?.display_phone_number || official?.twilio_phone_number;
  return channel || (endsIn6413(officialPhone) ? { id: null } : null);
}

async function primaryDeliveryChatRoute(orgId, stop) {
  const channel = await primaryDeliveryChatChannel(orgId);
  if (!channel) return { available: false, message: 'La l�nea principal 6413 no est� configurada.' };

  const { rows: [match] } = await getPool().query(`
    SELECT id FROM conversations
     WHERE organization_id = $1
       AND source_channel = 'whatsapp'
       AND whatsapp_channel_id IS NOT DISTINCT FROM $2::int
       AND regexp_replace(phone_number, '[^0-9]', '', 'g') = $3
     ORDER BY (phone_number = $3) DESC, id DESC LIMIT 1`,
  [orgId, channel?.id ?? null, db.normalizePhone(stop.phone)]);
  return {
    available: false,
    conversation: match ? await db.getConversationById(match.id, orgId) : null,
    message: 'Historial del WhatsApp principal. Puedes responder desde la pesta�a Repartidor.',
  };
}

function requestedDeliveryChatLine(value, sending = false) {
  if (value === undefined || value === 'dispatcher') return value;
  if (value === 'primary') {
    if (!sending) return value;
    throw Object.assign(new Error('El historial principal es de solo lectura desde Despachos.'), { status: 403 });
  }
  throw Object.assign(new Error('L�nea de chat inv�lida'), { status: 400 });
}

async function deliveryChatRoute(orgId, stop, { create = false, line } = {}) {
  if (line === 'primary') return primaryDeliveryChatRoute(orgId, stop);
  const personal = await require('../services/driver-whatsapp').route(orgId, stop, create);
  if (personal) return personal;
  if (line === 'dispatcher') return { available: false, message: 'El repartidor a�n no tiene un WhatsApp vinculado.' };

  const resolved = await conversationForStop(orgId, stop);
  const primaryConversation = resolved.conversation;
  const primaryConfig = await whatsappProvider.configForConversation(orgId, primaryConversation);

  if (primaryConfig && !primaryConfig.assigned_user_id && (resolved.window.available || primaryConfig.provider === 'evolution')) {
    let conversation = primaryConversation;
    if (!conversation && create && primaryConfig) {
      conversation = await db.upsertConversation(
        orgId,
        stop.phone,
        stop.customerName || stop.customer_name || 'Cliente',
        primaryConfig.provider === 'evolution' ? primaryConfig.id || null : null
      );
    }
    return {
      window: resolved.window,
      conversation,
      config: primaryConfig,
      available: !!primaryConfig,
      channel: primaryConfig?.provider || null,
      fallback: false,
    };
  }

  const evolutionRoute = await evolutionChatRoute(orgId, stop, { create, window: resolved.window });
  if (!evolutionRoute) {
    return {
      window: resolved.window,
      conversation: primaryConversation,
      config: primaryConfig,
      available: false,
      channel: primaryConfig?.provider || null,
      fallback: false,
    };
  }

  return { ...evolutionRoute, conversation: evolutionRoute.conversation || primaryConversation };
}

router.get('/chats', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const driverScope = deliveryChatDriverScope(req);
    const pool = getPool();
    const { rows: routes } = await pool.query(`
      SELECT id, status, orders, stop_statuses, driver_user_id, completed_at
        FROM delivery_routes
       WHERE organization_id = $1
         AND ($2::int IS NULL OR driver_user_id = $2 OR driver_user_id IS NULL)
         AND (status = 'in_progress' OR (status = 'completed' AND completed_at >= NOW() - INTERVAL '7 days'))
       ORDER BY (status = 'in_progress') DESC, started_at DESC NULLS LAST, id DESC`, [req.orgId, driverScope]);

    const stops = [];
    for (const route of routes) {
      const orders = Array.isArray(route.orders) ? route.orders : JSON.parse(route.orders || '[]');
      for (const stop of orders) {
        const stopKey = `${stop.source}_${stop.id}`;
        const phone = db.normalizePhone(stop.phone);
        if (!phone || !isDeliveryChatAvailable(route, stopKey)) continue;
        stops.push({
          position: stops.length,
          routeId: route.id,
          stopKey,
          phone,
          rawPhone: String(stop.phone),
          customerName: stop.customerName || stop.customer_name || 'Cliente',
          driverId: route.driver_user_id || driverScope,
        });
      }
    }
    if (!stops.length) return res.json({ chats: [] });

    const primary = await primaryDeliveryChatChannel(req.orgId);
    const { rows } = await pool.query(`
      SELECT DISTINCT ON (chat.id)
             chat.id AS "conversationId", target."routeId", target."stopKey", target."customerName",
             target.phone, channel.line, recent.preview, recent.at, inbound.id AS "inboundId"
        FROM jsonb_to_recordset($2::jsonb) AS target(position int, "routeId" int, "stopKey" text,
          phone text, "rawPhone" text, "customerName" text, "driverId" int)
        JOIN delivery_routes r ON r.id = target."routeId" AND r.organization_id = $1
          AND COALESCE(r.driver_user_id, $3::int) IS NOT DISTINCT FROM target."driverId"
          AND ($3::int IS NULL OR r.driver_user_id = $3 OR r.driver_user_id IS NULL)
          AND (r.status = 'in_progress' OR (
            r.status = 'completed' AND r.completed_at >= NOW() - INTERVAL '7 days'
            AND r.stop_statuses->>target."stopKey" IN ('cancelled', 'postponed', 'not_delivered')
          ))
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(r.orders) AS stop
             WHERE (stop->>'source') || '_' || (stop->>'id') = target."stopKey"
               AND stop->>'phone' = target."rawPhone"
          )
        JOIN LATERAL (
          SELECT 'primary'::text AS line, $4::int AS id WHERE $5::boolean
          UNION ALL
          SELECT 'dispatcher', personal.id FROM whatsapp_channels personal
           WHERE personal.organization_id = $1 AND personal.assigned_user_id = target."driverId"
        ) channel ON true
        JOIN LATERAL (
          SELECT c.id FROM conversations c
           WHERE c.organization_id = $1
             AND c.whatsapp_channel_id IS NOT DISTINCT FROM channel.id
             AND CASE WHEN channel.line = 'primary'
               THEN c.source_channel = 'whatsapp' AND regexp_replace(c.phone_number, '[^0-9]', '', 'g') = target.phone
               ELSE c.phone_number = target.phone END
           ORDER BY (c.phone_number = target.phone) DESC, c.id DESC LIMIT 1
        ) chat ON true
        JOIN LATERAL (
          SELECT LEFT(m.content, 180) AS preview, m.created_at AT TIME ZONE 'UTC' AS at
            FROM messages m WHERE m.conversation_id = chat.id
           ORDER BY m.created_at DESC, m.id DESC LIMIT 1
        ) recent ON true
        LEFT JOIN LATERAL (
          SELECT MAX(m.id) AS id FROM messages m
           WHERE m.conversation_id = chat.id AND m.direction = 'inbound'
        ) inbound ON true
       ORDER BY chat.id, target.position`,
    [req.orgId, JSON.stringify(stops), driverScope, primary?.id ?? null, !!primary]);
    res.json({ chats: rows });
  } catch (error) {
    console.error('[Delivery/chats]', error.message);
    res.status(500).json({ error: 'No se pudieron cargar los chats de reparto.' });
  }
});

// Chat acotado a una parada de la ruta. El tel�fono y la conversaci�n siempre
// se resuelven en el servidor para impedir que un repartidor consulte clientes
// ajenos enviando un n�mero o conversationId arbitrario.
router.get('/routes/:id/stops/chat', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  try {
    const stopKey = String(req.query.stopKey || '');
    if (!stopKey) return res.status(400).json({ success: false, error: 'Falta stopKey' });
    const stop = await getOwnedActiveStop(req, req.params.id, stopKey);
    if (!String(stop.phone || '').replace(/\D/g, '')) return res.status(400).json({ success: false, error: 'Este pedido no tiene tel�fono registrado' });
    res.set('Cache-Control', 'no-store');
    const line = requestedDeliveryChatLine(req.query.line);
    const routing = await deliveryChatRoute(req.orgId, stop, { line });
    const conversationId = line || routing.personal ? routing.conversation?.id : null;
    const inbound = conversationId ? (await getPool().query(
      "SELECT MAX(id) AS id FROM messages WHERE conversation_id = $1 AND direction = 'inbound'",
      [conversationId]
    )).rows[0]?.id : null;
    const messages = line || routing.personal
      ? routing.conversation ? await db.getMessagesByConversation(routing.conversation.id, 60) : []
      : typeof db.getMessagesByCustomerPhone === 'function'
      ? await db.getMessagesByCustomerPhone(req.orgId, stop.phone, 60, true)
      : routing.conversation ? await db.getMessagesByConversation(routing.conversation.id, 60) : [];
    res.json({
      success: true,
      data: {
        conversation: routing.conversation,
        conversationId,
        inboundId: inbound ?? null,
        messages,
        window: {
          ...routing.window,
          available: routing.available,
          channel: routing.channel,
          fallback: routing.fallback,
          sender: routing.sender || null,
          personal: !!routing.personal,
          line: line || null,
          message: routing.message || (routing.available
            ? routing.fallback
              ? 'La ventana de Kapso est� cerrada. Los mensajes se enviar�n autom�ticamente por Evolution.'
              : 'El canal de WhatsApp est� disponible.'
            : 'La ventana de Kapso est� cerrada y Evolution no est� disponible.'),
        },
        customer: { name: stop.customerName || stop.customer_name || 'Cliente', phone: stop.phone },
      },
    });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, error: error.message });
  }
});

router.post('/routes/:id/stops/chat', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  try {
    const stopKey = String(req.body?.stopKey || '');
    const text = String(req.body?.text || '').trim();
    if (!stopKey) return res.status(400).json({ success: false, error: 'Falta stopKey' });
    if (!text) return res.status(400).json({ success: false, error: 'Escribe un mensaje' });
    if (text.length > 1000) return res.status(400).json({ success: false, error: 'El mensaje no puede superar 1.000 caracteres' });

    const stop = await getOwnedActiveStop(req, req.params.id, stopKey);
    if (!String(stop.phone || '').replace(/\D/g, '')) return res.status(400).json({ success: false, error: 'Este pedido no tiene tel�fono registrado' });
    const line = requestedDeliveryChatLine(req.body?.line, true);
    let routing = await deliveryChatRoute(req.orgId, stop, { create: true, line });
    let { conversation, config } = routing;
    if (!config) return res.status(400).json({ success: false, error: 'WhatsApp no est� configurado para esta cuenta' });
    if (!routing.available) {
      return res.status(409).json({
        success: false,
        error: 'WINDOW_EXPIRED',
        message: routing.message || 'La ventana de Kapso est� cerrada y no hay un canal Evolution disponible.',
        window: routing.window,
      });
    }

    let sent;
    try {
      sent = await whatsappProvider.sendTextMessage(conversation.phone_number, text, config);
    } catch (sendError) {
      if (sendError.is24hWindow && config.provider !== 'evolution') {
        const fallback = await evolutionChatRoute(req.orgId, stop, { create: true, window: routing.window });
        if (fallback) {
          routing = fallback;
          conversation = fallback.conversation;
          config = fallback.config;
          sent = await whatsappProvider.sendTextMessage(conversation.phone_number, text, config);
        } else {
          return res.status(409).json({
            success: false,
            error: 'WINDOW_EXPIRED',
            message: 'La ventana de Kapso se cerr� y no hay un canal Evolution disponible.',
          });
        }
      } else if (sendError.is24hWindow) {
        return res.status(409).json({
          success: false,
          error: 'WINDOW_EXPIRED',
          message: 'No se pudo enviar el mensaje por WhatsApp.',
        });
      } else {
        throw sendError;
      }
    }

    const driver = await db.getUserById(req.userId).catch(() => null);
    const driverName = String(driver?.name || driver?.email || 'Repartidor').replace(/:/g, ' ').slice(0, 80);
    const message = await db.saveMessage({
      conversationId: conversation.id,
      whatsappMessageId: whatsappProvider.messageId(sent),
      direction: 'outbound',
      content: text,
      type: 'text',
      status: 'sent',
      sentBy: 'human',
      agentType: `driver:${driverName}`,
    });
    await db.updateConversationLastMessage(conversation.id, text);
    await db.setAgentMode(conversation.id, 'human');

    const updatedConversation = await db.getConversationById(conversation.id, req.orgId);
    io?.to(`org_${req.orgId}`).emit(`agent_mode_changed_${req.orgId}`, { conversationId: conversation.id, mode: 'human' });
    io?.to(`org_${req.orgId}`).emit(`new_message_${req.orgId}`, { message, conversation: updatedConversation });
    res.json({ success: true, data: { message, conversation: updatedConversation, channel: routing.channel, fallback: routing.fallback } });
  } catch (error) {
    console.error('[Delivery chat] Error enviando:', error);
    res.status(error.status || 500).json({ success: false, error: error.code || error.message, message: error.message });
  }
});

router.post('/routes/:id/stops/chat/media', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  try {
    const stopKey = String(req.body?.stopKey || '');
    if (!stopKey) return res.status(400).json({ success: false, error: 'Falta stopKey' });
    const stop = await getOwnedActiveStop(req, req.params.id, stopKey);
    if (!String(stop.phone || '').replace(/\D/g, '')) return res.status(400).json({ success: false, error: 'Este pedido no tiene tel�fono registrado' });

    const line = requestedDeliveryChatLine(req.body?.line, true);
    let routing = await deliveryChatRoute(req.orgId, stop, { create: true, line });
    let { conversation, config } = routing;
    if (!config) return res.status(400).json({ success: false, error: 'WhatsApp no est� configurado para esta cuenta' });
    if (!routing.available) {
      return res.status(409).json({
        success: false,
        error: 'WINDOW_EXPIRED',
        message: routing.message || 'La ventana de Kapso est� cerrada y no hay un canal Evolution disponible para enviar archivos.',
      });
    }

    const driver = await db.getUserById(req.userId).catch(() => null);
    const driverName = String(driver?.name || driver?.email || 'Repartidor').replace(/:/g, ' ').slice(0, 80);
    let sent;
    try {
      sent = await outboundMedia.send({
        orgId: req.orgId,
        conversation,
        payload: req.body,
        config,
        agentType: `driver:${driverName}`,
      });
    } catch (sendErr) {
      if (sendErr.is24hWindow && config.provider !== 'evolution') {
        const fallback = await evolutionChatRoute(req.orgId, stop, { create: true, window: routing.window });
        if (!fallback) {
          return res.status(409).json({ success: false, error: 'WINDOW_EXPIRED', message: 'La ventana de Kapso se cerr� y no hay un canal Evolution disponible para enviar archivos.' });
        }
        routing = fallback;
        conversation = fallback.conversation;
        config = fallback.config;
        sent = await outboundMedia.send({
          orgId: req.orgId,
          conversation,
          payload: req.body,
          config,
          agentType: `driver:${driverName}`,
        });
      } else if (sendErr.is24hWindow) {
        return res.status(409).json({ success: false, error: 'WINDOW_EXPIRED', message: 'No se pudo enviar el archivo por WhatsApp.' });
      } else {
        throw sendErr;
      }
    }
    await db.setAgentMode(conversation.id, 'human');
    const updated = await db.getConversationById(conversation.id, req.orgId);
    io?.to(`org_${req.orgId}`).emit(`agent_mode_changed_${req.orgId}`, { conversationId: conversation.id, mode: 'human' });
    io?.to(`org_${req.orgId}`).emit(`new_message_${req.orgId}`, { message: sent.message, conversation: updated });
    res.json({ success: true, data: { message: sent.message, conversation: updated, channel: routing.channel, fallback: routing.fallback } });
  } catch (error) {
    console.error('[Delivery chat] Error enviando archivo:', error.message);
    res.status(error.status || 500).json({ success: false, error: error.code || error.message, message: error.message });
  }
});

// La app consulta esta ruta al abrir una parada para habilitar el bot�n solo
// cuando el cliente escribi� durante las �ltimas 24 horas.
router.get('/routes/:id/en-route-status', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  try {
    const stopKey = String(req.query.stopKey || '');
    if (!stopKey) return res.status(400).json({ success: false, error: 'Falta stopKey' });
    const stop = await getOwnedActiveStop(req, req.params.id, stopKey);
    if (await orderNotices.enabled(req.orgId)) {
      const available = !!stop.phone && !!await orderNotices.channel(req.orgId);
      return res.json({ success: true, available, mode: available ? 'text' : 'unavailable', templateName: null,
        message: available ? 'La IA redactar� el aviso y lo enviar� por Evolution.' : 'Falta el tel�fono o la conexi�n a Evolution.' });
    }
    const window = await deliveryNotifications.getCustomerServiceWindow(req.orgId, stop.phone);
    const template = window.available
      ? null
      : await require('../services/template-automation').getAssignment(req.orgId, 'delivery_en_route');
    const canNotify = window.available || !!template;
    res.json({
      success: true,
      ...window,
      available: canNotify,
      mode: window.available ? 'text' : template ? 'template' : 'unavailable',
      templateName: template?.name || null,
      message: window.available
        ? 'Puedes avisarle desde Diva sin usar un template.'
        : template
          ? `La ventana est� cerrada. Se usar� el template ${template.name}.`
          : 'La ventana de 24 horas est� cerrada y falta asignar un template en Configuraci�n  Templates.',
    });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, error: error.message });
  }
});

// Env�a un texto operativo desde el n�mero del negocio. Se vuelve a validar la
// ventana justo antes de enviar para cubrir el caso en que haya expirado desde
// que el repartidor abri� la parada.
router.post('/routes/:id/notify-en-route', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  try {
    const stopKey = String(req.body?.stopKey || '');
    if (!stopKey) return res.status(400).json({ success: false, error: 'Falta stopKey' });
    const stop = await getOwnedActiveStop(req, req.params.id, stopKey);
    const trackingUrl = await deliveryTracking.createTrackingLink(req.orgId, Number(req.params.id), stopKey).catch(error => {
      console.warn('[Delivery tracking] No se pudo crear el enlace:', error.message);
      return null;
    });
    const result = await deliveryNotifications.sendEnRouteNotification(req.orgId, { ...stop, trackingUrl,
      queueRef: { key: `en-route:${req.params.id}:${stopKey}`, routeId: Number(req.params.id), stopKey } });
    if (result.message) {
      const conversation = await db.getConversationById(result.conversationId, req.orgId).catch(() => null);
      io?.to(`org_${req.orgId}`).emit(`new_message_${req.orgId}`, { message: result.message, conversation });
    }
    res.json({ success: true, sent: !!result.sent, queued: !!result.queued, text: result.text, via: result.via, templateName: result.templateName });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      error: error.code || error.message,
      message: error.message,
      window: error.window || null,
    });
  }
});

// La app del repartidor publica una �nica ubicaci�n para todos los enlaces
// activos de SU ruta. Nunca acepta organization_id, stopKey ni cliente desde
// el tel�fono: ese alcance se resuelve con JWT y la asignaci�n de la ruta.
router.patch('/routes/:id/location', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  try {
    const routeId = Number(req.params.id);
    if (!Number.isInteger(routeId) || routeId <= 0) return res.status(400).json({ success: false, error: 'Ruta inv�lida' });
    const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
    const { rows: [route] } = await getPool().query(
      `SELECT id FROM delivery_routes
        WHERE id = $1 AND organization_id = $2 AND status = 'in_progress'
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
        LIMIT 1`,
      [routeId, req.orgId, driverScope]
    );
    if (!route) return res.status(404).json({ success: false, error: 'Ruta activa no encontrada o no asignada a ti' });
    const location = await deliveryTracking.updateRouteLocation(req.orgId, routeId, req.body || {});
    return res.json({ success: true, location });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, error: error.message });
  }
});

/**
 * Repartidores de la org (usuarios con rol 'repartidor'), para el selector
 * al crear una ruta. Accesible para cualquier rol que vea Repartos.
 */
router.get('/drivers', async (req, res) => {
  const pool = getPool();
  try {
    const { rows } = await pool.query(`
      SELECT u.id, u.name, u.email, u.whatsapp_phone,
             (SELECT COUNT(*) FROM delivery_routes r
               WHERE r.driver_user_id = u.id AND r.status IN ('sent','in_progress'))::int AS active_routes
        FROM users u
       WHERE u.organization_id = $1 AND u.merged_into_user_id IS NULL AND u.role IN ('repartidor', 'coordinador')
       ORDER BY u.name ASC NULLS LAST, u.email ASC
    `, [req.orgId]);
    res.json({ success: true, drivers: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Cat�logo para venta en ruta ("bandejas extras"). Solo devuelve productos si la
 * tienda activ� driver_sell_enabled. Accesible por el repartidor (rutas /delivery).
 */
router.get('/catalog', async (req, res) => {
  try {
    const enabled = (await db.getSetting(req.orgId, 'driver_sell_enabled').catch(() => null)) === 'true';
    if (!enabled) return res.json({ success: true, enabled: false, products: [] });

    let rows = [];
    try { rows = await db.getProducts(req.orgId, true); } catch { rows = []; }
    if (!rows || rows.length === 0) {
      try { rows = await db.getCachedProducts(req.orgId); } catch { rows = []; }
    }
    const products = (rows || [])
      .map(p => ({
        id:    String(p.id ?? p.external_id ?? ''),
        title: p.title || p.name || 'Producto',
        price: Math.round(parseFloat(p.price) || 0),
      }))
      .filter(p => p.title && p.id);
    res.json({ success: true, enabled: true, products });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ��� Gastos del repartidor (rendici�n: petr�leo, peaje, comida, etc.) ��������
// El repartidor crea gastos con foto opcional; el admin los ve en Repartos.

router.post('/expenses', async (req, res) => {
  const pool = getPool();
  try {
    const { amount, category, note, routeId, photoBase64, photoMime, clientRequestId } = req.body;
    if (clientRequestId != null && !/^[a-zA-Z0-9_-]{8,100}$/.test(clientRequestId)) return res.status(400).json({ error: 'Identificador inv�lido' });
    const amt = Math.round(parseFloat(amount) || 0);
    if (!Number.isSafeInteger(amt) || amt <= 0 || amt > 2147483647) return res.status(400).json({ success: false, error: 'Monto inv�lido' });
    if (routeId) {
      const { rows } = await pool.query('SELECT id FROM delivery_routes WHERE id = $1 AND organization_id = $2 AND ($3::integer IS NULL OR driver_user_id = $3)', [Number(routeId), req.orgId, req.role === 'repartidor' ? req.userId : null]);
      if (!rows.length) return res.status(404).json({ error: 'Ruta no encontrada' });
    }
    let photoBuf = null;
    if (photoBase64) {
      photoBuf = Buffer.from(String(photoBase64).replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (photoBuf.length > 9 * 1024 * 1024) return res.status(400).json({ success: false, error: 'La foto es muy pesada' });
    }
    let driverName = null;
    try { const u = await db.getUserById(req.userId); driverName = u?.name || u?.email || null; } catch {}
    const { rows: [row] } = await pool.query(
      `INSERT INTO delivery_expenses
         (organization_id, route_id, driver_user_id, driver_name, amount, category, note, photo, photo_mime, client_request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id, driver_user_id, client_request_id)
       DO UPDATE SET client_request_id = EXCLUDED.client_request_id RETURNING id, created_at`,
      [req.orgId, routeId ? parseInt(routeId) : null, req.userId, driverName, amt,
       (category || '').slice(0, 40), (note || '').slice(0, 300),
       photoBuf, photoBuf ? (photoMime || 'image/jpeg') : null, clientRequestId || null]
    );
    console.log(`[Delivery/expenses POST] ? id=${row.id} org=${req.orgId} driver=${driverName || req.userId} $${amt} ${category || ''} foto=${photoBuf ? Math.round(photoBuf.length / 1024) + 'KB' : 'no'}`);
    res.status(201).json({ success: true, id: row.id, created_at: row.created_at });
  } catch (err) {
    console.error('[Delivery/expenses POST]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/expenses', async (req, res) => {
  const pool = getPool();
  try {
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if ((req.query.from && !datePattern.test(req.query.from)) || (req.query.to && !datePattern.test(req.query.to))) {
      return res.status(400).json({ success: false, error: 'Fechas inv�lidas. Usa YYYY-MM-DD' });
    }
    const own = req.role === 'repartidor';
    const params = [req.orgId];
    let where = 'organization_id = $1';
    if (own) { params.push(req.userId); where += ` AND driver_user_id = $${params.length}`; }
    if (req.query.from) { params.push(req.query.from); where += ` AND ((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Santiago')::date >= $${params.length}::date`; }
    if (req.query.to)   { params.push(req.query.to); where += ` AND ((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Santiago')::date <= $${params.length}::date`; }
    const [expensesResult, summaryResult, dailyResult] = await Promise.all([
      pool.query(
        `SELECT id, route_id, driver_user_id, driver_name, amount, category, note,
                (photo IS NOT NULL) AS has_photo, created_at
           FROM delivery_expenses WHERE ${where}
          ORDER BY created_at DESC LIMIT 500`, params),
      pool.query(
        `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::int AS total
           FROM delivery_expenses WHERE ${where}`, params),
      pool.query(
        `SELECT TO_CHAR(((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Santiago')::date, 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::int AS total
           FROM delivery_expenses WHERE ${where}
          GROUP BY 1 ORDER BY 1`, params),
    ]);
    const summary = summaryResult.rows[0] || { count: 0, total: 0 };
    res.json({
      success: true,
      expenses: expensesResult.rows,
      total: summary.total,
      count: summary.count,
      byDay: dailyResult.rows,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/cash-register', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const cashRegister = require('../services/cash-register');
  const { from, to } = req.query;
  if (!cashRegister.validDate(from) || !cashRegister.validDate(to) || from > to) {
    return res.status(400).json({ error: 'Indica un per�odo de fechas v�lido.' });
  }
  try {
    res.json({ success: true, ...await cashRegister.report(getPool(), req.orgId, from, to) });
  } catch (err) {
    console.error('[Delivery/cash-register]', err.message);
    res.status(500).json({ error: 'No se pudo calcular la caja. Intenta nuevamente.' });
  }
});

router.get('/expenses/:id/photo', async (req, res) => {
  const pool = getPool();
  try {
    const own = req.role === 'repartidor';
    const params = [parseInt(req.params.id), req.orgId];
    let q = 'SELECT photo, photo_mime FROM delivery_expenses WHERE id = $1 AND organization_id = $2';
    if (own) { params.push(req.userId); q += ` AND driver_user_id = $3`; }
    const { rows: [row] } = await pool.query(q, params);
    if (!row || !row.photo) return res.status(404).send('Sin foto');
    res.set('Content-Type', row.photo_mime || 'image/jpeg');
    res.send(row.photo);
  } catch (err) {
    res.status(500).send('error');
  }
});

router.delete('/expenses/:id', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  try {
    await getPool().query('DELETE FROM delivery_expenses WHERE id = $1 AND organization_id = $2',
      [parseInt(req.params.id), req.orgId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Separa una lista de pedidos entre los que TODAV�A hay que repartir y los que
 * ya no corresponde despachar (entregados, pagados, cancelados). Evita que un
 * borrador viejo mande al repartidor pedidos que ya se entregaron (doble
 * entrega). Devuelve { keep, skip }.
 */
async function partitionDispatchable(pool, orgId, orders, { allowAssigned = false } = {}) {
  const list = dedupeOrders(orders);
  const botIds  = list.filter(o => o.source === 'bot').map(o => parseInt(o.id)).filter(Number.isFinite);
  const shopIds = list.filter(o => o.source === 'shopify').map(o => String(o.id));
  const returnIds = list.filter(o => o.source === 'return').map(o => parseInt(o.id)).filter(Number.isFinite);
  const done = new Set();
  const fresh = new Map();
  const previousPins = new Set(list.filter(order => order.manualLocation).map(orderKey));
  const resetLocations = [];
  function storedLocation(row, key, normalize) {
    const manual = manualLocationFields(row.manual_delivery_point);
    if (manual.manualLocation || !previousPins.has(key)) return manual;
    // A draft can still contain a pin that has since been replaced by an address.
    const { address, city, fullAddress, address2, addressDescription } = normalize(row);
    const location = { address, city, fullAddress, address2, addressDescription, manualLocation: false };
    resetLocations.push({ key, location });
    return location;
  }
  if (botIds.length) {
    const { rows } = await pool.query(
      `SELECT id::text AS id, status, dispatch_count, last_attempt_status, delivery_note, manual_delivery_point, shipping_address,
              (delivered_at IS NOT NULL OR status IN ('en_camino', 'entregado', 'cancelled')
                OR (status IN ('asignado_ruta', 'paid') AND NOT $3::boolean)
                OR (status = 'paid' AND last_attempt_status = 'cancelado_definitivo')
                 OR (delivery_date > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santiago')::date
                     AND status <> 'no_entregado')
                 OR (NOT $3::boolean AND NOT ${botDispatchReady})) AS blocked
         FROM orders
        WHERE organization_id = $1 AND id = ANY($2::int[])
        ${allowAssigned ? 'ORDER BY id FOR UPDATE' : ''}`,
      [orgId, botIds, allowAssigned]
    );
    rows.forEach(row => {
      const key = 'bot_' + row.id;
      if (row.blocked) done.add(key);
      fresh.set(key, {
        ...storedLocation(row, key, normalizeBotOrder),
        status: row.status,
        dispatchCount: parseInt(row.dispatch_count) || 0,
        lastAttemptStatus: row.last_attempt_status || null,
        deliveryNote: row.delivery_note || null,
      });
    });
  }
  if (shopIds.length) {
    const { rows } = await pool.query(
      `SELECT shopify_order_id AS id, crm_status AS status, dispatch_count,
              last_attempt_status, delivery_note, manual_delivery_point, shipping_city, shipping_address1, shipping_address2, shipping_address_description,
              raw_json->'shippingAddress' AS shipping_address,
              (delivered_at IS NOT NULL OR ${importedShopifyClosed}
                OR crm_status IN ('en_camino', 'entregado', 'cancelled')
                OR (crm_status = 'asignado_ruta' AND NOT $3::boolean)
                OR delivery_date > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santiago')::date
                OR (NOT $3::boolean AND NOT ${shopifyDispatchReady})) AS blocked
         FROM shopify_orders
        WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[])`,
      [orgId, shopIds, allowAssigned]
    );
    rows.forEach(row => {
      const key = 'shopify_' + row.id;
      if (row.blocked) done.add(key);
      fresh.set(key, {
        ...storedLocation(row, key, normalizeShopifyOrder),
        status: row.status,
        dispatchCount: parseInt(row.dispatch_count) || 0,
        lastAttemptStatus: row.last_attempt_status || null,
        deliveryNote: row.delivery_note || null,
      });
    });
  }
  if (returnIds.length) {
    const { rows } = await pool.query(
      `SELECT id, order_id, kind, status, items, customer, reason, manual_delivery_point,
              replacement_description, pickup_required, money_direction,
              money_method, money_amount, scheduled_date,
              (status NOT IN ('approved','scheduled')
                OR (route_id IS NOT NULL AND NOT $3::boolean)
                OR scheduled_date > ${chileTodaySql}) AS blocked
         FROM order_returns
        WHERE organization_id = $1 AND id = ANY($2::int[])`,
      [orgId, returnIds, allowAssigned]
    );
    rows.forEach(row => {
      const key = 'return_' + row.id;
      if (row.blocked) done.add(key);
      fresh.set(key, { ...normalizeReturnTask(row), ...storedLocation(row, key, normalizeReturnTask) });
    });
  }
  if (resetLocations.length) {
    const points = await geocodeMany(orgId, resetLocations.map(({ location }) => location.fullAddress));
    for (const { key, location } of resetLocations) {
      const point = points[addressKey(location.fullAddress)];
      Object.assign(fresh.get(key), { lat: point?.lat ?? null, lng: point?.lng ?? null });
    }
  }
  // Un id inexistente o perteneciente a otra organizaci�n nunca debe viajar
  // confiando solo en la copia que conserva el navegador.
  for (const order of list) {
    const key = orderKey(order);
    if (!key || !fresh.has(key)) done.add(key);
  }
  const keep = [], skip = [];
  for (const order of list) {
    const key = `${order.source}_${order.id}`;
    const hydrated = decorateDeliveryPriority({ ...order, ...(fresh.get(key) || {}) });
    (done.has(key) ? skip : keep).push(hydrated);
  }
  return { keep: prioritizeOrders(keep), skip };
}

/** Deja solo las paradas cuyos pedidos siguen en `keep`, renumerando el orden. */
function filterStops(stops, keepOrders) {
  const keepMap = new Map(keepOrders.map(order => [orderKey(order), order]));
  const seen = new Set();
  const filtered = (Array.isArray(stops) ? stops : [])
    .filter(s => {
      const key = orderKey(s);
      if (!key || !keepMap.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(stop => {
      const fresh = keepMap.get(orderKey(stop));
      const location = fresh.manualLocation || stop.manualLocation || !validGeoPoint(stop) ? fresh : stop;
      // Los datos operacionales se refrescan desde BD, pero la geometr�a fue
      // calculada por Directions y no debe perderse si el pedido original a�n
      // ten�a lat/lng nulos.
      return {
        ...stop,
        ...fresh,
        lat: location.lat == null ? null : Number(location.lat),
        lng: location.lng == null ? null : Number(location.lng),
        distanceText: stop.distanceText || fresh.distanceText || '',
        durationText: stop.durationText || fresh.durationText || '',
      };
    });
  const sorted = prioritizeOrders([...filtered, ...keepOrders.filter(order => !seen.has(orderKey(order)))]);
  return groupDeliveryOrders(sorted).flatMap((visit, index) => visit.map(stop => ({ ...stop, stopNumber: index + 1 })));
}

/**
 * Resuelve el repartidor asignado: valida que el usuario exista en la org con
 * rol repartidor y completa nombre/tel�fono si el admin no los escribi�.
 */
async function resolveDriver(pool, orgId, { driverUserId, driverName, driverPhone }) {
  if (!driverUserId) return { driverUserId: null, driverName: driverName || null, driverPhone: driverPhone || null };
  const { rows: [u] } = await pool.query(
    `SELECT id, name, email, whatsapp_phone FROM users
      WHERE id = $1 AND organization_id = $2 AND merged_into_user_id IS NULL AND role IN ('repartidor', 'coordinador')`,
    [parseInt(driverUserId), orgId]
  );
  if (!u) throw Object.assign(new Error('El usuario seleccionado no existe o no puede repartir'), { status: 400 });
  return {
    driverUserId: u.id,
    driverName:   driverName || u.name || u.email,
    driverPhone:  driverPhone || u.whatsapp_phone || null,
  };
}

// ��� ADMIN: Crear ruta �������������������������������������������������������

router.post('/routes', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const { name, orders, optimizedRoute, totalDistance, totalDuration, mapsUrl, driverName, driverPhone, driverUserId, send, notifyDriver = true, cashCollectionIds = [] } = req.body;
  if (!Array.isArray(orders) || !Array.isArray(cashCollectionIds) || (!orders.length && !cashCollectionIds.length)
      || cashCollectionIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
      || new Set(cashCollectionIds).size !== cashCollectionIds.length)
    return res.status(400).json({ success: false, error: 'Selecciona pedidos o cobros v�lidos para la ruta.' });
  if (cashCollectionIds.length && (!driverUserId || !send))
    return res.status(400).json({ success: false, error: 'Asigna un repartidor para enviar los cobros.' });

  const pool   = getPool();
  const status = send ? 'sent' : 'draft';
  const routeName = name || `Reparto ${new Date().toLocaleDateString('es-CL')}`;
  let client;

  try {
    client = await pool.connect();
    await client.query('BEGIN');
    if (send) await lockDeliveryAssignments(client, req.orgId, orders);
    const driver = await resolveDriver(client, req.orgId, { driverUserId, driverName, driverPhone });

    // Al ENVIAR, sacar los pedidos que ya no corresponde repartir (entregados,
    // pagados, cancelados). En borrador se guardan todos como se seleccionaron.
    let finalOrders = prioritizeOrders(orders);
    let skipped = [];
    if (send) {
      const part = await partitionDispatchable(client, req.orgId, orders);
      finalOrders = await includeCustomerOrders(client, req.orgId, part.keep);
      await rejectOtherDeliveryVisits(client, req.orgId, finalOrders);
      skipped = part.skip;
      if (finalOrders.length === 0 && !cashCollectionIds.length)
        throw Object.assign(new Error('No hay pedidos para despachar hoy: ya fueron entregados, cancelados o est�n programados para otro d�a.'), { status: 400, skipped });
    }

    // Si no se optimiz�, igual guardar las paradas en orden de selecci�n:
    // la app necesita optimized_route para mostrar algo.
    const stopsBase = Array.isArray(optimizedRoute) && optimizedRoute.length > 0
      ? optimizedRoute
      : finalOrders.map((o, i) => ({ ...o, stopNumber: i + 1 }));
    const stops = filterStops(stopsBase, finalOrders);

    const { rows: [route] } = await client.query(`
      INSERT INTO delivery_routes
        (organization_id, name, status, driver_name, driver_phone, driver_user_id,
         orders, optimized_route, total_distance, total_duration, maps_url, sent_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *
    `, [
      req.orgId, routeName, status, driver.driverName, driver.driverPhone, driver.driverUserId,
      JSON.stringify(finalOrders),
      JSON.stringify(stops),
      totalDistance || null, totalDuration || null, mapsUrl || null,
      send ? new Date().toISOString() : null,
    ]);

    await cashCollectionsRouter.assignCashCollections(client, req.orgId, route.id, cashCollectionIds);
    if (send) await reserveOrdersForRoute(client, req.orgId, finalOrders, route.id, driver.driverUserId);
    await client.query('COMMIT');

    if (skipped.length) console.log(`[Delivery/routes POST] ?? ${skipped.length} pedido(s) ya entregados omitidos al enviar`);
    if (send && notifyDriver !== false) notifyAssignedDriver(req.orgId, route, cashCollectionIds.length
      ? `${routeName} � ${finalOrders.length} entregas y ${cashCollectionIds.length} cobros` : null);
    res.json({ success: true, route, skipped, visitCount: groupDeliveryOrders(finalOrders).length });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('[Delivery/routes POST]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.message, ...(err.skipped ? { skipped: err.skipped } : {}) });
  } finally {
    client?.release();
  }
});

// ��� ADMIN: Duplicar una ruta como prueba segura para la app m�vil ����������
// Copia solamente la geometr�a y la carga. Nunca conserva nombres, tel�fonos,
// conversaciones, ids de pedidos ni datos de pago de clientes reales.
router.post('/routes/:id/test-clone', requireRole('owner', 'admin', 'supervisor'), async (req, res) => {
  const pool = getPool();
  const sourceId = parseInt(req.params.id);
  if (!Number.isFinite(sourceId)) return res.status(400).json({ success: false, error: 'Ruta inv�lida' });

  try {
    const { rows: [source] } = await pool.query(
      `SELECT * FROM delivery_routes WHERE id = $1 AND organization_id = $2`,
      [sourceId, req.orgId]
    );
    if (!source) return res.status(404).json({ success: false, error: 'Ruta no encontrada' });

    const sourceOrders = jsonList(source.orders);
    const sourceStops = jsonList(source.optimized_route);
    const geometry = new Map(sourceStops.map(stop => [orderKey(stop), stop]));
    const base = (sourceOrders.length ? sourceOrders : sourceStops);
    if (!base.length) return res.status(400).json({ success: false, error: 'La ruta original no tiene paradas' });

    const testOrders = base.map((order, index) => {
      const geo = geometry.get(orderKey(order)) || order;
      const safeItems = jsonList(order.items || geo.items).map(item => ({
        name: item?.name || item?.title || item?.product_name || 'Producto de prueba',
        title: item?.title || item?.name || item?.product_name || 'Producto de prueba',
        quantity: Math.max(0, Number(item?.quantity) || 0),
        price: Number(item?.price) || 0,
        // Los retiros de cambios/devoluciones deben seguir visibles en la
        // parada, pero nunca sumarse a la carga que sale desde la bodega.
        loadItem: item?.loadItem !== false,
        ...(item?.sku ? { sku: String(item.sku) } : {}),
      }));
      return {
        source: 'test',
        id: `route-${source.id}-stop-${index + 1}`,
        customerName: `Cliente prueba ${String(index + 1).padStart(2, '0')}`,
        fullAddress: order.fullAddress || geo.fullAddress || order.shippingAddress || order.address || '',
        lat: validGeoPoint(geo) ? Number(geo.lat) : null,
        lng: validGeoPoint(geo) ? Number(geo.lng) : null,
        items: safeItems,
        totalPrice: safeItems.reduce((sum, item) => sum + item.price * item.quantity, 0),
        stopNumber: index + 1,
        isTest: true,
        testSourceRouteId: source.id,
        dispatchCount: 0,
        deliveryPriority: 'normal',
      };
    });

    let optimized = testOrders;
    let totalDistance = source.total_distance || null;
    let totalDuration = source.total_duration || null;
    let mapsUrl = source.maps_url || null;
    let path = [];
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    const whAddress = await db.getSetting(req.orgId, 'warehouse_address').catch(() => null);
    const whLat = parseFloat(await db.getSetting(req.orgId, 'warehouse_lat').catch(() => null));
    const whLng = parseFloat(await db.getSetting(req.orgId, 'warehouse_lng').catch(() => null));
    const warehouse = whAddress && Number.isFinite(whLat) && Number.isFinite(whLng)
      ? { address: whAddress, lat: whLat, lng: whLng } : null;
    let optimizationWarning = null;
    if (apiKey && warehouse) {
      try {
        const result = await optimizeOneRoute(testOrders, warehouse, apiKey);
        optimized = result.stops;
        totalDistance = result.totalDistance;
        totalDuration = result.totalDuration;
        mapsUrl = result.mapsUrl;
        path = result.path || [];
        optimizationWarning = result.warning || null;
      } catch (error) {
        optimizationWarning = `La prueba conserva todas las paradas, pero Google no pudo reordenarlas: ${error.message}`;
      }
    }

    const suffix = new Intl.DateTimeFormat('es-CL', {
      timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date());
    const name = `[PRUEBA M�VIL] ${source.name} � ${suffix}`;
    const { rows: [route] } = await pool.query(
      `INSERT INTO delivery_routes
        (organization_id, name, status, driver_name, driver_user_id,
         orders, optimized_route, total_distance, total_duration, maps_url, sent_at)
       VALUES ($1, $2, 'sent', $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, NOW())
       RETURNING *`,
      [req.orgId, name, source.driver_name, source.driver_user_id,
        JSON.stringify(testOrders), JSON.stringify(optimized), totalDistance, totalDuration, mapsUrl]
    );
    route.path = path;
    res.status(201).json({ success: true, route, warning: optimizationWarning });
  } catch (err) {
    console.error('[Delivery/test-clone]', err.message);
    res.status(500).json({ success: false, error: 'No se pudo crear la ruta de prueba' });
  }
});

// ��� ADMIN: Actualizar ruta (enviar, cancelar, cambiar datos) ����������������

router.patch('/routes/:id', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const { id } = req.params;
  const { status, driverName, driverPhone, driverUserId, name } = req.body;
  const pool = getPool();
  let client;

  const VALID = ['draft', 'sent', 'in_progress', 'completed', 'cancelled'];
  if (status && !VALID.includes(status))
    return res.status(400).json({ success: false, error: 'Estado inv�lido' });
  if (status === 'in_progress')
    return res.status(409).json({ success: false, error: 'El reparto debe iniciarse desde la app despu�s de completar el checklist de carga' });

  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Al enviar un borrador: sacar los pedidos que ya no corresponde repartir.
    let skipped = [];
    if (status === 'sent') {
      const { rows: [cur] } = await client.query(
        `SELECT orders, optimized_route FROM delivery_routes WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
        [parseInt(id), req.orgId]
      );
      if (cur) {
        const curOrders = Array.isArray(cur.orders) ? cur.orders : JSON.parse(cur.orders || '[]');
        await lockDeliveryAssignments(client, req.orgId, curOrders);
        const part = await partitionDispatchable(client, req.orgId, curOrders);
        part.keep = await includeCustomerOrders(client, req.orgId, part.keep);
        await rejectOtherDeliveryVisits(client, req.orgId, part.keep, Number(id));
        skipped = part.skip;
        if (part.keep.length === 0)
          throw Object.assign(new Error('No hay pedidos para despachar hoy: ya fueron entregados, cancelados o est�n programados para otro d�a.'), { status: 400, skipped });
        {
          const curStops = Array.isArray(cur.optimized_route) ? cur.optimized_route : JSON.parse(cur.optimized_route || '[]');
          await client.query(
            `UPDATE delivery_routes SET orders = $3, optimized_route = $4 WHERE id = $1 AND organization_id = $2`,
            [parseInt(id), req.orgId, JSON.stringify(part.keep), JSON.stringify(filterStops(curStops, part.keep))]
          );
          if (skipped.length) console.log(`[Delivery/routes PATCH] ?? ${skipped.length} pedido(s) ya entregados omitidos al enviar ruta ${id}`);
        }
      }
    }

    const sets = []; const params = [req.orgId, parseInt(id)];
    if (status)      { sets.push(`status = $${params.length + 1}`); params.push(status); }
    if (driverUserId !== undefined) {
      // Reasignar (o desasignar con null). Completa nombre/tel�fono desde el usuario.
      const driver = await resolveDriver(client, req.orgId, { driverUserId, driverName, driverPhone });
      sets.push(`driver_user_id = $${params.length + 1}`); params.push(driver.driverUserId);
      sets.push(`driver_name = $${params.length + 1}`);    params.push(driver.driverName);
      sets.push(`driver_phone = $${params.length + 1}`);   params.push(driver.driverPhone);
    } else {
      if (driverName !== undefined) { sets.push(`driver_name = $${params.length + 1}`); params.push(driverName || null); }
      if (driverPhone !== undefined) { sets.push(`driver_phone = $${params.length + 1}`); params.push(driverPhone || null); }
    }
    if (name)        { sets.push(`name = $${params.length + 1}`); params.push(name); }
    if (status === 'sent') {
      sets.push(`sent_at = NOW()`);
      sets.push(`started_at = NULL`);
      sets.push(`load_checklist = '{}'::jsonb`);
    }
    if (status === 'completed') { sets.push(`completed_at = NOW()`); }
    if (sets.length === 0) throw Object.assign(new Error('Nada que actualizar'), { status: 400 });

    const { rows: [route] } = await client.query(
      `UPDATE delivery_routes SET ${sets.join(', ')} WHERE organization_id = $1 AND id = $2 RETURNING *`,
      params
    );
    if (!route) throw Object.assign(new Error('Ruta no encontrada'), { status: 404 });

    if (status === 'sent') await reserveOrdersForRoute(client, req.orgId, route.orders, route.id, route.driver_user_id);

    // Al cancelar la ruta: los pedidos que iban EN CAMINO y no alcanzaron a
    // entregarse vuelven a 'por_despachar' para poder salir en otra ruta. No se
    // tocan los que ya se entregaron/pagaron (delivered_at o estado cerrado).
    if (status === 'cancelled' && route.orders) {
      const nBack = await releaseOrdersFromRoute(client, req.orgId, route.orders);
      console.log(`[Delivery/routes PATCH] ruta ${id} cancelada, ${nBack} pedido(s) devueltos a por_despachar`);
    }
    await client.query('COMMIT');
    if (status === 'sent' || (driverUserId !== undefined && ['sent', 'in_progress'].includes(route.status))) {
      notifyAssignedDriver(req.orgId, route);
    }
    res.json({ success: true, route, skipped });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ success: false, error: err.message, ...(err.skipped ? { skipped: err.skipped } : {}) });
  } finally {
    client?.release();
  }
});

// ��� ADMIN: Dar por terminada una ruta ���������������������������������������
//
// POST /api/delivery/routes/:id/finish
//
// Cierra a mano una ruta enviada o en curso. Las paradas sin resultado pasan a
// no_entregado y sus pedidos quedan con el mismo tratamiento que el cierre de
// medianoche (delivery-midnight.js). Las paradas ya resueltas no se tocan.
const MANUAL_FINISH_REASON = 'La ruta fue terminada por el administrador sin registrar la entrega';
const RESOLVED_STOP_STATUSES = ['entregado', 'partial', 'cancelled', 'postponed', 'not_delivered'];

router.post('/routes/:id/finish', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const routeId = Number(req.params.id);
  if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(routeId) || routeId < 1) {
    return res.status(400).json({ success: false, error: 'Ruta inv�lida' });
  }
  const pool = getPool();
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: [route] } = await client.query(
      `SELECT * FROM delivery_routes WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [routeId, req.orgId]
    );
    if (!route) throw Object.assign(new Error('Ruta no encontrada'), { status: 404 });
    if (!['sent', 'in_progress'].includes(route.status))
      throw Object.assign(new Error('Solo se pueden terminar rutas enviadas o en curso'), { status: 409 });

    const statuses = { ...(route.stop_statuses || {}) };
    const notes = { ...(route.stop_notes || {}) };
    const times = { ...(route.stop_times || {}) };
    const now = new Date().toISOString();
    let pendingStops = 0;

    for (const order of jsonList(route.orders)) {
      const key = orderKey(order);
      if (!key || RESOLVED_STOP_STATUSES.includes(statuses[key])) continue;
      pendingStops += 1;
      statuses[key] = 'not_delivered';
      notes[key] = MANUAL_FINISH_REASON;
      times[key] = now;
      const id = String(order.id);
      if (order.source === 'shopify') {
        await client.query(
          `UPDATE shopify_orders
              SET crm_status = 'no_entregado', last_attempt_status = 'sin_resolver',
                  last_attempt_at = COALESCE(last_attempt_at, NOW()), delivery_note = $3,
                  updated_at = NOW()
            WHERE organization_id = $1 AND shopify_order_id = $2
              AND crm_status IN ('asignado_ruta', 'en_camino') AND delivered_at IS NULL`,
          [req.orgId, id, MANUAL_FINISH_REASON]
        );
      } else if (order.source === 'bot' && /^\d+$/.test(id)) {
        await client.query(
          `UPDATE orders
              SET status = 'no_entregado', last_attempt_status = 'sin_resolver',
                  last_attempt_at = COALESCE(last_attempt_at, NOW()), delivery_note = $3,
                  updated_at = NOW()
            WHERE organization_id = $1 AND id = $2
              AND status IN ('asignado_ruta', 'en_camino') AND delivered_at IS NULL`,
          [req.orgId, Number(id), MANUAL_FINISH_REASON]
        );
      }
    }

    const { rows: [updated] } = await client.query(
      `UPDATE delivery_routes
          SET stop_statuses = $3::jsonb, stop_notes = $4::jsonb, stop_times = $5::jsonb,
              status = 'completed', completed_at = COALESCE(completed_at, NOW())
        WHERE id = $1 AND organization_id = $2
        RETURNING *`,
      [routeId, req.orgId, JSON.stringify(statuses), JSON.stringify(notes), JSON.stringify(times)]
    );
    await client.query('COMMIT');
    res.json({ success: true, route: updated, pendingStops });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'No se pudo terminar la ruta' });
  } finally {
    client?.release();
  }
});

// ��� ADMIN: Devolver los pedidos de una ruta cancelada a "por despachar" ���
//
// POST /api/delivery/routes/:id/release
//
// Para rutas ya canceladas cuyos pedidos quedaron atascados en preparaci�n o 'en_camino'
// (antes de que el cancelar los devolviera solo). Los devuelve a
// 'por_despachar' para que reaparezcan en Despachos. No toca los entregados.
router.post('/routes/:id/release', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const { id } = req.params;
  const pool = getPool();
  try {
    const { rows: [route] } = await pool.query(
      `SELECT orders FROM delivery_routes WHERE id = $1 AND organization_id = $2`,
      [parseInt(id), req.orgId]
    );
    if (!route) return res.status(404).json({ success: false, error: 'Ruta no encontrada' });
    const orders = Array.isArray(route.orders) ? route.orders : JSON.parse(route.orders || '[]');
    const restored_count = await releaseOrdersFromRoute(pool, req.orgId, orders);
    res.json({ success: true, restored: restored_count });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ��� ADMIN: Agregar pedidos a una ruta ya creada �����������������������������
//
// POST /api/delivery/routes/:id/orders   body: { orders: [ {source,id,...} ] }
//
// Las adiciones a una ruta activa se revisan aparte del checklist inicial.
router.post('/routes/:id/orders', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const pool = getPool();
  let client;
  const { orders } = req.body;
  if (!Array.isArray(orders) || orders.length === 0)
    return res.status(400).json({ success: false, error: 'No hay pedidos para agregar' });
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: [route] } = await client.query(
      `SELECT * FROM delivery_routes WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [parseInt(req.params.id), req.orgId]
    );
    if (!route) throw Object.assign(new Error('Ruta no encontrada'), { status: 404 });
    if (['completed', 'cancelled'].includes(route.status))
      throw Object.assign(new Error('No se pueden agregar pedidos a una ruta cerrada. Crea una ruta nueva.'), { status: 400 });

    const cur      = Array.isArray(route.orders) ? route.orders : JSON.parse(route.orders || '[]');
    const curStops = Array.isArray(route.optimized_route) ? route.optimized_route : JSON.parse(route.optimized_route || '[]');
    const existing = new Set(cur.map(o => `${o.source}_${o.id}`));
    const toAdd    = dedupeOrders(orders).filter(o => !existing.has(`${o.source}_${o.id}`));
    if (!toAdd.length) {
      await client.query('COMMIT');
      return res.json({ success: true, added: 0, route });
    }

    await lockDeliveryAssignments(client, req.orgId, toAdd);
    const eligible = await partitionDispatchable(client, req.orgId, toAdd);
    if (eligible.skip.length) {
      throw Object.assign(new Error('Hay pedidos que no se pueden despachar hoy. Actualiza la lista de pedidos.'), { status: 400, skipped: eligible.skip });
    }

    const currentPending = cur.filter(order => !RESOLVED_STOP_STATUSES.includes(route.stop_statuses?.[orderKey(order)]));
    const hydratedToAdd = await includeCustomerOrders(client, req.orgId, eligible.keep, currentPending);
    await rejectOtherDeliveryVisits(client, req.orgId, hydratedToAdd, route.id);
    const served = new Set(cur.filter(order => RESOLVED_STOP_STATUSES.includes(route.stop_statuses?.[orderKey(order)]))
      .map(customerKey).filter(Boolean));
    if (hydratedToAdd.some(order => served.has(customerKey(order)))) {
      throw Object.assign(new Error('Ese cliente ya fue atendido en esta ruta. Coordina el siguiente despacho para otro d�a.'), { status: 409 });
    }
    const routeStarted = route.status === 'in_progress';
    const newOrders = routeStarted ? [...cur, ...hydratedToAdd] : prioritizeOrders([...cur, ...hydratedToAdd]);
    const baseStops = curStops.length ? curStops : cur.map((o, i) => ({ ...o, stopNumber: i + 1 }));
    const orderedStops = routeStarted ? [...baseStops, ...hydratedToAdd] : prioritizeOrders([...baseStops, ...hydratedToAdd]);
    const newStops = groupDeliveryOrders(orderedStops).flatMap((visit, index) =>
      visit.map(order => ({ ...order, stopNumber: index + 1 })));
    const nextChecklist = routeStarted || route.status === 'sent'
      ? addLoadExtras(route.load_checklist, hydratedToAdd.map(orderKey), randomUUID())
      : {};

    await client.query(
      `UPDATE delivery_routes
          SET orders = $3, optimized_route = $4, load_checklist = $5::jsonb
        WHERE id = $1 AND organization_id = $2`,
      [route.id, req.orgId, JSON.stringify(newOrders), JSON.stringify(newStops), JSON.stringify(nextChecklist)]
    );

    if (route.status === 'sent') await reserveOrdersForRoute(client, req.orgId, hydratedToAdd, route.id, route.driver_user_id);
    if (routeStarted) await markOrdersEnRoute(client, req.orgId, hydratedToAdd);

    const { rows: [updated] } = await client.query(
      `SELECT * FROM delivery_routes WHERE id = $1 AND organization_id = $2`,
      [route.id, req.orgId]
    );
    await client.query('COMMIT');
    console.log(`[Delivery/routes ADD] ? ${toAdd.length} pedido(s) agregados a ruta ${route.id} (${route.status})`);
    if (['sent', 'in_progress'].includes(route.status)) {
      const added = hydratedToAdd.length;
      notifyAssignedDriver(req.orgId, updated, `${updated.name || 'Tu ruta'} fue actualizada con ${added} pedido${added === 1 ? '' : 's'}. Revisa la carga adicional en Despachos.`);
    }
    res.json({ success: true, added: hydratedToAdd.length, checklistInvalidated: nextChecklist.__invalidated === true, route: updated });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('[Delivery/routes ADD]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.message, ...(err.skipped ? { skipped: err.skipped } : {}) });
  } finally {
    client?.release();
  }
});

// ��� ADMIN: Eliminar ruta borrador �������������������������������������������

async function removeOrderFromDeliveryRoute(req, res) {
  const routeId = req.params.id === undefined ? null : Number(req.params.id);
  const { stopKey } = req.params;
  if ((routeId !== null && (!Number.isSafeInteger(routeId) || routeId <= 0)) || !/^(bot|shopify)_\d+$/.test(stopKey)) {
    return res.status(400).json({ success: false, error: 'La ruta o el pedido indicado no es v�lido' });
  }
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    const { rows: [route, duplicate] } = routeId !== null
      ? await client.query(
        `SELECT id, status, orders, optimized_route, stop_statuses, load_checklist
           FROM delivery_routes WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
        [routeId, req.orgId]
      )
      : await client.query(
        `SELECT id, status, orders, optimized_route, stop_statuses, load_checklist
           FROM delivery_routes
          WHERE organization_id = $1 AND status = 'sent'
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(orders) AS member
               WHERE member->>'source' = $2 AND member->>'id' = $3
            )
          ORDER BY id LIMIT 2 FOR UPDATE`,
        [req.orgId, ...stopKey.split('_')]
      );
    if (!route) throw Object.assign(new Error('El pedido no est� en una ruta disponible para quitarlo'), { status: 404 });
    if (duplicate) throw Object.assign(new Error('El pedido figura en m�s de una ruta. Revisa la asignaci�n en Repartos.'), { status: 409 });
    if (!['draft', 'sent'].includes(route.status)) {
      throw Object.assign(new Error('Solo se pueden quitar pedidos antes de iniciar el reparto'), { status: 409 });
    }
    const orders = jsonList(route.orders);
    const target = orders.find(order => orderKey(order) === stopKey);
    if (!target) throw Object.assign(new Error('El pedido ya no pertenece a la ruta'), { status: 404 });
    if ((jsonObject(route.stop_statuses)[stopKey] || 'pending') !== 'pending') {
      throw Object.assign(new Error('Este pedido ya fue atendido'), { status: 409 });
    }
    const remainingOrders = orders.filter(order => orderKey(order) !== stopKey);
    if (!remainingOrders.length) {
      throw Object.assign(new Error('Para quitar el �ltimo pedido, cancela la ruta desde Repartos'), { status: 409 });
    }

    const remainingStops = jsonList(route.optimized_route).filter(stop => orderKey(stop) !== stopKey);
    const optimized = groupDeliveryOrders(remainingStops).flatMap((visit, index) =>
      visit.map(stop => ({ ...stop, stopNumber: index + 1 })));
    if (route.status === 'sent') {
      await lockDeliveryAssignments(client, req.orgId, [target]);
      const released = await releaseOrdersFromRoute(client, req.orgId, [target]);
      if (released !== 1) {
        throw Object.assign(new Error('El estado del pedido cambi�. Actualiza la ruta e intenta nuevamente.'), { status: 409 });
      }
    }
    const { [stopKey]: removedExtra, ...extras } = routeLoadExtras(route.load_checklist);
    const checklist = removedExtra ? { ...route.load_checklist } : {};
    if (Object.keys(extras).length) checklist.__routeLoadExtras = extras;
    else delete checklist.__routeLoadExtras;

    await client.query(
      `UPDATE delivery_routes
          SET orders = $3::jsonb, optimized_route = $4::jsonb, load_checklist = $5::jsonb,
              maps_url = NULL, total_distance = NULL, total_duration = NULL
        WHERE id = $1 AND organization_id = $2`,
      [route.id, req.orgId, JSON.stringify(remainingOrders), JSON.stringify(optimized), JSON.stringify(checklist)]
    );
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client?.release();
  }
}

const requireRouteOrderRemovalRole = requireRole('owner', 'admin', 'supervisor', 'coordinador');
router.delete('/routes/:id/orders/:stopKey', requireRouteOrderRemovalRole, removeOrderFromDeliveryRoute);
router.delete('/orders/:stopKey/route', requireRouteOrderRemovalRole, removeOrderFromDeliveryRoute);

router.delete('/routes/:id', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const pool = getPool();
  try {
    const { rows: [r] } = await pool.query(
      `SELECT status FROM delivery_routes WHERE id = $1 AND organization_id = $2`,
      [parseInt(req.params.id), req.orgId]
    );
    if (!r) return res.status(404).json({ success: false, error: 'Ruta no encontrada' });
    if (r.status !== 'draft')
      return res.status(400).json({ success: false, error: 'Solo se pueden eliminar rutas en borrador' });
    await pool.query(`DELETE FROM delivery_routes WHERE id = $1`, [parseInt(req.params.id)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ��� REPARTIDOR: Actualizar estado de una parada �����������������������������

function cleanAddressPayload(body) {
  if (body?.coordinates !== undefined) {
    const text = typeof body.coordinates === 'string' && body.coordinates.length <= 100 ? body.coordinates.trim() : '';
    // Maps copies dot decimals separated by a comma. Also accept Chilean
    // decimal commas when the two numbers are separated by a space or semicolon.
    const pair = text.match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/)
      || text.match(/^([+-]?\d+(?:[.,]\d+)?)\s*(?:;|\s)\s*([+-]?\d+(?:[.,]\d+)?)$/);
    const point = pair && { lat: Number(pair[1].replace(',', '.')), lng: Number(pair[2].replace(',', '.')) };
    if (!deliveryGeocoding.validPoint(point)) {
      throw Object.assign(new Error('Ingresa latitud y longitud v�lidas, por ejemplo -29.905, -71.251.'), { status: 400 });
    }
    return { point, ...addressDetails(body) };
  }
  const address = typeof body?.address === 'string' ? body.address.trim() : '';
  const city = typeof body?.city === 'string' ? body.city.trim() : '';
  if (!address || address.length > 300) {
    throw Object.assign(new Error('La direcci�n es requerida y no puede superar 300 caracteres'), { status: 400 });
  }
  if (city.length > 100) throw Object.assign(new Error('La ciudad no puede superar 100 caracteres'), { status: 400 });
  return { address, city, ...addressDetails(body), fullAddress: [address, city].filter(Boolean).join(', ') };
}

function contactPhoneVariants(phone) {
  const clean = String(phone || '').replace(/\s+/g, '');
  return [...new Set([
    clean,
    clean.startsWith('56') ? clean.slice(2) : null,
    clean.startsWith('9') && clean.length === 9 ? `56${clean}` : null,
    !clean.startsWith('+') && clean.startsWith('56') ? `+${clean}` : null,
  ].filter(Boolean))];
}

async function updateStoredOrderAddress(client, { source, orderId, orgId, address, city, address2, addressDescription, point, updateContact, routeId = null }) {
  let row;
  // A pin belongs to this delivery. Editing only its coordinates must preserve
  // the original street, apartment, contact details and provider payload.
  const pin = point ? JSON.stringify(point) : null;
  const details = addressDetails({ address2, addressDescription });
  const patch = { ...(point ? {} : { address, city }), ...details };
  if (source === 'bot') {
    const numericId = Number(orderId);
    if (!Number.isInteger(numericId) || numericId <= 0) throw Object.assign(new Error('Pedido inv�lido'), { status: 400 });
    let priorAddress;
    if (Object.keys(patch).length) {
      const existing = await client.query('SELECT shipping_address FROM orders WHERE id = $1 AND organization_id = $2 FOR UPDATE', [numericId, orgId]);
      priorAddress = existing.rows[0]?.shipping_address;
    }
    ({ rows: [row] } = await client.query(
      `UPDATE orders
          SET shipping_address = COALESCE($1, shipping_address), manual_delivery_point = $4,
              delivery_modified = CASE WHEN $4::jsonb IS NULL THEN TRUE ELSE delivery_modified END, updated_at = NOW()
        WHERE id = $2 AND organization_id = $3
        RETURNING id, customer_phone, customer_name, shipping_address, manual_delivery_point`,
      [Object.keys(patch).length ? JSON.stringify({ ...shippingObject(priorAddress), ...patch }) : null, numericId, orgId, pin]
    ));
  } else if (source === 'shopify') {
    ({ rows: [row] } = await client.query(
      `UPDATE shopify_orders
          SET shipping_address1 = CASE WHEN $5::jsonb IS NULL THEN $1 ELSE shipping_address1 END,
              shipping_city = CASE WHEN $5::jsonb IS NULL THEN $2 ELSE shipping_city END,
              shipping_address2 = COALESCE($6, shipping_address2), shipping_address_description = COALESCE($7, shipping_address_description),
              manual_delivery_point = $5,
              delivery_modified = CASE WHEN $5::jsonb IS NULL THEN TRUE ELSE delivery_modified END, synced_at = NOW()
        WHERE shopify_order_id = $3 AND organization_id = $4
        RETURNING shopify_order_id AS id, customer_phone, customer_name, raw_json, shipping_address1,
                  shipping_address2, shipping_address_description, shipping_city, manual_delivery_point`,
      [address ?? null, city || null, String(orderId), orgId, pin, address2 ?? null, addressDescription ?? null]
    ));
  } else if (source === 'return') {
    const result = await client.query(
      `UPDATE order_returns
          SET customer = CASE WHEN $3::jsonb IS NULL THEN customer ELSE jsonb_set(customer, '{address}', (CASE
              WHEN jsonb_typeof(customer->'address') IS DISTINCT FROM 'object' THEN jsonb_build_object('address', customer->>'address')
              WHEN $3::jsonb ? 'address' AND COALESCE(customer->'address'->>'address', customer->'address'->>'address1', '') <> $3::jsonb->>'address'
                THEN (customer->'address') - 'address2' - 'addressDescription'
              ELSE customer->'address' END) || $3::jsonb) END,
              manual_delivery_point = $4, updated_at = NOW()
        WHERE organization_id = $1 AND id = $2 AND route_id IS NOT DISTINCT FROM $5::int
          AND (status IN ('approved','scheduled') OR ($5 IS NOT NULL AND status = 'in_progress'))`,
      [orgId, orderId, Object.keys(patch).length ? JSON.stringify(patch) : null, pin, routeId]
    );
    if (!result.rowCount) throw Object.assign(new Error('El cambio o devoluci�n ya no est� disponible para reparto'), { status: 409 });
    return;
  } else {
    throw Object.assign(new Error('Solo se puede corregir la direcci�n de pedidos'), { status: 400 });
  }
  if (!row) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
  if (routeId !== null) {
    await saveMissingCustomerLocation(client, orgId, source, row);
  } else if (!point && updateContact && row.customer_phone) {
    const variants = contactPhoneVariants(row.customer_phone);
    await client.query(
      `UPDATE contacts
          SET address1 = $3, address = $3, city = $4, address2 = COALESCE($5, address2), address_description = COALESCE($6, address_description), updated_at = NOW()
        WHERE organization_id = $1 AND phone = ANY($2::text[])`,
      [orgId, variants, address, city || null, address2 ?? null, addressDescription ?? null]
    );
  }
  return row;
}

async function correctedStop(orgId, stop, addressData) {
  const { point, ...address } = addressData;
  const next = { ...stop, ...address, manualLocation: !!point };
  const location = point || (await geocodeMany(orgId, [address.fullAddress], true))[addressKey(address.fullAddress)];
  next.lat = location?.lat ?? null;
  next.lng = location?.lng ?? null;
  const config = await getDispatchCoverage(orgId);
  next.coverage = dispatchCoverage.classify(next, config);
  return next;
}

// Correcci�n previa al reparto desde el panel web. El backend vuelve a validar
// organizaci�n, origen e identificador; la interfaz no concede este permiso.
router.patch('/orders/address', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  let client;
  try {
    const source = String(req.body?.source || '');
    const orderId = req.body?.id;
    const addressData = cleanAddressPayload(req.body);
    const stop = await correctedStop(req.orgId, { source, id: orderId }, addressData);
    client = await getPool().connect();
    await client.query('BEGIN');
    await updateStoredOrderAddress(client, {
      source, orderId, orgId: req.orgId, ...addressData, updateContact: req.body?.updateContact === true,
    });
    await client.query('COMMIT');
    res.json({ success: true, stop });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client?.release();
  }
});

// El repartidor puede corregir una parada de SU ruta activa. La actualizaci�n
// se aplica al pedido real y a ambas copias JSON de la ruta, con auditor�a.
router.patch('/routes/:id/stops/address', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  const stopKey = req.body?.stopKey;
  if (!stopKey || typeof stopKey !== 'string') return res.status(400).json({ success: false, error: 'Falta stopKey en el body' });
  let client;
  try {
    const addressData = cleanAddressPayload(req.body);
    const [source, orderId] = splitStopKey(stopKey);
    const allowedStatuses = req.role === 'repartidor' ? ['sent', 'in_progress'] : EDITABLE_DELIVERY_ROUTE_STATUSES;
    const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
    const { rows: [visibleRoute] } = await getPool().query(
      `SELECT status, orders, optimized_route
         FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)`,
      [Number(req.params.id), req.orgId, driverScope]
    );
    if (!visibleRoute) throw Object.assign(new Error('Ruta no encontrada o no asignada a ti'), { status: 404 });
    if (!allowedStatuses.includes(visibleRoute.status)) {
      throw Object.assign(new Error('La ruta ya no admite cambios de ubicaci�n'), { status: 409 });
    }
    if (![...jsonList(visibleRoute.optimized_route), ...jsonList(visibleRoute.orders)].some(stop => orderKey(stop) === stopKey)) {
      throw Object.assign(new Error('El pedido no pertenece a la ruta'), { status: 404 });
    }
    const freshStop = await correctedStop(req.orgId, { source, id: orderId }, addressData);

    client = await getPool().connect();
    await client.query('BEGIN');
    const { rows: [route] } = await client.query(
      `SELECT id, status, orders, optimized_route, stop_statuses
         FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
        FOR UPDATE`,
      [Number(req.params.id), req.orgId, driverScope]
    );
    if (!route) throw Object.assign(new Error('Ruta no encontrada o no asignada a ti'), { status: 404 });
    if (!allowedStatuses.includes(route.status)) {
      throw Object.assign(new Error('La ruta ya no admite cambios de ubicaci�n'), { status: 409 });
    }
    const orders = jsonList(route.orders);
    const optimized = jsonList(route.optimized_route);
    const current = [...optimized, ...orders].find(stop => orderKey(stop) === stopKey);
    if (!current) throw Object.assign(new Error('El pedido no pertenece a la ruta'), { status: 404 });
    if (RESOLVED_STOP_STATUSES.includes(route.stop_statuses?.[stopKey])) {
      throw Object.assign(new Error('Esta parada ya fue atendida'), { status: 409 });
    }
    let updatedStop = { ...current, ...freshStop };
    const replace = stop => orderKey(stop) === stopKey ? { ...stop, ...freshStop } : stop;

    await updateStoredOrderAddress(client, {
      source, orderId, orgId: req.orgId, routeId: route.id, ...addressData,
    });
    const audit = JSON.stringify({
      [stopKey]: { address: updatedStop.address, city: updatedStop.city, ...addressDetails(updatedStop), lat: freshStop.lat, lng: freshStop.lng,
        manualLocation: freshStop.manualLocation, changedAt: new Date().toISOString(), changedBy: req.userId, role: req.role },
    });
    await client.query(
      `UPDATE delivery_routes
          SET orders = $3::jsonb,
              optimized_route = $4::jsonb,
              maps_url = NULL, total_distance = NULL, total_duration = NULL,
              stop_address_updates = COALESCE(stop_address_updates, '{}'::jsonb) || $5::jsonb
        WHERE id = $1 AND organization_id = $2`,
      [route.id, req.orgId, JSON.stringify(orders.map(replace)), JSON.stringify(optimized.map(replace)), audit]
    );
    await client.query('COMMIT');
    client.release();
    client = null;

    let optimization;
    try {
      if (!validGeoPoint(updatedStop)) {
        throw new Error('Marca el punto exacto en el mapa para recalcular esta ruta.');
      }
      optimization = await reoptimizeDeliveryRoute(req.orgId, route.id, driverScope);
      updatedStop = optimization.route.optimized_route.find(stop => orderKey(stop) === stopKey) || updatedStop;
    } catch (error) {
      optimization = { optimized: false, error: error.message };
    }
    res.json({ success: true, stop: updatedStop, optimization });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client?.release();
  }
});
//
// Dos formas de llamarlo:
//   PATCH /routes/:id/stops            body: { stopKey, status, paymentMethod? }   usar esta
//   PATCH /routes/:id/stops/:stopKey   body: { status, paymentMethod? }            legacy
//
// La variante con el stopKey en la URL no sirve para pedidos Shopify: sus IDs
// son GIDs con barras ("gid://shopify/Order/123"), y Express no matchea
// ":stopKey" cuando el valor contiene "/". Por eso la app manda el stopKey en
// el body. La ruta legacy queda para los pedidos del bot ("bot_12").

router.patch('/routes/:id/stops', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), (req, res) => {
  const stopKey = req.body?.stopKey;
  if (!stopKey || typeof stopKey !== 'string')
    return res.status(400).json({ success: false, error: 'Falta stopKey en el body' });
  return applyStopUpdate(req, res, req.params.id, stopKey);
});

router.patch('/routes/:id/stops/:stopKey', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), (req, res) => {
  return applyStopUpdate(req, res, req.params.id, req.params.stopKey);
});

/** Separa "shopify_gid://shopify/Order/1" en ['shopify', 'gid://shopify/Order/1']. */
function splitStopKey(stopKey) {
  const i = stopKey.indexOf('_');
  if (i === -1) return [stopKey, ''];
  return [stopKey.slice(0, i), stopKey.slice(i + 1)];
}

function parseStoredItems(value) {
  try {
    const parsed = Array.isArray(value) ? value : JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function splitPartialItems(rawItems, deliveredQuantities, orderTotal) {
  if (!Array.isArray(deliveredQuantities) || deliveredQuantities.length !== rawItems.length || rawItems.length === 0 || rawItems.length > 100) {
    throw Object.assign(new Error('Indica la cantidad entregada de cada producto.'), { status: 400 });
  }

  const deliveredItems = [];
  const pendingItems = [];
  let orderedUnits = 0;
  let deliveredUnits = 0;
  let orderedSubtotal = 0;
  let deliveredSubtotal = 0;

  rawItems.forEach((item, index) => {
    const ordered = Number(item?.quantity);
    const delivered = Number(deliveredQuantities[index]);
    const price = Number(item?.price) || 0;
    if (!Number.isSafeInteger(ordered) || ordered <= 0 || ordered > 1000 ||
        !Number.isSafeInteger(delivered) || delivered < 0 || delivered > ordered ||
        !Number.isFinite(price) || price < 0) {
      throw Object.assign(new Error('Las cantidades de la entrega parcial no son v�lidas.'), { status: 400 });
    }
    orderedUnits += ordered;
    deliveredUnits += delivered;
    orderedSubtotal += ordered * price;
    deliveredSubtotal += delivered * price;
    if (delivered > 0) deliveredItems.push({ ...item, quantity: delivered });
    if (ordered - delivered > 0) pendingItems.push({ ...item, quantity: ordered - delivered });
  });

  if (!deliveredItems.length || !pendingItems.length) {
    throw Object.assign(new Error('Una entrega parcial debe dejar al menos un producto entregado y uno pendiente.'), { status: 400 });
  }

  const cleanOrderTotal = Math.max(0, Math.round(Number(orderTotal) || 0));
  const ratio = orderedSubtotal > 0
    ? deliveredSubtotal / orderedSubtotal
    : deliveredUnits / orderedUnits;
  const deliveredTotal = Math.max(0, Math.min(cleanOrderTotal, Math.round(cleanOrderTotal * ratio)));
  return {
    orderedItems: rawItems,
    deliveredItems,
    pendingItems,
    deliveredTotal,
    pendingTotal: cleanOrderTotal - deliveredTotal,
  };
}

async function createPartialRemainder(client, { orgId, routeId, stopKey, source, sourceId, order, split, deliverDate }) {
  let conversationId = source === 'bot' ? order.conversation_id : null;
  if (!conversationId && order.customer_phone) {
    const phone = String(order.customer_phone).replace(/\D/g, '');
    const { rows: [conversation] } = await client.query(
      `SELECT id FROM conversations
        WHERE organization_id = $1
          AND regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g') = $2
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 1`,
      [orgId, phone]
    );
    conversationId = conversation?.id || null;
  }

  const shippingAddress = source === 'bot'
    ? (split.pendingDeliveryFee == null ? order.shipping_address
      : JSON.stringify(withOrderDeliveryFee(order.shipping_address, split.pendingDeliveryFee, split.pendingTotal)))
    : JSON.stringify(shopifyAddress(order));
  const prepaid = orderIsPaid(source, order);
  const parentLabel = source === 'bot'
    ? crmOrderLabel(sourceId)
    : (normalizeOrderLabel(order.shopify_name, 'shopify', sourceId) || String(sourceId));
  const deliveryNote = `Saldo pendiente de entrega parcial de ${parentLabel}`;
  const { rows: [created] } = await client.query(
    `INSERT INTO orders
       (conversation_id, organization_id, items, customer_name, customer_phone,
        shipping_address, total_price, status, notes, delivery_date, delivery_note,
        partial_parent_source, partial_parent_id, partial_origin_route_id, partial_origin_stop_key, manual_delivery_point)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$9,$11,$12,$13,$14,$15)
     ON CONFLICT (organization_id, partial_origin_route_id, partial_origin_stop_key)
       WHERE partial_origin_route_id IS NOT NULL AND partial_origin_stop_key IS NOT NULL
     DO NOTHING
     RETURNING id`,
    [
      conversationId, orgId, JSON.stringify(split.pendingItems), order.customer_name || null,
      order.customer_phone || null, shippingAddress || null, String(split.pendingTotal),
      prepaid ? 'paid' : 'por_despachar', deliveryNote, deliverDate,
      source, String(sourceId), Number(routeId), stopKey, order.manual_delivery_point || null,
    ]
  );
  if (created) return created.id;
  const { rows: [existing] } = await client.query(
    `SELECT id FROM orders
      WHERE organization_id = $1 AND partial_origin_route_id = $2 AND partial_origin_stop_key = $3`,
    [orgId, Number(routeId), stopKey]
  );
  if (!existing) throw new Error('No se pudo crear el saldo pendiente de la entrega parcial');
  return existing.id;
}

/**
 * Suma la venta extra del repartidor al pedido: agrega los �tems, recalcula el
 * total y marca delivery_modified. Es idempotente: los �tems agregados se marcan
 * con _deliveryExtra, as� que reenviar la parada reemplaza los extras anteriores
 * en vez de duplicarlos. No sincroniza con Shopify (es la copia local del CRM).
 */
async function applyExtraToOrder(pool, source, orderId, orgId, extras) {
  if (!extras || !extras.length) return;
  const isShopify = source === 'shopify';
  const table = isShopify ? 'shopify_orders' : 'orders';
  const idCol = isShopify ? 'shopify_order_id' : 'id';
  const idVal = isShopify ? orderId : parseInt(orderId);

  const { rows: [row] } = await pool.query(
    `SELECT items, total_price FROM ${table} WHERE ${idCol} = $1 AND organization_id = $2`,
    [idVal, orgId]
  );
  if (!row) return;

  let items = [];
  try {
    items = Array.isArray(row.items) ? row.items
          : (typeof row.items === 'string' ? JSON.parse(row.items || '[]') : (row.items || []));
  } catch { items = []; }
  if (!Array.isArray(items)) items = [];

  const sum = arr => arr.reduce((s, e) => s + (Number(e.price) || 0) * (Number(e.quantity) || 0), 0);
  const priorExtras = items.filter(it => it && it._deliveryExtra);
  const baseItems   = items.filter(it => !(it && it._deliveryExtra));
  const baseTotal   = (parseFloat(row.total_price) || 0) - sum(priorExtras);

  const newExtraItems = extras.map(e => ({
    name: e.name, title: e.name, quantity: e.quantity, price: e.price, _deliveryExtra: true,
  }));
  const newItems = [...baseItems, ...newExtraItems];
  const newTotal = baseTotal + sum(newExtraItems);
  const itemsParam = JSON.stringify(newItems);

  if (isShopify) {
    await pool.query(
      `UPDATE shopify_orders SET items = $1::jsonb, total_price = $2, delivery_modified = TRUE
        WHERE shopify_order_id = $3 AND organization_id = $4`,
      [itemsParam, newTotal, idVal, orgId]
    );
  } else {
    await pool.query(
      `UPDATE orders SET items = $1, total_price = $2, delivery_modified = TRUE, updated_at = NOW()
        WHERE id = $3 AND organization_id = $4`,
      [itemsParam, String(Math.round(newTotal)), idVal, orgId]
    );
  }
}

async function applyReturnRouteStop(client, { owned, routeId, stopKey, returnId, orgId, userId, status, paymentMethod, note, deliverDate }) {
  const { rows: [row] } = await client.query(
    'SELECT * FROM order_returns WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [Number(returnId), orgId]
  );
  if (!row || Number(row.route_id) !== Number(routeId)) {
    throw Object.assign(new Error('La devoluci�n ya no pertenece a esta ruta'), { status: 409 });
  }

  let returnStatus = row.status;
  let inventoryStatus = row.inventory_status;
  let assigned = row.driver_user_id;
  let scheduledDate = row.scheduled_date;
  let linkedRouteId = row.route_id;
  let confirmMoney = false;
  let action = 'route_update';

  if (status === 'entregado') {
    if (!['scheduled', 'in_progress'].includes(row.status)) {
      throw Object.assign(new Error('La devoluci�n cambi� de estado. Actualiza la ruta.'), { status: 409 });
    }
    if (row.money_method === 'efectivo' && paymentMethod !== 'efectivo') {
      const verb = row.money_direction === 'refund' ? 'devoluci�n' : 'cobro';
      throw Object.assign(new Error(`Confirma el ${verb} en efectivo seleccionando Efectivo.`), { status: 400 });
    }
    confirmMoney = row.money_method === 'efectivo';
    inventoryStatus = row.pickup_required ? 'pending_review' : 'not_received';
    returnStatus = row.money_amount > 0 && !confirmMoney ? 'review' : 'resolved';
    action = 'complete';
  } else if (status === 'postponed') {
    if (!deliverDate) throw Object.assign(new Error('Indica la nueva fecha del cambio o devoluci�n.'), { status: 400 });
    returnStatus = 'scheduled';
    scheduledDate = deliverDate;
    linkedRouteId = null;
    action = 'postpone';
  } else if (status === 'cancelled') {
    returnStatus = 'cancelled';
    linkedRouteId = null;
    action = 'cancel';
  } else if (status === 'not_delivered') {
    returnStatus = 'approved';
    assigned = null;
    scheduledDate = null;
    linkedRouteId = null;
    action = 'incident';
  }

  if (confirmMoney && row.money_amount > 0) {
    await client.query(
      `INSERT INTO return_money_movements(return_id,organization_id,method,amount,recorded_by)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT(return_id) DO NOTHING`,
      [row.id, orgId, row.money_method, row.money_direction === 'refund' ? -row.money_amount : row.money_amount, userId]
    );
  }

  const event = {
    action, status: returnStatus, userId, at: new Date().toISOString(), note,
    driverId: assigned, scheduledDate, inventoryStatus,
    pickedUp: status === 'entregado' && row.pickup_required,
    replaced: status === 'entregado' && !!row.replacement_description,
    moneyConfirmed: confirmMoney,
    routeId: Number(routeId),
  };
  await client.query(
    `UPDATE order_returns
        SET status=$3, inventory_status=$4, driver_user_id=$5, scheduled_date=$6,
            route_id=$7, money_confirmed=money_confirmed OR $8,
            events=events || $9::jsonb, updated_at=NOW()
      WHERE id=$1 AND organization_id=$2`,
    [row.id, orgId, returnStatus, inventoryStatus, assigned, scheduledDate, linkedRouteId, confirmMoney, JSON.stringify([event])]
  );

  const noteJson = note ? JSON.stringify({ [stopKey]: note }) : '{}';
  const { rows: [route] } = await client.query(
    `UPDATE delivery_routes
        SET stop_statuses = stop_statuses || jsonb_build_object($1::text, $2::text),
            stop_notes = COALESCE(stop_notes, '{}'::jsonb) || $3::jsonb,
            stop_times = COALESCE(stop_times, '{}'::jsonb) || jsonb_build_object($1::text, to_jsonb(NOW()))
      WHERE id=$4 AND organization_id=$5
      RETURNING stop_statuses, orders`,
    [stopKey, status, noteJson, Number(routeId), orgId]
  );
  if (!route) throw new Error('Ruta no encontrada');
  const statuses = route.stop_statuses || {};
  const terminal = ['entregado', 'cancelled', 'postponed', 'not_delivered'];
  const members = jsonList(route.orders);
  const allDone = members.length > 0 && members.every(stop => terminal.includes(statuses[orderKey(stop)]));
  if (allDone) {
    await client.query('UPDATE delivery_routes SET status = $2, completed_at = NOW() WHERE id = $1', [Number(routeId), 'completed']);
  }
  return { route, allDone };
}

async function applyStopUpdate(req, res, id, stopKey) {
  const { status, paymentMethod: requestedPayment, paymentCashAmount, paymentTransferAmount, note, extras, deliverAfter, deliveredQuantities } = req.body;
  let cleanNote = typeof note === 'string' ? note.trim().slice(0, 500) : '';
  // Reprogramado: el cliente pidi� que se le entregue otro d�a.
  const needsDeliveryDate = status === 'postponed' || status === 'partial';
  const deliverDate = needsDeliveryDate ? businessDate.toISODate(deliverAfter) : null;
  if (needsDeliveryDate && (!deliverDate || deliverDate < businessDate.todayISOChile()))
    return res.status(400).json({ success: false, error: 'Indica una fecha v�lida, desde hoy, para entregar lo pendiente.' });
  if (deliverDate) {
    const [y, m, d] = deliverDate.split('-');
    const prefix = status === 'partial' ? `?? Entrega parcial; saldo para el ${d}/${m}` : `?? Reprogramado para el ${d}/${m}`;
    cleanNote = `${prefix}${cleanNote ? ` - ${cleanNote}` : ''}`.slice(0, 500);
  }
  // Venta extra del repartidor (bandejas extras). No toca el pedido original:
  // se guarda en stop_extras y suma al total a cobrar de esa entrega.
  const cleanExtras = Array.isArray(extras)
    ? extras.map(e => ({
        name:     String(e?.name || '').slice(0, 120),
        quantity: Math.max(0, parseInt(e?.quantity) || 0),
        price:    Math.max(0, Math.round(parseFloat(e?.price) || 0)),
      })).filter(e => e.name && e.quantity > 0).slice(0, 30)
    : [];
  let pool;
  let committed = false;

  const VALID = ['entregado', 'partial', 'cancelled', 'pending', 'postponed', 'not_delivered'];
  if (!VALID.includes(status))
    return res.status(400).json({ success: false, error: `Estado inv�lido. Opciones: ${VALID.join(', ')}` });
  if (['cancelled', 'not_delivered'].includes(status) && !cleanNote)
    return res.status(400).json({ success: false, error: 'Indica el motivo para cerrar esta parada' });

  const VALID_PAYMENT = ['efectivo', 'transferencia', 'mixto', 'otro'];
  if (requestedPayment && !VALID_PAYMENT.includes(requestedPayment))
    return res.status(400).json({ success: false, error: `Medio de pago inv�lido. Opciones: ${VALID_PAYMENT.join(', ')}` });

  // Un repartidor solo puede tocar rutas asignadas a �l (o sin asignar).
  // Admin/supervisor pueden corregir cualquier ruta desde la web.
  const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;

  try {
    pool = await getPool().connect();
    await pool.query('BEGIN');
    const { rows: [owned] } = await pool.query(
      "SELECT * FROM delivery_routes WHERE id = $1 AND organization_id = $2 AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL) FOR UPDATE",
      [Number(id), req.orgId, driverScope]);
    if (!owned) throw Object.assign(new Error('Ruta no encontrada o no asignada a ti'), { status: 404 });
    if (owned.status !== 'in_progress') throw Object.assign(new Error('Completa la consolidaci�n de carga e inicia la ruta antes de atender pedidos'), { status: 409 });
    const members = Array.isArray(owned.orders) ? owned.orders : JSON.parse(owned.orders || '[]');
    const currentStop = members.find(o => String(o.source) + '_' + String(o.id) === stopKey);
    if (!currentStop) throw Object.assign(new Error('El pedido no pertenece a la ruta'), { status: 404 });
    const [kind, orderKey] = splitStopKey(stopKey);
    if (kind === 'return') {
      if (status === 'partial') throw Object.assign(new Error('Las devoluciones no admiten entrega parcial.'), { status: 400 });
      const outcome = await applyReturnRouteStop(pool, {
        owned, routeId: id, stopKey, returnId: orderKey, orgId: req.orgId, userId: req.userId,
        status, paymentMethod: requestedPayment, note: cleanNote, deliverDate,
      });
      await pool.query('COMMIT');
      committed = true;
      pool.release();
      pool = null;
      return res.json({
        success: true,
        stopStatuses: outcome.route.stop_statuses,
        stopPayments: {},
        stopPaymentAmounts: {},
        routeStatus: outcome.allDone ? 'completed' : 'in_progress',
        autoCharge: null,
      });
    }
    const isDelivery = status === 'entregado' || status === 'partial';
    const requestedKeys = req.body.visitOrderKeys;
    let visitMembers = [currentStop];
    if (requestedKeys !== undefined) {
      if (!Array.isArray(requestedKeys) || !requestedKeys.length || requestedKeys.length > 500
        || requestedKeys.some(key => typeof key !== 'string') || status === 'partial' || cleanExtras.length) {
        throw Object.assign(new Error('La visita completa no admite edici�n de productos ni entrega parcial. Abre el pedido correspondiente.'), { status: 400 });
      }
      visitMembers = groupDeliveryOrders(members).find(group => group.some(order => stopKeyFor(order) === stopKey))
        .filter(order => !RESOLVED_STOP_STATUSES.includes(owned.stop_statuses?.[stopKeyFor(order)]));
      const expected = new Set(requestedKeys);
      if (visitMembers.length !== expected.size || requestedKeys.length !== expected.size
        || !visitMembers.every(order => expected.has(stopKeyFor(order)))) {
        throw Object.assign(new Error('Los pedidos de esta parada cambiaron. Actualiza la ruta antes de confirmar.'), { status: 409 });
      }
    }

    const pending = [];
    const grouped = requestedKeys !== undefined;
    const visitKey = grouped ? stopKey : null;
    for (const member of [...visitMembers].sort((a, b) => stopKeyFor(a).localeCompare(stopKeyFor(b)))) {
      const key = stopKeyFor(member);
      const [kind, orderId] = splitStopKey(key);
      if (!['bot', 'shopify'].includes(kind)) throw Object.assign(new Error('Pedido inv�lido'), { status: 400 });
      if (isDelivery && ['entregado', 'partial'].includes(owned.stop_statuses?.[key])) {
        throw Object.assign(new Error('Esta entrega ya est� registrada. Actualiza la ruta.'), { status: 409 });
      }
      const table = kind === 'bot' ? 'orders' : 'shopify_orders';
      const column = kind === 'bot' ? 'id' : 'shopify_order_id';
      const { rows: [orderRow] } = await pool.query('SELECT * FROM ' + table + ' WHERE ' + column + ' = $1 AND organization_id = $2 FOR UPDATE',
        [kind === 'bot' ? Number(orderId) : orderId, req.orgId]);
      if (!orderRow) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
      const prepaid = isDelivery && orderIsPaid(kind, orderRow);
      const priorInstallments = (grouped || requestedPayment === 'efectivo' && paymentCashAmount !== undefined) && isDelivery && !prepaid
        ? await installmentTotal(pool, req.orgId, kind, orderId) : 0;
      const balance = deliveryBalance(orderRow.total_price, prepaid, priorInstallments);
      pending.push({ key, member, kind, orderId, orderRow, prepaid, priorInstallments, balance });
    }
    const due = pending.reduce((sum, order) => sum + order.balance, 0);
    if (isDelivery && (grouped ? req.body.expectedDue !== due : req.body.expectPrepaid === true && !pending[0].prepaid)) {
      throw Object.assign(new Error('El estado del pago cambi�. Actualiza la parada para ver el saldo.'), { status: 409 });
    }
    const explicitCash = requestedPayment === 'efectivo' && paymentCashAmount !== undefined;
    if (explicitCash && isDelivery && grouped && paymentCashAmount !== due) {
      throw Object.assign(new Error('Para registrar un abono, abre el pedido individual de esta parada.'), { status: 400 });
    }
    const groupPayment = grouped && isDelivery && due > 0
      ? deliveryPaymentBreakdown(requestedPayment, due, paymentCashAmount, paymentTransferAmount) : null;
    let cashRemaining = groupPayment?.cash || 0;
    const outcomes = [];

    async function applyOrder({ key: stopKey, member: currentStop, kind, orderId: orderKey, orderRow, prepaid, priorInstallments, balance }) {
      if (prepaid && cleanExtras.some(item => item.price > 0)) {
        throw Object.assign(new Error('Este pedido ya fue pagado. Registra la venta adicional en otro pedido.'), { status: 409 });
      }
      let paymentMethod = prepaid ? null : requestedPayment;
      let allocatedPayment = null;
      if (groupPayment) {
        const cash = Math.min(balance, cashRemaining);
        cashRemaining -= cash;
        const transfer = groupPayment.transfer ? balance - cash : 0;
        allocatedPayment = { cash, transfer };
        paymentMethod = cash && transfer ? 'mixto' : cash ? 'efectivo' : transfer ? 'transferencia' : null;
      } else if (grouped) {
        paymentMethod = null;
      }
      let partial = null;
      let remainderOrderId = null;
      if (status === 'partial') {
        partial = splitPartialItems(parseStoredItems(orderRow.items), deliveredQuantities, orderRow.total_price);
        const deliveryFee = kind === 'bot' ? orderDeliveryFee(orderRow.shipping_address) : 0;
        if (deliveryFee) {
          const deliveredRatio = partial.deliveredTotal / Number(orderRow.total_price);
          partial.deliveredDeliveryFee = Math.round(deliveryFee * deliveredRatio);
          partial.pendingDeliveryFee = deliveryFee - partial.deliveredDeliveryFee;
        }
        remainderOrderId = await createPartialRemainder(pool, {
          orgId: req.orgId, routeId: id, stopKey, source: kind, sourceId: orderKey,
          order: orderRow, split: partial, deliverDate,
        });
        const deliveredJson = JSON.stringify(partial.deliveredItems);
        if (kind === 'shopify') {
          await pool.query(
            `UPDATE shopify_orders
                SET items = $1::jsonb, total_price = $2, delivery_modified = TRUE, updated_at = NOW()
              WHERE shopify_order_id = $3 AND organization_id = $4`,
            [deliveredJson, partial.deliveredTotal, String(orderKey), req.orgId]
          );
        } else {
          await pool.query(
            `UPDATE orders
                SET items = $1, total_price = $2, delivery_modified = TRUE, updated_at = NOW(),
                    shipping_address = COALESCE($5, shipping_address)
              WHERE id = $3 AND organization_id = $4`,
            [deliveredJson, String(partial.deliveredTotal), Number(orderKey), req.orgId,
              deliveryFee ? JSON.stringify(withOrderDeliveryFee(orderRow.shipping_address, partial.deliveredDeliveryFee, partial.deliveredTotal)) : null]
          );
        }
      }
      const operationalStop = {
        ...currentStop,
        phone: currentStop.phone || orderRow.customer_phone || null,
        customerName: currentStop.customerName || orderRow.customer_name || 'Cliente',
        orderName: kind === 'bot'
          ? crmOrderLabel(orderKey)
          : (normalizeOrderLabel(currentStop.orderName, currentStop.source, currentStop.id) || String(orderKey)),
      };
      const deliveryTotal = Math.round((partial ? partial.deliveredTotal : (Number(orderRow.total_price) || 0)) + cleanExtras.reduce((sum, e) => sum + e.price * e.quantity, 0));
      const declaredCash = explicitCash && paymentMethod === 'efectivo';
      if (declaredCash && priorInstallments > 0 && !grouped) {
        throw Object.assign(new Error('El pedido tiene abonos previos. Registra el nuevo abono desde Cobranza.'), { status: 409 });
      }
      const breakdown = allocatedPayment || (isDelivery
        ? deliveryPaymentBreakdown(paymentMethod, deliveryTotal, paymentCashAmount, paymentTransferAmount)
        : { cash: 0, transfer: 0 });
      const cashAmount = breakdown.cash || 0;
      const transferAmount = breakdown.transfer || 0;
      const cashBalance = declaredCash ? Math.max(0, (grouped ? balance : deliveryTotal) - cashAmount) : 0;
      // Actualizar stop_statuses (y el medio de pago, si se entreg�) en la ruta
      const paymentJson = isDelivery && (prepaid || paymentMethod)
        ? JSON.stringify({ [stopKey]: prepaid ? 'prepaid' : paymentMethod })
        : '{}';
      const paymentAmountsJson = isDelivery && (prepaid || paymentMethod || visitKey)
        ? JSON.stringify({ [stopKey]: { cash: cashAmount, transfer: transferAmount, ...(declaredCash ? { cashDeclared: true, cashBalance } : {}), ...(visitKey ? { visitKey } : {}) } })
        : '{}';
      // Nota del repartidor por parada (se guarda si viene; si va vac�a no borra la anterior)
      const noteJson = cleanNote ? JSON.stringify({ [stopKey]: cleanNote }) : '{}';
      // Venta extra por parada (solo se escribe si viene alguna)
      const extrasJson = cleanExtras.length ? JSON.stringify({ [stopKey]: cleanExtras }) : '{}';
      const partialJson = partial ? JSON.stringify({
        [stopKey]: {
          orderedItems: partial.orderedItems,
          deliveredItems: partial.deliveredItems,
          pendingItems: partial.pendingItems,
          deliveredTotal: partial.deliveredTotal,
          pendingTotal: partial.pendingTotal,
          deliveryDate: deliverDate,
          remainder: { source: 'bot', id: remainderOrderId, orderName: crmOrderLabel(remainderOrderId) },
        },
      }) : '{}';
      const { rows: [route] } = await pool.query(
        `UPDATE delivery_routes
            SET stop_statuses = stop_statuses || jsonb_build_object($1::text, $2::text),
                stop_payments = COALESCE(stop_payments, '{}'::jsonb) || $6::jsonb,
                stop_notes    = COALESCE(stop_notes, '{}'::jsonb) || $7::jsonb,
                stop_extras   = COALESCE(stop_extras, '{}'::jsonb) || $8::jsonb,
                stop_payment_amounts = COALESCE(stop_payment_amounts, '{}'::jsonb) || $9::jsonb,
                stop_partial_deliveries = COALESCE(stop_partial_deliveries, '{}'::jsonb) || $10::jsonb,
                stop_times    = COALESCE(stop_times, '{}'::jsonb) || jsonb_build_object($1::text, to_jsonb(NOW()))
          WHERE id = $3 AND organization_id = $4
            AND ($5::int IS NULL OR driver_user_id = $5 OR driver_user_id IS NULL)
          RETURNING stop_statuses, stop_payments, stop_payment_amounts, stop_notes, stop_extras, stop_partial_deliveries, orders`,
        [stopKey, status, parseInt(id), req.orgId, driverScope, paymentJson, noteJson, extrasJson, paymentAmountsJson, partialJson]
      );
      if (!route) throw new Error('Ruta no encontrada');

      // Actualizar el estado real del pedido en la tabla correspondiente.
      // cancelled es una cancelaci�n definitiva. postponed vuelve a por despachar.
      // not_delivered conserva el pedido, pero lo saca de "en camino" y deja una
      // incidencia visible para que el equipo pueda avisar y reprogramar.
      const [source, orderId] = splitStopKey(stopKey);
      const newOrderStatus = ['entregado', 'partial'].includes(status) ? 'entregado'
                           : status === 'cancelled'  ? 'cancelled'
                           : status === 'postponed'  ? 'por_despachar'
                           : status === 'not_delivered' ? 'no_entregado'
                           : 'en_camino';
      const attemptStatus = status === 'cancelled' ? 'cancelado_definitivo'
                          : status === 'postponed' ? 'reprogramado'
                          : status === 'not_delivered' ? 'no_entregado'
                          : null;
      const savePayment = isDelivery && !!paymentMethod;
      const wasDelivered = isDelivery;   // se�al de entrega, independiente del pago
      // Pago en efectivo al entregar = el pedido queda pagado de inmediato.
      // (Transferencia queda "por cobrar" hasta que llegue el comprobante.)
      const paidByCash = isDelivery && paymentMethod === 'efectivo' && cashBalance === 0;
      const orderDeliverDate = status === 'postponed' ? deliverDate : null;

      if (source === 'shopify') {
        // Shopify marca "pagado" con financial_status = 'paid'.
        await pool.query(
          `UPDATE shopify_orders
              SET crm_status = $1,
                  payment_method    = CASE WHEN $4::boolean THEN $5 ELSE payment_method END,
                  payment_cash_amount = CASE WHEN $4::boolean THEN $12 ELSE payment_cash_amount END,
                  payment_transfer_amount = CASE WHEN $4::boolean THEN $13 ELSE payment_transfer_amount END,
                  payment_record_source = CASE WHEN $14::boolean THEN 'dispatch_cash_declared' ELSE payment_record_source END,
                  payment_marked_at = CASE WHEN $4::boolean THEN NOW() ELSE payment_marked_at END,
                  financial_status  = CASE WHEN $6::boolean THEN 'paid' ELSE financial_status END,
                  delivered_at      = CASE WHEN $9::boolean THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
                  last_attempt_at     = CASE WHEN $10::text IS NOT NULL THEN NOW() ELSE last_attempt_at END,
                  last_attempt_status = CASE WHEN $10::text IS NOT NULL THEN $10 ELSE last_attempt_status END,
                  delivery_date     = CASE WHEN $7::date IS NOT NULL THEN $7::date ELSE delivery_date END,
                  delivery_note     = CASE WHEN $7::date IS NOT NULL THEN $8
                                           WHEN $10::text IN ('cancelado_definitivo','no_entregado') AND $11::text <> '' THEN $11
                                           ELSE delivery_note END
            WHERE shopify_order_id = $2 AND organization_id = $3`,
          [newOrderStatus, orderId, req.orgId, savePayment, paymentMethod || null, paidByCash, orderDeliverDate, orderDeliverDate ? cleanNote : null, wasDelivered, attemptStatus, cleanNote, cashAmount, paymentMethod === 'mixto' ? transferAmount + priorInstallments : transferAmount, declaredCash]
        );
      } else if (source === 'bot') {
        // Pedidos del bot marcan "pagado" con status = 'paid' (igual que al
        // verificar un comprobante de transferencia). El pago manda sobre la
        // entrega: si ya estaba pagado (transferencia verificada antes), entregarlo
        // NO lo baja a 'entregado'. Efectivo al entregar = queda 'paid'.
        await pool.query(
          `UPDATE orders
              SET status = CASE
                             WHEN status = 'paid' AND $1 = 'entregado' THEN 'paid'
                             WHEN $6::boolean THEN 'paid'
                             ELSE $1
                           END,
                  updated_at = NOW(),
                  delivered_at      = CASE WHEN $9::boolean THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
                  last_attempt_at     = CASE WHEN $10::text IS NOT NULL THEN NOW() ELSE last_attempt_at END,
                  last_attempt_status = CASE WHEN $10::text IS NOT NULL THEN $10 ELSE last_attempt_status END,
                  payment_method    = CASE WHEN $4::boolean THEN $5 ELSE payment_method END,
                  payment_cash_amount = CASE WHEN $4::boolean THEN $12 ELSE payment_cash_amount END,
                  payment_transfer_amount = CASE WHEN $4::boolean THEN $13 ELSE payment_transfer_amount END,
                  payment_record_source = CASE WHEN $14::boolean THEN 'dispatch_cash_declared' ELSE payment_record_source END,
                  payment_marked_at = CASE WHEN $4::boolean THEN NOW() ELSE payment_marked_at END,
                  delivery_date     = CASE WHEN $7::date IS NOT NULL THEN $7::date ELSE delivery_date END,
                  delivery_note     = CASE WHEN $7::date IS NOT NULL THEN $8
                                           WHEN $10::text IN ('cancelado_definitivo','no_entregado') AND $11::text <> '' THEN $11
                                           ELSE delivery_note END
            WHERE id = $2 AND organization_id = $3`,
          [newOrderStatus, parseInt(orderId), req.orgId, savePayment, paymentMethod || null, paidByCash, orderDeliverDate, orderDeliverDate ? cleanNote : null, wasDelivered, attemptStatus, cleanNote, cashAmount, paymentMethod === 'mixto' ? transferAmount + priorInstallments : transferAmount, declaredCash]
        );
      }

      if (wasDelivered) await saveMissingCustomerLocation(pool, req.orgId, source, orderRow);

      const deliveryState = status === 'entregado' ? 'completed'
        : ['partial', 'postponed'].includes(status) ? 'rescheduled'
        : ['cancelled', 'not_delivered'].includes(status) ? 'resolution_needed'
        : 'in_transit';
      await setConversationDeliveryState(pool, req.orgId, operationalStop, id, deliveryState);

      // �� Venta extra: sumar a la orden y marcarla como modificada en reparto ��
      if (isDelivery && cleanExtras.length) {
        await applyExtraToOrder(pool, source, orderId, req.orgId, cleanExtras);
      }

      // �� Cerrar el pedido agendado al entregar �����������������������������
      // Si la conversaci�n qued� en estado 'scheduled', el bot le sigue diciendo
      // al cliente que su pedido "est� apartado" para una fecha que ya pas�.
      // La entrega o cancelaci�n definitiva son el momento en que eso deja de ser cierto.
      if (status === 'entregado' || status === 'cancelled') {
        try {
          let convId = null;
          if (source === 'bot') {
            const { rows } = await pool.query(
              `SELECT conversation_id FROM orders WHERE id = $1 AND organization_id = $2`,
              [parseInt(orderId), req.orgId]
            );
            convId = rows[0]?.conversation_id || null;
          } else {
            // Shopify no guarda conversation_id: se cruza por tel�fono normalizado
            // (conversations.phone_number ya viene sin '+' ni separadores).
            const { rows } = await pool.query(
              `SELECT c.id
                 FROM shopify_orders s
                 JOIN conversations c
                   ON c.organization_id = s.organization_id
                  AND c.phone_number = regexp_replace(COALESCE(s.customer_phone, ''), '[^0-9]', '', 'g')
                WHERE s.shopify_order_id = $1 AND s.organization_id = $2
                LIMIT 1`,
              [orderId, req.orgId]
            );
            convId = rows[0]?.id || null;
          }

          if (convId) {
            const scheduledStatus = status === 'cancelled' ? 'cancelled' : 'sent';
            const { rowCount } = await pool.query(
              `UPDATE scheduled_orders
                  SET status = $2,
                      sent_at = CASE WHEN $2 = 'sent' THEN COALESCE(sent_at, NOW()) ELSE sent_at END
                WHERE conversation_id = $1 AND status = 'pending'`,
              [convId, scheduledStatus]
            );
            const { rowCount: stateReset } = await pool.query(
              `UPDATE conversations
                  SET pipeline_state = 'exploring', updated_at = NOW()
                WHERE id = $1 AND pipeline_state = 'scheduled'`,
              [convId]
            );
            if (rowCount || stateReset) {
              console.log(`[Delivery/stop] ?? ${status === 'cancelled' ? 'Cancelaci�n' : 'Entrega'} cierra agendado en conv ${convId} (${rowCount} agendado${rowCount === 1 ? '' : 's'}, estado ${stateReset ? 'reseteado' : 'sin cambio'})`);
            }
          }
        } catch (err) {
          throw err;
        }
      }
      return { route, operationalStop, source, orderId, prepaid, paymentMethod, orderRow, savePayment, partial, remainderOrderId, cashBalance };
    }

    for (const order of pending) outcomes.push(await applyOrder(order));
    const last = outcomes.at(-1);
    const { route, partial, remainderOrderId } = last;
    const lead = outcomes.find(outcome => stopKeyFor(outcome.operationalStop) === stopKey) || last;
    const operationalStop = grouped
      ? { ...lead.operationalStop, orderName: outcomes.map(outcome => outcome.operationalStop.orderName).join(' � ') }
      : lead.operationalStop;
    const { source, orderId, orderRow, paymentMethod } = lead;
    const prepaid = outcomes.every(outcome => outcome.prepaid);

    // Si todos los pedidos est�n procesados  completar la ruta
    const orders     = Array.isArray(route.orders) ? route.orders : JSON.parse(route.orders || '[]');
    const statuses   = route.stop_statuses || {};
    const allDone    = orders.every(o => {
      const key = `${o.source}_${o.id}`;
      return ['entregado', 'partial', 'cancelled', 'postponed', 'not_delivered'].includes(statuses[key]);
    });
    if (allDone && orders.length > 0) {
      await pool.query(
        `UPDATE delivery_routes SET status = 'completed', completed_at = NOW() WHERE id = $1`,
        [parseInt(id)]
      );
    }

    await pool.query('COMMIT');
    committed = true;
    pool.release();
    pool = null;

    let customerFollowup = null;
    let useLegacyAutoCharge = false;
    try {
      const recovery = ['cancelled', 'postponed', 'not_delivered'].includes(status);
      const useDeliveryNotice = isDelivery && !outcomes.some(outcome => outcome.cashBalance > 0) && await orderNotices.enabled(req.orgId);
      useLegacyAutoCharge = isDelivery && !useDeliveryNotice;
      if (recovery || useDeliveryNotice) {
        const noticePaymentMethod = prepaid ? null : (grouped ? requestedPayment : paymentMethod || orderRow.payment_method);
        customerFollowup = await sendDeliveryCustomerEvent(
          req.orgId, { id: Number(id), name: owned.name }, operationalStop, `delivery_outcome:${status}`,
          async queueRef => {
            if (recovery) {
              return deliveryNotifications.sendDeliveryOutcomeRecovery(req.orgId, { ...operationalStop, queueRef }, { status, note: cleanNote, deliveryDate: deliverDate });
            }
            let transferBalance = 0;
            let receiptUnderReview = false;
            if (['transferencia', 'mixto'].includes(noticePaymentMethod)) {
              const balanceOrders = new Set(outcomes.filter(outcome => !outcome.prepaid)
                .map(outcome => `${outcome.source}_${outcome.orderId}`));
              const charges = (await collection.getPendingCharges(req.orgId))
                .filter(charge => balanceOrders.has(`${charge.source}_${charge.id}`));
              if (charges.length) {
                const phone = db.normalizePhone(operationalStop.phone);
                receiptUnderReview = charges.some(charge => ['pending', 'pre_verified'].includes(charge.proof_status))
                  || (Boolean(phone) && (await collection.getCustomerReviewableProofs(
                    req.orgId, undefined, undefined, charges, { forDelivery: true },
                  )).has(phone));
                if (!receiptUnderReview) transferBalance = charges.reduce((sum, charge) => sum + charge.total_price, 0);
              }
            }
            return orderNotices.send(req.orgId, operationalStop, {
              kind: status, queueRef, paymentMethod: noticePaymentMethod, transferBalance, prepaid, receiptUnderReview,
              orderCount: outcomes.length,
              fields: partial ? { FECHA: deliverDate.split('-').reverse().join('-') } : {},
            });
          },
          { status, note: cleanNote, deliveryDate: deliverDate }
        );
      }
    } catch (followupError) {
      console.error('[Delivery/stop] El estado se guard�, pero fall� el aviso:', followupError.message);
      customerFollowup = { stopKey, status: 'failed', reason: 'FOLLOWUP_PROCESS_FAILED' };
    }

    // �� Cobro autom�tico por transferencia ��������������������������������
    // El aviso de entrega ya incluye la solicitud de comprobante. Solo las tiendas
    // sin ese aviso usan el cobro autom�tico separado.
    // Apagado por defecto: hasta entonces el cobro se manda a mano desde el
    // tab "Por cobrar" del CRM. No bloquea la respuesta al repartidor - si el
    // env�o falla, el pedido queda igual listado en el tab.
    let autoCharge = null;
    const transferOrders = outcomes.filter(outcome => outcome.savePayment && ['transferencia', 'mixto'].includes(outcome.paymentMethod));
    if (useLegacyAutoCharge && transferOrders.length) {
      try {
        const settings = await collection.getChargeSettings(req.orgId);
        if (settings.autoSendOnTransfer) {
          const accounts = (await Promise.all(transferOrders.map(outcome =>
            collection.getOrderForCharge(req.orgId, outcome.source, outcome.orderId)))).filter(Boolean);
          if (accounts.length) {
            const result = accounts.length > 1
              ? await collection.sendChargeGroupRequest(req.orgId, accounts, { io, automatic: true })
              : await collection.sendChargeRequest(req.orgId, accounts[0], { io, automatic: true });
            autoCharge = { attempted: true, ...result };
          } else {
            autoCharge = { attempted: false, reason: 'pedido_no_por_cobrar' };
          }
        }
      } catch (err) {
        console.error('[Delivery/stop] Cobro autom�tico fall�:', err.message);
        autoCharge = { attempted: true, ok: false, reason: 'error', error: err.message };
      }
    }

    res.json({
      success:       true,
      prepaid,
      stopStatuses:  route.stop_statuses,
      stopPayments:  route.stop_payments || {},
      stopPaymentAmounts: route.stop_payment_amounts || {},
      routeStatus:   allDone && orders.length > 0 ? 'completed' : 'in_progress',
      autoCharge,
      customerFollowup,
      partialDelivery: partial ? {
        deliveredItems: partial.deliveredItems,
        pendingItems: partial.pendingItems,
        deliveredTotal: partial.deliveredTotal,
        pendingTotal: partial.pendingTotal,
        deliveryDate: deliverDate,
        remainder: { source: 'bot', id: remainderOrderId, orderName: crmOrderLabel(remainderOrderId) },
      } : null,
    });
  } catch (err) {
    if (pool && !committed) await pool.query('ROLLBACK');
    console.error('[Delivery/stop]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally { pool?.release(); }
}

// ��� Resumen del d�a ���������������������������������������������������������

router.get('/summary', async (req, res) => {
  const pool = getPool();
  try {
    const { rows } = await pool.query(`
      SELECT status, COUNT(*) AS count
      FROM delivery_routes
      WHERE organization_id = $1 AND created_at::date = CURRENT_DATE
      GROUP BY status
    `, [req.orgId]);
    const counts = Object.fromEntries(rows.map(r => [r.status, parseInt(r.count)]));
    res.json({ success: true, summary: counts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Corrige el pago sin volver a ejecutar la entrega ni sus avisos.
router.patch('/routes/:id/correct-stop-payment', requireRole('owner', 'admin', 'supervisor', 'coordinador', 'repartidor'), async (req, res) => {
  const routeId = Number(req.params.id);
  const { stopKey, paymentMethod, previousPaymentMethod, paymentCashAmount, expectedTotal,
    cashPaidOn, receivedBy, agreedPrice, reason } = req.body;
  const explicitCash = paymentMethod === 'efectivo' && paymentCashAmount !== undefined;
  const canAdjustPrice = ['owner', 'admin', 'supervisor'].includes(req.role);
  const administrative = cashPaidOn !== undefined || receivedBy !== undefined || agreedPrice !== undefined;
  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
  if (administrative && !canAdjustPrice) {
    return res.status(403).json({ success: false, error: 'La fecha, la persona que recibi� y el precio requieren autorizaci�n administrativa.' });
  }
  if (administrative && (!explicitCash || !businessDate.isValidISODate(cashPaidOn)
      || cashPaidOn > businessDate.todayISOChile() || !Number.isInteger(receivedBy) || receivedBy <= 0
      || typeof agreedPrice !== 'boolean' || !cleanReason)) {
    return res.status(400).json({ success: false, error: 'Indica la fecha, qui�n recibi� el efectivo y el motivo de la correcci�n.' });
  }
  const methods = ['efectivo', 'transferencia'];
  const [source, orderId] = typeof stopKey === 'string' ? splitStopKey(stopKey) : [];
  if (!Number.isSafeInteger(routeId) || routeId <= 0 || !orderId || !['bot', 'shopify'].includes(source)
      || (source === 'bot' && !/^[1-9][0-9]*$/.test(orderId))
      || !methods.includes(paymentMethod) || !methods.includes(previousPaymentMethod) || (paymentMethod === previousPaymentMethod && !explicitCash)) {
    return res.status(400).json({ success: false, error: 'Correcci�n de pago inv�lida.' });
  }

  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    // Comparte el bloqueo con Cobranza para que un env�o posterior relea el pedido corregido.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`charge:${req.orgId}:${source}:${orderId}`]);
    const driverScope = ['repartidor', 'coordinador'].includes(req.role) ? req.userId : null;
    const { rows: [route] } = await client.query(
      `SELECT status, orders, stop_statuses, stop_payments, stop_payment_amounts
         FROM delivery_routes
        WHERE id = $1 AND organization_id = $2
          AND ($3::int IS NULL OR driver_user_id = $3 OR driver_user_id IS NULL)
        FOR UPDATE`,
      [routeId, req.orgId, driverScope]
    );
    if (!route || !jsonList(route.orders).some(stop => orderKey(stop) === stopKey)) {
      throw Object.assign(new Error('Parada no encontrada o no asignada a ti.'), { status: 404 });
    }
    if (!['in_progress', 'completed'].includes(route.status) || !['entregado', 'partial'].includes(route.stop_statuses?.[stopKey])) {
      throw Object.assign(new Error('El pago se puede corregir despu�s de registrar la entrega.'), { status: 409 });
    }
    const bot = source === 'bot';
    const table = bot ? 'orders' : 'shopify_orders';
    const idColumn = bot ? 'id' : 'shopify_order_id';
    const orderStatus = bot ? 'status' : 'financial_status';
    const unpaidStatus = bot ? 'entregado' : 'pending';
    const { rows: [order] } = await client.query(
      `SELECT * FROM ${table} WHERE ${idColumn} = $1 AND organization_id = $2 FOR UPDATE`,
      [orderId, req.orgId]
    );
    if (!order) throw Object.assign(new Error('Pedido no encontrado.'), { status: 404 });
    const recordedMethod = route.stop_payments?.[stopKey] || order.payment_method;
    if (!explicitCash && recordedMethod === paymentMethod && order.payment_method === paymentMethod) {
      await client.query('COMMIT');
      return res.json({ success: true, paymentMethod });
    }
    if (recordedMethod !== previousPaymentMethod || order.payment_method !== previousPaymentMethod
        || (bot ? !['entregado', 'paid'].includes(order.status) : order.crm_status !== 'entregado')) {
      throw Object.assign(new Error('El pedido cambi�. Vuelve a abrir la parada para revisar el pago.'), { status: 409 });
    }

    const { rows: [evidence] } = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM payment_proofs
          WHERE organization_id = $1
            AND $2 = 'bot' AND (order_id::text = $3 OR $3=ANY(order_ids::text[]))
            AND (status IN ('verified', 'pre_verified') OR bank_movement_id IS NOT NULL)
       ) OR EXISTS (
         SELECT 1 FROM bank_movements bm
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(bm.matched_orders) = 'array' THEN bm.matched_orders ELSE '[]'::jsonb END
          ) AS matched
          WHERE bm.organization_id = $1 AND bm.status = 'matched'
            AND matched->>'source' = $2 AND matched->>'id' = $3
       ) AS confirmed`,
      [req.orgId, source, orderId]
    );
    const saved = route.stop_payment_amounts?.[stopKey] || {};
    if (evidence.confirmed || (order.payment_record_source && order.payment_record_source !== 'dispatch_cash_declared') || (previousPaymentMethod === 'transferencia' && orderIsPaid(source, order))) {
      throw Object.assign(new Error('Este pago ya fue verificado. Solicita la correcci�n desde Cobranza.'), { status: 409 });
    }

    const beforeTotal = Number(order.total_price);
    if (explicitCash && expectedTotal !== beforeTotal) {
      throw Object.assign(new Error('El monto del pedido cambi�. Vuelve a abrir el cobro.'), { status: 409 });
    }
    if (explicitCash && (await installmentTotal(client, req.orgId, source, orderId)) > 0) {
      throw Object.assign(new Error('El pedido tiene abonos. Revisa sus movimientos en Cobranza.'), { status: 409 });
    }
    if (agreedPrice && (paymentCashAmount <= 0 || route.stop_statuses?.[stopKey] === 'partial')) {
      throw Object.assign(new Error('El ajuste de precio requiere un monto positivo y una entrega completa.'), { status: 400 });
    }
    const { cash, transfer } = deliveryPaymentBreakdown(paymentMethod, beforeTotal, paymentCashAmount);
    const total = agreedPrice ? cash : beforeTotal;
    const cashBalance = explicitCash ? total - cash : 0;
    let receiver = null;
    if (administrative) {
      const { rows } = await client.query(
        `SELECT id, COALESCE(NULLIF(BTRIM(name), ''), email) AS name FROM users
          WHERE organization_id=$1 AND id=$2 AND merged_into_user_id IS NULL`, [req.orgId, receivedBy]);
      receiver = rows[0];
      if (!receiver) throw Object.assign(new Error('La persona seleccionada no pertenece a esta tienda.'), { status: 400 });
    }
    const paidAt = cashPaidOn ? cashPaidOn + 'T12:00:00.000Z' : null;
    const cashDetails = receiver ? { cashReceivedBy: receiver, cashPaymentAt: paidAt } : null;
    const changed = cash !== Number(saved.cash ?? order.payment_cash_amount ?? beforeTotal)
      || recordedMethod !== paymentMethod || total !== beforeTotal
      || (administrative && (cashPaidOn !== saved.cashPaidOn || receivedBy !== saved.cashReceiverId));
    if (changed || explicitCash && !saved.cashDeclared) {
      await client.query(
        `UPDATE ${table} SET payment_method=$3, payment_cash_amount=$4, payment_transfer_amount=$5,
            ${orderStatus}=$6, payment_marked_at=COALESCE($7::date + TIME '12:00',
              CASE WHEN $8::boolean THEN payment_marked_at END, NOW()),
            payment_record_source=CASE WHEN $8::boolean THEN 'dispatch_cash_declared' ELSE NULL END,
            payment_marked_by=$11, updated_at=NOW(),
            total_price=CASE WHEN $9::boolean THEN $10 ELSE total_price END,
            delivery_modified=CASE WHEN $9::boolean THEN TRUE ELSE delivery_modified END,
            dispatch_details=CASE WHEN $12::jsonb IS NOT NULL THEN COALESCE(dispatch_details, '{}'::jsonb) || $12::jsonb
              WHEN $8::boolean THEN dispatch_details ELSE dispatch_details - 'cashReceivedBy' - 'cashPaymentAt' END
          WHERE ${idColumn}=$1 AND organization_id=$2`,
        [orderId, req.orgId, paymentMethod, cash, transfer, paymentMethod === 'efectivo' && cashBalance === 0 ? 'paid' : unpaidStatus,
          cashPaidOn || null, explicitCash, Boolean(agreedPrice), String(total), req.userId, cashDetails]
      );
    }
    const previous = { cash: Number(saved.cash ?? order.payment_cash_amount ?? 0), total: beforeTotal,
      paidOn: saved.cashPaidOn || null, receivedBy: saved.cashReceiverId || null };
    const corrections = Array.isArray(saved.cashCorrections) ? saved.cashCorrections : [];
    const details = explicitCash ? {
      ...saved, cash, transfer, cashDeclared: true, cashBalance, cashPending: false,
      ...(receiver ? { cashPaidOn, cashReceiverId: receiver.id } : {}),
      cashCorrections: changed ? [...corrections, {
        previous, cash, total, receivedBy: receiver?.id ?? saved.cashReceiverId ?? null,
        paidOn: cashPaidOn || saved.cashPaidOn || null, reason: cleanReason || 'Correcci�n en Despachos',
        actorId: req.userId, at: new Date().toISOString(),
      }] : corrections,
    } : { cash, transfer, ...(saved.visitKey ? { visitKey: saved.visitKey } : {}), cashCorrections: corrections };
    await client.query(
      `UPDATE delivery_routes SET
          stop_payments = COALESCE(stop_payments, '{}'::jsonb) || jsonb_build_object($3::text, $4::text),
          stop_payment_amounts = COALESCE(stop_payment_amounts, '{}'::jsonb) || jsonb_build_object($3::text, $5::jsonb)
        WHERE id = $1 AND organization_id = $2`,
      [routeId, req.orgId, stopKey, paymentMethod, JSON.stringify(details)]
    );
    await client.query('COMMIT');
    res.json({ success: true, paymentMethod, cash, cashBalance, total });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!err.status) console.error('[Delivery/correct-stop-payment]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'No se pudo corregir el pago.' });
  } finally {
    client?.release();
  }
});

// ��� ADMIN: Despachos realizados (por parada, para agrupar por d�a) ����������
//
// PATCH /api/delivery/routes/:id/stop-payment
// Corrige a mano el medio de pago de una parada desde Despachos. En Despachos
// el pago mostrado sale de stop_payments de la RUTA (lo que marc� el repartidor),
// no de la tabla orders; por eso hay que escribirlo aqu� para que el cambio se
// vea. La reconciliaci�n de pago/cobranza del pedido la hace /orders/payment-method.
router.patch('/routes/:id/stop-payment', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const { stopKey, paymentMethod, paymentCashAmount, paymentTransferAmount } = req.body;
  const VALID = ['efectivo', 'transferencia', 'mixto', 'otro', null];
  if (!stopKey || typeof stopKey !== 'string') {
    return res.status(400).json({ success: false, error: 'stopKey requerido' });
  }
  if (!VALID.includes(paymentMethod ?? null)) {
    return res.status(400).json({ success: false, error: 'Medio de pago inv�lido' });
  }
  try {
    const pool = getPool();
    const method = paymentMethod ?? null;
    const amounts = method ? { cash: Math.max(0, Math.round(Number(paymentCashAmount) || 0)), transfer: Math.max(0, Math.round(Number(paymentTransferAmount) || 0)) } : null;
    const { rowCount } = await pool.query(
      `UPDATE delivery_routes
          SET stop_payments = COALESCE(stop_payments, '{}'::jsonb) || jsonb_build_object($1::text, $2::jsonb),
              stop_payment_amounts = COALESCE(stop_payment_amounts, '{}'::jsonb) || jsonb_build_object($1::text, $5::jsonb)
        WHERE id = $3 AND organization_id = $4`,
      [stopKey, JSON.stringify(method), parseInt(req.params.id), req.orgId, JSON.stringify(amounts)]
    );
    if (!rowCount) return res.status(404).json({ success: false, error: 'Ruta no encontrada' });
    res.json({ success: true });
  } catch (err) {
    console.error('[Delivery/stop-payment]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/delivery/dispatches?from=YYYY-MM-DD&to=YYYY-MM-DD&driver=<userId>
//
// Devuelve una fila por parada de las rutas del per�odo, con el estado que
// dej� el repartidor, la hora (stop_times; si la ruta es anterior a esa
// columna, la hora de cierre/creaci�n de la ruta), el medio de pago y la
// situaci�n de cobranza del pedido (enviado / pendiente / pagado).
router.get('/dispatches', requireRole('owner', 'admin', 'supervisor', 'coordinador'), async (req, res) => {
  const pool = getPool();
  const TZ = 'America/Santiago';
  const dayOf = d => new Date(d).toLocaleDateString('sv-SE', { timeZone: TZ }); // YYYY-MM-DD
  const today = dayOf(new Date());
  const from  = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : dayOf(Date.now() - 6 * 86400000);
  const to    = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to   || '') ? req.query.to   : today;
  const driverId = req.query.driver ? parseInt(req.query.driver) : null;

  try {
    // Rutas que pueden tener paradas en el rango (margen de 3 d�as por rutas largas)
    const { rows: routes } = await pool.query(`
      SELECT id, name, status, driver_name, driver_user_id, orders, optimized_route,
             stop_statuses, stop_payments, stop_payment_amounts, stop_notes, stop_extras, stop_partial_deliveries, stop_times,
             created_at, sent_at, completed_at
        FROM delivery_routes
       WHERE organization_id = $1
         AND status NOT IN ('draft', 'cancelled')   -- una ruta cancelada no se reparti�: sus paradas no cuentan
         AND created_at >= ($2::date - INTERVAL '3 days')
         AND created_at <  ($3::date + INTERVAL '1 day')
         AND ($4::int IS NULL OR driver_user_id = $4)
       ORDER BY created_at DESC`,
      [req.orgId, from, to, driverId]
    );

    // Pedidos referenciados  estado de pago/cobranza
    const botIds = new Set(), shopIds = new Set();
    for (const r of routes) for (const o of (r.orders || [])) (o.source === 'shopify' ? shopIds : botIds).add(String(o.id));
    const [botRows, shopRows, pending] = await Promise.all([
      botIds.size ? pool.query(
        `SELECT id::text AS id, status, payment_method, payment_cash_amount, payment_transfer_amount, charge_requested_at, charge_request_count, total_price, customer_phone,
                delivery_modified, customer_modified,
                 (SELECT pp.status FROM payment_proofs pp
                   WHERE (pp.order_id = orders.id OR orders.id=ANY(pp.order_ids)) AND pp.organization_id = orders.organization_id
                   ORDER BY pp.created_at DESC LIMIT 1) AS proof_status,
                (SELECT m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.whatsapp_message_id=orders.charge_message_id AND c.organization_id=orders.organization_id) AS charge_status,
                (SELECT m.delivery_error FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.whatsapp_message_id=orders.charge_message_id AND c.organization_id=orders.organization_id) AS charge_error
           FROM orders WHERE organization_id = $1 AND id = ANY($2::int[])`,
        [req.orgId, [...botIds].map(Number)]).then(r => r.rows) : [],
      shopIds.size ? pool.query(
        `SELECT shopify_order_id AS id, crm_status AS status, financial_status, payment_method, payment_cash_amount, payment_transfer_amount, charge_requested_at,
                charge_request_count, total_price, customer_phone, delivery_modified,
                 NULL::text AS proof_status,
                (SELECT m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.whatsapp_message_id=shopify_orders.charge_message_id AND c.organization_id=shopify_orders.organization_id) AS charge_status,
                (SELECT m.delivery_error FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.whatsapp_message_id=shopify_orders.charge_message_id AND c.organization_id=shopify_orders.organization_id) AS charge_error
           FROM shopify_orders WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[])`,
        [req.orgId, [...shopIds]]).then(r => r.rows) : [],
      collection.getPendingCharges(req.orgId).catch(() => []),
    ]);
    const botMap  = new Map(botRows.map(r => [r.id, r]));
    const shopMap = new Map(shopRows.map(r => [String(r.id), r]));
    const pendingSet = new Set(pending.map(p => `${p.source}_${p.id}`));
    const normalizePhone = value => String(value || '').replace(/\D/g, '');
    const phones = [...new Set([...botRows, ...shopRows].map(row => normalizePhone(row.customer_phone)).filter(Boolean))];
    const contactRows = phones.length
      ? (await pool.query(
          `SELECT regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') AS phone, client_type
             FROM contacts
            WHERE organization_id = $1
              AND regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ANY($2::text[])`,
          [req.orgId, phones]
        )).rows
      : [];
    const clientTypeByPhone = new Map(contactRows.map(row => [row.phone, row.client_type === 'empresa' ? 'empresa' : 'personal']));

    // Rutas canceladas: solo las paradas que alcanzaron a marcarse.
    const { rows: cancelledRoutes } = await pool.query(`
      SELECT id, name, status, driver_name, driver_user_id, orders, optimized_route,
             stop_statuses, stop_payments, stop_payment_amounts, stop_notes, stop_extras, stop_partial_deliveries, stop_times,
             created_at, sent_at, completed_at
        FROM delivery_routes
       WHERE organization_id = $1 AND status = 'cancelled'
         AND stop_statuses IS NOT NULL AND stop_statuses::text <> '{}'
         AND created_at >= ($2::date - INTERVAL '3 days')
         AND created_at <  ($3::date + INTERVAL '1 day')
         AND ($4::int IS NULL OR driver_user_id = $4)`,
      [req.orgId, from, to, driverId]
    );
    for (const r of cancelledRoutes) r._onlyMarked = true;
    routes.push(...cancelledRoutes);

    const rows = [];
    for (const r of routes) {
      const stops = Array.isArray(r.optimized_route) && r.optimized_route.length ? r.optimized_route : (r.orders || []);
      const statuses = r.stop_statuses || {}, pays = r.stop_payments || {}, payAmounts = r.stop_payment_amounts || {}, notes = r.stop_notes || {};
      const extras = r.stop_extras || {}, partials = r.stop_partial_deliveries || {}, times = r.stop_times || {};
      const routeFallbackTime = r.completed_at || r.sent_at || r.created_at;

      for (const st of stops) {
        const key    = `${st.source}_${st.id}`;
        const status = statuses[key] || 'pending';
        if (r._onlyMarked && status === 'pending') continue;   // ruta cancelada: lo no marcado no ocurri�
        const at     = times[key] || (status !== 'pending' ? routeFallbackTime : (r.sent_at || r.created_at));
        const day    = dayOf(at);
        if (day < from || day > to) continue;

        const ord = st.source === 'shopify' ? shopMap.get(String(st.id)) : botMap.get(String(st.id));
        const paid = st.source === 'shopify'
          ? String(ord?.financial_status || '').toLowerCase() === 'paid'
          : ord?.status === 'paid';
        const savedAmounts = payAmounts[key] || {};
        const paymentMethod = savedAmounts.cashPending ? null : pays[key] || (savedAmounts.visitKey ? null : ord?.payment_method) || null;
        const extraList = Array.isArray(extras[key]) ? extras[key] : [];
        const partial = partials[key] && typeof partials[key] === 'object' ? partials[key] : null;
        const extraTotal = extraList.reduce((s, e) => s + (Number(e.price) || 0) * (Number(e.quantity) || 0), 0);
        const deliveredTotal = partial
          ? (Number(partial.deliveredTotal) || 0) + extraTotal
          : ord
            ? (Number(ord.total_price) || 0)
            : (Number(st.totalPrice) || 0) + extraTotal;
        const paymentCash = savedAmounts.cashDeclared ? Number(savedAmounts.cash) :
          Number(savedAmounts.cash ?? ord?.payment_cash_amount) || (paymentMethod === 'efectivo' ? deliveredTotal : 0);
        const paymentTransfer = Number(savedAmounts.transfer ?? ord?.payment_transfer_amount) || (paymentMethod === 'transferencia' ? deliveredTotal : 0);

        rows.push({
          day, at,
          route_id: r.id, route_name: r.name, route_status: r.status,
          driver_name: r.driver_name || null, driver_user_id: r.driver_user_id || null,
          stop_key: key, stop_number: st.stopNumber || null,
          source: st.source,
          order_id: String(st.id),
          order_label: normalizeOrderLabel(st.orderName, st.source, st.id) || `#${st.id}`,
          customer_name: st.customerName || null, phone: st.phone || ord?.customer_phone || null,
          client_type: clientTypeByPhone.get(normalizePhone(st.phone || ord?.customer_phone)) || 'personal',
          address: st.fullAddress || null,
          street: st.address, city: st.city, ...addressDetails(st), lat: st.lat, lng: st.lng, manualLocation: st.manualLocation === true,
          items: Array.isArray(partial?.deliveredItems)
            ? partial.deliveredItems.map(i => ({ name: i.name || i.title, quantity: i.quantity }))
            : (Array.isArray(st.items) ? st.items.map(i => ({ name: i.name || i.title, quantity: i.quantity })) : []),
          pending_items: Array.isArray(partial?.pendingItems)
            ? partial.pendingItems.map(i => ({ name: i.name || i.title, quantity: i.quantity }))
            : [],
          pending_total: Number(partial?.pendingTotal) || 0,
          remainder_order: partial?.remainder || null,
          remainder_delivery_date: partial?.deliveryDate || null,
          total: partial ? (Number(partial.deliveredTotal) || 0) : (Number(ord?.total_price ?? st.totalPrice) || 0),
          extras: extraList, extra_total: extraTotal,
          note: notes[key] || null,
          status,                                   // entregado | partial | cancelled | postponed | not_delivered | pending
          payment_method: paymentMethod,            // efectivo | transferencia | otro | null
          payment_cash_amount: paymentCash,
          cash_balance: savedAmounts.cashDeclared && !paid ? Math.max(0, deliveredTotal - paymentCash) : 0,
          cash_paid_on: savedAmounts.cashPaidOn || null,
          cash_receiver_id: savedAmounts.cashReceiverId || null,
          payment_transfer_amount: paymentTransfer,
          paid,
          proof_status: ord?.proof_status || null,  // pending | pre_verified | verified | rejected
          charge: {
            sent_at: ['sent','delivered','read'].includes(ord?.charge_status) ? ord?.charge_requested_at : null,
            requested_at: ord?.charge_requested_at || null,
            status: ord?.charge_status || (ord?.charge_requested_at ? 'unknown' : null),
            error: ord?.charge_error || null,
            retryable: pendingSet.has(key) && (!ord?.charge_requested_at || ord?.charge_status === 'failed'),
            // Adem�s de los nunca avisados/fallidos, permite recordar el pago
            // a quien recibi� un aviso hace al menos 6 h y todav�a no figura
            // pagado. Los env�os pending/sent/unknown deben verificarse antes.
            actionable: pendingSet.has(key) && (
              !ord?.charge_requested_at || ord?.charge_status === 'failed' ||
              (['delivered','read'].includes(ord?.charge_status) &&
                (Date.now() - new Date(ord.charge_requested_at).getTime()) >= collection.MIN_HOURS_BETWEEN_CHARGES * 3600000)
            ),
            count:   Number(ord?.charge_request_count) || 0,
            pending: pendingSet.has(key),           // sigue en "Por cobrar"
          },
          time_is_exact: !!times[key],
        });
      }
    }
    rows.sort((a, b) => new Date(b.at) - new Date(a.at));
    const { rows: cashVisits } = await pool.query(`
      SELECT ${cashCollectionJson} || jsonb_build_object('route_name', r.name, 'driver_name', r.driver_name) AS visit
        FROM delivery_cash_collections c
        JOIN delivery_routes r ON r.id=c.route_id AND r.organization_id=c.organization_id
       WHERE c.organization_id=$1 AND r.status <> 'draft'
         AND (r.status <> 'cancelled' OR c.status='collected')
         AND (GREATEST(c.created_at, COALESCE(r.sent_at, r.created_at)) AT TIME ZONE 'America/Santiago')::date BETWEEN $2::date AND $3::date
         AND ($4::int IS NULL OR r.driver_user_id=$4)
       ORDER BY c.created_at DESC, c.id`,
      [req.orgId, from, to, driverId]);
    res.json({ success: true, from, to, rows, cashCollections: cashVisits.map(row => row.visit) });
  } catch (err) {
    console.error('[Delivery/dispatches]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
module.exports.setSocketIO = setSocketIO;
