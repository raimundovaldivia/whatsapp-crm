const { addressDetails, deliveryPointParam, shopifyAddress, shippingObject } = require('../utils/address-details');
/**
 * contacts.js — Gestión de contactos (leads y clientes)
 *
 * GET  /api/contacts         → Lista con filtros (type, search, page)
 * GET  /api/contacts/stats   → Totales lead/customer
 * PATCH /api/contacts/:phone/type → Cambiar tipo manualmente
 */

const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { consolidateBroadcastContacts, resolveCustomerPhones, buildCustomerIdentityMap, normalizePhone: normalizeAudiencePhone } = require('../services/customer-identity');
const resolveIdentityPhones = typeof resolveCustomerPhones === 'function'
  ? resolveCustomerPhones
  : async (_pool, _orgId, phone) => [phone];
const { loadPurchases, withPurchaseStats } = require('../services/broadcast-purchases');
const productIdentity = require('../services/product-identity');
const { loadAudienceCatalog, audiencePurchaseMatcher, productTypeOptions } = require('../services/audience-products');
const canonicalizeProductItem = typeof productIdentity.canonicalizeProductItem === 'function'
  ? productIdentity.canonicalizeProductItem
  : item => ({ ...item, product_key: `raw:${String(item?.name || item?.title || '').toLowerCase()}`, product_label: item?.name || item?.title || '' });
const productMatchesQuery = typeof productIdentity.productMatchesQuery === 'function'
  ? productIdentity.productMatchesQuery
  : (item, query) => String(item?.name || item?.title || '').toLowerCase().includes(String(query || '').toLowerCase());

router.use(requireAuth);

// Roles con acceso al panel de contactos completo
const requireContactsAccess = requireRole('owner', 'admin', 'supervisor');
// Roles con acceso solo a operaciones de escritura sensibles
const requireAdminAccess = requireRole('owner', 'admin');

const { listBillingProfiles, saveBillingProfile } = require('../services/billing-profiles');

router.get('/:phone/billing-profiles', requireContactsAccess, async (req, res) => {
  try {
    const profiles = await listBillingProfiles(db.getPool(), req.orgId, req.params.phone);
    res.json({ profiles });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudieron cargar los perfiles de facturación.' });
  }
});

async function writeBillingProfile(req, res) {
  const id = req.params.id == null ? null : Number(req.params.id);
  if (id !== null && (!Number.isSafeInteger(id) || id < 1 || id > 2147483647)) {
    return res.status(400).json({ error: 'Perfil de facturación inválido.' });
  }
  try {
    const profile = await saveBillingProfile(db.getPool(), req.orgId, req.params.phone, req.body || {}, id);
    res.status(id == null ? 201 : 200).json({ profile });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo guardar el perfil de facturación.' });
  }
}

router.post('/:phone/billing-profiles', requireContactsAccess, writeBillingProfile);
router.put('/:phone/billing-profiles/:id', requireContactsAccess, writeBillingProfile);

const PAGE_SIZE = 100;

