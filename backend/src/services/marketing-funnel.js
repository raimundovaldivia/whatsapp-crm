const { closingStage } = require('./sales-closing');

const STAGES = [
  ['exploring', 'Explorando'],
  ['interested', 'Interesado'],
  ['collecting_order', 'Armando pedido'],
  ['pending_confirmation', 'Por confirmar'],
  ['confirmed', 'Confirmado'],
  ['awaiting_payment', 'Esperando pago'],
  ['done', 'Chat cerrado'],
  ['scheduled', 'Agendado'],
  ['future_interest', 'Interés futuro'],
  ['template_sent', 'Plantilla enviada'],
  ['opted_out', 'No desea mensajes'],
  ['unknown', 'Sin etapa registrada'],
  ['delivered', 'Primera entrega'],
];

// Keep the same phone format as normalizePhone in the CRM. The other keys
// represent social identities without a reliably linked phone number.
const phoneKey = (column) => `NULLIF(regexp_replace(regexp_replace(
  split_part(split_part(${column}, '@', 1), ':', 1), '[^0-9]', '', 'g'),
  '^(9[0-9]{8})$', '56\\1'), '')`;

const QUERY = `
  WITH today AS (
    SELECT (NOW() AT TIME ZONE 'America/Santiago')::date AS day,
           NOW() AT TIME ZONE 'UTC' AS now_utc
  ), period AS (
    SELECT COALESCE($4::date, day) AS day,
           COALESCE($3::date, day - COALESCE($2::int - 1, EXTRACT(DOW FROM day)::int)) AS start_day,
           LEAST(now_utc, ((($4::date + 1)::timestamp AT TIME ZONE 'America/Santiago') AT TIME ZONE 'UTC')
                 - INTERVAL '1 microsecond') AS now_utc
    FROM today
  ), bounds AS (
    SELECT *, (start_day::timestamp AT TIME ZONE 'America/Santiago') AT TIME ZONE 'UTC' AS start_utc
    FROM period
  ), crm_orders AS MATERIALIZED (
    SELECT o.items::text AS items, o.id, o.conversation_id, o.shopify_order_id, o.delivered_at, o.created_at, o.status,
           CASE WHEN BTRIM(o.total_price::text) ~ '^[0-9]+([.,][0-9]+)?$'
                THEN REPLACE(BTRIM(o.total_price::text), ',', '.')::numeric END AS total,
           ${phoneKey('o.customer_phone')} AS phone
    FROM orders o
    WHERE o.organization_id = $1 AND o.status IS DISTINCT FROM 'cancelled'
  ), linked_phones AS (
    SELECT conversation_id, MIN(phone) AS phone
    FROM crm_orders WHERE phone IS NOT NULL
    GROUP BY conversation_id HAVING COUNT(DISTINCT phone) = 1
  ), chats AS MATERIALIZED (
    SELECT c.id, c.source_channel, c.pipeline_state, c.order_draft, c.contact_name,
           c.attribution_source_type, c.attribution_ad_id, c.attribution_first_seen_at,
           CASE WHEN COALESCE(${phoneKey('c.phone_number')}, lp.phone) IS NOT NULL
                THEN 'phone:' || COALESCE(${phoneKey('c.phone_number')}, lp.phone)
                ELSE 'chat:' || c.id END AS person
    FROM conversations c LEFT JOIN linked_phones lp ON lp.conversation_id = c.id
    WHERE c.organization_id = $1
  ), inbound AS (
    SELECT c.person, c.id, MIN(m.created_at) AS first_inbound,
           MIN(m.created_at) FILTER (WHERE m.created_at >= b.start_utc) AS period_first,
           MAX(m.created_at) FILTER (WHERE m.created_at >= b.start_utc) AS period_last
    FROM chats c JOIN messages m ON m.conversation_id = c.id CROSS JOIN bounds b
    WHERE m.direction = 'inbound' AND m.created_at <= b.now_utc
    GROUP BY c.person, c.id
  ), first_seen AS (
    SELECT person, MIN(first_inbound) AS first_inbound
    FROM inbound GROUP BY person HAVING BOOL_OR(period_first IS NOT NULL)
  ), first_touch AS (
    SELECT DISTINCT ON (person) person, id, period_first
    FROM inbound WHERE period_first IS NOT NULL ORDER BY person, period_first, id
  ), last_touch AS (
    SELECT DISTINCT ON (person) person, id
    FROM inbound WHERE period_last IS NOT NULL ORDER BY person, period_last DESC, id DESC
  ), linked_shopify AS (
    SELECT DISTINCT ON (o.shopify_order_id) o.shopify_order_id, c.person
    FROM crm_orders o JOIN chats c ON c.id = o.conversation_id
    WHERE NULLIF(o.shopify_order_id, '') IS NOT NULL
    ORDER BY o.shopify_order_id, o.id
  ), orders_with_identity AS (
    SELECT COALESCE(c.person, 'phone:' || o.phone) AS person,
           COALESCE('shopify:' || NULLIF(o.shopify_order_id, ''), 'crm:' || o.id) AS order_key,
           o.delivered_at, o.created_at, o.status, o.total, FALSE AS is_shopify, o.items, LOWER(o.status) IN ('paid', 'pagado') AS paid
    FROM crm_orders o LEFT JOIN chats c ON c.id = o.conversation_id
    UNION ALL
    SELECT COALESCE(link.person, 'phone:' || ${phoneKey('s.customer_phone')}),
           'shopify:' || s.shopify_order_id, s.delivered_at, s.shopify_created_at, s.crm_status,
           CASE WHEN UPPER(COALESCE(s.financial_status, '')) = 'REFUNDED' THEN 0
                WHEN s.total_price >= 0 THEN s.total_price END, TRUE, s.items::text, UPPER(s.financial_status) = 'PAID' OR LOWER(s.crm_status) IN ('paid', 'pagado')
    FROM shopify_orders s
    LEFT JOIN linked_shopify link ON link.shopify_order_id = s.shopify_order_id
    WHERE s.organization_id = $1
      AND s.crm_status IS DISTINCT FROM 'cancelled'
      AND UPPER(COALESCE(s.financial_status, '')) NOT IN ('VOIDED', 'CANCELLED')
  ), distinct_deliveries AS (
    SELECT d.person, d.order_key, MIN(d.delivered_at) AS delivered_at,
           COALESCE(MAX(d.total) FILTER (WHERE d.is_shopify), MAX(d.total)) AS total
    FROM orders_with_identity d CROSS JOIN bounds b
    WHERE d.person IS NOT NULL AND (d.delivered_at IS NULL OR d.delivered_at <= b.now_utc)
    GROUP BY d.person, d.order_key HAVING MIN(d.delivered_at) IS NOT NULL
  ), ranked_deliveries AS (
    SELECT person, delivered_at, total,
           ROW_NUMBER() OVER (PARTITION BY person ORDER BY delivered_at, order_key) AS delivery_number
    FROM distinct_deliveries
  ), purchase_history AS (
    SELECT person, MIN(delivered_at) AS first_delivery,
           SUM(total) AS sales, COUNT(*) AS deliveries, COUNT(*) - COUNT(total) AS missing,
           MAX(total) FILTER (WHERE delivery_number = 1) AS first_delivery_total,
           BOOL_OR(delivery_number > 1 AND delivered_at >= b.start_utc) AS repeat_delivery
    FROM ranked_deliveries CROSS JOIN bounds b GROUP BY person
  ), profiles AS (
    SELECT DISTINCT ON (person) person, client_type
    FROM (
      SELECT 'phone:' || ${phoneKey('c.phone')} AS person, c.client_type, c.updated_at, c.id
      FROM contacts c WHERE c.organization_id = $1
    ) p WHERE person IS NOT NULL
    ORDER BY person, updated_at DESC NULLS LAST, id DESC
  ), classified AS (
    SELECT h.*, CASE WHEN p.client_type IN ('personal', 'empresa') THEN p.client_type ELSE 'unknown' END AS segment
    FROM purchase_history h LEFT JOIN profiles p USING (person)
  ), lifetime AS (
    SELECT jsonb_object_agg(segment, totals) AS segments FROM (
      SELECT segment, jsonb_build_object('customers', COUNT(*), 'revenue', COALESCE(SUM(sales), 0),
             'missing', SUM(missing), 'deliveries', SUM(deliveries)) AS totals
      FROM classified GROUP BY segment
    ) groups_by_type
  ), purchases AS (
    SELECT person, order_key,
           MIN(COALESCE(created_at, delivered_at)) AS purchased_at,
           COALESCE(MAX(total) FILTER (WHERE is_shopify), MAX(total)) AS amount,
           COALESCE(MAX(NULLIF(items, '[]')) FILTER (WHERE is_shopify), MAX(items)) AS items
    FROM orders_with_identity CROSS JOIN bounds b
    WHERE person IS NOT NULL AND COALESCE(created_at, delivered_at) <= b.now_utc
    GROUP BY person, order_key
    HAVING BOOL_OR(paid OR delivered_at <= b.now_utc)
  ), baskets AS (
    SELECT person, jsonb_agg(jsonb_build_object('amount', amount, 'items', items,
             'date', TO_CHAR(purchased_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago', 'YYYY-MM-DD'))
             ORDER BY purchased_at, order_key) AS orders
    FROM purchases WHERE amount > 0 OR amount IS NULL GROUP BY person
  ), audience AS (
    SELECT person FROM first_touch UNION SELECT person FROM baskets UNION SELECT person FROM classified
  ), cohort_orders AS (
    SELECT o.person, TRUE AS ordered,
           BOOL_OR(o.delivered_at IS NULL AND o.status IN ('nuevo', 'por_despachar', 'asignado_ruta', 'en_camino')) AS active_order
    FROM orders_with_identity o JOIN first_touch f ON f.person = o.person CROSS JOIN bounds b
    WHERE o.created_at BETWEEN f.period_first AND b.now_utc
      AND COALESCE(o.status, '') NOT IN ('draft', 'sent')
    GROUP BY o.person
  )
  SELECT TO_CHAR(b.start_day, 'YYYY-MM-DD') AS start_day, TO_CHAR(b.day, 'YYYY-MM-DD') AS end_day,
         TO_CHAR((f.period_first AT TIME ZONE 'UTC') AT TIME ZONE 'America/Santiago', 'YYYY-MM-DD') AS entry_day,
         s.first_inbound >= b.start_utc AS first_time_contact,
         COALESCE(h.first_delivery < f.period_first, FALSE) AS existing_customer,
         COALESCE(h.first_delivery >= f.period_first, FALSE) AS converted,
         h.first_delivery >= b.start_utc AS recent_customer, h.first_delivery_total, h.sales, h.deliveries, h.missing,
         lt.segments AS history_segments, h.segment, basket.orders AS baskets,
         CASE WHEN profile.client_type IN ('personal', 'empresa') THEN profile.client_type ELSE 'unknown' END AS buyer_type,
         COALESCE(h.repeat_delivery, FALSE) AS repeat_delivery,
         COALESCE(o.ordered, FALSE) AS ordered, COALESCE(o.active_order, FALSE) AS active_order,
         first_chat.source_channel,
         CASE WHEN EXISTS (
                SELECT 1 FROM whatsapp_attributions wa
                LEFT JOIN messages entry ON entry.id = wa.message_id AND entry.conversation_id = f.id
                WHERE wa.organization_id = $1 AND wa.conversation_id = f.id
                  AND (wa.source_type = 'ad' OR wa.ad_id IS NOT NULL OR wa.ctwa_clid IS NOT NULL)
                  AND (entry.created_at = f.period_first AND entry.direction = 'inbound'
                    OR wa.message_id IS NULL AND wa.first_seen_at BETWEEN
                      (f.period_first AT TIME ZONE 'UTC') - INTERVAL '5 minutes' AND
                      (f.period_first AT TIME ZONE 'UTC') + INTERVAL '5 minutes')
              ) OR (first_chat.attribution_first_seen_at BETWEEN
                      (f.period_first AT TIME ZONE 'UTC') - INTERVAL '5 minutes' AND
                      (f.period_first AT TIME ZONE 'UTC') + INTERVAL '5 minutes'
                    AND (first_chat.attribution_ad_id IS NOT NULL OR first_chat.attribution_source_type = 'ad'))
              THEN 'meta_ad' ELSE 'unattributed' END AS acquisition_source,
         current_chat.pipeline_state, current_chat.order_draft, current_chat.contact_name
  FROM bounds b CROSS JOIN lifetime lt
  LEFT JOIN audience a ON TRUE
  LEFT JOIN baskets basket ON basket.person = a.person
  LEFT JOIN profiles profile ON profile.person = a.person
  LEFT JOIN first_touch f ON f.person = a.person
  LEFT JOIN first_seen s ON s.person = f.person
  LEFT JOIN last_touch l ON l.person = f.person
  LEFT JOIN chats first_chat ON first_chat.id = f.id
  LEFT JOIN chats current_chat ON current_chat.id = l.id
  LEFT JOIN classified h ON h.person = a.person
  LEFT JOIN cohort_orders o ON o.person = f.person
`;

