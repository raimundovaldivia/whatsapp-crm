const { createHash } = require('node:crypto');
const { COVERED_SECTORS, configuredPlaces } = require('./delivery-coverage');

function normalize(value) {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const deliveryZones = Object.entries(COVERED_SECTORS).map(([place, sectors]) => ({
  name: place === 'la serena' ? 'La Serena' : 'Coquimbo',
  sectors: (place === 'la serena' ? ['Altovalsol', ...sectors].sort() : sectors)
    .map(name => ({ id: `${place}:${normalize(name)}`, name })),
}));
const zonesById = new Map(deliveryZones.flatMap(({ name, sectors }) =>
  sectors.map(sector => [sector.id, { ...sector, commune: name }])
));

function zoneById(id) {
  return zonesById.get(id) ?? null;
}

function resolveOrderDeliveryZone({ override, city, sector, address, addressKey }, verifiedAddressZones) {
  const manual = zoneById(override);
  if (manual) return manual;

  const parts = String(address ?? '').split(/[,;\n]/).map(normalize);
  const possibleCommunes = configuredPlaces(city || address);
  if (possibleCommunes.length > 1 || (normalize(city) && !possibleCommunes.length)) return null;
  const candidates = Array.from(zonesById.values()).filter(zone =>
    (!possibleCommunes.length || normalize(zone.commune) === possibleCommunes[0])
      && (normalize(sector) === normalize(zone.name)
        || parts.some(part => part === normalize(zone.name)
          || part === `sector ${normalize(zone.name)}`
          || part === `barrio ${normalize(zone.name)}`
          || part === `villa ${normalize(zone.name)}`))
  );
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 || !addressKey) return null;
  return zoneById(verifiedAddressZones?.get(addressKey));
}

function orderAddress(order, source) {
  let city;
  let street;
  let address2;
  let sector;
  if (source === 'shopify') {
    const original = order.raw_json?.shippingAddress || order.raw_json?.shipping_address;
    city = order.shipping_city || original?.city;
    street = order.shipping_address1 || original?.address1 || original?.address;
    address2 = order.shipping_address2 ?? original?.address2;
  } else {
    let original = order.shipping_address;
    if (typeof original === 'string') {
      try { original = JSON.parse(original); } catch { original = { address: original }; }
    }
    city = original?.city || original?.commune || original?.comuna;
    sector = original?.sector || original?.neighborhood;
    street = original?.address1 || original?.address;
    address2 = original?.address2;
  }
  return { city, sector, street, address: [street, address2].filter(Boolean).join(', ') };
}

function keyForAddress({ city, street }) {
  const parts = String(street ?? '').split(/[,;\n]/).map(normalize);
  const communes = Object.keys(COVERED_SECTORS);
  const explicitCommune = normalize(city);
  const place = explicitCommune ? communes.find(commune => commune === explicitCommune)
    : communes.find(commune => parts.slice(1).includes(commune));
  if (!place || parts.slice(1).some(part => communes.includes(part) && part !== place)) return null;
  const numberedStreet = parts[0].replace(/^calle /, '').replace(/^(?:av|avda) /, 'avenida ').replace(/^pje /, 'pasaje ')
    .replace(/ (?:numero|nro|no|n) (?=\d)/, ' ');
  if (!/[a-z]/.test(numberedStreet) || !/ \d+[a-z]?$/.test(numberedStreet)
    || /^(?:km|kilometro|ruta|lote|parcela|manzana|casa|departamento)\b/.test(numberedStreet)) return null;
  return `${place}:${numberedStreet}`;
}

const inactiveStatuses = new Set(['cancelled', 'canceled', 'cancelado', 'voided', 'refunded']);

function buildVerifiedAddressZones(orders) {
  const index = new Map();
  for (const order of orders) {
    if (order.warehouse_sale || order.cancelled
      || [order.status, order.financial_status].some(status => inactiveStatuses.has(String(status || '').toLowerCase()))) continue;
    const details = orderAddress(order, order.source);
    const delivered = order.delivered_at || String(order.status || '').toLowerCase() === 'entregado'
      || String(order.fulfillment_status || '').toUpperCase() === 'FULFILLED';
    const zone = zoneById(order.delivery_zone_override) || (delivered && resolveOrderDeliveryZone(details));
    if (!zone) continue;
    const key = keyForAddress(details);
    if (!key || !key.startsWith(`${normalize(zone.commune)}:`)) continue;
    if (!index.has(key)) index.set(key, zone.id);
    else if (index.get(key) !== zone.id) index.set(key, null);
  }
  return index;
}