router.get('/', requireContactsAccess, async (req, res) => {
  try {
    const { type, search, page = 1 } = req.query;
    const offset  = (parseInt(page) - 1) * PAGE_SIZE;
    const contacts = await db.getContacts(req.orgId, {
      type:   type   || null,
      search: search || null,
      limit:  PAGE_SIZE,
      offset,
    });
    const total = await db.countContacts(req.orgId, type || null);
    res.json({ success: true, data: contacts, total, page: parseInt(page), pageSize: PAGE_SIZE });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/contacts/suggest?q=pam
 * Autocompletar cliente por nombre o teléfono (para "Nuevo pedido" y afines).
 * Cada palabra del texto tiene que aparecer en el nombre ("pam roj" → Pamela
 * Rojas); si el texto son dígitos, busca por teléfono. Máx. 8 resultados,
 * los más recientes primero.
 */
router.get('/suggest', async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ success: true, data: [] });

    const digits = q.replace(/\D/g, '');
    const conds  = ['organization_id = $1'];
    const params = [req.orgId];

    if (digits.length >= 3 && digits.length === q.replace(/[\s+\-()]/g, '').length) {
      // Solo números: buscar por teléfono
      params.push(`%${digits}%`);
      conds.push(`regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE $${params.length}`);
    } else {
      const words = q.split(/\s+/).filter(Boolean).slice(0, 4);
      for (const w of words) {
        params.push(`%${w}%`);
        conds.push(`name ILIKE $${params.length}`);
      }
    }

    const { rows } = await pool.query(
      `SELECT phone, name, address, address1, address2, address_description, city, manual_delivery_point, contact_type, client_type, total_orders, last_order_at
         FROM contacts
        WHERE ${conds.join(' AND ')}
        ORDER BY last_order_at DESC NULLS LAST, last_seen_at DESC NULLS LAST, updated_at DESC
        LIMIT 8`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/contacts/by-phone?phone=56987...
 * Busca un contacto por teléfono (con normalización de variantes).
 */
router.get('/by-phone', async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    const raw = (req.query.phone || '').replace(/\D/g, '');
    if (!raw) return res.json({ contact: null });
    // Variantes del número
    const variants = new Set([raw]);
    if (/^569\d{8}$/.test(raw))  variants.add(raw.slice(2));
    if (/^9\d{8}$/.test(raw))    variants.add('56' + raw);
    const { rows } = await pool.query(
      `SELECT * FROM contacts WHERE organization_id = $1 AND phone = ANY($2) LIMIT 1`,
      [req.orgId, [...variants]]
    );
    res.json({ contact: rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/contacts/:phone/addresses
 * Reúne todas las direcciones reales conocidas del cliente (contacto,
 * pedidos Bot y Shopify). No devuelve registros que sean solo una comuna.
 */
router.get('/:phone/addresses', async (req, res) => {
  try {
    const pool = require('../db/database').getPool();
    const phone = String(req.params.phone || '').replace(/\s+/g, '');
    const variants = [...new Set([
      phone,
      phone.startsWith('56') ? phone.slice(2) : null,
      phone.startsWith('9') && phone.length === 9 ? `56${phone}` : null,
      !phone.startsWith('+') && phone.startsWith('56') ? `+${phone}` : null,
    ].filter(Boolean))];
    const [contacts, botOrders, shopifyOrders] = await Promise.all([
      pool.query(
        `SELECT address1, address, address2, address_description, city, updated_at, manual_delivery_point
           FROM contacts
          WHERE organization_id = $1 AND phone = ANY($2::text[])`,
        [req.orgId, variants]
      ),
      pool.query(
        `SELECT shipping_address, created_at, manual_delivery_point
           FROM orders
          WHERE organization_id = $1 AND customer_phone = ANY($2::text[])
          ORDER BY created_at DESC`,
        [req.orgId, variants]
      ),
      pool.query(
        `SELECT shipping_address1, shipping_address2, shipping_address_description, shipping_city, raw_json->'shippingAddress' AS raw_shipping, shopify_created_at, manual_delivery_point
           FROM shopify_orders
          WHERE organization_id = $1 AND customer_phone = ANY($2::text[])
          ORDER BY shopify_created_at DESC`,
        [req.orgId, variants]
      ),
    ]);

    const candidates = [];
    for (const row of contacts.rows) candidates.push({ address: row.address1 || row.address, city: row.city, address2: row.address2, addressDescription: row.address_description, source: 'contact', usedAt: row.updated_at, deliveryPoint: row.manual_delivery_point });
    for (const row of botOrders.rows) {
      const raw = shippingObject(row.shipping_address);
      candidates.push({ address: raw?.address || raw?.address1, city: raw?.city, ...addressDetails(raw), source: 'order', usedAt: row.created_at, deliveryPoint: row.manual_delivery_point });
    }
    for (const row of shopifyOrders.rows) {
      let raw = row.raw_shipping;
      if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = {}; } }
      candidates.push({
        ...shopifyAddress({ ...row, raw_shipping: raw }),
        source: 'shopify',
        usedAt: row.shopify_created_at,
        deliveryPoint: row.manual_delivery_point,
      });
    }

    const norm = value => String(value || '').trim().toLocaleLowerCase('es-CL').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const cityNames = new Set(candidates.map(item => norm(item.city)).filter(Boolean));
    const seen = new Set();
    const addresses = candidates
      .filter(item => {
        const street = norm(item.address);
        if (!street) return false;
        // Una comuna guardada en el campo calle no es una dirección de entrega.
        if (street === norm(item.city) || cityNames.has(street)) return false;
        return true;
      })
      .sort((a, b) => new Date(b.usedAt || 0) - new Date(a.usedAt || 0))
      .filter(item => {
        const key = `${norm(item.address)}|${norm(item.address2)}|${norm(item.city)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(item => ({
        address: String(item.address).trim(),
        city: String(item.city || '').trim(),
        ...addressDetails(item),
        deliveryPoint: item.deliveryPoint ?? null,
        label: [String(item.address).trim(), item.address2, String(item.city || '').trim(), item.addressDescription].filter(Boolean).join(', '),
        source: item.source,
      }));

    res.json({ success: true, data: addresses });
  } catch (err) {
    console.error('[Contacts/addresses]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/stats', async (req, res) => {
  try {
    const [total, leads, customers] = await Promise.all([
      db.countContacts(req.orgId),
      db.countContacts(req.orgId, 'lead'),
      db.countContacts(req.orgId, 'customer'),
    ]);
    res.json({ success: true, data: { total, leads, customers } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/contacts/broadcast
 * Todos los contactos con teléfono desde la tabla contacts.
 * Los clientes de Shopify se sincronizan automáticamente en upsertShopifyOrders.
 */
// GET /api/contacts/by-product?q=<texto>
// Devuelve los teléfonos (normalizados) de clientes que ALGUNA VEZ compraron un
// producto cuyo título contiene <texto> — en pedidos del bot o de Shopify.
// Sirve para segmentar campañas (ej: q=jumbo → compradores de huevos jumbo).
// GET /api/contacts/favorite-products
// Devuelve { favorites: { <telefono normalizado>: "Producto más pedido" } }.
// El favorito = el producto que más veces aparece en los pedidos del cliente
// (bot + Shopify). Sirve para rellenar variables de template por cliente.
router.get('/favorite-products', requireContactsAccess, async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    const [bot, shop] = await Promise.all([
      pool.query(
        `SELECT customer_phone AS phone, items FROM orders
          WHERE organization_id = $1 AND customer_phone IS NOT NULL AND customer_phone <> ''
            AND status <> 'cancelled' AND items IS NOT NULL`,
        [req.orgId]
      ),
      pool.query(
        `SELECT customer_phone AS phone, items FROM shopify_orders
          WHERE organization_id = $1 AND customer_phone IS NOT NULL AND customer_phone <> ''
            AND items IS NOT NULL`,
        [req.orgId]
      ),
    ]);
    const norm = p => { const n = String(p || '').replace(/\D/g, ''); return /^9\d{8}$/.test(n) ? '56' + n : n; };
    const parseItems = it => {
      let x = it;
      if (typeof x === 'string') { try { x = JSON.parse(x); } catch { return []; } }
      return Array.isArray(x) ? x : [];
    };
    // phone -> { productKey -> { label, count } }
    const tally = new Map();
    const eat = (rows) => {
      for (const r of rows) {
        const k = norm(r.phone); if (!k) continue;
        if (!tally.has(k)) tally.set(k, new Map());
        const m = tally.get(k);
        for (const it of parseItems(r.items)) {
          if (it && it._deliveryExtra) continue;              // ignorar extras de reparto
          const identity = canonicalizeProductItem(it);
          const key = identity.product_key;
          if (!key) continue;
          const q = Number(it?.quantity) || 1;
          const current = m.get(key) || { label: identity.product_label, count: 0 };
          current.count += q;
          m.set(key, current);
        }
      }
    };
    eat(bot.rows); eat(shop.rows);
    const favorites = {};
    for (const [phone, m] of tally) {
      let best = null, bestN = 0;
      for (const value of m.values()) if (value.count > bestN) { best = value.label; bestN = value.count; }
      if (best) favorites[phone] = best;
    }
    res.json({ success: true, favorites, count: Object.keys(favorites).length });
  } catch (err) {
    console.error('[Contacts/favorite-products]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/product-filter-options', requireContactsAccess, async (req, res) => {
  try {
    const catalog = await loadAudienceCatalog(db, req.orgId);
    res.json({ types: productTypeOptions(catalog), products: catalog.map(p => ({
      id: String(p.id), title: p.title, inactive: p.active === false || Boolean(p.deprecated_at),
      business: Boolean(p.is_business),
    })) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/by-product', requireContactsAccess, buyersByProduct);
router.post('/by-product', requireContactsAccess, buyersByProduct);

async function buyersByProduct(req, res) {
  const { getPool } = require('../db/database');
  const pool = getPool();
  const q = String(req.query.q || '').trim();
  try {
    let matches = item => productMatchesQuery(item, q);
    if (req.method === 'POST') {
      const { productIds = [], productTypes = [] } = req.body || {};
      const validList = values => Array.isArray(values) &&
        values.every(value => typeof value === 'string' && value.trim());
      if (!validList(productIds) || !validList(productTypes) || !(productIds.length || productTypes.length)) {
        return res.status(400).json({ error: 'Selecciona al menos un producto o tipo de producto.' });
      }
      matches = audiencePurchaseMatcher(await loadAudienceCatalog(db, req.orgId), productIds, productTypes);
      if (!matches) return res.status(400).json({ error: 'El catálogo cambió. Vuelve a abrir el filtro de productos.' });
    } else if (!q) {
      return res.json({ success: true, phones: [], count: 0, term: '' });
    }
    const [{ rows }, { rows: contacts }] = await Promise.all([
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(o.customer_phone), ''), c.phone_number) AS customer_phone,
                o.items::text AS items, false AS shopify
           FROM orders o
           LEFT JOIN conversations c ON c.id = o.conversation_id AND c.organization_id = o.organization_id
          WHERE o.organization_id = $1 AND o.items IS NOT NULL
            AND LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'draft')
            AND COALESCE(NULLIF(TRIM(o.customer_phone), ''), c.phone_number) IS NOT NULL
         UNION ALL
         SELECT customer_phone, items::text AS items, true AS shopify FROM shopify_orders
          WHERE organization_id = $1 AND customer_phone IS NOT NULL AND customer_phone <> ''
            AND items IS NOT NULL
            AND LOWER(COALESCE(crm_status, '')) <> 'cancelled'
            AND LOWER(COALESCE(financial_status, '')) NOT IN ('voided', 'refunded')
            AND COALESCE(NULLIF(raw_json->>'cancelledAt', ''), NULLIF(raw_json->>'cancelled_at', '')) IS NULL`,
        [req.orgId]
      ),
      pool.query(
        `SELECT phone, name, email, address, address1, city, shopify_id, last_order_at
           FROM contacts WHERE organization_id = $1 AND phone IS NOT NULL AND phone <> ''`,
        [req.orgId]
      ),
    ]);
    const identities = buildCustomerIdentityMap(contacts);
    const parseItems = value => {
      if (Array.isArray(value)) return value;
      try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
    };
    const phones = [...new Set(rows
      .filter(row => parseItems(row.items).some(item => item && !item._deliveryExtra && matches(item, row.shopify)))
      .map(row => {
        const phone = normalizeAudiencePhone(row.customer_phone);
        return identities.get(phone) || phone;
      }).filter(Boolean))];
    const ds = await db.getPrimaryDataSource(req.orgId);
    const scopes = ds?.config?.scopes || [];
    const { rows: coverageRows } = await pool.query(
      `SELECT COUNT(*)::int AS count, MIN(shopify_created_at) AS oldest_order_at
         FROM shopify_orders WHERE organization_id = $1`,
      [req.orgId]
    );
    res.json({
      success: true,
      phones,
      count: phones.length,
      term: q,
      historyComplete: scopes.includes('read_all_orders'),
      orderCoverage: {
        count: coverageRows[0]?.count || 0,
        oldestOrderAt: coverageRows[0]?.oldest_order_at || null,
      },
    });
  } catch (err) {
    console.error('[Contacts/by-product]', err.message);
    res.status(500).json({ success: false, error: 'No se pudo filtrar el historial de compras. Vuelve a intentarlo.' });
  }
}

router.get('/broadcast', requireContactsAccess, async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    const { rows } = await pool.query(
      `WITH first_chats AS (
         SELECT regexp_replace(digits, '^9([0-9]{8})$', '569\\1') AS phone,
                MIN(created_at) AS first_chat_at
         FROM (
           SELECT regexp_replace(split_part(split_part(phone_number, '@', 1), ':', 1), '[^0-9]', '', 'g') AS digits,
                  created_at
           FROM conversations
           WHERE organization_id = $1
         ) chats
         GROUP BY 1
       )
       SELECT contacts.phone, name, email, address, address1, city, contact_type, client_type,
              shopify_id, total_orders, last_order_at, opt_out,
              to_char(LEAST(contacts.created_at, first_chats.first_chat_at)
                AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago', 'YYYY-MM-DD') AS first_contact_date,
              EXISTS (
                SELECT 1 FROM scheduled_orders so
                WHERE so.organization_id = contacts.organization_id
                  AND so.phone = contacts.phone
                  AND so.status = 'pending'
              ) AS has_pending_scheduled,
              CASE WHEN shopify_id IS NOT NULL THEN 'shopify' ELSE 'whatsapp' END AS source
       FROM contacts
       LEFT JOIN first_chats ON first_chats.phone = regexp_replace(
         regexp_replace(contacts.phone, '[^0-9]', '', 'g'), '^9([0-9]{8})$', '569\\1')
       WHERE organization_id = $1 AND contacts.phone IS NOT NULL AND contacts.phone <> ''
       ORDER BY total_orders DESC NULLS LAST, last_order_at DESC NULLS LAST`,
      [req.orgId]
    );

    // Deduplicar por teléfono normalizado — prefiere formato 569XXXXXXXX (11 dígitos)
    // Bug anterior: /^9(\d{8})$/ capturaba solo 8 dígitos → 10 dígitos en vez de 11
    const normalize = p => {
      const n = String(p || '').replace(/\D/g, '');
      if (/^9\d{8}$/.test(n))   return '56' + n;  // 912345678 → 56912345678
      if (/^\d{11}$/.test(n))   return n;           // 56912345678 → igual
      return n;
    };
    const seen = new Map();
    for (const row of rows) {
      const key = normalize(row.phone);
      const current = seen.get(key);
      if (!current) {
        seen.set(key, { ...row, phone: key });
      } else if (row.first_contact_date && (!current.first_contact_date || row.first_contact_date < current.first_contact_date)) {
        current.first_contact_date = row.first_contact_date;
      }
    }
    const rawContacts = [...seen.values()];
    const purchases = await loadPurchases(pool, req.orgId);
    const contacts = withPurchaseStats(consolidateBroadcastContacts(rawContacts), rawContacts, purchases);

    const whatsapp = contacts.filter(c => c.source === 'whatsapp').length;
    const shopify  = contacts.filter(c => c.source === 'shopify').length;
    res.json({ success: true, contacts, total: contacts.length, sources: { whatsapp, shopify } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/contacts/delivery-audience?scope=yesterday
 * Destinatarios cuyo último intento de despacho terminó sin entrega. Antes de
 * consultar se reconcilian las rutas de días anteriores que el repartidor dejó
 * abiertas, para que nunca permanezcan indefinidamente como "en camino".
 */
router.get('/delivery-audience', requireContactsAccess, async (req, res) => {
  const { getPool } = require('../db/database');
  const { reconcileStaleDeliveryRoutes } = require('../services/delivery-recovery');
  try {
    await reconcileStaleDeliveryRoutes(req.orgId);
    const { rows } = await getPool().query(
      `SELECT * FROM (
         SELECT regexp_replace(COALESCE(o.customer_phone, c.phone_number, ''), '[^0-9]', '', 'g') AS phone,
                COALESCE(NULLIF(o.customer_name, ''), c.contact_name, 'Cliente') AS customer_name,
                CONCAT('#DR-', o.id) AS order_label, o.delivery_note AS reason,
                o.last_attempt_at AS attempted_at, 'bot' AS source
           FROM orders o
           LEFT JOIN conversations c ON c.id = o.conversation_id
          WHERE o.organization_id = $1 AND o.status = 'no_entregado'
            AND o.last_attempt_status IN ('no_entregado','sin_resolver')
            AND (o.last_attempt_at AT TIME ZONE 'America/Santiago')::date =
                (NOW() AT TIME ZONE 'America/Santiago')::date - 1
         UNION ALL
         SELECT regexp_replace(COALESCE(s.customer_phone, ''), '[^0-9]', '', 'g') AS phone,
                COALESCE(NULLIF(s.customer_name, ''), 'Cliente') AS customer_name,
                COALESCE(NULLIF(s.shopify_name, ''), CONCAT('#', s.shopify_order_id)) AS order_label,
                s.delivery_note AS reason, s.last_attempt_at AS attempted_at, 'shopify' AS source
           FROM shopify_orders s
          WHERE s.organization_id = $1 AND s.crm_status = 'no_entregado'
            AND s.last_attempt_status IN ('no_entregado','sin_resolver')
            AND (s.last_attempt_at AT TIME ZONE 'America/Santiago')::date =
                (NOW() AT TIME ZONE 'America/Santiago')::date - 1
       ) incidents
       WHERE phone <> ''
       ORDER BY attempted_at DESC`,
      [req.orgId]
    );
    const incidents = rows.map(row => ({
      ...row,
      phone: /^9\d{8}$/.test(row.phone) ? `56${row.phone}` : row.phone,
      reason: row.reason || 'El pedido salió a reparto, pero no fue marcado como entregado',
    }));
    res.json({ success: true, scope: 'yesterday', incidents, count: incidents.length });
  } catch (error) {
    console.error('[Contacts/delivery-audience]', error.message);
    res.status(500).json({ success: false, error: 'No se pudo preparar la lista de entregas pendientes' });
  }
});

/**
 * POST /api/contacts/backfill-shopify
 * Rellena la tabla contacts con todos los clientes ya cacheados en shopify_orders.
 * Ahora también extrae address1 del raw_json de la orden más reciente.
 */
router.post('/backfill-shopify', requireAdminAccess, async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (customer_phone)
         customer_phone, customer_name, customer_email, shipping_city, shopify_created_at,
         raw_json,
         COUNT(*) OVER (PARTITION BY customer_phone) AS order_count
       FROM shopify_orders
       WHERE organization_id = $1 AND customer_phone IS NOT NULL AND customer_phone <> ''
       ORDER BY customer_phone, shopify_created_at DESC`,
      [req.orgId]
    );

    let upserted = 0;
    for (const r of rows) {
      // Extraer address1 del raw_json de la orden más reciente
      let address1 = null;
      try {
        const raw = typeof r.raw_json === 'string' ? JSON.parse(r.raw_json) : r.raw_json;
        address1 = raw?.shippingAddress?.address1 || raw?.billingAddress?.address1 || null;
      } catch {}

      await pool.query(
        `INSERT INTO contacts
           (organization_id, phone, name, email, city, address1, contact_type,
            total_orders, last_order_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'customer',$7,$8,NOW(),NOW())
         ON CONFLICT (organization_id, phone) DO UPDATE SET
           name          = COALESCE(EXCLUDED.name,     contacts.name),
           email         = COALESCE(EXCLUDED.email,    contacts.email),
           city          = COALESCE(EXCLUDED.city,     contacts.city),
           address1      = COALESCE(EXCLUDED.address1, contacts.address1),
           contact_type  = 'customer',
           total_orders  = GREATEST(contacts.total_orders, EXCLUDED.total_orders),
           last_order_at = GREATEST(contacts.last_order_at, EXCLUDED.last_order_at),
           updated_at    = NOW()`,
        [req.orgId, r.customer_phone, r.customer_name, r.customer_email,
         r.shipping_city, address1, parseInt(r.order_count) || 1, r.shopify_created_at]
      );
      upserted++;
    }
    res.json({ success: true, upserted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/contacts/dedup-phones
 * Fusiona contactos duplicados que tienen el mismo número en formatos distintos
 * (ej: 912345678 y 56912345678). Conserva la fila con más datos.
 */
router.post('/dedup-phones', requireAdminAccess, async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    // ── Paso 1: normalizar teléfonos de 9 dígitos → anteponer 56 ──
    const { rows: toFix } = await pool.query(
      `SELECT id, phone, contact_type FROM contacts
       WHERE organization_id = $1 AND phone ~ '^9[0-9]{8}$'`,
      [req.orgId]
    );

    let merged = 0;
    for (const row of toFix) {
      const canonical = '56' + row.phone;
      const { rows: [existing] } = await pool.query(
        `SELECT id, contact_type FROM contacts WHERE organization_id = $1 AND phone = $2 LIMIT 1`,
        [req.orgId, canonical]
      );
      if (existing) {
        // Determinar cuál conservar: customer siempre gana sobre lead
        const keepId   = (existing.contact_type === 'customer' || row.contact_type === 'lead') ? existing.id : row.id;
        const deleteId = keepId === existing.id ? row.id : existing.id;
        // Fusionar datos del eliminado al que se conserva
        await pool.query(
          `UPDATE contacts SET
             name         = COALESCE(contacts.name,     (SELECT name     FROM contacts WHERE id = $2)),
             email        = COALESCE(contacts.email,    (SELECT email    FROM contacts WHERE id = $2)),
             address      = COALESCE(contacts.address,  (SELECT address  FROM contacts WHERE id = $2)),
             address1     = COALESCE(contacts.address1, (SELECT address1 FROM contacts WHERE id = $2)),
             city         = COALESCE(contacts.city,     (SELECT city     FROM contacts WHERE id = $2)),
             contact_type = CASE WHEN EXISTS (SELECT 1 FROM contacts WHERE id = $2 AND contact_type = 'customer')
                                 THEN 'customer' ELSE contacts.contact_type END,
             created_at   = LEAST(contacts.created_at, (SELECT created_at FROM contacts WHERE id = $2)),
             updated_at   = NOW()
           WHERE id = $1`,
          [keepId, deleteId]
        );
        // Si el que sobrevive tiene formato corto, normalizar su phone
        if (keepId === row.id) {
          await pool.query(
            `UPDATE contacts SET phone = $1, updated_at = NOW() WHERE id = $2`,
            [canonical, keepId]
          );
        }
        await pool.query(`DELETE FROM contacts WHERE id = $1`, [deleteId]);
        merged++;
      } else {
        // No hay duplicado — solo normalizar el teléfono
        await pool.query(
          `UPDATE contacts SET phone = $1, updated_at = NOW() WHERE id = $2`,
          [canonical, row.id]
        );
      }
    }

    // ── Paso 2: buscar pares lead+customer con mismo teléfono canónico (11 dígitos) ──
    // Puede ocurrir si ambos ya tienen 11 dígitos pero uno es lead y otro customer
    // (no debería pasar por UNIQUE constraint, pero cubre formatos adicionales como +569...)
    const { rows: withPlus } = await pool.query(
      `SELECT id, phone, contact_type FROM contacts
       WHERE organization_id = $1 AND phone ~ '^\\+569[0-9]{8}$'`,
      [req.orgId]
    );
    for (const row of withPlus) {
      const canonical = row.phone.replace(/^\+/, ''); // +56912345678 → 56912345678
      const { rows: [existing] } = await pool.query(
        `SELECT id, contact_type FROM contacts WHERE organization_id = $1 AND phone = $2 LIMIT 1`,
        [req.orgId, canonical]
      );
      if (existing) {
        const keepId   = existing.contact_type === 'customer' ? existing.id : row.id;
        const deleteId = keepId === existing.id ? row.id : existing.id;
        await pool.query(
          `UPDATE contacts SET
             name         = COALESCE(contacts.name,     (SELECT name FROM contacts WHERE id = $2)),
             email        = COALESCE(contacts.email,    (SELECT email FROM contacts WHERE id = $2)),
             address      = COALESCE(contacts.address,  (SELECT address FROM contacts WHERE id = $2)),
             city         = COALESCE(contacts.city,     (SELECT city FROM contacts WHERE id = $2)),
             contact_type = CASE WHEN EXISTS (SELECT 1 FROM contacts WHERE id = $2 AND contact_type = 'customer')
                                 THEN 'customer' ELSE contacts.contact_type END,
             created_at   = LEAST(contacts.created_at, (SELECT created_at FROM contacts WHERE id = $2)),
             updated_at   = NOW()
           WHERE id = $1`,
          [keepId, deleteId]
        );
        if (keepId === row.id) {
          await pool.query(`UPDATE contacts SET phone = $1, updated_at = NOW() WHERE id = $2`, [canonical, keepId]);
        }
        await pool.query(`DELETE FROM contacts WHERE id = $1`, [deleteId]);
        merged++;
      } else {
        await pool.query(`UPDATE contacts SET phone = $1, updated_at = NOW() WHERE id = $2`, [canonical, row.id]);
      }
    }

    res.json({ success: true, checked: toFix.length + withPlus.length, merged });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/contacts/normalize-names
 * Aplica Title Case a todos los nombres de contactos de esta organización.
 */
router.post('/normalize-names', requireAdminAccess, async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    const { rows } = await pool.query(
      `SELECT id, name FROM contacts WHERE organization_id = $1 AND name IS NOT NULL`,
      [req.orgId]
    );
    function toTitleCase(s) {
      const LOWER = new Set(['de','del','la','las','los','y','e','el','en','con','por','a']);
      return (s || '').trim().split(/\s+/).filter(Boolean).map((w, i) => {
        const wl = w.toLowerCase();
        return (i === 0 || !LOWER.has(wl))
          ? wl.charAt(0).toUpperCase() + wl.slice(1)
          : wl;
      }).join(' ');
    }
    let updated = 0;
    for (const { id, name } of rows) {
      const fixed = toTitleCase(name);
      if (fixed !== name) {
        await pool.query(`UPDATE contacts SET name = $1, updated_at = NOW() WHERE id = $2`, [fixed, id]);
        updated++;
      }
    }
    res.json({ success: true, checked: rows.length, updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/contacts/import
 * Importación masiva de leads desde CSV/Excel.
 * Body: { leads: [{phone, name?, email?}] }
 * Normaliza phones y upsertea sin pisar contactos existentes.
 * Retorna: { imported, skipped, invalid, errors[] }
 */
router.post('/import', requireAdminAccess, async (req, res) => {
  try {
    const { leads = [] } = req.body;
    if (!Array.isArray(leads) || leads.length === 0) {
      return res.status(400).json({ success: false, error: 'No se enviaron leads' });
    }
    if (leads.length > 5000) {
      return res.status(400).json({ success: false, error: 'Máximo 5000 leads por importación' });
    }

    const { getPool } = require('../db/database');
    const { normalizePhone } = db;
    const pool = getPool();

    let imported = 0, existingLeads = 0, existingCustomers = 0, invalid = 0;
    const errors = [];
    // Deduplicar teléfonos dentro del mismo archivo antes de procesar
    const seen = new Set();

    for (const raw of leads) {
      // Normalizar teléfono — también limpiar prefijos de fórmula Excel (=+56...)
      const rawPhone = String(raw.phone || '').replace(/^=\+?/, '').replace(/^\+/, '').replace(/\s/g, '').replace(/\.0$/, '');
      const phone = normalizePhone ? normalizePhone(rawPhone) : (() => {
        if (!rawPhone) return null;
        let p = rawPhone;
        if (/^9\d{8}$/.test(p)) p = '56' + p;
        return p.length >= 8 ? p : null;
      })();

      if (!phone || phone.length < 8) { invalid++; continue; }
      if (seen.has(phone)) { existingLeads++; continue; } // duplicado en el archivo
      seen.add(phone);

      const name    = (raw.name    || '').trim() || null;
      const email   = (raw.email   || '').trim().toLowerCase() || null;
      const address = (raw.address || '').trim() || null;
      const city    = (raw.city    || '').trim() || null;

      try {
        // xmax = 0 cuando es INSERT nuevo; != 0 cuando es UPDATE (conflicto)
        const { rows } = await pool.query(
          `INSERT INTO contacts
             (organization_id, phone, name, email, address, city, contact_type, source, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'lead', 'import', NOW(), NOW())
           ON CONFLICT (organization_id, phone) DO UPDATE SET
             name       = COALESCE(contacts.name,    EXCLUDED.name),
             email      = COALESCE(contacts.email,   EXCLUDED.email),
             address    = COALESCE(contacts.address, EXCLUDED.address),
             city       = COALESCE(contacts.city,    EXCLUDED.city),
             updated_at = NOW()
           RETURNING contact_type, (xmax = 0) AS is_new`,
          [req.orgId, phone, name, email, address, city]
        );
        const row = rows[0];
        if (row?.is_new) {
          imported++;          // nuevo lead insertado
        } else if (row?.contact_type === 'customer') {
          existingCustomers++; // ya existía como cliente — no se cambia el tipo
        } else {
          existingLeads++;     // ya existía como lead
        }
      } catch (err) {
        errors.push({ phone: raw.phone, error: err.message });
      }
    }

    res.json({ success: true, imported, existingLeads, existingCustomers, invalid, errors: errors.slice(0, 20) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/contacts/bulk
 * Elimina múltiples leads por teléfono.
 * Solo borra contactos con contact_type = 'lead' (nunca clientes).
 * Body: { phones: ["569...", ...] }
 */
router.delete('/bulk', requireAdminAccess, async (req, res) => {
  const { getPool } = require('../db/database');
  const pool = getPool();
  try {
    const { phones, all, search } = req.body;

    // Modo "seleccionar todos": elimina todos los leads de la org (filtrado por búsqueda)
    if (all) {
      let q = `DELETE FROM contacts WHERE organization_id = $1 AND contact_type = 'lead'`;
      const params = [req.orgId];
      if (search && search.trim()) {
        params.push(`%${search.trim()}%`);
        q += ` AND (name ILIKE $2 OR phone ILIKE $2)`;
      }
      const { rowCount } = await pool.query(q, params);
      return res.json({ success: true, deleted: rowCount });
    }

    if (!Array.isArray(phones) || phones.length === 0) {
      return res.status(400).json({ success: false, error: 'Se requiere un array de teléfonos o all=true' });
    }
    if (phones.length > 2000) {
      return res.status(400).json({ success: false, error: 'Máximo 2000 eliminaciones a la vez' });
    }
    const { rowCount } = await pool.query(
      `DELETE FROM contacts
       WHERE organization_id = $1 AND phone = ANY($2) AND contact_type = 'lead'`,
      [req.orgId, phones]
    );
    res.json({ success: true, deleted: rowCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/:phone/type', async (req, res) => {
  try {
    const { type } = req.body;
    if (!['lead', 'customer'].includes(type)) {
      return res.status(400).json({ success: false, error: 'Tipo debe ser lead o customer' });
    }
    const { getPool } = require('../db/database');
    const { rows: [contact] } = await getPool().query(
      `UPDATE contacts SET contact_type = $1, updated_at = NOW()
       WHERE organization_id = $2 AND phone = $3 RETURNING *`,
      [type, req.orgId, req.params.phone]
    );
    if (!contact) return res.status(404).json({ success: false, error: 'Contacto no encontrado' });
    res.json({ success: true, data: contact });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/contacts/:phone
 * Actualiza nombre, dirección y ciudad de un contacto.
 */
router.patch('/:phone', async (req, res) => {
  try {
    const pool = require('../db/database').getPool();
    const { name, email, address, city } = req.body;
    const details = addressDetails(req.body);
    const pin = deliveryPointParam(req.body);
    const { normalizePhone, normalizeName } = require('../db/database');
    const phone = normalizePhone(req.params.phone);
    const customerName = normalizeName(name);
    const identityPhones = await resolveIdentityPhones(pool, req.orgId, phone);

    // Upsert en tabla contacts
    const { rows: [contact] } = await pool.query(
      `INSERT INTO contacts (organization_id, phone, name, email, address, address1, city, address2, address_description, manual_delivery_point, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, NULLIF($9::jsonb, 'null'::jsonb), NOW())
       ON CONFLICT (organization_id, phone)
       DO UPDATE SET
         name       = CASE WHEN $3 IS NOT NULL THEN $3 ELSE contacts.name END,
         email      = CASE WHEN $4 IS NOT NULL THEN $4 ELSE contacts.email END,
         address    = CASE WHEN $5 IS NOT NULL THEN $5 ELSE contacts.address END,
         address1   = CASE WHEN $5 IS NOT NULL THEN $5 ELSE contacts.address1 END,
         city       = CASE WHEN $6 IS NOT NULL THEN $6 ELSE contacts.city END,
         address2 = COALESCE($7, contacts.address2), address_description = COALESCE($8, contacts.address_description),
         manual_delivery_point = CASE WHEN $9::jsonb IS NOT NULL THEN NULLIF($9::jsonb, 'null'::jsonb)
           WHEN COALESCE($5, contacts.address1) IS NOT DISTINCT FROM contacts.address1
            AND COALESCE($6, contacts.city) IS NOT DISTINCT FROM contacts.city THEN contacts.manual_delivery_point END,
         updated_at = NOW()
       RETURNING *`,
      [req.orgId, phone, customerName, email || null, address || null, city || null, details.address2 ?? null, details.addressDescription ?? null, pin]
    );

    // Sincronizar contact_name en conversaciones para que el sidebar/header reflejen el cambio
    if (customerName) {
      await pool.query(
        `UPDATE conversations SET contact_name = $1
         WHERE organization_id = $2 AND REGEXP_REPLACE(phone_number, '[^0-9]', '', 'g') = ANY($3::text[])`,
        [customerName, req.orgId, [phone, ...( /^569\d{8}$/.test(phone) ? [phone.slice(2)] : [])]]
      );
    }

    // Una misma persona puede conservar teléfonos históricos. La dirección
    // vigente debe ser consistente en todos sus alias fuertes, sin tocar las
    // direcciones guardadas dentro de pedidos anteriores.
    if (Object.hasOwn(req.body, 'address') || Object.hasOwn(req.body, 'city') || Object.keys(details).length || pin !== null) {
      await pool.query(
        `UPDATE contacts SET
           address  = CASE WHEN $1::boolean THEN $2 ELSE address END,
           address1 = CASE WHEN $1::boolean THEN $2 ELSE address1 END,
           city     = CASE WHEN $3::boolean THEN $4 ELSE city END,
           address2 = COALESCE($7, address2), address_description = COALESCE($8, address_description),
           manual_delivery_point = CASE WHEN $9::jsonb IS NOT NULL THEN NULLIF($9::jsonb, 'null'::jsonb)
             WHEN (NOT $1::boolean OR address1 IS NOT DISTINCT FROM $2)
              AND (NOT $3::boolean OR city IS NOT DISTINCT FROM $4) THEN manual_delivery_point END,
           updated_at = NOW()
         WHERE organization_id = $5 AND phone = ANY($6::text[])`,
        [Object.hasOwn(req.body, 'address'), address?.trim() || null,
         Object.hasOwn(req.body, 'city'), city?.trim() || null,
         req.orgId, identityPhones, details.address2 ?? null, details.addressDescription ?? null, pin]
      );
    }

    res.json({ success: true, data: contact });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/contacts/:phone/opt-out
 * Marca o desmarca a un contacto como "no quiere recibir mensajes".
 * Body: { optOut: true | false }
 */
router.patch('/:phone/opt-out', async (req, res) => {
  try {
    const { optOut } = req.body;
    if (typeof optOut !== 'boolean') {
      return res.status(400).json({ success: false, error: 'optOut debe ser true o false' });
    }
    const db = require('../db/database');
    const contact = await db.setContactOptOut(req.orgId, req.params.phone, optOut);
    if (!contact) return res.status(404).json({ success: false, error: 'Contacto no encontrado' });
    res.json({ success: true, data: contact });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/contacts/empresas
 * Devuelve todos los contactos marcados como empresa (sin paginación).
 * Usado para la pantalla de asignación masiva de precios.
 */
router.get('/empresas', async (req, res) => {
  try {
    const { getPool } = require('../db/database');
    const { rows } = await getPool().query(
      `SELECT phone, name, address, city
       FROM contacts
       WHERE organization_id = $1 AND client_type = 'empresa'
       ORDER BY name ASC NULLS LAST`,
      [req.orgId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/contacts/prices/by-product/:product_id
 * Devuelve todos los overrides de precio para un producto dado.
 * Responde { phone → custom_price } para mostrar precios actuales por empresa.
 */
router.get('/prices/by-product/:product_id', async (req, res) => {
  try {
    const { getPool } = require('../db/database');
    const { rows } = await getPool().query(
      `SELECT phone, custom_price
       FROM contact_price_overrides
       WHERE organization_id = $1 AND product_id = $2`,
      [req.orgId, req.params.product_id]
    );
    const map = {};
    for (const r of rows) map[r.phone] = r.custom_price;
    res.json({ success: true, data: map });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Precios especiales por empresa ────────────────────────────────────────

/**
 * GET /api/contacts/:phone/prices
 * Lista los precios especiales configurados para este contacto.
 */
router.get('/:phone/prices', async (req, res) => {
  try {
    const { getPool } = require('../db/database');
    const { rows } = await getPool().query(
      `SELECT id, product_id, product_title, custom_price, updated_at
       FROM contact_price_overrides
       WHERE organization_id = $1 AND phone = $2
       ORDER BY product_title`,
      [req.orgId, req.params.phone]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.route('/:phone/promotional-pricing')
  .all(requireAdminAccess)
  .get(async (req, res) => {
    try {
      const { manualPricingContact } = require('../services/diez-rios-box-ad');
      const customer = await manualPricingContact(db.getPool(), req.orgId, req.params.phone);
      res.json({ eligible: Boolean(customer), active: customer?.active ?? false });
    } catch (err) {
      console.error('[contacts] Error leyendo promoción del cliente:', err.message);
      res.status(500).json({ error: 'No se pudo consultar la promoción.' });
    }
  })
  .put(async (req, res) => {
    const { active } = req.body || {};
    if (typeof active !== 'boolean') return res.status(400).json({ error: 'Indica si quieres activar o quitar la promoción.' });
    try {
      const { manualPricingContact, setManualPricing } = require('../services/diez-rios-box-ad');
      const pool = db.getPool();
      const customer = await manualPricingContact(pool, req.orgId, req.params.phone);
      if (!customer) return res.status(404).json({ error: 'La promoción está disponible para clientes particulares de Diez Ríos.' });
      await setManualPricing(pool, req.orgId, customer.phone, active);
      res.json({ active });
    } catch (err) {
      console.error('[contacts] Error guardando promoción del cliente:', err.message);
      res.status(500).json({ error: 'No se pudo guardar la promoción.' });
    }
  });

/**
 * PUT /api/contacts/:phone/prices
 * Crea o actualiza un precio especial para un producto.
 * Body: { product_id, product_title, custom_price }
 */
router.put('/:phone/prices', async (req, res) => {
  try {
    const { product_id, product_title, custom_price } = req.body;
    if (!product_id || custom_price == null) {
      return res.status(400).json({ success: false, error: 'product_id y custom_price son requeridos' });
    }
    const price = parseFloat(custom_price);
    if (isNaN(price) || price < 0) {
      return res.status(400).json({ success: false, error: 'custom_price debe ser un número >= 0' });
    }
    const { getPool } = require('../db/database');
    const { rows: [row] } = await getPool().query(
      `INSERT INTO contact_price_overrides
         (organization_id, phone, product_id, product_title, custom_price, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (organization_id, phone, product_id) DO UPDATE SET
         product_title = EXCLUDED.product_title,
         custom_price  = EXCLUDED.custom_price,
         updated_at    = NOW()
       RETURNING *`,
      [req.orgId, req.params.phone, product_id, product_title || null, price]
    );
    res.json({ success: true, data: row });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/contacts/prices/bulk
 * Asigna un precio especial de un producto a múltiples empresas de una vez.
 * Body: { product_id, product_title, custom_price, phones: string[] }
 */
router.post('/prices/bulk', async (req, res) => {
  try {
    const { product_id, product_title, custom_price, phones } = req.body;
    if (!product_id || custom_price == null || !Array.isArray(phones) || phones.length === 0) {
      return res.status(400).json({ success: false, error: 'product_id, custom_price y phones[] son requeridos' });
    }
    const price = parseFloat(custom_price);
    if (isNaN(price) || price < 0) {
      return res.status(400).json({ success: false, error: 'custom_price debe ser un número >= 0' });
    }
    const { getPool } = require('../db/database');
    const pool = getPool();
    // Upsert one row per phone — unnest paralelo para una sola query
    const values = phones.map((ph, i) => `($1, $${i + 4}, $2, $3, NOW())`).join(', ');
    const params = [req.orgId, product_id, price, ...phones];
    // product_title es opcional — update si ya existe
    await pool.query(
      `INSERT INTO contact_price_overrides
         (organization_id, phone, product_id, custom_price, updated_at)
       VALUES ${values}
       ON CONFLICT (organization_id, phone, product_id) DO UPDATE SET
         custom_price = EXCLUDED.custom_price,
         updated_at   = NOW()`,
      params
    );
    // Guardar product_title en una query separada si viene (es texto, no bloquea)
    if (product_title) {
      await pool.query(
        `UPDATE contact_price_overrides SET product_title = $1
         WHERE organization_id = $2 AND product_id = $3`,
        [product_title, req.orgId, product_id]
      );
    }
    res.json({ success: true, updated: phones.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/contacts/:phone/prices/:product_id
 * Elimina un precio especial.
 */
router.delete('/:phone/prices/:product_id', async (req, res) => {
  try {
    const { getPool } = require('../db/database');
    await getPool().query(
      `DELETE FROM contact_price_overrides
       WHERE organization_id = $1 AND phone = $2 AND product_id = $3`,
      [req.orgId, req.params.phone, req.params.product_id]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
