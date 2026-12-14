const { normalizePhone } = require('./customer-identity');

// Compare the same phone formats as the CRM, regardless of how an order was imported.
const phoneDigits = column => `regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g')`;
const normalizedPhone = column => `CASE WHEN ${phoneDigits(column)} ~ '^9[0-9]{8}$'
  THEN '56' || ${phoneDigits(column)} ELSE ${phoneDigits(column)} END`;
const shopifyCancelled = `(
  COALESCE(s.crm_status, '') = 'cancelled'
  OR LOWER(COALESCE(s.financial_status, '')) = 'voided'
  OR COALESCE(NULLIF(s.raw_json->>'cancelledAt', ''), NULLIF(s.raw_json->>'cancelled_at', '')) IS NOT NULL
)`;

async function getRouteFirstPurchases(pool, orgId, routes, routeStops, orderKey) {
  const summaries = new Map();
  const stops = [];
  for (const route of routes) {
    if (route.status === 'cancelled') continue;
    const seen = new Set();
    for (const stop of routeStops(route)) {
      const key = orderKey(stop);
      if (!key || !['bot', 'shopify'].includes(stop.source) || seen.has(key)
        || route.stop_statuses?.[key] === 'cancelled') continue;
      seen.add(key);
      const id = Number(stop.id);
      const botId = stop.source === 'bot' && Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
      stops.push({ route_id: route.id, source: stop.source, order_id: String(stop.id), bot_id: botId, phone: normalizePhone(stop.phone) });
      if (!summaries.has(route.id)) summaries.set(route.id, { count: 0, unverified: 0, stopKeys: [] });
    }
  }
  if (!stops.length) return summaries;

  const { rows } = await pool.query(`
    WITH route_orders AS (
      SELECT stop.route_id, stop.source, stop.order_id,
             CASE WHEN stop.source = 'shopify' THEN s.shopify_order_id
                  ELSE NULLIF(o.shopify_order_id, '') END AS shopify_id,
             COALESCE(s.shopify_created_at, o.created_at, s.synced_at) AS created_at,
             COALESCE(substring((${normalizedPhone('o.customer_phone')}) FROM '^[0-9]{8,}$'),
                      substring((${normalizedPhone('s.customer_phone')}) FROM '^[0-9]{8,}$'), stop.phone) AS phone
      FROM jsonb_to_recordset($2::jsonb) AS stop(route_id int, source text, order_id text, bot_id int, phone text)
      LEFT JOIN orders o ON o.organization_id = $1 AND o.id = stop.bot_id
      LEFT JOIN shopify_orders s ON s.organization_id = $1 AND s.shopify_order_id =
        CASE WHEN stop.source = 'shopify' THEN stop.order_id ELSE NULLIF(o.shopify_order_id, '') END
      WHERE COALESCE(o.status, '') <> 'cancelled' AND NOT ${shopifyCancelled}
    ),
    purchase_history AS (
      SELECT 'bot' AS source, o.id::text AS order_id, NULLIF(o.shopify_order_id, '') AS shopify_id,
             ${normalizedPhone('o.customer_phone')} AS phone, o.created_at
      FROM orders o
      LEFT JOIN shopify_orders s ON s.organization_id = $1 AND s.shopify_order_id = o.shopify_order_id
      WHERE o.organization_id = $1 AND COALESCE(o.status, '') <> 'cancelled' AND NOT ${shopifyCancelled}
        AND (o.status IN ('paid', 'entregado') OR o.delivered_at IS NOT NULL)
        AND ${normalizedPhone('o.customer_phone')} IN (SELECT phone FROM route_orders)
      UNION ALL
      SELECT 'shopify', s.shopify_order_id, s.shopify_order_id, ${normalizedPhone('s.customer_phone')},
             COALESCE(s.shopify_created_at, s.synced_at)
      FROM shopify_orders s
      WHERE s.organization_id = $1 AND NOT ${shopifyCancelled}
        AND (LOWER(COALESCE(s.financial_status, '')) IN ('paid', 'refunded', 'partially_refunded')
             OR s.crm_status = 'entregado' OR s.delivered_at IS NOT NULL)
        AND ${normalizedPhone('s.customer_phone')} IN (SELECT phone FROM route_orders)
    )
    SELECT r.route_id, r.source, r.order_id, r.phone,
           (r.created_at IS NOT NULL AND LENGTH(COALESCE(r.phone, '')) >= 8) AS verified,
           EXISTS (
             SELECT 1 FROM purchase_history h
             WHERE h.phone = r.phone AND h.created_at < r.created_at
               AND (h.source, h.order_id) <> (r.source, r.order_id)
               AND (r.shopify_id IS NULL OR h.shopify_id IS DISTINCT FROM r.shopify_id)
           ) AS has_prior_purchase
    FROM route_orders r
    ORDER BY r.route_id, r.created_at, r.source, r.order_id
  `, [orgId, JSON.stringify(stops)]);

  const classified = new Set();
  for (const row of rows) {
    const summary = summaries.get(row.route_id);
    if (!row.verified) {
      summary.unverified++;
      continue;
    }
    const customer = `${row.route_id}:${row.phone}`;
    if (classified.has(customer)) continue;
    classified.add(customer);
    if (!row.has_prior_purchase) {
      summary.count++;
      summary.stopKeys.push(orderKey({ source: row.source, id: row.order_id }));
    }
  }
  return summaries;
}

module.exports = { getRouteFirstPurchases };