async function loadVerifiedAddressZones(pool, orgId) {
  const { rows } = await pool.query(`
    SELECT 'bot' AS source, delivery_zone_override, shipping_address, status, NULL AS financial_status,
      delivered_at, NULL AS fulfillment_status, warehouse_sale, false AS cancelled,
      NULL AS shipping_city, NULL AS shipping_address1, NULL AS shipping_address2, NULL::jsonb AS raw_json
    FROM orders WHERE organization_id = $1 AND shipping_address IS NOT NULL
      AND (delivery_zone_override IS NOT NULL OR delivered_at IS NOT NULL OR status = 'entregado')
    UNION ALL
    SELECT 'shopify', delivery_zone_override, NULL, crm_status, financial_status, delivered_at, fulfillment_status, false,
      COALESCE(NULLIF(raw_json->>'cancelledAt', ''), NULLIF(raw_json->>'cancelled_at', '')) IS NOT NULL,
      shipping_city, shipping_address1, shipping_address2,
      jsonb_build_object('shippingAddress', COALESCE(NULLIF(raw_json->'shippingAddress', 'null'::jsonb), raw_json->'shipping_address'))
    FROM shopify_orders WHERE organization_id = $1
      AND (delivery_zone_override IS NOT NULL OR delivered_at IS NOT NULL OR crm_status = 'entregado' OR UPPER(fulfillment_status) = 'FULFILLED')`, [orgId]);
  return buildVerifiedAddressZones(rows);
}

function addressFingerprint({ city, address, sector }) {
  if (!normalize(address)) return null;
  const input = JSON.stringify([normalize(city), normalize(address), normalize(sector)]);
  return createHash('sha256').update(input).digest('hex');
}

function deliveryZoneSuggestion(order, details, verifiedAddressZones) {
  const fingerprint = addressFingerprint(details);
  if (!fingerprint) return null;
  const stored = order.delivery_zone_suggestion;
  if (stored?.fingerprint === fingerprint && zoneById(stored.zoneId)) return stored;
  const zone = resolveOrderDeliveryZone({
    ...details, addressKey: keyForAddress(details),
  }, verifiedAddressZones);
  return zone ? { zoneId: zone.id, fingerprint } : null;
}

async function persistDeliveryZoneSuggestions(pool, orgId, orders, verifiedAddressZones) {
  const updates = { bot: [], shopify: [] };
  for (const order of orders) {
    if (!Object.hasOwn(updates, order.source) || order.warehouse_sale || order.delivery_zone_override || order.cancelled
      || [order.status, order.financial_status].some(status => inactiveStatuses.has(String(status || '').toLowerCase()))) continue;
    const before = order.delivery_zone_suggestion || null;
    const suggestion = deliveryZoneSuggestion(order, orderAddress(order, order.source), verifiedAddressZones);
    if (suggestion && suggestion !== before) updates[order.source].push({ id: order.id, before, suggestion });
  }
  await Promise.all(Object.entries(updates).filter(([, rows]) => rows.length).map(([source, rows]) => {
    const table = source === 'shopify' ? 'shopify_orders' : 'orders';
    return pool.query(`
      UPDATE ${table} AS o
        SET delivery_zone_suggestion = item.suggestion
      FROM jsonb_to_recordset($2::jsonb) AS item(id integer, before jsonb, suggestion jsonb)
      WHERE o.organization_id = $1 AND o.id = item.id
        AND o.delivery_zone_override IS NULL
        AND o.delivery_zone_suggestion IS NOT DISTINCT FROM item.before`, [orgId, JSON.stringify(rows)]);
  }));
}

function orderDeliveryLocation(order, source, verifiedAddressZones) {
  if (order.warehouse_sale) return { zone: null, commune: null, zoneState: 'unassigned' };
  const details = orderAddress(order, source);
  const { city, address } = details;
  const confirmed = zoneById(order.delivery_zone_override);
  const zone = confirmed || zoneById(deliveryZoneSuggestion(order, details, verifiedAddressZones)?.zoneId);
  const zoneState = confirmed ? 'confirmed' : zone ? 'suggested' : 'unassigned';
  const places = configuredPlaces(city || address);
  const commune = zone?.commune || (places.length === 1
    ? (places[0] === 'la serena' ? 'La Serena' : 'Coquimbo')
    : null);
  return { zone, commune, zoneState };
}

module.exports = { deliveryZones, orderAddress, orderDeliveryLocation, resolveOrderDeliveryZone, zoneById, buildVerifiedAddressZones, loadVerifiedAddressZones, persistDeliveryZoneSuggestions };

