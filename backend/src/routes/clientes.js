/**
 * clientes.js — Clientes Shopify servidos desde DB local (contacts)
 *
 * GET  /api/clientes/all   → Clientes desde contacts (sincronizados)
 * POST /api/clientes/sync  → Sincroniza clientes de Shopify → contacts
 * GET  /api/clientes/local → Clientes del bot (conversaciones WhatsApp)
 * GET  /api/clientes       → Una página de Shopify (fallback, paginación)
 */

const express     = require('express');
const router      = express.Router();
const db          = require('../db/database');
const { getPool } = require('../db/database');
const shopifyApi  = require('../services/shopify-api');
const { requireAuth, requireRole } = require('../middleware/auth');
const { describeCustomerZone } = require('../services/customer-zone-directory');
const { getPurchaseFrequency } = require('../services/purchase-frequency');

router.use(requireAuth);

router.patch('/reported-gender/:id', requireRole('owner', 'admin'), async (req, res) => {
  const id = Number(req.params.id);
  const gender = req.body?.gender;
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647
    || ![null, 'woman', 'man', 'nonbinary', 'other', 'undisclosed'].includes(gender)) {
    return res.status(400).json({ success: false, error: 'Cliente o respuesta inválida' });
  }
  try {
    const pool = getPool();
    if (gender === null) {
      await pool.query(`DELETE FROM customer_reported_gender g USING contacts c
        WHERE c.id = $1 AND c.organization_id = $2 AND g.contact_id = c.id`, [id, req.orgId]);
    } else {
      const result = await pool.query(`INSERT INTO customer_reported_gender (contact_id, gender)
        SELECT id, $3 FROM contacts WHERE id = $1 AND organization_id = $2
        ON CONFLICT (contact_id) DO UPDATE SET gender = EXCLUDED.gender`, [id, req.orgId, gender]);
      if (!result.rowCount) return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
    }
    res.json({ success: true, gender });
  } catch (error) {
    console.error('[Clientes] Error al guardar género informado:', error.message);
    res.status(500).json({ success: false, error: 'No se pudo guardar la respuesta' });
  }
});

router.get('/egg-repurchase', requireRole('owner', 'admin', 'supervisor'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const data = await require('../services/egg-repurchase').readForStore(getPool(), req.orgId);
    if (!data) return res.status(404).json({ error: 'Informe no disponible en esta tienda.' });
    res.json({ day: data.day, updatedAt: new Date(data.at), profiles: data.profiles, aliases: data.aliases });
  } catch (error) {
    console.error('[Clientes/egg-repurchase]', error.message);
    res.status(503).json({ error: 'No se pudo calcular la recompra de huevos.' });
  }
});

/** Convierte una fila de contacts al formato que espera el frontend */
function contactToCustomer(c) {
  // orders_count viene de customer profile sync (Shopify)
  // total_orders viene de order sync (conteo real)
  // real_orders viene del JOIN con shopify_orders en /all
  const ordersCount = parseInt(c.real_orders || c.orders_count || c.total_orders) || 0;
  const totalSpent  = parseFloat(c.real_spent || c.total_spent) || 0;
  return {
    id:          c.id,
    shopifyId:   c.shopify_id,
    name:        c.name || '—',
    firstName:   (c.name || '').split(' ')[0],
    email:       c.email,
    phone:       c.phone,
    ...(Object.hasOwn(c, 'reported_gender') ? { reportedGender: c.reported_gender } : {}),
    ...(Object.hasOwn(c, 'suggested_zone_id') ? { deliveryZone: describeCustomerZone(c) } : {}),
    ordersCount,
    totalSpent,
    currency:    c.currency || 'CLP',
    tags:        Array.isArray(c.tags) ? c.tags : (c.tags ? JSON.parse(c.tags) : []),
    address: {
      address1: c.address1 || c.address || null,
      address2: c.address2 || null,
      addressDescription: c.address_description || null,
      city:     c.city     || null,
      province: c.province || null,
      zip:      c.zip      || null,
      country:  c.country  || null,
    },
    createdAt:   c.shopify_created_at || c.created_at,
    lastOrder:   c.last_order_data
                   ? (typeof c.last_order_data === 'string' ? JSON.parse(c.last_order_data) : c.last_order_data)
                   : null,
    note:        c.shopify_note || c.notes || null,
    shopifySyncedAt: c.shopify_synced_at || null,
  };
}

/**
 * GET /api/clientes/all
 * Devuelve clientes desde la tabla contacts local (sin llamar a Shopify).
 * Si no hay clientes sincronizados, indica que hay que hacer /sync primero.
 */
