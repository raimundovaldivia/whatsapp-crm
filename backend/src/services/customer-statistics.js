const { addDays, isValidISODate, todayISOChile } = require('./business-date');
const { normalizePhone } = require('./customer-identity');
const { deliveryZones, orderDeliveryLocation, buildVerifiedAddressZones, persistDeliveryZoneSuggestions } = require('./order-delivery-zone');
const { summarizeDates } = require('./purchase-frequency');
const { canonicalizeProductItem, fold } = require('./product-identity');

const CANCELED = new Set(['cancelled', 'canceled', 'cancelado', 'voided', 'refunded']);
const CONFIRMED = new Set(['sent', 'payment_received', 'nuevo', 'por_despachar', 'asignado_ruta', 'en_camino', 'no_entregado', 'entregado', 'paid', 'partial']);
const OPEN = new Set(['sent', 'payment_received', 'nuevo', 'por_despachar', 'asignado_ruta', 'en_camino', 'no_entregado', 'partial']);
const status = value => String(value || '').toLowerCase();
const keyFor = order => order.shopify_order_id
  ? `shopify:${String(order.shopify_order_id).replace(/^gid:\/\/shopify\/Order\//, '')}`
  : `${order.source}:${order.id}`;

function productLines(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  return Array.isArray(value) ? value : [];
}

function productCounts(orders) {
  const products = new Map();
  for (const order of orders) {
    const seen = new Set();
    for (const line of productLines(order.items)) {
      const originalName = String(line?.name || line?.title || line?.product_name || '').trim();
      const units = Number(line?.quantity);
      if (!originalName || !(units > 0) || !Number.isFinite(units)) continue;
      const { product_key: key, product_label: name } = canonicalizeProductItem({ ...line, name: originalName });
      const row = products.get(key) || { name, units: 0, orders: 0, terms: new Set() };
      row.units += units;
      if (!seen.has(key)) row.orders++;
      for (const word of fold(`${name} ${originalName}`).split(/[^a-z0-9]+/)) row.terms.add(word);
      products.set(key, row);
      seen.add(key);
    }
  }
  return [...products.values()].sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name, 'es')).slice(0, 10);
}

function buildCustomerStatistics({ orders, contacts, routeAttempts = [], today, from, to, commune, zone, clientType, favoriteQuery = '', verifiedAddressZones = buildVerifiedAddressZones(orders) }) {
  const profiles = new Map();
  for (const contact of contacts) {
    const phone = normalizePhone(contact.phone);
    if (!phone) continue;
    const current = profiles.get(phone);
    if (!current) profiles.set(phone, contact);
    else profiles.set(phone, {
      ...current,
      opt_out: current.opt_out || contact.opt_out,
      reported_gender: current.reported_gender || contact.reported_gender,
    });
  }

  const groups = new Map();
  for (const order of orders) {
    const key = keyFor(order);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(order);
  }
  const attemptsByStop = new Map(routeAttempts.map(row => [row.stop_key, row.route_ids]));
  const history = new Map();
  const purchases = [];
  const openPhones = new Set();
  for (const copies of groups.values()) {
    if (copies.some(order => order.cancelled || CANCELED.has(status(order.status)) || CANCELED.has(status(order.financial_status)))) continue;
    const eligible = copies.filter(order => order.source === 'shopify' || CONFIRMED.has(status(order.status)));
    const order = eligible.find(row => row.source === 'shopify') || eligible[0];
    if (!order || !isValidISODate(order.date) || order.date > today) continue;
    const phone = normalizePhone(order.phone) || copies.map(row => normalizePhone(row.phone)).find(Boolean);
    const locations = copies.map(row => orderDeliveryLocation(row, row.source, verifiedAddressZones));
    const manual = copies.find(row => row.delivery_zone_override);
    const location = (manual && orderDeliveryLocation(manual, manual.source))
      || locations.find(row => row.zone) || locations.find(row => row.commune) || {};
    const delivered = copies.some(row => row.delivered_at || status(row.status) === 'entregado' || status(row.fulfillment_status) === 'fulfilled');
    const attempts = new Set(copies.flatMap(row => attemptsByStop.get(
      row.source === 'shopify' ? `shopify_${row.shopify_order_id}` : `bot_${row.id}`
    ) || [])).size;
    const purchase = { ...order, phone, ...location, delivered, attempts };
    purchases.push(purchase);
    if (!phone) continue;
    if (!delivered && copies.some(row => OPEN.has(status(row.status)))) openPhones.add(phone);
    if (!history.has(phone)) history.set(phone, []);
    history.get(phone).push(purchase);
  }
  for (const rows of history.values()) rows.sort((a, b) => a.date.localeCompare(b.date));

  const matches = order => (!commune || (order.commune || 'unknown') === commune)
    && (!zone || (order.zone?.id || 'unknown') === zone)
    && (!clientType || (profiles.get(order.phone)?.client_type || 'unknown') === clientType);
  const current = purchases.filter(order => order.date >= from && order.date <= to && matches(order));
  const demographics = { woman: 0, man: 0, nonbinary: 0, other: 0, undisclosed: 0, unknown: 0 };
  for (const phone of new Set(current.map(order => order.phone).filter(Boolean))) {
    const profile = profiles.get(phone);
    if (profile?.client_type === 'empresa') continue;
    const gender = profile?.reported_gender;
    demographics[Object.hasOwn(demographics, gender) ? gender : 'unknown']++;
  }

  function totals(rows) {
    const phones = new Set(rows.map(row => row.phone).filter(Boolean));
    const newCustomers = [...phones].filter(phone => history.get(phone)[0].date >= from).length;
    const revenue = rows.reduce((total, row) => total + (Number(row.total_price) || 0), 0);
    return {
      orders: rows.length, revenue, averageTicket: rows.length ? Math.round(revenue / rows.length) : 0,
      customers: phones.size, newCustomers, returningCustomers: phones.size - newCustomers,
      anonymousOrders: rows.filter(row => !row.phone).length,
      delivered: rows.filter(row => row.delivered).length,
      multipleAttempts: rows.filter(row => row.attempts >= 2).length,
      suggestedZoneOrders: rows.filter(row => row.zoneState === 'suggested').length,
    };
  }

  const grouped = new Map();
  for (const order of current) {
    const label = order.zone?.name || 'Sin zona';
    const city = order.commune || 'Sin comuna';
    const key = `${city}:${label}`;
    if (!grouped.has(key)) grouped.set(key, { commune: city, zone: label, rows: [] });
    grouped.get(key).rows.push(order);
  }
  const zones = [...grouped.values()].map(({ rows, ...group }) => ({
    ...group, ...totals(rows), favorite: productCounts(rows)[0]?.name || null,
  })).sort((a, b) => b.orders - a.orders);

  const intervals = [];
  const due = [];
  const favoriteTerms = fold(favoriteQuery).split(/[^a-z0-9]+/).filter(Boolean);
  for (const [phone, rows] of history) {
    const last = rows.at(-1);
    const profile = profiles.get(phone);
    if (!matches(last) || last.date < from || last.date > to) continue;
    const frequency = summarizeDates(rows.map(row => row.date), today);
    if (frequency.intervalDays !== null) intervals.push(frequency.intervalDays);
    if (openPhones.has(phone) || profile?.opt_out || frequency.daysUntilNext === null || frequency.status === 'upcoming') continue;
    const favorite = productCounts(rows)[0];
    if (!favoriteTerms.every(term => favorite?.terms.has(term))) continue;
    due.push({
      name: profile?.name || last.name || 'Cliente',
      commune: last.commune, zone: last.zone?.name, favorite: favorite?.name,
      lastPurchase: last.date, nextPurchase: frequency.nextPurchase, intervalDays: frequency.intervalDays,
    });
  }
  due.sort((a, b) => a.nextPurchase.localeCompare(b.nextPurchase));
  intervals.sort((a, b) => a - b);
  const medianInterval = intervals.length
    ? (intervals[Math.floor(intervals.length / 2)] + intervals[Math.floor((intervals.length - 1) / 2)]) / 2
    : null;
  return {
    from, to, today, deliveryZones, totals: totals(current), zones,
    products: productCounts(current).map(({ terms, ...product }) => product),
    demographics, medianInterval, dueCount: due.length, due: due.slice(0, 30),
  };
}