function eggBuyer(orders) {
  const buyer = { customers: 1, orders: orders.length, revenue: 0, units: 0, missing: 0 };
  for (const order of orders) {
    if (!(order.amount > 0)) return null;
    let items;
    try { items = JSON.parse(order.items); } catch { return null; }
    if (!Array.isArray(items) || !items.length) return null;
    buyer.revenue += Number(order.amount);
    for (const item of items) {
      const name = String(typeof item === 'string' ? item : item?.name || item?.title || item?.product_name || '').toLowerCase().trim();
      if (/queso|aceituna|manjar|leche|miel|yogur|combo|\+/.test(name) ||
          !/huev|🥚|\bpromo 60 xl\b|^\d+ jumbo\b|\b(?:bans?dejas?|cajas?)\b.*\b(?:xl|l|m|s|jumbo|extra)\b/.test(name)) return null;
      const q = Number(item?.quantity);
      const packs = Number(name.match(/^(\d+) (?:bans?dejas?|cajas?)\b/)?.[1] || 1);
      const label = name.replace(/^\d+ (?:bans?dejas?|cajas?)\b/, '').replace(/\d+\s*%/g, '').split(/pedido del| · \d+–/)[0];
      const size = Number(label.match(/(?:^|\D)(180|120|100|90|60|40|30|20|15|12|11)(?!\d)/)?.[1]);
      // A repeated pack count in the title and quantity describes the same trays.
      if (!size || !Number.isSafeInteger(q) || q <= 0 || /regalo|caja xl bandeja 15/.test(name)
          || (packs > 1 && q > 1 && packs !== q)) buyer.missing++;
      else buyer.units += size * Math.max(q, packs);
    }
  }
  return buyer;
}