// GET /api/clientes/repeat-deliveries
// Clientes a los que se les despachó (entregó) más de una vez, con sus
// distintas direcciones de despacho (base para múltiples direcciones).
router.get('/repeat-deliveries', async (req, res) => {
  try {
    const pool = getPool();
    const [bot, shop] = await Promise.all([
      pool.query(
        `SELECT customer_phone AS phone, customer_name AS name, created_at AS d, shipping_address AS addr
           FROM orders
          WHERE organization_id = $1 AND customer_phone IS NOT NULL AND customer_phone <> ''
            AND (status IN ('entregado','paid') OR delivered_at IS NOT NULL)`,
        [req.orgId]
      ),
      pool.query(
        `SELECT customer_phone AS phone, customer_name AS name, shopify_created_at AS d,
                shipping_address1 AS street, shipping_city AS city, COALESCE(shipping_address2,raw_json->'shippingAddress'->>'address2') AS unit
           FROM shopify_orders
          WHERE organization_id = $1 AND customer_phone IS NOT NULL AND customer_phone <> ''
            AND (crm_status = 'entregado' OR delivered_at IS NOT NULL OR LOWER(COALESCE(fulfillment_status,'')) = 'fulfilled')`,
        [req.orgId]
      ),
    ]);
    const norm = p => { const n = String(p || '').replace(/\D/g, ''); return /^9\d{8}$/.test(n) ? '56' + n : n; };
    const botAddr = a => {
      if (!a) return { street: '', city: '' };
      let x = a;
      if (typeof x === 'string') { try { x = JSON.parse(x); } catch { return { street: String(a).trim(), city: '' }; } }
      if (x && typeof x === 'object') return { street: x.address || x.address1 || '', city: x.city || '', unit: x.address2 || '' };
      return { street: String(a).trim(), city: '' };
    };
    const normalized = value => String(value || '').trim().toLocaleLowerCase('es-CL').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const map = new Map();
    const add = (r, location) => {
      const k = norm(r.phone); if (!k) return;
      if (!map.has(k)) map.set(k, { phone: k, name: r.name || '', deliveries: 0, addrs: new Set(), last: null });
      const e = map.get(k);
      e.deliveries++;
      const street = String(location?.street || '').trim();
      const city = String(location?.city || '').trim();
      // La comuna por sí sola no sirve como dirección de despacho.
      if (street && normalized(street) !== normalized(city)) e.addrs.add([street, location.unit, city].filter(Boolean).join(', '));
      if (r.name && r.name.length > (e.name ? e.name.length : 0)) e.name = r.name;
      if (!e.last || new Date(r.d) > new Date(e.last)) e.last = r.d;
    };
    for (const r of bot.rows)  add(r, botAddr(r.addr));
    for (const r of shop.rows) add(r, { street: r.street, unit: r.unit, city: r.city });
    const clientes = [...map.values()]
      .filter(e => e.deliveries > 1)
      .map(e => ({ phone: e.phone, name: e.name, deliveries: e.deliveries, addresses: [...e.addrs], addressCount: e.addrs.size, last: e.last }))
      .sort((a, b) => b.deliveries - a.deliveries);
    res.json({ success: true, total: clientes.length, clientes });
  } catch (err) {
    console.error('[Clientes/repeat-deliveries]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/all', async (req, res) => {
  try {
    if (req.query.view !== undefined) {
      if (req.query.view !== 'frequency') return res.status(400).json({ success: false, error: 'Vista de clientes inválida.' });
      if (!['owner', 'admin', 'supervisor'].includes(req.role)) return res.status(403).json({ success: false, error: 'Sin permisos suficientes' });
      res.set('Cache-Control', 'no-store');
      return res.json(await getPurchaseFrequency(getPool(), req.orgId));
    }
    const q = (req.query.query || '').toLowerCase();
    const canReadGender = ['owner', 'admin'].includes(req.role);
    const params = [req.orgId];

    let whereExtra = '';
    if (q) {
      params.push(`%${q}%`);
      whereExtra = ` AND (LOWER(co.name) LIKE $${params.length}
                      OR LOWER(co.email) LIKE $${params.length}
                      OR co.phone LIKE $${params.length})`;
    }

    // JOIN con shopify_orders para obtener conteo real y última dirección
    const sql = `
      SELECT
        co.*,
        ${canReadGender ? 'gender.gender AS reported_gender, z.commune, z.suggested_zone_id, z.confirmed_zone_id,' : ''}
        COALESCE(ord.real_orders, 0)          AS real_orders,
        COALESCE(ord.real_spent,  0)          AS real_spent,
        ord.last_shipping_address             AS last_raw,
        ord.last_shipping_city                AS ord_city
      FROM contacts co
      ${canReadGender ? 'LEFT JOIN customer_reported_gender gender ON gender.contact_id = co.id LEFT JOIN customer_delivery_zones z ON z.contact_id = co.id' : ''}
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)                            AS real_orders,
          SUM(total_price::numeric)           AS real_spent,
          (
            SELECT raw_json->>'shippingAddress'
            FROM shopify_orders so2
            WHERE so2.organization_id = $1
              AND so2.customer_phone = co.phone
            ORDER BY so2.shopify_created_at DESC NULLS LAST
            LIMIT 1
          )                                   AS last_shipping_address,
          (
            SELECT shipping_city
            FROM shopify_orders so2
            WHERE so2.organization_id = $1
              AND so2.customer_phone = co.phone
            ORDER BY so2.shopify_created_at DESC NULLS LAST
            LIMIT 1
          )                                   AS last_shipping_city
        FROM shopify_orders so
        WHERE so.organization_id = $1
          AND so.customer_phone = co.phone
      ) ord ON true
      WHERE co.organization_id = $1
        AND (co.shopify_id IS NOT NULL OR co.contact_type = 'customer')
        ${whereExtra}
      ORDER BY co.last_order_at DESC NULLS LAST, co.created_at DESC
    `;

    const { rows } = await getPool().query(sql, params);

    // Si el contacto no tiene dirección guardada, usar la del último pedido de shopify_orders
    const customers = rows.map(c => {
      if (!c.address1 && !c.address) {
        if (c.last_raw) {
          try {
            const addr = JSON.parse(c.last_raw);
            c.address1 = addr?.address1 || null;
            c.address2 = addr?.address2 || null;
            c.address_description = addr?.addressDescription || null;
            c.city     = c.city || addr?.city || c.ord_city || null;
          } catch {}
        } else if (c.ord_city) {
          c.city = c.city || c.ord_city;
        }
      }
      return contactToCustomer(c);
    });

    res.json({
      success:   true,
      customers,
      total:     customers.length,
      fromCache: true,
      needsSync: customers.length === 0,
    });

  } catch (err) {
    console.error('[Clientes/all]', err.message);
    res.status(500).json({ success: false, error: req.query.view === 'frequency' ? 'No se pudo cargar la frecuencia de compra.' : err.message });
  }
});

/**
 * POST /api/clientes/sync
 * Descarga todos los clientes de Shopify y los upsertea en contacts.
 * Llamar desde el frontend con un botón "Sincronizar clientes".
 */
router.post('/sync', async (req, res) => {
  try {
    const ds = await db.getPrimaryDataSource(req.orgId);
    if (!ds) return res.status(400).json({ success: false, error: 'No hay fuente de datos Shopify configurada' });

    const { shop, token } = shopifyApi.credentialsFrom(ds);
    const customers = await shopifyApi.getAllCustomers(shop, token, '');

    let synced = 0;
    for (const c of customers) {
      await db.upsertShopifyCustomerProfile(req.orgId, c);
      synced++;
    }

    res.json({ success: true, synced });

  } catch (err) {
    console.error('[Clientes/sync]', err.message);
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
 * GET /api/clientes/local
 * Clientes del bot (conversaciones locales de WhatsApp)
 */
router.get('/local', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT
        c.id            AS conversation_id,
        c.phone_number,
        c.contact_name,
        c.pipeline_state,
        c.last_message_at,
        COUNT(DISTINCT o.id)                    AS total_orders,
        SUM(o.total_price::numeric)             AS total_spent,
        MAX(o.created_at)                       AS last_order_at
      FROM conversations c
      LEFT JOIN orders o ON o.conversation_id = c.id AND o.organization_id = $1
      WHERE c.organization_id = $2
      GROUP BY c.id
      ORDER BY c.last_message_at DESC`,
      [req.orgId, req.orgId]
    );

    res.json({ success: true, data: rows, total: rows.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/clientes?limit=50&cursor=&query=
 * Una página de clientes desde Shopify (fallback / paginación externa)
 */
router.get('/', async (req, res) => {
  try {
    const ds = await db.getPrimaryDataSource(req.orgId);
    if (!ds) return res.json({ success: true, customers: [], total: 0 });

    const { shop, token } = shopifyApi.credentialsFrom(ds);
    const limit  = Math.min(parseInt(req.query.limit) || 50, 250);
    const cursor = req.query.cursor || null;
    const query  = req.query.query  || '';

    const result = await shopifyApi.getCustomers(shop, token, { limit, cursor, query });
    res.json(result);
  } catch (err) {
    console.error('[Clientes]', err.message);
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

module.exports = router;