async function getCustomerStatistics(pool, orgId, filters) {
  const today = todayISOChile();
  const [orders, contacts, attempts] = await Promise.all([
    pool.query(`SELECT 'bot' AS source, o.id, o.shopify_order_id, COALESCE(NULLIF(o.customer_phone, ''), c.phone_number) AS phone,
        o.customer_name AS name, o.status, NULL AS financial_status, NULL AS fulfillment_status, false AS cancelled, o.delivered_at,
        o.total_price::text, o.items::text, o.delivery_zone_override, o.delivery_zone_suggestion, o.shipping_address, o.warehouse_sale,
        NULL AS shipping_city, NULL AS shipping_address1, NULL AS shipping_address2, NULL::jsonb AS raw_json,
        to_char(o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago', 'YYYY-MM-DD') AS date
      FROM orders o LEFT JOIN conversations c ON c.id = o.conversation_id AND c.organization_id = o.organization_id
      WHERE o.organization_id = $1
      UNION ALL
      SELECT 'shopify', id, shopify_order_id, customer_phone, customer_name, crm_status, financial_status,
        fulfillment_status, COALESCE(NULLIF(raw_json->>'cancelledAt', ''), NULLIF(raw_json->>'cancelled_at', '')) IS NOT NULL,
        delivered_at, total_price::text, items::text, delivery_zone_override, delivery_zone_suggestion, NULL, false, shipping_city, shipping_address1, shipping_address2,
        jsonb_build_object('shippingAddress', COALESCE(NULLIF(raw_json->'shippingAddress', 'null'::jsonb), raw_json->'shipping_address')),
        to_char(shopify_created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago', 'YYYY-MM-DD')
      FROM shopify_orders WHERE organization_id = $1`, [orgId]),
    pool.query(`SELECT c.phone, c.name, c.client_type, c.opt_out, g.gender AS reported_gender
      FROM contacts c LEFT JOIN customer_reported_gender g ON g.contact_id = c.id
      WHERE c.organization_id = $1 ORDER BY c.updated_at DESC NULLS LAST, c.id DESC`, [orgId]),
    pool.query(`SELECT entry.key AS stop_key, array_agg(delivery_routes.id) AS route_ids
      FROM delivery_routes CROSS JOIN LATERAL jsonb_each_text(stop_statuses) AS entry
      WHERE organization_id = $1 AND entry.value IN ('entregado', 'partial', 'not_delivered')
      GROUP BY entry.key`, [orgId]),
  ]);
  const verifiedAddressZones = buildVerifiedAddressZones(orders.rows);
  await persistDeliveryZoneSuggestions(pool, orgId, orders.rows, verifiedAddressZones);
  return buildCustomerStatistics({
    orders: orders.rows, verifiedAddressZones, contacts: contacts.rows, routeAttempts: attempts.rows, today,
    from: addDays(today, 1 - filters.days), to: today, ...filters,
  });
}

module.exports = { buildCustomerStatistics, getCustomerStatistics };

