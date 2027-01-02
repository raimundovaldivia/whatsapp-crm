const { addressDetails, deliveryPointParam, shippingObject, shopifyAddress, orderDeliveryFee, withOrderDeliveryFee } = require('../utils/address-details');
/**
 * orders.js — Rutas para gestionar pedidos del CRM
 *
 * GET  /api/orders            → Lista todos los pedidos
 * GET  /api/orders/stats      → Resumen rápido (total, pagados, pendientes, ingresos)
 * GET  /api/orders/:id        → Detalle de un pedido
 * PATCH /api/orders/:id/status → Cambiar estado manualmente
 * POST /api/orders/:id/resend-link → Reenviar link de pago por WhatsApp
 */

const manualPricing = require('../services/manual-order-pricing');
const express     = require('express');
const router      = express.Router();
const db          = require('../db/database');
const { getPool } = require('../db/database');
const { installmentTotal, transferAmount } = require('../services/order-installments');
const { recordPaymentHistory } = require('../services/order-payment-history');
const shopifyApi  = require('../services/shopify-api');
const collection  = require('../services/payment-collection');
const { CARD_PAYMENT_METHODS, isCardPayment, paymentBreakdown, canResetCashPayment, isResetCashPayment, canEditOrderPaymentMethod, canEditOrderProducts, dispatchCashReceiver } = require('../utils/payment-breakdown');
const { isValidISODate, todayISOChile } = require('../services/business-date');
const { recordRouteOutcome } = require('../services/delivery-attempts');
const { syncOrderIntoUnstartedRoutes } = require('../services/delivery-items');
const deliveryNotifications = require('../services/delivery-notifications');
const deliveryFollowUp = require('../services/delivery-follow-up');
const { normalizePhone, resolveCustomerPhones } = require('../services/customer-identity');
const { deliveryZones, orderDeliveryLocation, zoneById } = require('../services/order-delivery-zone');
const { requireAuth, requireRole } = require('../middleware/auth');
const { saveMissingCustomerLocation, missingCustomerLocationsCsv } = require('../services/customer-delivery-location');

async function sendOrderEditNotification(...args) {
  if (typeof deliveryNotifications.sendOrderEditNotification !== 'function') {
    return { sent: false, skipped: true, reason: 'NOTIFICATION_UNAVAILABLE' };
  }
  try {
    return await deliveryNotifications.sendOrderEditNotification(...args);
  } catch (error) {
    console.error('[Orders] Pedido editado, pero falló el aviso:', error.message);
    return { sent: false, skipped: true, reason: 'SEND_FAILED', error: error.message };
  }
}

let io;
function setSocketIO(socketIO) { io = socketIO; }

router.use(requireAuth);
router.use((req, res, next) => {
  if (req.method === 'GET') return next();
  const deliveryEdit = req.method === 'PATCH' && (/^\/(set-items|history-edit|reschedule|schedule-delivery)$/.test(req.path) || /^\/(?:shopify\/)?\d+\/address$/.test(req.path));
  return requireRole('owner', 'admin', 'supervisor', ...(deliveryEdit ? ['coordinador'] : []))(req, res, next);
});

router.get('/reports/customers-without-address', requireRole('owner', 'admin', 'supervisor'), async (req, res) => {
  try {
    const csv = await missingCustomerLocationsCsv(getPool(), req.orgId);
    res.set('Cache-Control', 'no-store');
    res.attachment('clientes_entregados_sin_direccion.csv').type('text/csv').send(csv);
  } catch (err) {
    console.error('[Orders/customers-without-address]', err.message);
    res.status(500).json({ error: 'No se pudo generar el listado de clientes sin dirección.' });
  }
});

router.patch('/delivery-zone', async (req, res) => {
  const { source, id, zoneId } = req.body || {};
  if (!['bot', 'shopify'].includes(source) || !/^\d+$/.test(String(id))
    || (zoneId !== null && !zoneById(zoneId))) {
    return res.status(400).json({ success: false, error: 'Pedido o zona inválida' });
  }

  try {
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const result = await getPool().query(
      `UPDATE ${table} SET delivery_zone_override = $1 WHERE id = $2 AND organization_id = $3`,
      [zoneId, id, req.orgId]
    );
    if (!result.rowCount) return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    res.json({ success: true });
  } catch (error) {
    console.error('[Orders] Error al guardar zona de despacho:', error.message);
    res.status(500).json({ success: false, error: 'No se pudo guardar la zona de despacho' });
  }
});

/**
 * POST /api/orders
 * Crear pedido manual. saleType='warehouse' registra la entrega y el pago al crear.
 */
router.post('/', async (req, res) => {
  try {
    const { customerName, phone, address, city, items, status, saleType, paymentMethod, receiverId, warehouseNote } = req.body;
    const warehouseSale = saleType === 'warehouse';
    if (saleType != null && !['delivery', 'warehouse'].includes(saleType)) {
      return res.status(400).json({ error: 'Tipo de pedido inválido' });
    }
    const hasPhone = phone != null && (typeof phone !== 'string' || phone.trim() !== '');
    const customerPhone = warehouseSale && typeof phone === 'string' ? normalizePhone(phone) : phone;
    if (warehouseSale) {
      if (hasPhone && (typeof phone !== 'string' || !/^\+?[\d\s().-]+$/.test(phone.trim()) || !customerPhone || customerPhone.length > 15)) {
        return res.status(400).json({ error: 'Corrige el teléfono o deja el campo vacío' });
      }
      if (!['efectivo', 'tarjeta', ...CARD_PAYMENT_METHODS].includes(paymentMethod)) {
        return res.status(400).json({ error: 'Selecciona efectivo o tarjeta para registrar la venta en bodega' });
      }
      if (!Number.isInteger(receiverId) || receiverId <= 0 || receiverId > 2147483647) {
        return res.status(400).json({ error: 'Selecciona al despachador que recibió el pago' });
      }
      if (warehouseNote != null && (typeof warehouseNote !== 'string' || warehouseNote.length > 1000)) {
        return res.status(400).json({ error: 'La nota interna debe ser un texto de hasta 1000 caracteres' });
      }
    }
    if (customerName != null && typeof customerName !== 'string') {
      return res.status(400).json({ error: 'Nombre del cliente inválido' });
    }
    const submittedName = customerName?.trim() || null;
    if (!warehouseSale && !submittedName) return res.status(400).json({ error: 'El nombre del cliente es requerido' });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Agrega al menos un producto' });

    let lines, total, deliveryFee;
    if (req.body.manualPricing) {
      const quote = await manualPricing.quoteOrder(db, req.orgId, customerPhone, req.body);
      manualPricing.verify(quote, req.body.quoteSignature);
      lines = quote.items;
      total = quote.total;
      deliveryFee = quote.deliveryFee;
      if (warehouseSale && deliveryFee) return res.status(400).json({ error: 'La venta en bodega no lleva cargo por despacho' });
    } else {
      lines = [];
      for (const item of items) {
        const name = item?.name || item?.title;
        if (typeof name !== 'string' || !name.trim()) {
          return res.status(400).json({ error: 'Completa el nombre de todos los productos' });
        }
        const rawQuantity = item.quantity === undefined ? 1 : item.quantity;
        const quantity = Number(rawQuantity);
        if (!['number', 'string'].includes(typeof rawQuantity) || !Number.isSafeInteger(quantity) || quantity < 1) {
          return res.status(400).json({ error: 'Ingresa una cantidad entera mayor que cero para cada producto' });
        }
        const price = Number(item.price);
        if (!['string', 'number'].includes(typeof item.price) || String(item.price).trim() === '' || !Number.isFinite(price) || price < 0) {
          return res.status(400).json({ error: 'Ingresa el precio de cada producto. Puedes escribir 0 si es gratis.' });
        }
        lines.push({ name: name.trim(), quantity, price });
      }
      total = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
      if (!Number.isFinite(total)) return res.status(400).json({ error: 'El total del pedido es inválido' });
    }
    const itemsJson = JSON.stringify(lines);

    const pin = warehouseSale ? null : deliveryPointParam(req.body);
    const shippingAddress = !warehouseSale && (address || (pin && pin !== 'null'))
      ? { address1: address, city: city || '', ...addressDetails(req.body) }
      : null;
    const shippingJson = deliveryFee
      ? JSON.stringify(withOrderDeliveryFee(shippingAddress, deliveryFee, total))
      : shippingAddress && JSON.stringify(shippingAddress);
    const billing = req.body.billingProfileId == null ? null : await require('../services/billing-profiles')
      .billingSnapshot(getPool(), req.orgId, customerPhone, req.body.billingProfileId);
    const orderStatus = warehouseSale ? 'paid' : (status || 'nuevo');
    const method = warehouseSale ? paymentMethod : null;
    const { cash, transfer } = paymentBreakdown(method, total);
    const { rows } = await getPool().query(
      `INSERT INTO orders
         (organization_id, customer_name, customer_phone, shipping_address, items, total_price, status,
          warehouse_sale, payment_method, payment_cash_amount, payment_transfer_amount, payment_record_source,
          delivered_at, payment_marked_at, created_at, warehouse_payment_receiver_id, warehouse_note, manual_delivery_point${billing ? ', billing_snapshot' : ''})
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               CASE WHEN $8 THEN 'warehouse' END,
               CASE WHEN $8 THEN NOW() END, CASE WHEN $8 THEN NOW() END, NOW(), receiver.id, $13, NULLIF($14::jsonb, 'null'::jsonb)${billing ? ', $15::jsonb' : ''}
       FROM (SELECT 1) AS sale
       LEFT JOIN users AS receiver ON receiver.id = $12 AND receiver.organization_id = $1
         AND receiver.role IN ('repartidor', 'coordinador') AND receiver.merged_into_user_id IS NULL
       WHERE NOT $8 OR receiver.id IS NOT NULL
       RETURNING *`,
      [req.orgId, warehouseSale ? submittedName : customerName, customerPhone || null, shippingJson, itemsJson, String(total),
        orderStatus, warehouseSale, method, cash, transfer, warehouseSale ? receiverId : null,
        warehouseSale ? (warehouseNote?.trim() || null) : null, pin, ...(billing ? [billing] : [])]
    );
    if (!rows[0]) return res.status(400).json({ error: 'El despachador seleccionado no está disponible en esta tienda' });
    res.status(201).json({ order: rows[0] });
  } catch (err) {
    console.error('[Orders] Error creando pedido manual:', err.message);
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  }
});

/**
 * GET /api/orders
 * Todas las órdenes de la organización con info de conversación
 */
function displayedBotStatus(order) {
  if (isResetCashPayment(order) && ['paid', 'payment_received'].includes(order.status)) {
    return order.delivered_at ? 'entregado' : 'nuevo';
  }
  return order.status;
}