function eggGroups() {
  return Object.fromEntries(['all', 'personal', 'empresa', 'unknown'].map(type => [type,
    Object.fromEntries(['all', 'once', 'repeat', 'complete'].map(key =>
      [key, { customers: 0, orders: 0, revenue: 0, units: 0, missing: 0 }]))]));
}

// Gross CLP scenario. Each customer incurs the acquisition cost once.
function recovery(orders, buyer) {
  if (buyer.missing) return null;
  let margin = 0;
  for (const order of orders) {
    const purchase = eggBuyer([order]);
    margin += purchase.revenue - 150 * purchase.units;
    if (margin >= 11000) return (Date.parse(order.date) - Date.parse(orders[0].date)) / 86400000;
  }
  return null;
}

function addEggBuyer(groups, type, buyer, timing) {
  for (const segment of [groups.all, groups[type]]) {
    segment.recovery ??= { count: 0, days: 0 };
    if (timing != null) {
      segment.recovery.count++;
      segment.recovery.days += timing;
    }
    const targets = [segment.all, buyer.orders === 1 ? segment.once : segment.repeat];
    if (!buyer.missing) targets.push(segment.complete);
    for (const target of targets) {
      for (const key of Object.keys(buyer)) target[key] += buyer[key];
    }
  }
}

