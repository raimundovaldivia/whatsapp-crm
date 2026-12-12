const { geocodeQuery, selectResult } = require('./delivery-geocoding');
const { deliveryZones, orderDeliveryLocation } = require('./order-delivery-zone');

const fold = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const inFlight = new Map();

function streetName(value) {
  return fold(value).replace(/^calle /, '').replace(/^(?:av|avda) /, 'avenida ')
    .replace(/^pje /, 'pasaje ').replace(/ (?:numero|nro|no|n)$/, '');
}

async function verifyDeliveryAddress({ address, commune, apiKey, orgId, axios, loadKnownZones }) {
  const group = deliveryZones.find(item => fold(item.name) === fold(commune));
  if (!group || typeof address !== 'string' || address.length > 250) return { status: 'incomplete' };
  const normalizedCommune = fold(group.name);
  const cleaned = geocodeQuery(address);
  const streetAndNumber = cleaned.split(',')[0].trim();
  const building = streetAndNumber.match(/^(.+?)\s+(?:[#º]\s*)?(\d+[a-z]?)$/i);
  if (!building || !/[a-z]/.test(streetName(building[1])) || /^(?:km|lote|ruta|parcela|fundo)\b/.test(cleaned)) {
    return { status: 'incomplete' };
  }
  if (cleaned.split(',').slice(1).map(fold).some(part =>
    deliveryZones.some(item => fold(item.name) === part && part !== normalizedCommune))) {
    return { status: 'review' };
  }
  if (!apiKey) return { status: 'unavailable' };

  const query = `${streetAndNumber}, ${normalizedCommune}, chile`;
  const key = `${orgId}:${query}`;
  if (inFlight.has(key)) return inFlight.get(key);
  const result = (async () => {
    try {
      const { data } = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
        params: { address: query, key: apiKey, region: 'cl', language: 'es', components: 'country:CL' },
        timeout: 5000,
      });
      if (!['OK', 'ZERO_RESULTS'].includes(data?.status)) return { status: 'unavailable' };
      const selected = selectResult(data, query);
      if (!selected || selected.partial_match || selected.geometry?.location_type !== 'ROOFTOP') return { status: 'review' };
      const components = selected.address_components || [];
      const matches = (entry, value) => [fold(entry.long_name), fold(entry.short_name)].includes(value);
      const authority = components.filter(c => c.types?.includes('administrative_area_level_3'));
      const localities = authority.length ? authority : components.filter(c => c.types?.includes('locality'));
      if (!localities.length || !localities.every(entry => matches(entry, normalizedCommune))) return { status: 'review' };

      const street = components.find(entry => entry.types?.includes('route'));
      if (![street?.long_name, street?.short_name].some(value => streetName(value) === streetName(building[1]))) {
        return { status: 'review' };
      }

      const possibleZones = new Set();
      for (const component of components) {
        if (!component.types?.some(type => type === 'neighborhood' || /^sublocality(?:_|$)/.test(type))) continue;
        for (const zone of group.sectors) {
          if (matches(component, fold(zone.name))) possibleZones.add(zone.id);
        }
      }

      const known = orderDeliveryLocation({ shipping_address: { address1: address, city: group.name } }, 'bot', await loadKnownZones());
      if (possibleZones.size > 1 || (known.zone && possibleZones.size === 1 && !possibleZones.has(known.zone.id))) {
        return { status: 'verified', zone: null, zoneConflict: true };
      }
      const zone = known.zone?.name || group.sectors.find(item => possibleZones.has(item.id))?.name || null;
      return { status: 'verified', zone };
    } catch {
      return { status: 'unavailable' }; // Provider responses and request URLs may contain personal data or the API key.
    }
  })();
  inFlight.set(key, result);
  try { return await result; } finally { inFlight.delete(key); }
}

module.exports = { verifyDeliveryAddress };