router.get('/', async (req, res) => {
  try {
    const { rows: orders } = await getPool().query(
      `SELECT
        o.*,
        o.updated_at::text AS payment_version,
        o.payment_marked_at::text AS payment_mark,
        COALESCE(NULLIF(receiver.name, ''), receiver.email) AS warehouse_payment_receiver_name,
        c.phone_number,
        c.pipeline_state,
        CASE
          WHEN o.customer_name IS NULL OR LOWER(TRIM(o.customer_name)) IN ('cliente','sin nombre','cliente sin nombre')
          THEN COALESCE(ct.name, o.customer_name)
          ELSE o.customer_name
        END AS customer_name_resolved,
        ct.address1  AS contact_address1,
        ct.address2 AS contact_address2, ct.address_description AS contact_description,
        ct.address   AS contact_address,
        ct.city      AS contact_city,
        ct.province  AS contact_province
      FROM orders o
      LEFT JOIN users receiver ON receiver.id = o.warehouse_payment_receiver_id AND receiver.organization_id = o.organization_id
      LEFT JOIN conversations c ON o.conversation_id = c.id
      LEFT JOIN LATERAL (
        SELECT name, address1, address, address2, address_description, city, province
        FROM contacts
        WHERE organization_id = o.organization_id
          AND phone = ANY(ARRAY[
                o.customer_phone,
                CASE WHEN o.customer_phone ~ '^569' THEN SUBSTRING(o.customer_phone FROM 3) END,
                CASE WHEN o.customer_phone ~ '^9'   THEN '56' || o.customer_phone END,
                CASE WHEN o.customer_phone ~ '^569' THEN '+' || o.customer_phone END
              ])
        LIMIT 1
      ) ct ON true
      WHERE o.organization_id = $1
      ORDER BY o.created_at DESC`,
      [req.orgId]
    );

    const showBilling = ['owner', 'admin', 'supervisor'].includes(req.role);
    const parsed = orders.map(({ billing_snapshot, ...o }) => {
      const addr = shippingObject(o.shipping_address);
      // Si la orden no tiene dirección propia, usar la del contacto
      if (!o.warehouse_sale && !addr.address && !addr.address1) {
        if (o.contact_address1) addr.address1 = o.contact_address1;
        else if (o.contact_address) addr.address1 = o.contact_address;
        if (o.contact_address2) addr.address2 = o.contact_address2;
        if (o.contact_description) addr.addressDescription = o.contact_description;
        if (o.contact_city)     addr.city     = o.contact_city;
        if (o.contact_province) addr.province = o.contact_province;
      }
      return {
        ...o,
        ...(showBilling && { billing_snapshot }),
        customer_name:    o.customer_name_resolved || o.customer_name,
        status:           displayedBotStatus(o),
        can_edit_payment_method: showBilling && canEditOrderPaymentMethod('bot', o),
        delivery_follow_up: deliveryFollowUp.deliveryFollowUp(o),
        items:            safeJSON(o.items, []),
        shipping_address: addr,
        delivery_zone: o.warehouse_sale ? null : orderDeliveryLocation(o, 'bot').zone,
      };
    });

    res.json({ success: true, data: parsed, deliveryZones });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/orders/stats
 * Panorama general de ventas de la empresa (bot + Shopify)
 */
router.get('/stats', async (req, res) => {
  try {
    const pool = getPool();

    // Los pedidos del CRM que pasan por Shopify ya se cuentan en Shopify.
    const { rows: [sales] } = await pool.query(`
      WITH sales AS (
        SELECT total_price, (shopify_created_at AT TIME ZONE 'America/Santiago')::date AS sale_date
        FROM shopify_orders
        WHERE organization_id = $1
          AND (financial_status IS NULL OR UPPER(financial_status) NOT IN ('VOIDED','REFUNDED'))
        UNION ALL
        SELECT total_price::numeric, (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date
        FROM orders
        WHERE organization_id = $1 AND warehouse_sale AND status = 'paid'
      ), today AS (
        SELECT (NOW() AT TIME ZONE 'America/Santiago')::date AS local_date
      )
      SELECT SUM(total_price) FILTER (WHERE sale_date = local_date) AS today_total,
             COUNT(*) FILTER (WHERE sale_date = local_date) AS today_count,
             SUM(total_price) FILTER (WHERE DATE_TRUNC('month', sale_date) = DATE_TRUNC('month', local_date)) AS month_total,
             COUNT(*) FILTER (WHERE DATE_TRUNC('month', sale_date) = DATE_TRUNC('month', local_date)) AS month_count,
             SUM(total_price) AS all_total, COUNT(*) AS all_count
      FROM sales CROSS JOIN today
    `, [req.orgId]);

    res.json({
      success: true,
      data: {
        ventasHoy: Number(sales.today_total || 0),
        pedidosHoy: Number(sales.today_count),
        ventasMes: Number(sales.month_total || 0),
        pedidosMes: Number(sales.month_count),
        ventasTotal: Number(sales.all_total || 0),
        pedidosTotal: Number(sales.all_count),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/orders/history/:phone
 * Historial de compras de un cliente por número de teléfono.
 * Busca en shopify_orders con variantes del número (56xxx, 9xxx, +56xxx).
 */
router.get('/history/:phone', async (req, res) => {
  try {
    const pool  = getPool();
    const phone = req.params.phone.replace(/\s+/g, '');
    // Incluye formatos equivalentes y teléfonos anteriores que estén unidos
    // por una identidad fuerte (Shopify, email o nombre+dirección).
    const variants = await resolveCustomerPhones(pool, req.orgId, phone);

    const { rows: shopifyOrders } = await pool.query(`
      SELECT id, shopify_order_id, shopify_name, customer_name, customer_phone, total_price,
             financial_status, fulfillment_status, shopify_created_at, items, delivery_note,
             COALESCE(shipping_address1, raw_json->'shippingAddress'->>'address1') AS shipping_address1,
             COALESCE(shipping_address2, raw_json->'shippingAddress'->>'address2') AS shipping_address2,
             shipping_address_description, shipping_city, manual_delivery_point, payment_method, payment_marked_at,
             payment_cash_amount, payment_transfer_amount, payment_record_source,
             crm_status, delivered_at, delivery_date::text AS delivery_date
      FROM shopify_orders
      WHERE organization_id = $1
        AND customer_phone = ANY($2::text[])
      ORDER BY shopify_created_at DESC
      LIMIT 20
    `, [req.orgId, variants]);

    const { rows: botOrders } = await pool.query(`
      SELECT id, customer_name, customer_phone, total_price, status, created_at, items, shipping_address, manual_delivery_point,
             delivery_note, notes, payment_method, payment_marked_at, payment_cash_amount,
             payment_transfer_amount, payment_record_source, delivered_at, delivery_date::text AS delivery_date
      FROM orders
      WHERE organization_id = $1
        AND customer_phone = ANY($2::text[])
        AND status NOT IN ('cancelled')
      ORDER BY created_at DESC
      LIMIT 10
    `, [req.orgId, variants]);

    // Dirección actual del contacto (fuente autoritativa)
    const { rows: contactRows } = await pool.query(`
      SELECT address1, address, address2, address_description, city FROM contacts
      WHERE organization_id = $1 AND phone = ANY($2::text[])
      ORDER BY updated_at DESC NULLS LAST
      LIMIT 1
    `, [req.orgId, variants]);
    const contactAddress = contactRows[0]
      ? [contactRows[0].address1 || contactRows[0].address, contactRows[0].address2, contactRows[0].city, contactRows[0].address_description].filter(Boolean).join(', ')
      : null;

    // Resumen agregado
    const validShopify = shopifyOrders.filter(o => !['VOIDED','REFUNDED'].includes((o.financial_status||'').toUpperCase()));
    const totalGastado  = validShopify.reduce((s, o) => s + parseFloat(o.total_price || 0), 0);
    const totalPedidos  = validShopify.length;
    const ultimaCompra  = shopifyOrders[0]?.shopify_created_at || null;

    res.json({
      success: true,
      data: {
        summary: { totalPedidos, totalGastado, ultimaCompra },
        contactAddress,
        shopifyOrders,
        botOrders,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/orders/shopify
 * Lee las órdenes de Shopify desde nuestra DB, auto-completando dirección
 * desde contacts cuando la orden no la tiene.
 * IMPORTANTE: debe estar ANTES de /:id para no ser interceptado.
 */
router.get('/shopify', async (req, res) => {
  try {
    const pool     = getPool();
    const lastSync = await db.getShopifyOrdersSyncedAt(req.orgId);

    // JOIN con contacts — el contacto ES la fuente autoritativa de dirección.
    // El teléfono normalizado (56XXXXXXXXX) es la clave de enlace.
    // El CASE en el JOIN maneja teléfonos sin normalizar en shopify_orders (registros legacy).
    const { rows } = await pool.query(`
      SELECT
        so.*,
        so.updated_at::text AS payment_version,
        so.payment_marked_at::text AS payment_mark,
        ct.address1   AS contact_address1,
        ct.address2 AS contact_address2, ct.address_description AS contact_description,
        ct.city       AS contact_city,
        ct.province   AS contact_province
      FROM shopify_orders so
      LEFT JOIN LATERAL (
        SELECT address1, address2, address_description, city, province
        FROM contacts
        WHERE organization_id = so.organization_id
          AND phone = CASE
            WHEN so.customer_phone ~ '^9[0-9]{8}$' THEN '56' || so.customer_phone
            ELSE so.customer_phone
          END
        LIMIT 1
      ) ct ON true
      WHERE so.organization_id = $1
      ORDER BY so.shopify_created_at DESC NULLS LAST
    `, [req.orgId]);

    // La dirección guardada con el pedido incluye el departamento de esa entrega.
    // Los pedidos sin dirección pueden usar la ficha del contacto.
    const orders = rows.map(o => {
      const result = { ...o, delivery_follow_up: deliveryFollowUp.deliveryFollowUp(o),
        can_edit_payment_method: ['owner', 'admin', 'supervisor'].includes(req.role) && canEditOrderPaymentMethod('shopify', o) };
      result.delivery_zone = orderDeliveryLocation(o, 'shopify').zone;
      const location = shopifyAddress(o);
      result.shipping_address1 = location.address || o.contact_address1;
      result.shipping_city = location.city || o.contact_city;
      result.shipping_address2 = location.address ? location.address2 : o.contact_address2;
      result.shipping_address_description = location.address ? location.addressDescription : o.contact_description;
      delete result.contact_address2;
      delete result.contact_description;
      // Limpiar campos auxiliares del JOIN
      delete result.contact_address1;
      delete result.contact_city;
      delete result.contact_province;
      return result;
    });

    res.json({ success: true, orders, total: orders.length, lastSync });
  } catch (err) {
    console.error('[Orders/Shopify GET]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/shopify/:id/address
 * Editar dirección de una orden de Shopify (en nuestra DB local).
 * Body: { address1, city, province }
 */
router.patch('/shopify/:id/address', async (req, res) => {
  try {
    const { address1, city, updateContact = false } = req.body;
    const details = addressDetails(req.body);
    const pin = deliveryPointParam(req.body);
    if (!address1?.trim()) return res.status(400).json({ error: 'address1 es requerido' });

    const pool = getPool();
    const { rows: [before] } = await pool.query(
      'SELECT * FROM shopify_orders WHERE id = $1 AND organization_id = $2',
      [parseInt(req.params.id), req.orgId]
    );
    if (!before) return res.status(404).json({ error: 'Orden no encontrada' });
    const { rows } = await pool.query(
      `UPDATE shopify_orders
         SET shipping_city       = COALESCE($3, shipping_city),
             shipping_address1   = $2,
             shipping_address2 = COALESCE($5, shipping_address2), shipping_address_description = COALESCE($6, shipping_address_description),
             manual_delivery_point = CASE WHEN $7::jsonb IS NOT NULL THEN NULLIF($7::jsonb, 'null'::jsonb)
               WHEN shipping_address1 IS NOT DISTINCT FROM $2
               AND shipping_city IS NOT DISTINCT FROM COALESCE($3, shipping_city) THEN manual_delivery_point END,
             synced_at           = NOW()
       WHERE id = $1 AND organization_id = $4
       RETURNING *`,
      [parseInt(req.params.id), address1.trim(), city?.trim() || null, req.orgId, details.address2 ?? null, details.addressDescription ?? null, pin]
    );

    if (!rows.length) return res.status(404).json({ error: 'Orden no encontrada' });

    // Cuando se edita desde el historial, el usuario puede convertir esta
    // dirección en la dirección vigente del cliente.
    if (updateContact && rows[0].customer_phone) {
      await getPool().query(
        `UPDATE contacts SET
           address1   = $2,
           address    = $2,
           city       = $3, address2 = COALESCE($5, address2), address_description = COALESCE($6, address_description),
           manual_delivery_point = CASE WHEN $7::jsonb IS NOT NULL THEN NULLIF($7::jsonb, 'null'::jsonb)
             WHEN address1 IS NOT DISTINCT FROM $2 AND city IS NOT DISTINCT FROM $3 THEN manual_delivery_point END,
           updated_at = NOW()
         WHERE organization_id = $1 AND phone = $4`,
        [req.orgId, address1.trim(), city?.trim() || null, rows[0].customer_phone, details.address2 ?? null, details.addressDescription ?? null, pin]
      );
    }

    const notification = await sendOrderEditNotification(req.orgId, {
      source: 'shopify', id: rows[0].shopify_order_id, before, after: rows[0],
    });
    res.json({ success: true, data: rows[0], notification });
  } catch (err) {
    console.error('[Orders/Shopify PATCH address]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/orders/shopify/sync
 * Llama a Shopify, trae TODAS las órdenes y las upsertea en nuestra DB.
 */
router.post('/shopify/sync', async (req, res) => {
  try {
    const ds = await db.getPrimaryDataSource(req.orgId);
    if (!ds) return res.status(400).json({ success: false, error: 'No hay fuente de datos Shopify configurada' });

    const { shop, token } = shopifyApi.credentialsFrom(ds);
    const orders = await shopifyApi.getAllOrders(shop, token, { status: 'any' });

    await db.upsertShopifyOrders(req.orgId, orders);

    const lastSync = await db.getShopifyOrdersSyncedAt(req.orgId);
    res.json({ success: true, synced: orders.length, lastSync });
  } catch (err) {
    console.error('[Orders/Shopify SYNC]', err.message);
    if (err.message.includes('accessToken') || err.message.includes('401')) {
      return res.status(401).json({
        success: false,
        error:   'La conexión con Shopify expiró. Ve a Ajustes → Shopify → Reconectar.',
        code:    'SHOPIFY_RECONNECT',
      });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/:id/items
 * Reemplaza los items de un pedido bot y recalcula el total.
 * Body: { items: [{ name, quantity, price }] }
 */
router.patch('/:id/billing-profile', async (req, res) => {
  const id = Number(req.params.id);
  const profileId = req.body?.billingProfileId;
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647 || profileId == null) {
    return res.status(400).json({ error: 'Selecciona un pedido y un perfil de facturación.' });
  }
  try {
    const pool = getPool();
    const { rows: [order] } = await pool.query(
      `SELECT customer_phone, billing_snapshot FROM orders WHERE id = $1 AND organization_id = $2`,
      [id, req.orgId],
    );
    if (!order) return res.status(404).json({ error: 'Pedido no encontrado.' });
    if (order.billing_snapshot) return res.status(409).json({ error: 'El pedido ya tiene datos de facturación.' });
    const billing = await require('../services/billing-profiles')
      .billingSnapshot(pool, req.orgId, order.customer_phone, profileId);
    const { rows: [updated] } = await pool.query(
      `UPDATE orders SET billing_snapshot = $3::jsonb, updated_at = NOW()
        WHERE id = $1 AND organization_id = $2 AND billing_snapshot IS NULL
          AND customer_phone IS NOT DISTINCT FROM $4
        RETURNING billing_snapshot`,
      [id, req.orgId, billing, order.customer_phone],
    );
    if (!updated) return res.status(409).json({ error: 'El pedido cambió. Actualiza Pedidos y vuelve a revisarlo.' });
    res.json(updated);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudieron guardar los datos de facturación.' });
  }
});

router.patch('/:id/items', async (req, res) => {
  let client;
  try {
    const { items, paidEdit } = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'items debe ser un array' });
    const clean = items.map(item => ({
      ...item,
      name: String(item?.name || item?.title || '').trim().slice(0, 200),
      title: String(item?.name || item?.title || '').trim().slice(0, 200),
      quantity: Math.round(Number(item?.quantity)),
      price: Math.round(Number(item?.price)),
    }));
    if (!clean.length || clean.some(item => !item.name || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > 1000 || !Number.isSafeInteger(item.price) || item.price < 0 || item.price > 100000000)) {
      return res.status(400).json({ error: 'Productos inválidos' });
    }
    const itemsTotal = clean.reduce((s, i) => s + i.price * i.quantity, 0);
    const orderId = Number(req.params.id);
    if (!/^\d+$/.test(req.params.id) || !Number.isInteger(orderId) || orderId <= 0 || orderId > 2147483647) {
      return res.status(400).json({ error: 'Pedido inválido' });
    }
    client = await getPool().connect();
    await client.query('BEGIN');
    if (paidEdit) {
      // Repartos adquiere el bloqueo de la ruta antes del pedido.
      await client.query(
        `SELECT id FROM delivery_routes
          WHERE organization_id = $1
            AND (stop_payments ? $2 OR (status IN ('draft', 'sent') AND started_at IS NULL))
          ORDER BY id FOR UPDATE`,
        [req.orgId, `bot_${orderId}`]
      );
    }
    const { rows: [before] } = await client.query(
      'SELECT * FROM orders WHERE id = $1 AND organization_id = $2 FOR UPDATE',
      [orderId, req.orgId]
    );
    if (!before) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    const isPaid = ['paid', 'payment_received'].includes(before.status);
    if (isPaid !== Boolean(paidEdit)) {
      throw Object.assign(new Error('El estado del pedido cambió. Actualiza la ficha antes de editar.'), { status: 409 });
    }

    const deliveryFee = orderDeliveryFee(before.shipping_address);
    let total = itemsTotal + deliveryFee;
    let cash = before.payment_cash_amount;
    let correctCash = false;
    if (isPaid) {
      const updatedAt = before.updated_at == null ? null : new Date(before.updated_at).toISOString();
      if (paidEdit.updatedAt !== updatedAt) {
        throw Object.assign(new Error('El pedido cambió. Actualiza la ficha antes de editar.'), { status: 409 });
      }
      const storedItems = safeJSON(before.items, []);
      const previousItems = Array.isArray(storedItems) ? storedItems : [];
      const previousItemsTotal = previousItems.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0);
      const previousTotal = Number(before.total_price);
      // Conserva los ajustes aplicados al total, como descuentos o despacho.
      total = itemsTotal + previousTotal - previousItemsTotal;
      if (!Number.isSafeInteger(total) || total <= 0 || total > 2147483647) {
        throw Object.assign(new Error('El total debe ser un monto válido en pesos.'), { status: 400 });
      }
      if (before.payment_method === 'efectivo') {
        cash = paidEdit.cash;
        if (!Number.isSafeInteger(cash) || cash !== total) {
          throw Object.assign(new Error('El efectivo recibido debe coincidir con el total del pedido pagado.'), { status: 400 });
        }
        correctCash = cash !== Number(before.payment_cash_amount ?? previousTotal);
        if (correctCash && await installmentTotal(client, req.orgId, 'bot', orderId) > 0) {
          throw Object.assign(new Error('Este pedido tiene abonos. Revisa su cuenta antes de corregir el efectivo.'), { status: 409 });
        }
      } else if (total !== previousTotal) {
        throw Object.assign(new Error('El total debe coincidir con el pago ya registrado para este medio de pago.'), { status: 409 });
      }
    }

    const { rows: [updated] } = await client.query(
      `UPDATE orders SET items = $1, total_price = $2,
         payment_cash_amount = CASE WHEN $6::boolean THEN $5 ELSE payment_cash_amount END,
         shipping_address = COALESCE($7, shipping_address), updated_at = NOW()
        WHERE id = $3 AND organization_id = $4 RETURNING *`,
      [JSON.stringify(clean), String(total), orderId, req.orgId, cash, correctCash,
        deliveryFee ? JSON.stringify(withOrderDeliveryFee(before.shipping_address, deliveryFee, total)) : null]
    );

    if (correctCash) {
      const stopKey = `bot_${orderId}`;
      await client.query(
        `UPDATE delivery_routes
            SET stop_payment_amounts = jsonb_set(stop_payment_amounts, ARRAY[$2, 'cash'], to_jsonb($3::numeric))
          WHERE organization_id = $1 AND stop_payments->>$2 = 'efectivo'
            AND stop_statuses->>$2 = 'entregado' AND jsonb_typeof(stop_payment_amounts->$2) = 'object'`,
        [req.orgId, stopKey, cash]
      );
    }
    const syncedRoutes = isPaid && before.delivered_at ? 0 : await syncOrderIntoUnstartedRoutes(client, req.orgId, 'bot', orderId, clean, total);
    await client.query('COMMIT');
    const notification = isPaid ? null : await sendOrderEditNotification(req.orgId, {
      source: 'bot', id: orderId, before, after: updated,
    });
    res.json({ success: true, data: updated, notification, syncedRoutes, checklistReset: syncedRoutes > 0 });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (!err.status) console.error('[Orders/items]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'No se pudieron guardar los productos.' });
  } finally { client?.release(); }
});

/**
 * PATCH /api/orders/:id/address
 * Actualizar dirección de un pedido (bot) sin conversación o con dirección vacía
 */
router.patch('/:id/address', async (req, res) => {
  try {
    const { address, city, updateContact = false } = req.body;
    if (!address) return res.status(400).json({ error: 'address es requerido' });
    const details = addressDetails(req.body);
    const pin = deliveryPointParam(req.body);
    const pool = getPool();
    const orderId = parseInt(req.params.id);
    const { rows: [before] } = await pool.query(
      'SELECT * FROM orders WHERE id = $1 AND organization_id = $2',
      [orderId, req.orgId]
    );
    if (!before) return res.status(404).json({ error: 'Pedido no encontrado' });
    const oldAddress = shippingObject(before.shipping_address);
    const addrJson = JSON.stringify({ ...oldAddress, address, city: city || '', ...details });
    const sameStreet = (oldAddress.address || oldAddress.address1) === address && (oldAddress.city || '') === (city || '');
    const { rows: [order] } = await pool.query(
      `UPDATE orders SET shipping_address = $1,
         manual_delivery_point = CASE WHEN $6::jsonb IS NOT NULL THEN NULLIF($6::jsonb, 'null'::jsonb)
           WHEN shipping_address IS NOT DISTINCT FROM $1 OR ($4 AND shipping_address IS NOT DISTINCT FROM $5) THEN manual_delivery_point END
       WHERE id = $2 AND organization_id = $3 RETURNING *`,
      [addrJson, orderId, req.orgId, sameStreet, before.shipping_address, pin]
    );
    if (updateContact && order.customer_phone) {
      await pool.query(
        `UPDATE contacts SET
           address1 = $2,
           address = $2,
           city = $3, address2 = COALESCE($5, address2), address_description = COALESCE($6, address_description),
           manual_delivery_point = CASE WHEN $7::jsonb IS NOT NULL THEN NULLIF($7::jsonb, 'null'::jsonb)
             WHEN address1 IS NOT DISTINCT FROM $2 AND city IS NOT DISTINCT FROM $3 THEN manual_delivery_point END,
           updated_at = NOW()
         WHERE organization_id = $1 AND phone = $4`,
        [req.orgId, address.trim(), city?.trim() || null, order.customer_phone, details.address2 ?? null, details.addressDescription ?? null, pin]
      );
    }
    const notification = await sendOrderEditNotification(req.orgId, {
      source: 'bot', id: orderId, before, after: order,
    });
    res.json({ success: true, order, notification });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET /api/orders/:id
 * Detalle de una orden
 */
/**
 * GET /api/orders/scheduled
 * IMPORTANTE: debe estar ANTES de /:id para no ser interceptado por el wildcard.
 */
router.get('/scheduled', async (req, res) => {
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT so.*, c.contact_name, c.phone_number AS conv_phone
       FROM scheduled_orders so
       LEFT JOIN conversations c ON c.id = so.conversation_id
       WHERE so.organization_id = $1
       ORDER BY so.desired_date ASC, so.created_at DESC`,
      [req.orgId]
    );
    res.json({ success: true, orders: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/scheduled/:id/cancel
 * IMPORTANTE: debe estar ANTES de /:id para no ser interceptado.
 */
router.patch('/scheduled/:id/cancel', async (req, res) => {
  try {
    const pool = getPool();
    const { rowCount } = await pool.query(
      `UPDATE scheduled_orders SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND status = 'pending'`,
      [req.params.id, req.orgId]
    );
    if (!rowCount) return res.status(404).json({ success: false, error: 'No encontrado o ya procesado' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─── COBRANZA ─────────────────────────────────────────────────────────────
 * OJO: estas rutas van ANTES de router.get('/:id'), si no Express matchea
 * '/pending-charge' como un id de pedido.
 */

/**
 * GET /api/orders/pending-charge
 * Pedidos entregados, marcados como transferencia por el repartidor, que
 * todavía no tienen comprobante verificado. Alimenta el tab "Por cobrar".
 */
router.get('/pending-charge', async (req, res) => {
  try {
    const dateRange = collection.normalizeChargeDateRange({ from: req.query.from, to: req.query.to });
    const [orders, settings] = await Promise.all([
      collection.getPendingCharges(req.orgId, dateRange),
      collection.getChargeSettings(req.orgId),
    ]);
    // Preview del mensaje tal como le llegaría a cada cliente
    const withPreview = orders.map(o => ({
      ...o,
      preview: collection.buildChargeMessage(o, settings),
    }));
    res.json({
      success: true,
      orders:  withPreview,
      total:   withPreview.reduce((s, o) => s + o.total_price, 0),
      settings,
    });
  } catch (err) {
    console.error('[Orders/pending-charge]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/orders/send-charge
 * Envía el mensaje de cobro a los pedidos seleccionados.
 * Body: { orders: [{ source: 'bot'|'shopify', id }], force?: boolean }
 *
 * Nunca falla en bloque: devuelve el resultado pedido por pedido, para que el
 * panel pueda mostrar cuáles salieron y cuáles no (y por qué).
 */
router.post('/verify-charges', async (req, res) => {
  const selection = req.body.orders;
  if (!Array.isArray(selection) || !selection.length || selection.length > 5 || selection.some(o => !o || !['bot','shopify'].includes(o.source) || o.id == null)) return res.status(400).json({ success: false, error: 'Selecciona entre 1 y 5 pedidos válidos' });
  try {
    const results = await collection.reconcileCharges(req.orgId, selection, io);
    res.json({ success: true, results });
  } catch (err) { res.status(502).json({ success: false, error: err.message }); }
});

router.post('/delivery-follow-up', async (req, res) => {
  const selection = req.body?.orders;
  if (!deliveryFollowUp.validSelection(selection)) {
    return res.status(400).json({ error: `Selecciona entre 1 y ${deliveryFollowUp.MAX_ORDERS} pedidos válidos.` });
  }
  try {
    if (!await deliveryFollowUp.enabled(req.orgId)) {
      return res.status(409).json({ error: 'El seguimiento con IA por Evolution no está disponible en esta tienda.' });
    }
    const results = await deliveryFollowUp.enqueue(req.orgId, selection, io);
    res.json({ results });
  } catch (error) {
    console.error('[Orders/delivery-follow-up]', error.code || error.name);
    res.status(500).json({ error: 'No se pudo preparar el seguimiento de entrega.' });
  }
});

router.post('/send-charge', async (req, res) => {
  const { orders: selection = [], force = false, template = null, mode = 'charge', aiOnly = false } = req.body;
  if (!['charge', 'voucher'].includes(mode)) {
    return res.status(400).json({ success: false, error: "mode debe ser 'charge' o 'voucher'" });
  }
  if (typeof aiOnly !== 'boolean' || (aiOnly && (template || force))) {
    return res.status(400).json({ success: false, error: 'Los avisos con IA requieren el flujo normal de envío por Evolution.' });
  }
  if (template && template !== collection.CHARGE_TEMPLATE_NAME) {
    return res.status(400).json({ success: false, error: `El template "${template}" no es compatible con cobranza. Usa ${collection.CHARGE_TEMPLATE_NAME}.` });
  }
  if (!Array.isArray(selection) || selection.length === 0) {
    return res.status(400).json({ success: false, error: 'Selecciona al menos un pedido' });
  }
  if (selection.some(item => !item || !['bot', 'shopify'].includes(item.source) || item.id == null || String(item.id).length > 100)) {
    return res.status(400).json({ success: false, error: 'La selección contiene pedidos inválidos' });
  }
  if (selection.length > 100) {
    return res.status(400).json({ success: false, error: 'Máximo 100 pedidos por envío' });
  }

  try {
    const pending = await collection.getPendingCharges(req.orgId);
    const uniqueSelection = [...new Map(selection.map(sel => [`${sel?.source}:${sel?.id}`, sel])).values()];
    const selected = [];
    const results = [];

    for (const sel of uniqueSelection) {
      const order = pending.find(
        o => o.source === sel.source && String(o.id) === String(sel.id)
      );
      if (!order) {
        results.push({ ...sel, ok: false, reason: 'no_por_cobrar' });
        continue;
      }
      if (['pending', 'pre_verified'].includes(order.proof_status)) {
        results.push({ ...sel, ok: false, reason: 'voucher_por_revisar', proofId: order.proof_id });
        continue;
      }
      selected.push(order);
    }

    const grouped = new Map();
    selected.forEach(order => {
      const phone = db.normalizePhone(order.customer_phone || '');
      const key = phone || `${order.source}:${order.id}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(order);
    });

    const prepareGroup = async orders => {
      const lead = orders[0];
      let r;
      try {
        r = await collection.sendChargeGroupRequest(req.orgId, orders, { force, io, templateOverride: template, mode, aiOnly });
      } catch (error) {
        console.error('[Orders/send-charge] No se pudo procesar un grupo:', error.code || error.name);
        r = { ok: false, reason: 'error_envio' };
      }
      return {
        source: lead.source,
        id:     lead.id,
        label:  orders.map(order => order.order_label).join(', '),
        name:   lead.customer_name,
        orderCount: orders.length,
        ...r,
      };
    };
    const groups = [...grouped.values()];
    const concurrency = aiOnly ? 4 : 1;
    for (let index = 0; index < groups.length; index += concurrency) {
      results.push(...await Promise.all(groups.slice(index, index + concurrency).map(prepareGroup)));
    }

    const accepted = results.filter(result => result.ok && !result.queued);
    const queued = results.filter(result => result.ok && result.queued).length;
    const sent = accepted.length;
    const sentOrders = accepted.reduce((sum, result) => sum + (result.orderCount || 0), 0);
    res.json({ success: true, sent, sentOrders, queued, failed: results.length - sent - queued, mode, results });
  } catch (err) {
    console.error('[Orders/send-charge]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/payment-method
 * Corregir a mano el medio de pago de un pedido (si el repartidor se equivocó).
 * Body: { source: 'bot'|'shopify', id, paymentMethod, paymentCashAmount?, paymentTransferAmount? }
 */
router.patch('/payment-method', async (req, res) => {
  const { source, id, paymentMethod, paymentCashAmount, paymentTransferAmount } = req.body;
  const VALID = ['efectivo', 'transferencia', 'mixto', 'otro', ...CARD_PAYMENT_METHODS, null];
  if (!['bot', 'shopify'].includes(source)) {
    return res.status(400).json({ success: false, error: "source debe ser 'bot' o 'shopify'" });
  }
  if (!VALID.includes(paymentMethod ?? null)) {
    return res.status(400).json({ success: false, error: 'Medio de pago inválido' });
  }

  try {
    const pool = getPool();
    const method = paymentMethod ?? null;
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const idCol = source === 'shopify' ? 'shopify_order_id' : 'id';
    const { rows: [existing] } = await pool.query(
      `SELECT total_price FROM ${table} WHERE ${idCol} = $1 AND organization_id = $2`,
      [source === 'shopify' ? String(id) : parseInt(id), req.orgId]
    );
    if (!existing) return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    const total = Math.round(Number(existing.total_price) || 0);
    const { cash: cashAmount, transfer: transferAmount } = paymentBreakdown(method, total, paymentCashAmount, paymentTransferAmount);
    // Al cambiar el medio de pago reconciliamos el estado de pago:
    //  • A transferencia/otro/—: si estaba "pagado" SOLO por efectivo/marca manual
    //    (sin comprobante verificado), vuelve a "entregado" → reaparece en Por cobrar.
    //    No toca los pagados con comprobante real ni (en Shopify) los pagados online.
    //  • A efectivo: si ya se entregó, queda pagado (efectivo al entregar).
    const nonCash = method === null || method === 'transferencia' || method === 'mixto' || method === 'otro';
    const { rowCount } = source === 'shopify'
      ? await pool.query(
          `UPDATE shopify_orders
              SET payment_method = $1,
                  payment_cash_amount = $5,
                  payment_transfer_amount = $6,
                  financial_status = CASE
                    WHEN $4::boolean AND LOWER(COALESCE(financial_status,'')) = 'paid'
                         AND payment_marked_at IS NOT NULL
                      THEN 'pending'
                    WHEN $1 IN ('efectivo', 'tarjeta_debito', 'tarjeta_credito') AND crm_status = 'entregado'
                      THEN 'paid'
                    ELSE financial_status END,
                  payment_marked_at = CASE
                    WHEN $1 IN ('efectivo', 'tarjeta_debito', 'tarjeta_credito') AND crm_status = 'entregado' THEN NOW()
                    WHEN $4::boolean AND LOWER(COALESCE(financial_status,'')) = 'paid'
                         AND payment_marked_at IS NOT NULL THEN NULL
                    ELSE payment_marked_at END
            WHERE shopify_order_id = $2 AND organization_id = $3`,
          [method, String(id), req.orgId, nonCash, cashAmount, transferAmount]
        )
      : await pool.query(
          `UPDATE orders o
              SET payment_method = $1,
                  payment_cash_amount = $5,
                  payment_transfer_amount = $6,
                  status = CASE
                    WHEN $4::boolean AND o.status = 'paid'
                         AND NOT EXISTS (SELECT 1 FROM payment_proofs pp
                                          WHERE (pp.order_id = o.id OR o.id=ANY(pp.order_ids))
                                            AND pp.status IN ('verified','pre_verified'))
                      THEN 'entregado'
                    WHEN $1 IN ('efectivo', 'tarjeta_debito', 'tarjeta_credito') AND o.status = 'entregado'
                      THEN 'paid'
                    ELSE o.status END,
                  payment_marked_at = CASE
                    WHEN $1 IN ('efectivo', 'tarjeta_debito', 'tarjeta_credito') AND o.status = 'entregado' THEN NOW()
                    WHEN $4::boolean AND o.status = 'paid'
                         AND NOT EXISTS (SELECT 1 FROM payment_proofs pp
                                          WHERE (pp.order_id = o.id OR o.id=ANY(pp.order_ids))
                                            AND pp.status IN ('verified','pre_verified'))
                      THEN NULL
                    ELSE payment_marked_at END,
                  updated_at = NOW()
            WHERE o.id = $2 AND o.organization_id = $3`,
          [method, parseInt(id), req.orgId, nonCash, cashAmount, transferAmount]
        );

    if (!rowCount) return res.status(404).json({ success: false, error: 'Pedido no encontrado' });

    // ── Cobro automático: mismo comportamiento que la app de reparto ──────
    // Si la org activó autoSendOnTransfer y el pedido ya está entregado (y
    // sin comprobante), el mensaje de cobro sale al marcar "transferencia".
    let autoCharge = null;
    if (['transferencia', 'mixto'].includes(method)) {
      try {
        const settings = await collection.getChargeSettings(req.orgId);
        if (settings.autoSendOnTransfer) {
          const order = await collection.getOrderForCharge(req.orgId, source, id);
          if (order) {
            const r = await collection.sendChargeRequest(req.orgId, order, { io, automatic: true });
            autoCharge = { attempted: true, ...r };
          } else {
            // No está "por cobrar" todavía (p. ej. aún no se entregó): saldrá al entregar.
            autoCharge = { attempted: false, reason: 'pedido_no_por_cobrar' };
          }
        }
      } catch (err) {
        console.error('[Orders/payment-method] Cobro automático falló:', err.message);
        autoCharge = { attempted: true, ok: false, reason: 'error', error: err.message };
      }
    }

    res.json({ success: true, autoCharge });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.get('/:id(\\d+)', async (req, res) => {
  try {
    const { rows: [order] } = await getPool().query(
      `SELECT o.*, c.phone_number, c.contact_name
       FROM orders o LEFT JOIN conversations c ON o.conversation_id = c.id
       WHERE o.id = $1 AND o.organization_id = $2`,
      [parseInt(req.params.id), req.orgId]
    );

    if (!order) return res.status(404).json({ success: false, error: 'Orden no encontrada' });

    res.json({
      success: true,
      data: {
        ...order,
        status: displayedBotStatus(order),
        items: safeJSON(order.items, []),
        shipping_address: safeJSON(order.shipping_address, {}),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/adjust-total
 * Corrige el MONTO real del pedido cuando lo entregado difiere de lo pedido
 * (ej: se entregaron solo los huevos sin la aceituna). Sirve tanto para el
 * cobro como para los totales de Despachos.
 * Body: { source: 'bot'|'shopify', id, total, note? }
 */
router.patch('/adjust-total', async (req, res) => {
  const { source, id, total, note } = req.body;
  const amount = Math.round(Number(total));
  if (!['bot', 'shopify'].includes(source)) {
    return res.status(400).json({ success: false, error: "source debe ser 'bot' o 'shopify'" });
  }
  if (!Number.isFinite(amount) || amount < 0) {
    return res.status(400).json({ success: false, error: 'total inválido' });
  }
  try {
    const pool = getPool();
    const cleanNote = (note || '').toString().slice(0, 300);
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const idColumn = source === 'shopify' ? 'shopify_order_id' : 'id';
    const key = source === 'shopify' ? String(id) : parseInt(id);
    const { rows: [before] } = await pool.query(
      `SELECT * FROM ${table} WHERE ${idColumn} = $1 AND organization_id = $2`,
      [key, req.orgId]
    );
    if (!before) return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    const result = source === 'shopify'
      ? await pool.query(
          `UPDATE shopify_orders
              SET total_price = $1, delivery_modified = TRUE,
                  delivery_note = COALESCE(NULLIF($4, ''), delivery_note)
            WHERE shopify_order_id = $2 AND organization_id = $3 RETURNING *`,
          [String(amount), String(id), req.orgId, cleanNote]
        )
      : await pool.query(
          `UPDATE orders
              SET total_price = $1, delivery_modified = TRUE, updated_at = NOW(),
                  delivery_note = COALESCE(NULLIF($4, ''), delivery_note)
            WHERE id = $2 AND organization_id = $3 RETURNING *`,
          [String(amount), parseInt(id), req.orgId, cleanNote]
        );
    const notification = await sendOrderEditNotification(req.orgId, {
      source, id, before, after: result.rows[0],
    });
    res.json({ success: true, total: amount, notification });
  } catch (err) {
    console.error('[Orders/adjust-total]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/reschedule
 * Reprograma un pedido a otra fecha SIN cancelarlo (el cliente lo quiere para
 * otro día). Fija delivery_date, lo mantiene/vuelve a dejar despachable y anota
 * el motivo. Body: { source, id, date: 'YYYY-MM-DD', note? }
 */
// Planificar una entrega conserva el pago y no envía mensajes al cliente.
router.patch('/schedule-delivery', async (req, res) => {
  const { source, id, date } = req.body;
  const parsed = new Date(`${date}T12:00:00Z`);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
  if (!['bot', 'shopify'].includes(source) || !String(id || '').trim() ||
      !/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date < today) {
    return res.status(400).json({ error: 'Selecciona una fecha válida desde hoy.' });
  }
  const table = source === 'bot' ? 'orders' : 'shopify_orders';
  const key = source === 'bot' ? 'id' : 'shopify_order_id';
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    const { rows: [order] } = await client.query(
      `SELECT * FROM ${table} WHERE ${key}=$1 AND organization_id=$2 FOR UPDATE`, [id, req.orgId]);
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Pedido no encontrado.' });
    }
    const status = source === 'bot' ? order.status : order.crm_status;
    if (['cancelled', 'entregado', 'en_camino', 'asignado_ruta'].includes(status) ||
        order.cancelled_at || order.fulfillment_status === 'fulfilled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El pedido está cerrado o asignado a despacho. Reprográmalo desde Repartos.' });
    }
    await client.query(`UPDATE ${table} SET delivery_date=$1::date WHERE ${key}=$2 AND organization_id=$3`, [date, id, req.orgId]);
    // Retirar de rutas preparadas conservando su historial, sin registrar un intento fallido.
    await recordRouteOutcome(client, req.orgId, source, id, 'postponed', `Entrega programada para ${date}`);
    await client.query('COMMIT');
    res.json({ success: true, date });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('[Orders/schedule-delivery]', err.message);
    res.status(500).json({ error: 'No se pudo programar la entrega.' });
  } finally { client?.release(); }
});

router.patch('/reschedule', async (req, res) => {
  const { source, id, date, note } = req.body;
  if (!['bot', 'shopify'].includes(source)) {
    return res.status(400).json({ success: false, error: "source debe ser 'bot' o 'shopify'" });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    return res.status(400).json({ success: false, error: 'date debe ser YYYY-MM-DD' });
  }
  let client;
  let committed = false;
  try {
    client = await getPool().connect();
    const stamp = new Date().toLocaleString('es-CL', { timeZone: 'America/Santiago' });
    const reason = (note || '').toString().slice(0, 200);
    const noteText = `[reprogramado ${stamp}] para ${date}${reason ? ` — ${reason}` : ''}`;
    await client.query('BEGIN');
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const idColumn = source === 'shopify' ? 'shopify_order_id' : 'id';
    const key = source === 'shopify' ? String(id) : parseInt(id);
    const { rows: [before] } = await client.query(
      `SELECT * FROM ${table} WHERE ${idColumn} = $1 AND organization_id = $2 FOR UPDATE`,
      [key, req.orgId]
    );
    if (!before) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    }
    const result = source === 'shopify'
      ? await client.query(
          `UPDATE shopify_orders
              SET delivery_date = $1::date,
                  crm_status    = 'por_despachar',
                  delivery_note = $4,
                  last_attempt_status = 'reprogramado',
                  last_attempt_at = NOW(),
                  synced_at     = NOW()
            WHERE shopify_order_id = $2 AND organization_id = $3 RETURNING *`,
          [date, String(id), req.orgId, noteText]
        )
      : await client.query(
          `UPDATE orders
              SET delivery_date = $1::date,
                  status        = 'por_despachar',
                  last_attempt_status = 'reprogramado',
                  last_attempt_at = NOW(),
                  notes         = COALESCE(notes, '') || $4,
                  updated_at    = NOW()
            WHERE id = $2 AND organization_id = $3 RETURNING *`,
          [date, parseInt(id), req.orgId, `\n[admin] ${noteText}`]
        );
    const routeIds = await recordRouteOutcome(client, req.orgId, source, id, 'postponed', noteText);
    await client.query('COMMIT');
    committed = true;
    client.release();
    client = null;
    const notification = await sendOrderEditNotification(req.orgId, {
      source, id, before, after: result.rows[0],
    });
    res.json({ success: true, date, historicalRoutes: routeIds, notification });
  } catch (err) {
    if (client && !committed) await client.query('ROLLBACK').catch(() => {});
    client?.release?.();
    console.error('[Orders/reschedule]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/orders/order-items?source=bot|shopify&id=...
 * Devuelve los items del pedido con su precio y el total, para editarlos.
 */
router.get('/order-items', (req, res, next) => {
  if (req.query.includeCatalog !== '1') return next();
  return requireRole('owner', 'admin', 'supervisor', 'coordinador')(req, res, next);
}, async (req, res) => {
  const { source, id, includeCatalog } = req.query;
  if (!['bot', 'shopify'].includes(source)) return res.status(400).json({ success: false, error: 'source inválido' });
  try {
    const pool = getPool();
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const idCol = source === 'shopify' ? 'shopify_order_id' : 'id';
    const idVal = source === 'shopify' ? String(id) : parseInt(id);
    const statusColumns = source === 'shopify' ? 'financial_status, crm_status' : 'status, shipping_address';
    const { rows: [row] } = await pool.query(
      `SELECT items, total_price, customer_phone, ${statusColumns} FROM ${table} WHERE ${idCol} = $1 AND organization_id = $2`,
      [idVal, req.orgId]
    );
    if (!row) return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    const withCatalog = includeCatalog === '1';
    if (withCatalog && !canEditOrderProducts(source, row)) {
      return res.status(409).json({ success: false, error: 'Los productos de este pedido ya no se pueden editar.' });
    }
    const catalog = withCatalog ? {
      products: await manualPricing.orderOptions(db, req.orgId, row.customer_phone),
      deliveryFee: source === 'bot' ? orderDeliveryFee(row.shipping_address) : 0,
    } : {};
    let items = [];
    try { items = Array.isArray(row.items) ? row.items : (typeof row.items === 'string' ? JSON.parse(row.items || '[]') : (row.items || [])); } catch { items = []; }
    if (!Array.isArray(items)) items = [];
    const norm = items.map(i => ({ name: i.name || i.title || i.product_name || '', quantity: Number(i.quantity) || 0, price: Number(i.price) || 0, extra: !!i._deliveryExtra }));
    res.json({ success: true, items: norm, total: Math.round(parseFloat(row.total_price) || 0), ...catalog });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/set-items
 * Reemplaza los productos del pedido y recalcula el total (lo entregado != lo pedido).
 * Body: { source, id, items: [{ name, quantity, price, extra? }] }
 */
router.patch('/set-items', async (req, res) => {
  const { source, id, items } = req.body;
  if (!['bot', 'shopify'].includes(source)) return res.status(400).json({ success: false, error: 'source inválido' });
  if (!Array.isArray(items)) return res.status(400).json({ success: false, error: 'items debe ser un array' });
  let client;
  try {
    const clean = items
      .map(i => ({
        name: String(i.name || i.title || '').slice(0, 200),
        title: String(i.name || i.title || '').slice(0, 200),
        quantity: Math.max(0, Math.round(Number(i.quantity) || 0)),
        price: Math.max(0, Math.round(Number(i.price) || 0)),
        ...(i.extra ? { _deliveryExtra: true } : {}),
      }))
      .filter(i => i.name && i.quantity > 0);
    const itemsTotal = clean.reduce((s, i) => s + i.price * i.quantity, 0);
    const itemsJson = JSON.stringify(clean);
    client = await getPool().connect();
    await client.query('BEGIN');
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const idColumn = source === 'shopify' ? 'shopify_order_id' : 'id';
    const key = source === 'shopify' ? String(id) : parseInt(id);
    const { rows: [before] } = await client.query(
      `SELECT * FROM ${table} WHERE ${idColumn} = $1 AND organization_id = $2 FOR UPDATE`,
      [key, req.orgId]
    );
    if (!before) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    }
    if (!canEditOrderProducts(source, before)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'Los productos de este pedido ya no se pueden editar.' });
    }
    const deliveryFee = source === 'bot' ? orderDeliveryFee(before.shipping_address) : 0;
    const total = itemsTotal + deliveryFee;
    const result = source === 'shopify'
      ? await client.query(
          `UPDATE shopify_orders SET items = $1::jsonb, total_price = $2, delivery_modified = TRUE
            WHERE shopify_order_id = $3 AND organization_id = $4 RETURNING *`,
          [itemsJson, total, String(id), req.orgId]
        )
      : await client.query(
          `UPDATE orders SET items = $1, total_price = $2, delivery_modified = TRUE, updated_at = NOW(),
             shipping_address = COALESCE($5, shipping_address)
            WHERE id = $3 AND organization_id = $4 RETURNING *`,
          [itemsJson, String(total), parseInt(id), req.orgId,
            deliveryFee ? JSON.stringify(withOrderDeliveryFee(before.shipping_address, deliveryFee, total)) : null]
        );
    const after = result.rows[0];
    const syncedRoutes = await syncOrderIntoUnstartedRoutes(client, req.orgId, source, id, clean, total);
    await client.query('COMMIT');
    const notification = await sendOrderEditNotification(req.orgId, { source, id, before, after });
    res.json({ success: true, total, items: clean, notification, syncedRoutes, checklistReset: syncedRoutes > 0 });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('[Orders/set-items]', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally { client?.release(); }
});

/**
 * PATCH /api/orders/history-edit
 * Edita productos y dirección como una sola operación desde el historial.
 * Body: { source, id, items, address, city, note, updateContact }
 */
router.patch('/history-edit', async (req, res) => {
  const { source, id, items, address, city, note = '', updateContact = false } = req.body;
  const details = addressDetails(req.body);
  let pin;
  try {
    pin = deliveryPointParam(req.body);
  } catch (error) {
    return res.status(error.status || 400).json({ success: false, error: error.message });
  }
  if (!['bot', 'shopify'].includes(source)) return res.status(400).json({ success: false, error: 'source inválido' });
  const editingItems = items !== undefined;
  if (editingItems && !Array.isArray(items)) return res.status(400).json({ success: false, error: 'items debe ser un array' });
  if (!String(address || '').trim()) return res.status(400).json({ success: false, error: 'La dirección es requerida' });
  if (typeof note !== 'string' || note.trim().length > 1000) return res.status(400).json({ success: false, error: 'La nota no puede superar 1000 caracteres' });

  const clean = (items || [])
    .map(item => ({
      name: String(item.name || item.title || '').trim().slice(0, 200),
      title: String(item.name || item.title || '').trim().slice(0, 200),
      quantity: Math.max(0, Math.round(Number(item.quantity) || 0)),
      price: Math.max(0, Math.round(Number(item.price) || 0)),
    }))
    .filter(item => item.name && item.quantity > 0);
  if (editingItems && !clean.length) return res.status(400).json({ success: false, error: 'El pedido debe tener al menos un producto' });

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const itemsTotal = clean.reduce((sum, item) => sum + item.price * item.quantity, 0);
    let order;
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const idColumn = source === 'shopify' ? 'shopify_order_id' : 'id';
    const key = source === 'shopify' ? String(id) : parseInt(id);
    const { rows: [before] } = await client.query(
      `SELECT * FROM ${table} WHERE ${idColumn} = $1 AND organization_id = $2 FOR UPDATE`,
      [key, req.orgId]
    );
    if (!before) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    }
    if (editingItems && !canEditOrderProducts(source, before)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'Los productos de este pedido ya no se pueden editar. Vuelve a abrir el historial.' });
    }
    const deliveryFee = source === 'bot' ? orderDeliveryFee(before.shipping_address) : 0;
    const total = editingItems ? itemsTotal + deliveryFee : before.total_price;
    const editedItems = editingItems ? JSON.stringify(clean) : null;
    if (source === 'shopify') {
      const { rows } = await client.query(
        `UPDATE shopify_orders
            SET items = COALESCE($1::jsonb, items),
                total_price = COALESCE($2, total_price),
                shipping_address1 = $3,
                shipping_city = $4,
                shipping_address2 = COALESCE($8, shipping_address2), shipping_address_description = COALESCE($9, shipping_address_description),
                manual_delivery_point = CASE WHEN $10::jsonb IS NOT NULL THEN NULLIF($10::jsonb, 'null'::jsonb)
                  WHEN shipping_address1 IS NOT DISTINCT FROM $3
                  AND shipping_city IS NOT DISTINCT FROM $4 THEN manual_delivery_point END,
                delivery_note = $5,
                delivery_modified = TRUE,
                synced_at = NOW()
          WHERE shopify_order_id = $6 AND organization_id = $7
          RETURNING *`,
        [editedItems, editingItems ? total : null, address.trim(), String(city || '').trim() || null, note.trim() || null, String(id), req.orgId, details.address2 ?? null, details.addressDescription ?? null, pin]
      );
      order = rows[0];
    } else {
      const { rows } = await client.query(
        `UPDATE orders
            SET items = COALESCE($1, items),
                total_price = COALESCE($2, total_price),
                shipping_address = $3,
                manual_delivery_point = CASE WHEN $8::jsonb IS NOT NULL THEN NULLIF($8::jsonb, 'null'::jsonb)
                  WHEN shipping_address IS NOT DISTINCT FROM $3 OR $7 THEN manual_delivery_point END,
                delivery_note = $4,
                delivery_modified = TRUE,
                updated_at = NOW()
          WHERE id = $5 AND organization_id = $6
          RETURNING *`,
        [editedItems, editingItems ? String(total) : null, JSON.stringify({
          ...(editingItems && deliveryFee ? withOrderDeliveryFee(before.shipping_address, deliveryFee, total) : shippingObject(before.shipping_address)),
          address: address.trim(), city: String(city || '').trim(), ...details,
        }), note.trim() || null, parseInt(id), req.orgId,
          (shippingObject(before.shipping_address).address || shippingObject(before.shipping_address).address1) === address.trim() && (shippingObject(before.shipping_address).city || '') === String(city || '').trim(), pin]
      );
      order = rows[0];
    }
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    }

    if (updateContact && order.customer_phone) {
      const phone = String(order.customer_phone).replace(/\s+/g, '');
      const variants = [...new Set([
        phone,
        phone.startsWith('56') ? phone.slice(2) : null,
        phone.startsWith('9') && phone.length === 9 ? `56${phone}` : null,
        !phone.startsWith('+') && phone.startsWith('56') ? `+${phone}` : null,
      ].filter(Boolean))];
      await client.query(
        `UPDATE contacts
            SET address1 = $3, address = $3, city = $4, address2 = COALESCE($5, address2), address_description = COALESCE($6, address_description),
                manual_delivery_point = CASE WHEN $7::jsonb IS NOT NULL THEN NULLIF($7::jsonb, 'null'::jsonb)
                  WHEN address1 IS NOT DISTINCT FROM $3 AND city IS NOT DISTINCT FROM $4 THEN manual_delivery_point END,
                updated_at = NOW()
          WHERE organization_id = $1 AND phone = ANY($2::text[])`,
        [req.orgId, variants, address.trim(), String(city || '').trim() || null, details.address2 ?? null, details.addressDescription ?? null, pin]
      );
    }

    const syncedRoutes = editingItems ? await syncOrderIntoUnstartedRoutes(client, req.orgId, source, id, clean, total) : 0;
    await client.query('COMMIT');
    const notification = await sendOrderEditNotification(req.orgId, { source, id, before, after: order });
    res.json({ success: true, total, items: editingItems ? clean : order.items, order, notification, syncedRoutes, checklistReset: syncedRoutes > 0 });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Orders/history-edit]', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

async function lockDeliveredPaymentRoutes(client, orgId, stopKey) {
  const { rows } = await client.query(`SELECT id FROM delivery_routes
    WHERE organization_id=$1 AND status <> 'draft' AND stop_statuses->>$2 IN ('entregado', 'partial')
    ORDER BY id FOR UPDATE`, [orgId, stopKey]);
  return rows.map(({ id }) => id);
}

async function saveRoutePayment(client, orgId, stopKey, routeIds, method, amounts) {
  if (!routeIds.length) return;
  await client.query(`UPDATE delivery_routes SET
    stop_payments=COALESCE(stop_payments, '{}'::jsonb) || jsonb_build_object($2::text, $3::text),
    stop_payment_amounts=COALESCE(stop_payment_amounts, '{}'::jsonb) || jsonb_build_object($2::text, $4::jsonb)
    WHERE organization_id=$1 AND id=ANY($5::int[])`,
    [orgId, stopKey, method, JSON.stringify(amounts), routeIds]);
}

/**
 * PATCH /api/orders/history-payment
 * Registra manualmente un pago desde el historial del cliente. Es una marca
 * contable local: no captura dinero ni modifica la orden remota de Shopify.
 */
router.patch('/history-payment', async (req, res) => {
  const { source, id, paymentMethod, paymentCashAmount, paymentTransferAmount } = req.body || {};
  if (!['bot', 'shopify'].includes(source)) return res.status(400).json({ success: false, error: 'source inválido' });
  if (!['efectivo', 'transferencia', 'mixto', 'otro', ...CARD_PAYMENT_METHODS].includes(paymentMethod)) {
    return res.status(400).json({ success: false, error: 'Selecciona un medio de pago válido' });
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    const idColumn = source === 'shopify' ? 'shopify_order_id' : 'id';
    const key = source === 'shopify' ? String(id) : parseInt(id);
    if (source === 'bot' && !Number.isInteger(key)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: 'Pedido inválido' });
    }
    const stopKey = `${source}_${key}`;
    const routeIds = await lockDeliveredPaymentRoutes(client, req.orgId, stopKey);
    const { rows: [order] } = await client.query(
      `SELECT * FROM ${table} WHERE ${idColumn}=$1 AND organization_id=$2 FOR UPDATE`,
      [key, req.orgId]
    );
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Pedido no encontrado' });
    }
    const cancelled = source === 'shopify'
      ? ['VOIDED', 'REFUNDED'].includes(String(order.financial_status || '').toUpperCase()) || order.crm_status === 'cancelled'
      : order.status === 'cancelled';
    if (cancelled) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'No se puede registrar pago en un pedido cancelado o reembolsado' });
    }
    const cashWasReset = isResetCashPayment(order);
    const alreadyPaid = source === 'shopify'
      ? String(order.financial_status || '').toUpperCase() === 'PAID'
      : ['paid', 'payment_received'].includes(order.status);
    if (alreadyPaid && !cashWasReset) {
      await client.query('COMMIT');
      return res.json({ success: true, alreadyPaid: true, order });
    }
    const total = Math.round(Number(order.total_price) || 0);
    if (total <= 0) throw Object.assign(new Error('El pedido no tiene un total válido'), { status: 400 });
    const amounts = paymentBreakdown(paymentMethod, total, paymentCashAmount, paymentTransferAmount);
    const installments = await installmentTotal(client, req.orgId, source, key);
    if (installments && (paymentMethod !== order.payment_method || amounts.transfer !== transferAmount(order))) {
      throw Object.assign(new Error('El pedido tiene abonos. Registra el saldo desde Pagos para elegir otro medio.'), { status: 409 });
    }
    const result = source === 'shopify'
      ? await client.query(
          `UPDATE shopify_orders
              SET payment_previous_status=CASE WHEN $7::boolean THEN 'pending' ELSE financial_status END,
                  financial_status='paid', payment_method=$1,
                  payment_cash_amount=$2, payment_transfer_amount=$3,
                  payment_marked_at=NOW(), payment_marked_by=$4,
                  payment_record_source='manual_history', updated_at=NOW()
            WHERE shopify_order_id=$5 AND organization_id=$6 RETURNING *`,
          [paymentMethod, amounts.cash, amounts.transfer, req.userId, key, req.orgId, cashWasReset]
        )
      : await client.query(
          `UPDATE orders
              SET payment_previous_status=$7,
                  delivered_at=CASE WHEN status='entregado'
                    THEN COALESCE(delivered_at, updated_at, created_at, NOW()) ELSE delivered_at END,
                  status='paid', payment_method=$1,
                  payment_cash_amount=$2, payment_transfer_amount=$3,
                  payment_marked_at=NOW(), payment_marked_by=$4,
                  payment_record_source='manual_history', updated_at=NOW()
            WHERE id=$5 AND organization_id=$6 RETURNING *`,
          [paymentMethod, amounts.cash, amounts.transfer, req.userId, key, req.orgId, displayedBotStatus(order)]
        );
    await recordPaymentHistory(client, {
      orgId: req.orgId, source, order: result.rows[0], action: 'marked',
      amount: Math.max(0, total - installments), actorId: req.userId,
    });
    if (cashWasReset || isCardPayment(paymentMethod)) {
      await saveRoutePayment(client, req.orgId, stopKey, routeIds, paymentMethod, {
        ...amounts, ...(amounts.cash > 0 && { cashPaidOn: todayISOChile() }),
      });
    }
    await client.query('COMMIT');
    res.json({ success: true, alreadyPaid: false, order: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Orders/history-payment]', err.message);
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

async function buildDispatchDetails(client, orgId, details, needsCash) {
  if (!details) return null;
  const { dispatchedBy, receivedOn, receivedBy } = details;
  const validUser = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
  if (!validUser(dispatchedBy) || (needsCash && (!validUser(receivedBy) || typeof receivedOn !== 'string'
      || !isValidISODate(receivedOn) || receivedOn > todayISOChile()))) {
    throw Object.assign(new Error(needsCash ? 'Indica quién despachó, quién recibió el efectivo y la fecha del cobro.'
      : 'Indica quién despachó.'), { status: 400 });
  }
  const ids = needsCash ? [dispatchedBy, receivedBy] : [dispatchedBy];
  const { rows } = await client.query(`SELECT id, COALESCE(NULLIF(BTRIM(name), ''), email) AS name FROM users
    WHERE organization_id=$1 AND id=ANY($2::int[]) AND merged_into_user_id IS NULL`, [orgId, ids]);
  const people = new Map(rows.map(person => [person.id, person]));
  if (ids.some(id => !people.has(id))) {
    throw Object.assign(new Error('Selecciona personas activas de esta tienda.'), { status: 400 });
  }
  return { dispatchedBy: people.get(dispatchedBy), ...(needsCash && {
    cashReceivedBy: people.get(receivedBy), cashPaymentAt: receivedOn + 'T12:00:00.000Z',
  }) };
}

router.patch('/mark-dispatched', async (req, res) => {
  const { source, id, paymentMethod, dispatchDetails = null, updateDetails = false, paymentVersion } = req.body || {};
  const key = ['string', 'number'].includes(typeof id) ? String(id) : '';
  const isBot = source === 'bot';
  const validId = isBot ? /^[1-9]\d*$/.test(key) && Number(key) <= 2147483647
    : /^(?:gid:\/\/shopify\/Order\/)?[1-9]\d*$/.test(key);
  if ((!isBot && source !== 'shopify') || !validId || !['efectivo', 'transferencia', ...CARD_PAYMENT_METHODS, null].includes(paymentMethod)
      || typeof updateDetails !== 'boolean' || (updateDetails && (!dispatchDetails || typeof paymentVersion !== 'string'))
      || (dispatchDetails !== null && (typeof dispatchDetails !== 'object' || Array.isArray(dispatchDetails)))) {
    return res.status(400).json({ error: 'Indica un pedido y un medio de pago válidos.' });
  }
  const deliveredOn = dispatchDetails?.deliveredOn ?? null;
  if (dispatchDetails && (typeof deliveredOn !== 'string' || !isValidISODate(deliveredOn) || deliveredOn > todayISOChile())) {
    return res.status(400).json({ error: 'Indica una fecha de despacho válida que no sea futura.' });
  }

  const deliveredAt = deliveredOn ? deliveredOn + 'T12:00:00.000Z' : null;
  const stopKey = `${source}_${key}`;
  const table = isBot ? 'orders' : 'shopify_orders';
  const idColumn = isBot ? 'id' : 'shopify_order_id';
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    // Repartos también bloquea la ruta antes del pedido.
    const routeIds = updateDetails ? await lockDeliveredPaymentRoutes(client, req.orgId, stopKey)
      : await recordRouteOutcome(client, req.orgId, source, key, 'entregado', '', deliveredAt);
    const { rows: [order] } = await client.query(
      `SELECT *, updated_at::text AS payment_version FROM ${table}
        WHERE ${idColumn} = $1 AND organization_id = $2 FOR UPDATE`, [key, req.orgId]
    );
    if (!order) throw Object.assign(new Error('Pedido no encontrado.'), { status: 404 });

    const status = isBot ? order.status : order.crm_status;
    const financialStatus = String(order.financial_status || '').toUpperCase();
    if (['cancelled', 'failed'].includes(status) || order.last_attempt_status === 'cancelado_definitivo' ||
        ['VOIDED', 'REFUNDED'].includes(financialStatus) || order.raw_json?.cancelledAt || order.cancelled_at) {
      throw Object.assign(new Error('El pedido está cancelado o cerrado.'), { status: 409 });
    }
    const alreadyDelivered = order.delivered_at || status === 'entregado' || String(order.fulfillment_status || '').toUpperCase() === 'FULFILLED';
    if (updateDetails && (!alreadyDelivered || order.warehouse_sale || order.payment_version !== paymentVersion)) {
      throw Object.assign(new Error('El despacho cambió. Actualiza el pedido y revisa los datos.'), { status: 409, code: 'PAYMENT_CHANGED' });
    }
    if (!updateDetails && alreadyDelivered) {
      if (order.delivered_at && (paymentMethod === null || paymentMethod === order.payment_method)) {
        await client.query('ROLLBACK');
        return res.json({ success: true, data: dispatchSummary(order) });
      }
      throw Object.assign(new Error('La entrega ya está registrada. Actualiza el pedido.'), { status: 409 });
    }

    const paid = !isResetCashPayment(order) && (isBot ? status === 'paid' : financialStatus === 'PAID');
    if (!updateDetails && paid && order.payment_method && paymentMethod && paymentMethod !== order.payment_method) {
      throw Object.assign(new Error('El medio de pago registrado cambió. Actualiza el pedido.'), { status: 409 });
    }
    if (!updateDetails && paymentMethod === null && (!paid || (isBot && !order.payment_method))) {
      throw Object.assign(new Error('Selecciona un medio de pago.'), { status: 400 });
    }

    const method = updateDetails ? order.payment_method : paymentMethod ?? order.payment_method;
    const cashReceived = !updateDetails && !paid && method === 'efectivo';
    const paymentReceived = cashReceived || (!updateDetails && !paid && isCardPayment(method));
    const recordCashDetails = Boolean(dispatchDetails && method === 'efectivo' && (cashReceived || paid));
    if (recordCashDetails && paid && (order.payment_record_source === 'installments'
      || await installmentTotal(client, req.orgId, source, key) > 0)) {
      throw Object.assign(new Error('Este pago se registró mediante abonos. Revisa los datos de recepción en esos abonos.'), { status: 409 });
    }
    const details = await buildDispatchDetails(client, req.orgId, dispatchDetails, recordCashDetails);
    const receivedOn = details?.cashReceivedBy ? dispatchDetails.receivedOn : null;
    if (updateDetails) {
      const { rows: [updated] } = await client.query(
        `UPDATE ${table} SET delivered_at=$3::date + TIME '12:00', dispatch_details=$4::jsonb,
          payment_marked_at=COALESCE($5::date + TIME '12:00', payment_marked_at), updated_at=NOW()
          WHERE ${idColumn}=$1 AND organization_id=$2 RETURNING *`,
        [key, req.orgId, deliveredOn, JSON.stringify(details), receivedOn]);
      if (routeIds.length) {
        await client.query(`UPDATE delivery_routes SET stop_times=COALESCE(stop_times, '{}'::jsonb) || jsonb_build_object($2::text, to_jsonb($3::timestamptz))
          WHERE organization_id=$1 AND id=ANY($4::int[])`, [req.orgId, stopKey, deliveredAt, routeIds]);
      }
      await client.query('COMMIT');
      return res.json({ success: true, data: dispatchSummary(updated) });
    }

    const amounts = paid && order.payment_method
      ? { cash: order.payment_cash_amount, transfer: order.payment_transfer_amount }
      : paymentBreakdown(method, order.total_price);
    const updates = isBot
      ? "status = CASE WHEN $5::boolean THEN 'paid' WHEN status IN ('paid', 'payment_received') THEN status ELSE 'entregado' END,"
      : "crm_status = 'entregado', financial_status = CASE WHEN $5::boolean THEN 'paid' ELSE financial_status END,";
    const { rows: [updated] } = await client.query(
      `UPDATE ${table}
          SET ${updates}
              delivered_at = COALESCE($8::date + TIME '12:00', NOW() AT TIME ZONE 'UTC'),
              dispatch_details = COALESCE($9::jsonb, dispatch_details),
              payment_method = $1,
              payment_cash_amount = $2,
              payment_transfer_amount = $3,
              payment_record_source = CASE WHEN $5::boolean AND payment_record_source='collection_cash_reset' THEN NULL ELSE payment_record_source END,
              payment_marked_at = COALESCE($10::date + TIME '12:00', CASE WHEN $5::boolean THEN NOW() AT TIME ZONE 'UTC' ELSE payment_marked_at END),
              payment_marked_by = CASE WHEN $5::boolean THEN $4 ELSE payment_marked_by END,
              updated_at = NOW()
        WHERE ${idColumn} = $6 AND organization_id = $7 RETURNING *`,
      [method, amounts.cash, amounts.transfer, req.userId, paymentReceived, key, req.orgId, deliveredOn,
        details && JSON.stringify(details), receivedOn]
    );

    await saveMissingCustomerLocation(client, req.orgId, source, updated);
    if (routeIds.length) {
      if (method) await saveRoutePayment(client, req.orgId, stopKey, routeIds, method, amounts);
      await client.query(
        `UPDATE conversations SET delivery_state = 'completed', updated_at = NOW()
          WHERE organization_id = $1 AND delivery_route_id = ANY($2::int[]) AND delivery_stop_key = $3`,
        [req.orgId, routeIds, stopKey]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true, data: dispatchSummary(updated) });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (!err.status) console.error('[Orders/mark-dispatched]', err.message);
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo registrar el despacho.',
      ...(err.code && err.status && { code: err.code }) });
  } finally {
    client?.release();
  }
});

function dispatchSummary(order) {
  const { delivered_at, payment_method, payment_cash_amount, payment_transfer_amount,
    payment_marked_at, payment_record_source, dispatch_details, status, crm_status, financial_status } = order;
  return {
    delivered_at, payment_method, payment_cash_amount, payment_transfer_amount,
    payment_marked_at, payment_record_source, dispatch_details, status, crm_status, financial_status,
    delivery_follow_up: deliveryFollowUp.deliveryFollowUp(order),
  };
}

const REVERSIBLE_ORDER_STATUSES = ['draft', 'sent', 'payment_received', 'nuevo', 'por_despachar', 'asignado_ruta', 'en_camino', 'no_entregado', 'entregado'];

// Corrige la contabilización sin repetir la entrega ni iniciar una cobranza.
router.patch('/history-payment-method', async (req, res) => {
  const { source, id, paymentMethod, paymentVersion, paidOn = null, keepPending = false, receivedBy = null } = req.body || {};
  const key = typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : '';
  const bot = source === 'bot';
  const validId = bot ? /^[1-9]\d*$/.test(key) && Number(key) <= 2147483647
    : /^(?:gid:\/\/shopify\/Order\/)?[1-9]\d*$/.test(key);
  if ((!bot && source !== 'shopify') || !validId || !['efectivo', 'transferencia', 'otro', ...CARD_PAYMENT_METHODS].includes(paymentMethod)
      || typeof paymentVersion !== 'string' || !paymentVersion || paymentVersion.length > 80 || typeof keepPending !== 'boolean') {
    return res.status(400).json({ error: 'Indica un pedido y un medio de pago válidos.' });
  }

  if (receivedBy !== null && (paymentMethod !== 'efectivo' || keepPending || !paidOn
      || !Number.isSafeInteger(receivedBy) || receivedBy < 1 || receivedBy > 2147483647)) {
    return res.status(400).json({ error: 'Indica la fecha y quién recibió el efectivo.' });
  }

  if (paidOn !== null && (typeof paidOn !== 'string' || !isValidISODate(paidOn) || paidOn > todayISOChile())) {
    return res.status(400).json({ error: 'Ingresa una fecha de pago válida que no sea futura.' });
  }

  const table = bot ? 'orders' : 'shopify_orders';
  const idColumn = bot ? 'id' : 'shopify_order_id';
  const statusColumn = bot ? 'status' : 'financial_status';
  const stopKey = source + '_' + key;
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['charge:' + req.orgId + ':' + source + ':' + key]);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('chat-payment-proofs'), $1::integer)", [req.orgId]);
    const routeIds = await lockDeliveredPaymentRoutes(client, req.orgId, stopKey);
    const { rows: [order] } = await client.query(
      'SELECT *, updated_at::text AS payment_version FROM ' + table +
      ' WHERE ' + idColumn + '=$1 AND organization_id=$2 FOR UPDATE',
      [key, req.orgId]
    );
    if (!order) throw Object.assign(new Error('Pedido no encontrado.'), { status: 404 });
    if (order.payment_version !== paymentVersion) {
      throw Object.assign(new Error('El pedido cambió. Actualiza Cobranza y revisa el pago.'), { status: 409, code: 'PAYMENT_CHANGED' });
    }

    const status = String(order[statusColumn]).toLowerCase();
    const deliveryStatus = bot ? order.status : order.crm_status;
    const delivered = Boolean(order.delivered_at || deliveryStatus === 'entregado' || routeIds.length);
    const wasPaid = status === 'paid' && !isResetCashPayment(order);
    if (!canEditOrderPaymentMethod(source, order, routeIds.length > 0)) {
      throw Object.assign(new Error('Este pedido no admite cambiar el medio de pago desde Resel.'), { status: 409 });
    }
    if (keepPending && (wasPaid || paidOn !== null)) {
      throw Object.assign(new Error('Revisa el estado del pago antes de cambiar el medio.'), { status: 409 });
    }

    const { rows: [evidence] } = await client.query(
      "SELECT EXISTS (SELECT 1 FROM payment_proofs WHERE organization_id=$1 AND $2='bot' AND (order_id::text=$3 OR $3=ANY(order_ids::text[])) " +
      "AND (status IN ('verified','pre_verified') OR bank_movement_id IS NOT NULL)) OR EXISTS (" +
      "SELECT 1 FROM bank_movements b CROSS JOIN LATERAL jsonb_array_elements(" +
      "CASE WHEN jsonb_typeof(b.matched_orders)='array' THEN b.matched_orders ELSE '[]'::jsonb END) AS matched " +
      "WHERE b.organization_id=$1 AND b.status='matched' AND matched->>'source'=$2 AND matched->>'id'=$3) OR EXISTS (" +
      "SELECT 1 FROM delivery_cash_collections WHERE organization_id=$1 AND source=$2 AND order_id=$3 " +
      "AND status='collected' AND collected_amount > 0) OR EXISTS (SELECT 1 FROM delivery_routes " +
      "WHERE organization_id=$1 AND id=ANY($4::int[]) AND stop_payments->>$5='mixto') AS confirmed",
      [req.orgId, source, key, routeIds, stopKey]
    );
    if (evidence.confirmed || await installmentTotal(client, req.orgId, source, key) > 0) {
      throw Object.assign(new Error('El pedido tiene abonos o un pago conciliado. Revisa sus registros antes de corregirlo.'), { status: 409 });
    }

    const sameMethod = paymentMethod === order.payment_method;
    const dateOnly = sameMethod && wasPaid;
    if (sameMethod && (dateOnly ? paidOn === null : receivedBy === null && !(isCardPayment(paymentMethod) && !keepPending && paidOn))) {
      throw Object.assign(new Error('Selecciona la fecha de un pago registrado o cambia el medio de pago.'), { status: 400 });
    }
    if (!dateOnly && paymentMethod === 'transferencia' && paidOn !== null) {
      throw Object.assign(new Error('La fecha se registra al confirmar el pago por transferencia.'), { status: 400 });
    }

    const total = Math.round(Number(order.total_price));
    if (!Number.isSafeInteger(total) || total <= 0) {
      throw Object.assign(new Error('El pedido no tiene un total válido.'), { status: 409 });
    }
    const { cash: fullCash, transfer } = paymentBreakdown(paymentMethod, total);
    const cash = keepPending ? 0 : fullCash;
    const cashPending = paymentMethod === 'efectivo' && cash === 0;
    const previousStatus = REVERSIBLE_ORDER_STATUSES.includes(order.payment_previous_status)
      ? order.payment_previous_status : 'nuevo';
    const unpaidStatus = bot ? (delivered ? 'entregado' : wasPaid ? previousStatus : displayedBotStatus(order)) : 'pending';
    let cashDetails = null;
    if (receivedBy !== null) {
      const { rows: [receiver] } = await client.query(
        `SELECT id, COALESCE(NULLIF(BTRIM(name), ''), email) AS name FROM users
          WHERE organization_id=$1 AND id=$2 AND merged_into_user_id IS NULL`, [req.orgId, receivedBy]
      );
      if (!receiver) throw Object.assign(new Error('Selecciona quién recibió el efectivo dentro de esta tienda.'), { status: 400 });
      cashDetails = { cashReceivedBy: receiver, cashPaymentAt: paidOn + 'T12:00:00.000Z' };
    }
    const cardConfirmed = isCardPayment(paymentMethod) && (wasPaid || (!keepPending && paidOn !== null));
    const retainOtherPayment = (paymentMethod === 'otro' && wasPaid) || cardConfirmed;
    const nextStatus = cash > 0 || retainOtherPayment ? 'paid' : unpaidStatus;

    if (dateOnly) {
      await client.query(`UPDATE ${table} SET payment_marked_at=$3::date + TIME '12:00',
        dispatch_details=CASE WHEN $6::jsonb IS NOT NULL THEN COALESCE(dispatch_details, '{}'::jsonb) || $6::jsonb
          WHEN $4::boolean THEN jsonb_set(dispatch_details, '{cashPaymentAt}', to_jsonb($5::text)) ELSE dispatch_details END,
        updated_at=NOW() WHERE ${idColumn}=$2 AND organization_id=$1`,
        [req.orgId, key, paidOn, Boolean(dispatchCashReceiver(order)), paidOn + 'T12:00:00.000Z', cashDetails]);
    } else {
      const { rows: [updated] } = await client.query(`UPDATE ${table} SET payment_method=$3, payment_cash_amount=$4, payment_transfer_amount=$5,
        ${statusColumn}=$6, payment_record_source=$9,
        dispatch_details=CASE WHEN $12::jsonb IS NOT NULL THEN COALESCE(dispatch_details, '{}'::jsonb) || $12::jsonb
          ELSE dispatch_details - 'cashReceivedBy' - 'cashPaymentAt' END,
        payment_marked_at=CASE WHEN $10::boolean THEN
          COALESCE($8::date + TIME '12:00', payment_marked_at, delivered_at, NOW())
          WHEN $4::numeric > 0 THEN COALESCE($8::date + TIME '12:00', delivered_at, payment_marked_at, NOW()) END,
        payment_marked_by=CASE WHEN $10::boolean THEN COALESCE(payment_marked_by, $7::int)
          WHEN $4::numeric > 0 THEN $7::int END,
        payment_previous_status=CASE WHEN $10::boolean THEN COALESCE(payment_previous_status, $11::text) END,
        updated_at=NOW()
        WHERE ${idColumn}=$2 AND organization_id=$1 RETURNING *`,
        [req.orgId, key, paymentMethod, cash, transfer, nextStatus, req.userId, paidOn,
          cashPending ? 'collection_cash_reset' : order.warehouse_sale ? 'warehouse' : 'collection_payment_edit',
          retainOtherPayment, unpaidStatus, cashDetails]
      );
      if ((cashDetails || cardConfirmed) && !wasPaid) {
        await recordPaymentHistory(client, { orgId: req.orgId, source, order: updated,
          action: 'marked', amount: cardConfirmed ? total : cash, actorId: req.userId });
      }
    }
    if (routeIds.length && (!dateOnly || cash > 0)) {
      if (dateOnly) {
        await client.query(`UPDATE delivery_routes SET stop_payment_amounts=COALESCE(stop_payment_amounts, '{}'::jsonb) ||
          jsonb_build_object($2::text, COALESCE(stop_payment_amounts->$2, '{}'::jsonb) || jsonb_build_object('cashPaidOn', $3::text))
          WHERE organization_id=$1 AND id=ANY($4::int[]) AND COALESCE(stop_payments->>$2, 'efectivo')='efectivo'`,
          [req.orgId, stopKey, paidOn, routeIds]);
      } else {
        const amounts = { cash, transfer, ...(cash > 0 && paidOn && { cashPaidOn: paidOn }), ...(cashPending && { cashPending: true }) };
        await saveRoutePayment(client, req.orgId, stopKey, routeIds, cashPending ? null : paymentMethod, amounts);
      }
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!err.status) console.error('[Orders/history-payment-method]', err.message);
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo corregir el pago.', ...(err.status && err.code && { code: err.code }) });
  } finally {
    client?.release();
  }
});

router.patch('/:id/unmark-paid', (req, res) => unmarkPaid(req, res, 'bot'));
router.patch('/shopify/:id/unmark-paid', (req, res) => unmarkPaid(req, res, 'shopify'));

async function unmarkPaid(req, res, source) {
  const isBot = source === 'bot';
  const rawId = req.params.id;
  const id = isBot ? Number(rawId) : rawId;
  const validId = isBot ? /^[1-9]\d*$/.test(rawId) && id <= 2147483647
    : /^(?:gid:\/\/shopify\/Order\/)?[1-9]\d*$/.test(rawId);
  if (!validId) {
    return res.status(400).json({ error: 'Pedido inválido.' });
  }

  const table = isBot ? 'orders' : 'shopify_orders';
  const key = isBot ? 'id' : 'shopify_order_id';
  const statusColumn = isBot ? 'status' : 'financial_status';
  const { paymentMark: expectedMark, cashPaymentVersion } = req.body || {};
  const stopKey = `${source}_${id}`;
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    if (cashPaymentVersion !== undefined) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`charge:${req.orgId}:${source}:${id}`]);
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('chat-payment-proofs'), $1::integer)", [req.orgId]);
    const routeIds = cashPaymentVersion === undefined ? [] : await lockDeliveredPaymentRoutes(client, req.orgId, stopKey);
    const { rows: [order] } = await client.query(
      `SELECT *, payment_marked_at::text AS payment_mark, updated_at::text AS payment_version
         FROM ${table} WHERE ${key} = $1 AND organization_id = $2 FOR UPDATE`,
      [id, req.orgId]
    );
    if (!order) throw Object.assign(new Error('Pedido no encontrado.'), { status: 404 });
    if (String(order[statusColumn]).toLowerCase() !== 'paid') {
      await client.query('COMMIT');
      return res.json({ success: true, data: dispatchSummary(order) });
    }

    const cashReset = order.payment_method === 'efectivo';
    if ((cashReset || cashPaymentVersion !== undefined) &&
        (!cashReset || typeof cashPaymentVersion !== 'string' || cashPaymentVersion !== order.payment_version)) {
      throw Object.assign(new Error('El pago cambió. Actualiza Cobranza y vuelve a revisar el pedido.'), { status: 409, code: 'PAYMENT_CHANGED' });
    }
    if (cashReset && !canResetCashPayment(source, order.payment_record_source, order.payment_marked_at)) {
      const message = order.payment_record_source === 'installments'
        ? 'Este pedido se pagó mediante abonos. Revisa los abonos registrados antes de corregir el saldo.'
        : 'El pedido tiene un pago que no admite restablecimiento desde Resel.';
      throw Object.assign(new Error(message), { status: 409 });
    }
    const manualHistory = order.payment_record_source === 'manual_history' && typeof expectedMark === 'string';
    if (expectedMark !== undefined && expectedMark !== order.payment_mark) {
      throw Object.assign(new Error('El pago cambió. Actualiza Cobranza y vuelve a revisar el pedido.'), { status: 409, code: 'PAYMENT_CHANGED' });
    }
    const closedShopify = !isBot && (order.cancelled_at || order.raw_json?.cancelledAt
      || ['cancelled', 'cancelado'].includes(order.crm_status));
    if (closedShopify || (!isBot && !manualHistory && !cashReset) || (isBot && order.shopify_order_id)) {
      throw Object.assign(new Error('El pedido no admite restablecer el pago desde Resel.'), { status: 409 });
    }

    const { rows: [evidence] } = await client.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM payment_proofs
            WHERE organization_id = $2 AND (order_id = $5 OR $5=ANY(order_ids))
              AND (bank_movement_id IS NOT NULL OR (status IN ('verified', 'pre_verified')
                AND (NOT $6::boolean OR verification_method IS DISTINCT FROM 'chat_installment')))
         ) AS has_proof,
         EXISTS (
           SELECT 1 FROM bank_movements bm
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(bm.matched_orders) = 'array' THEN bm.matched_orders ELSE '[]'::jsonb END
            ) AS matched
            WHERE bm.organization_id = $2 AND bm.status = 'matched'
              AND matched->>'source' = $4 AND matched->>'id' = $1
         ) AS reconciled,
         EXISTS (
           SELECT 1 FROM delivery_routes
            WHERE organization_id = $2 AND stop_statuses->>$3 IN ('entregado', 'partial')
              AND (stop_payments->>$3 = 'mixto' OR (NOT $7::boolean AND stop_payments->>$3 = 'efectivo'))
         ) AS route_payment,
         (
           SELECT route.status FROM delivery_routes route
            WHERE route.organization_id = $2 AND route.status IN ('draft', 'sent', 'in_progress')
              AND COALESCE(route.stop_statuses->>$3, 'pending') = 'pending'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(route.orders) = 'array' THEN route.orders ELSE '[]'::jsonb END
                ) AS member
                 WHERE member->>'source' = $4 AND member->>'id' = $1
              )
            ORDER BY (route.status = 'in_progress') DESC, route.id DESC LIMIT 1
         ) AS route_status`,
      [String(id), req.orgId, stopKey, source, isBot ? id : null, manualHistory && !cashReset, cashReset]
    );
    const recordedPayment = !cashReset && !manualHistory && (order.payment_record_source ||
      (order.payment_marked_at && (!order.payment_previous_status || order.payment_method === 'efectivo')));
    if (evidence.has_proof || evidence.reconciled || evidence.route_payment || recordedPayment) {
      throw Object.assign(new Error('Este pedido tiene un pago respaldado. Revísalo en Pagos o Repartos antes de cambiar su estado.'), { status: 409 });
    }
    if (cashReset) {
      const { rows: [visit] } = await client.query(
        `SELECT 1 FROM delivery_cash_collections WHERE organization_id=$1 AND source=$2
          AND order_id=$3 AND status='collected' AND collected_amount > 0 LIMIT 1`,
        [req.orgId, source, String(id)]
      );
      if (visit || await installmentTotal(client, req.orgId, source, id) > 0) {
        throw Object.assign(new Error('Este efectivo corresponde a un abono o a un cobro registrado en Repartos. Revisa ese movimiento antes de restablecer el pago.'), { status: 409 });
      }
    }

    const previous = order.payment_previous_status;
    let status = 'nuevo';
    if (!isBot) status = (cashReset && String(previous).toLowerCase() === 'paid' ? null : previous) || 'pending';
    else if (order.delivered_at || previous === 'entregado' || (cashReset && routeIds.length)) status = 'entregado';
    else if (evidence.route_status) status = evidence.route_status === 'in_progress' ? 'en_camino' : 'asignado_ruta';
    else if (REVERSIBLE_ORDER_STATUSES.includes(previous) && !['en_camino', 'asignado_ruta'].includes(previous)
      && (!cashReset || previous !== 'payment_received')) status = previous;
    else if (order.last_attempt_status === 'no_entregado') status = 'no_entregado';
    else if (order.delivery_date || ['en_camino', 'asignado_ruta'].includes(previous)) status = 'por_despachar';

    const { rows: [updated] } = await client.query(
      `UPDATE ${table}
          SET ${statusColumn} = $1, payment_previous_status = NULL,
              payment_marked_at = CASE WHEN $4::boolean THEN NULL ELSE payment_marked_at END,
              payment_marked_by = CASE WHEN $4::boolean THEN NULL ELSE payment_marked_by END,
              payment_record_source = CASE WHEN $5::boolean THEN 'collection_cash_reset' WHEN $4::boolean THEN NULL ELSE payment_record_source END,
              dispatch_details = CASE WHEN $5::boolean THEN dispatch_details - 'cashReceivedBy' - 'cashPaymentAt' ELSE dispatch_details END,
              payment_cash_amount = CASE WHEN $5::boolean THEN 0 ELSE payment_cash_amount END,
              payment_transfer_amount = CASE WHEN $5::boolean THEN 0 ELSE payment_transfer_amount END,
              updated_at = NOW()
        WHERE ${key} = $2 AND organization_id = $3 RETURNING *`,
      [status, id, req.orgId, manualHistory || cashReset, cashReset]
    );
    if (cashReset) await saveRoutePayment(client, req.orgId, stopKey, routeIds, null, { cash: 0, transfer: 0, cashPending: true });
    const installments = cashReset ? 0 : await installmentTotal(client, req.orgId, source, id);
    const amount = Math.max(0, Math.round(Number(order.total_price) || 0) - installments);
    if (manualHistory && order.payment_mark) {
      await recordPaymentHistory(client, {
        orgId: req.orgId, source, order, action: 'marked', amount,
        actorId: order.payment_marked_by, previousMark: order.payment_mark,
      });
    }
    await recordPaymentHistory(client, { orgId: req.orgId, source, order, action: 'reset', amount, actorId: req.userId });
    await client.query('COMMIT');
    return res.json({ success: true, data: dispatchSummary(updated) });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (!err.status) console.error('[Orders/unmark-paid]', err.message);
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo quitar la marca de pago.', ...(err.status && err.code && { code: err.code }) });
  } finally {
    client?.release();
  }
}

/**
 * PATCH /api/orders/:id/status
 * Actualizar estado manualmente (ej: marcar como pagada)
 */
router.patch('/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    // Keep the individual card actions compatible with the operational states
    // already supported by the order list and bulk editor.
    const validStatuses = [...REVERSIBLE_ORDER_STATUSES.filter(value => value !== 'asignado_ruta'), 'paid', 'cancelled'];
    if (!/^[1-9]\d*$/.test(String(req.params.id)) || !Number.isSafeInteger(Number(req.params.id))) {
      return res.status(400).json({ success: false, error: 'Pedido inválido' });
    }
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: `Estado inválido. Opciones: ${validStatuses.join(', ')}` });
    }

    if (status === 'paid') {
      const { rows: [marked] } = await getPool().query(
        `UPDATE orders
            SET payment_previous_status = status,
                delivered_at = CASE WHEN status = 'entregado'
                  THEN COALESCE(delivered_at, updated_at, created_at, NOW()) ELSE delivered_at END,
                status = 'paid', updated_at = NOW()
          WHERE id = $1 AND organization_id = $2 AND status = ANY($3::text[])
            AND NOT (payment_method IS NOT DISTINCT FROM 'efectivo' AND payment_record_source IS NOT DISTINCT FROM 'collection_cash_reset')
          RETURNING *`,
        [Number(req.params.id), req.orgId, REVERSIBLE_ORDER_STATUSES]
      );
      if (marked) return res.json({ success: true, data: marked });
    }

    const { rows: [order] } = await getPool().query(
      'SELECT * FROM orders WHERE id = $1 AND organization_id = $2',
      [parseInt(req.params.id), req.orgId]
    );
    if (!order) return res.status(404).json({ success: false, error: 'Orden no encontrada' });

    const updates = { status, updated_at: new Date() };
    if (status === 'paid') {
      if (isResetCashPayment(order)) {
        return res.status(409).json({ success: false, error: 'Registra el efectivo recibido desde el pedido o en Cobranza para cerrar el saldo.' });
      }
      if (order.status === 'paid') return res.json({ success: true, data: order });
      return res.status(409).json({ success: false, error: 'Este pedido no admite una marca de pago.' });
    }
    // Delivery is independent from payment. Retain the original completion time
    // on retries, and never mark cash or a transfer as paid from this action.
    if (status === 'entregado') updates.delivered_at = order.delivered_at || new Date();
    const updated = await db.updateOrder(order.id, updates, req.orgId);
    if (!updated) return res.status(404).json({ success: false, error: 'Orden no encontrada' });
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/orders/:id/resend-link
 * Reenvía el link de pago al cliente por WhatsApp
 */
router.post('/:id/resend-link', async (req, res) => {
  try {
    const { rows: [order] } = await getPool().query(
      `SELECT o.*, c.phone_number FROM orders o
       JOIN conversations c ON o.conversation_id = c.id
       WHERE o.id = $1 AND o.organization_id = $2`,
      [parseInt(req.params.id), req.orgId]
    );

    if (!order) return res.status(404).json({ success: false, error: 'Orden no encontrada' });
    if (!order.invoice_url) return res.status(400).json({ success: false, error: 'Sin link de pago disponible' });

    const orderNotices = require('../services/order-notices');
    if (await orderNotices.enabled(req.orgId)) {
      const notice = await orderNotices.send(req.orgId, { phone: order.phone_number, customerName: order.customer_name, orderName: `#DR-${order.id}` },
        { kind: 'payment_link', trackingUrl: order.invoice_url, io });
      return res.json({ success: true, queued: !!notice.queued, message: notice.queued ? 'Enlace de pago en cola' : 'Link reenviado correctamente' });
    }
    const whatsappProvider = require('../services/whatsapp-provider');
    const conv = await db.getConversationById(order.conversation_id, req.orgId);
    const wc = await whatsappProvider.configForConversation(req.orgId, conv);
    if (!wc) return res.status(400).json({ success: false, error: 'WhatsApp no configurado' });

    const msg = `🔔 Recordatorio de tu pedido:\n\n💳 Completa tu pago aquí:\n${order.invoice_url}\n\n¡Te esperamos! 😊`;
    await whatsappProvider.sendTextMessage(order.phone_number, msg, wc);

    res.json({ success: true, message: 'Link reenviado correctamente' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/orders/:id/sync-shopify
 * Este endpoint devuelve el estado actual de la orden en la DB local.
 */
router.post('/:id/sync-shopify', async (req, res) => {
  try {
    const { rows: [order] } = await getPool().query(
      'SELECT * FROM orders WHERE id = $1 AND organization_id = $2',
      [parseInt(req.params.id), req.orgId]
    );
    if (!order) return res.status(404).json({ success: false, error: 'Orden no encontrada' });
    if (!order.shopify_draft_id) return res.status(400).json({ success: false, error: 'Sin ID de Shopify en esta orden' });

    res.json({
      success: true,
      message: 'El estado se sincroniza automáticamente via webhooks de Shopify.',
      data: {
        localStatus:    order.status,
        shopifyDraftId: order.shopify_draft_id,
        shopifyOrderId: order.shopify_order_id,
        invoiceUrl:     order.invoice_url,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/orders/bulk
 * Eliminar órdenes masivamente.
 * Body: { botIds: [1,2,3], shopifyIds: ["...","..."] }
 */
router.delete('/bulk', async (req, res) => {
  const { botIds = [], shopifyIds = [] } = req.body;
  try {
    const [botCount, shopifyCount] = await Promise.all([
      botIds.length     ? db.bulkDeleteBotOrders(req.orgId, botIds)         : 0,
      shopifyIds.length ? db.bulkDeleteShopifyOrders(req.orgId, shopifyIds) : 0,
    ]);
    res.json({ success: true, deleted: botCount + shopifyCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/orders/bulk-status
 * Cambio masivo de estado.
 * Body: { status, botIds: [1,2,3], shopifyIds: ["gid://...","gid://..."] }
 */
router.patch('/bulk-status', async (req, res) => {
  const VALID = ['nuevo','por_despachar','asignado_ruta','en_camino','no_entregado','entregado','paid','cancelled','draft','sent','payment_received'];
  const { status, botIds = [], shopifyIds = [] } = req.body;
  if (!status || !VALID.includes(status)) {
    return res.status(400).json({ success: false, error: `Estado inválido. Opciones: ${VALID.join(', ')}` });
  }
  try {
    const [botCount, shopifyCount] = await Promise.all([
      botIds.length     ? db.bulkUpdateBotOrderStatus(req.orgId, botIds, status)         : 0,
      shopifyIds.length ? db.bulkUpdateShopifyOrderStatus(req.orgId, shopifyIds, status) : 0,
    ]);
    res.json({ success: true, updated: botCount + shopifyCount, botCount, shopifyCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function safeJSON(str, fallback) {
  try { return JSON.parse(str) ?? fallback; } catch { return fallback; }
}

module.exports = router;
module.exports.setSocketIO = setSocketIO;