function counts() {
  return { contacts: 0, leads: 0, newLeads: 0, ordered: 0, converted: 0, existingCustomers: 0, repeatBuyers: 0 };
}

function record(metrics, person) {
  metrics.contacts++;
  if (person.existing_customer) {
    metrics.existingCustomers++;
    if (person.repeat_delivery) metrics.repeatBuyers++;
    return;
  }
  metrics.leads++;
  if (person.first_time_contact) metrics.newLeads++;
  if (person.ordered || person.converted) metrics.ordered++;
  if (person.converted) metrics.converted++;
}

function acquisitionCounts() {
  return { leads: 0, converted: 0, ordersWithAmount: 0, revenue: 0 };
}

function recordAcquisition(metrics, person) {
  metrics.leads++;
  if (!person.converted) return;
  metrics.converted++;
  if (person.first_delivery_total == null) return;
  metrics.ordersWithAmount++;
  metrics.revenue += Number(person.first_delivery_total);
}

async function getMarketingFunnel(pool, organizationId, period) {
  const range = typeof period === 'object' ? period : null;
  const { rows } = await pool.query(QUERY, [organizationId, range || period === 'week' ? null : period,
    range?.from ?? null, range?.to ?? null]);
  const { start_day: start, end_day: end } = rows[0];
  const eggs = { history: eggGroups(), recent: eggGroups(), ads: eggGroups() };
  const summary = counts();
  const empty = () => ({ customers: 0, revenue: 0, deliveries: 0, missing: 0 });
  const lifetime = { history: empty(), ads: empty(), segments: {} };
  const recent = { all: empty(), personal: empty(), empresa: empty(), unknown: empty() };
  for (const type of ['personal', 'empresa', 'unknown']) {
    const history = rows[0].history_segments?.[type] ?? empty();
    lifetime.segments[type] = { history, ads: empty() };
    for (const key of Object.keys(history)) lifetime.history[key] += history[key];
  }
  const acquisition = { all: acquisitionCounts(), ads: acquisitionCounts() };
  const stages = new Map(STAGES.map(([key, label]) => [key, { key, label, count: 0 }]));
  const channels = new Map();
  const sources = new Map();
  const daily = new Map();
  for (let day = new Date(`${start}T00:00:00Z`); day.toISOString().slice(0, 10) <= end; day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10);
    daily.set(date, { date, ...counts() });
  }

  for (const person of rows) {
    if (person.recent_customer) {
      for (const group of [recent.all, recent[person.segment]]) {
        group.customers++;
        group.revenue += Number(person.sales);
        group.deliveries += Number(person.deliveries);
        group.missing += Number(person.missing);
      }
    }
    if (person.baskets) {
      const buyer = eggBuyer(person.baskets);
      if (buyer) {
        const timing = recovery(person.baskets, buyer);
        addEggBuyer(eggs.history, person.buyer_type, buyer, timing);
        if (person.baskets[0].date >= start) addEggBuyer(eggs.recent, person.buyer_type, buyer, timing);
        if (person.entry_day && person.first_time_contact && person.converted && person.acquisition_source === 'meta_ad') {
          addEggBuyer(eggs.ads, person.buyer_type, buyer, timing);
        }
      }
    }
    if (!person.entry_day) continue;
    const channel = person.source_channel || 'unknown';
    const source = person.acquisition_source;
    if (!channels.has(channel)) channels.set(channel, { key: channel, ...counts() });
    if (!sources.has(source)) sources.set(source, { key: source, ...counts() });
    for (const metrics of [summary, channels.get(channel), sources.get(source), daily.get(person.entry_day)]) {
      record(metrics, person);
    }
    if (person.existing_customer) continue;
    if (person.first_time_contact) {
      recordAcquisition(acquisition.all, person);
      if (source === 'meta_ad') {
        recordAcquisition(acquisition.ads, person);
        if (person.converted) {
          for (const group of [lifetime.ads, lifetime.segments[person.segment].ads]) {
            group.customers++;
            group.revenue += Number(person.sales);
            group.deliveries += Number(person.deliveries);
            group.missing += Number(person.missing);
          }
        }
      }
    }
    let stage = person.converted ? 'delivered' : person.pipeline_state;
    if (stage === 'collecting_order') {
      if (person.active_order) stage = 'confirmed';
      else if (closingStage(person) === 'confirmation') stage = 'pending_confirmation';
    }
    (stages.get(stage) || stages.get('unknown')).count++;
  }

  return { start, end, summary, acquisition, lifetime, eggs, recent, stages: [...stages.values()], channels: [...channels.values()], sources: [...sources.values()], daily: [...daily.values()] };
}

module.exports = { getMarketingFunnel };
