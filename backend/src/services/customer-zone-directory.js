const { normalizePhone } = require('./customer-identity');
const { deliveryZones, zoneById, orderAddress, orderDeliveryLocation, buildVerifiedAddressZones } = require('./order-delivery-zone');

const canceled = new Set(['cancelled', 'canceled', 'cancelado', 'voided', 'refunded']);
const status = value => String(value || '').toLowerCase();
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function describeCustomerZone(row) {
  const confirmed = zoneById(row.confirmed_zone_id);
  const suggested = zoneById(row.suggested_zone_id);
  const zone = confirmed || suggested;
  return {
    zone, commune: zone?.commune || row.commune || null,
    state: confirmed ? 'confirmed' : suggested ? 'suggested' : 'unassigned',
  };
}

function customerProfileUpdates(contacts, orders) {
  const eligible = orders.filter(order => !order.cancelled
    && ![order.status, order.financial_status].some(value => canceled.has(status(value))));
  const buyers = new Set(eligible.map(order => normalizePhone(order.phone)).filter(Boolean));
  const delivered = eligible.filter(order => !order.warehouse_sale
    && (order.delivered_at || status(order.status) === 'entregado' || status(order.fulfillment_status) === 'fulfilled'));
  const verifiedAddressZones = buildVerifiedAddressZones(eligible);
  const latestByPhone = new Map();
  // Orders arrive newest first. An old delivery may supply an address if the contact has none.
  for (const order of delivered) {
    const phone = normalizePhone(order.phone);
    if (phone && !latestByPhone.has(phone) && orderAddress(order, order.source).street) latestByPhone.set(phone, order);
  }

  return contacts.filter(contact => contact.contact_type === 'customer' || contact.shopify_id
    || buyers.has(normalizePhone(contact.phone))).map(contact => {
    const street = contact.address1?.trim() || contact.address?.trim();
    const current = orderDeliveryLocation({ shipping_address: {
      address1: street, address2: contact.address2, city: contact.city,
    } }, 'bot', verifiedAddressZones);
    const previous = latestByPhone.get(normalizePhone(contact.phone));
    const lastDelivery = previous && orderDeliveryLocation(previous, previous.source, verifiedAddressZones);
    const matchesCommune = !contact.city?.trim() || normalize(contact.city) === normalize(lastDelivery?.commune);
    const location = !street && lastDelivery && matchesCommune ? lastDelivery : current;
    return { id: contact.id, commune: location.commune, zone: location.zone?.id || null };
  });
}

async function refreshCustomerZones(pool, orgId) {
  const [contacts, history] = await Promise.all([
    pool.query(`SELECT id, phone, contact_type, shopify_id, address1, address, address2, city
      FROM contacts WHERE organization_id = $1`, [orgId]),
    pool.query(`
      SELECT 'bot' AS source, o.id, COALESCE(NULLIF(o.customer_phone, ''), c.phone_number) AS phone,
        o.status, NULL AS financial_status, NULL AS fulfillment_status, false AS cancelled, o.delivered_at,
        o.delivery_zone_override, o.delivery_zone_suggestion, o.shipping_address, o.warehouse_sale,
        NULL AS shipping_city, NULL AS shipping_address1, NULL AS shipping_address2, NULL::jsonb AS raw_json,
        COALESCE(o.delivered_at, o.created_at) AS order_date
      FROM orders o LEFT JOIN conversations c ON c.id = o.conversation_id AND c.organization_id = o.organization_id
      WHERE o.organization_id = $1 AND o.status NOT IN ('draft', 'borrador')
      UNION ALL
      SELECT 'shopify', id, customer_phone, crm_status, financial_status, fulfillment_status,
        COALESCE(NULLIF(raw_json->>'cancelledAt', ''), NULLIF(raw_json->>'cancelled_at', '')) IS NOT NULL,
        delivered_at, delivery_zone_override, delivery_zone_suggestion, NULL, false, shipping_city, shipping_address1, shipping_address2,
        jsonb_build_object('shippingAddress', COALESCE(NULLIF(raw_json->'shippingAddress', 'null'::jsonb), raw_json->'shipping_address')),
        COALESCE(delivered_at, shopify_created_at)
      FROM shopify_orders WHERE organization_id = $1
      ORDER BY order_date DESC NULLS LAST, id DESC`, [orgId]),
  ]);
  const candidates = customerProfileUpdates(contacts.rows, history.rows);
  await pool.query(`
    INSERT INTO customer_delivery_zones (contact_id, commune, suggested_zone_id, refreshed_at)
    SELECT c.id, x.commune, x.zone, NOW()
    FROM jsonb_to_recordset($2::jsonb) AS x(id integer, commune text, zone text)
    JOIN contacts c ON c.id = x.id AND c.organization_id = $1
    ON CONFLICT (contact_id) DO UPDATE SET commune = EXCLUDED.commune,
      suggested_zone_id = EXCLUDED.suggested_zone_id, refreshed_at = EXCLUDED.refreshed_at`, [orgId, JSON.stringify(candidates)]);
  return candidates.length;
}

async function getCustomerZones(pool, orgId, filters) {
  const { rows } = await pool.query(`
    SELECT c.id, c.name, c.phone, c.client_type, z.commune, z.suggested_zone_id, z.confirmed_zone_id
    FROM contacts c LEFT JOIN customer_delivery_zones z ON z.contact_id = c.id
    WHERE c.organization_id = $1 AND (c.contact_type = 'customer' OR c.shopify_id IS NOT NULL OR z.refreshed_at IS NOT NULL)
    ORDER BY (z.confirmed_zone_id IS NOT NULL) DESC, c.updated_at DESC NULLS LAST, c.id DESC`, [orgId]);
  const seen = new Set();
  const customers = rows.flatMap(row => {
    const phone = normalizePhone(row.phone);
    if (phone && seen.has(phone)) return [];
    if (phone) seen.add(phone);
    return [{ id: row.id, name: row.name || 'Sin nombre', type: row.client_type, ...describeCustomerZone(row) }];
  }).sort((a, b) => a.name.localeCompare(b.name, 'es') || a.id - b.id);
  const match = customers.filter(customer =>
    (!filters.search || normalize(customer.name).includes(normalize(filters.search)))
    && (!filters.commune || (customer.commune || 'unknown') === filters.commune)
    && (!filters.zone || (customer.zone?.id || 'unknown') === filters.zone)
    && (!filters.state || customer.state === filters.state));
  const pageSize = 30;
  const summary = { confirmed: 0, suggested: 0, unassigned: 0 };
  for (const customer of customers) summary[customer.state]++;
  return {
    summary, total: match.length, pageSize, deliveryZones,
    customers: match.slice((filters.page - 1) * pageSize, filters.page * pageSize),
  };
}

async function saveCustomerZone(pool, orgId, id, zoneId) {
  const { rowCount } = await pool.query(`
    INSERT INTO customer_delivery_zones (contact_id, confirmed_zone_id)
    SELECT c.id, $3 FROM contacts c LEFT JOIN customer_delivery_zones z ON z.contact_id = c.id
    WHERE c.organization_id = $1 AND c.id = $2
      AND (c.contact_type = 'customer' OR c.shopify_id IS NOT NULL OR z.refreshed_at IS NOT NULL)
    ON CONFLICT (contact_id) DO UPDATE SET confirmed_zone_id = EXCLUDED.confirmed_zone_id`, [orgId, id, zoneId]);
  return rowCount > 0;
}

module.exports = { describeCustomerZone, customerProfileUpdates, getCustomerZones, refreshCustomerZones, saveCustomerZone };
