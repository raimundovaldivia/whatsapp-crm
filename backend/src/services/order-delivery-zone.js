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

function resolveOrderDeliveryZone({ override, city, sector, address }) {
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
  return candidates.length === 1 ? candidates[0] : null;
}

function orderDeliveryLocation(order, source) {
  let city;
  let address;
  let sector;
  if (source === 'shopify') {
    const original = order.raw_json?.shippingAddress || order.raw_json?.shipping_address;
    city = order.shipping_city || original?.city;
    address = [order.shipping_address1 || original?.address1, order.shipping_address2 ?? original?.address2].filter(Boolean).join(', ');
  } else {
    let original = order.shipping_address;
    if (typeof original === 'string') {
      try { original = JSON.parse(original); } catch { original = { address: original }; }
    }
    city = original?.city || original?.commune || original?.comuna;
    sector = original?.sector || original?.neighborhood;
    address = [original?.address1 || original?.address, original?.address2].filter(Boolean).join(', ');
  }
  const zone = resolveOrderDeliveryZone({ override: order.delivery_zone_override, city, sector, address });
  const places = configuredPlaces(city || address);
  const commune = zone?.commune || (places.length === 1
    ? (places[0] === 'la serena' ? 'La Serena' : 'Coquimbo')
    : null);
  return { zone, commune };
}

module.exports = { deliveryZones, orderDeliveryLocation, resolveOrderDeliveryZone, zoneById };

