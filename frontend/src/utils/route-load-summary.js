import { eggColor } from '../components/egg-products.js';

const fold = value => String(value || '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

const itemName = item => String(item.raw_name || item.name || item.title || item.product_name || '').trim() || 'Sin nombre';

function loadQuantity(item) {
  const quantity = Number(item?.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || item.loadItem === false) return 0;
  const name = fold(itemName(item));
  if (/^(?:(?:cargo|costo|tarifa|servicio) de )?(?:despacho|envio)(?: a domicilio)?$/.test(name)) return 0;
  return quantity;
}

function eggPackage(item, name) {
  const text = fold(name);
  const isEgg = item.product_family === 'eggs' || item.pack_unit === 'huevos'
    || item.catalog_egg_pack_units > 0 || /\bhuevos?\b/.test(text)
    || /^caja\s+(?:(?:empresa|mayorista)\s+)?(?:jumbo|xl|l|m|s|(?:super\s+)?extra)\b/.test(text);
  if (!isEgg) return null;

  const size = text.match(/\b(jumbo|xl|l|m|s|extra)\b/)?.[1]
    || fold(item.product_variant).match(/^(jumbo|xl|l|m|s|extra)$/)?.[1];
  const color = eggColor({ ...item, title: name });
  const pack = text.match(/\b(bandeja|caja|maple)s?\b/)?.[1] || null;
  const contentUnits = Number(item.content_units ?? (item.pack_unit === 'huevos' ? item.pack_size : null));
  const quantityInName = text.match(/\b(?:bandeja|caja|maple)\s+(?:(?:jumbo|xl|l|m|s|(?:super\s+)?extra|empresa|mayorista)\s+)*(?:de\s+)?\(?([1-9]\d{0,3})\b(?![.,]\d)/)
    || text.match(/(?<![\d.,])([1-9]\d{0,3})\s+(?:huevos?|unidades?)\b/)
    || text.match(/^caja\s+(?:jumbo|xl|l|m|s|(?:super\s+)?extra)\s+(?:mixt[oa]s?|cafes?|blanc[oa]s?)\s+([1-9]\d{0,3})$/);
  // Formato hist�rico anterior a la estandarizaci�n del cat�logo.
  const legacyUnits = ['bandeja huevo xl mixta', 'bandeja huevo xl cafe', 'huevo xl cafe (30)'].includes(text) ? 30 : null;
  // A promotion can contain more than one pack, so a number in its name is ambiguous.
  const composite = /\b(combo|pack|promo|promocion)\b/.test(text);
  const catalogUnits = Number(item.catalog_egg_pack_units);
  const catalogFormat = Number.isSafeInteger(catalogUnits) && catalogUnits > 0 ? catalogUnits : null;
  const units = Number.isSafeInteger(contentUnits) && contentUnits > 0 ? contentUnits
    : (composite ? null : Number(quantityInName?.[1]) || legacyUnits || catalogFormat);
  return {
    size: size === 'jumbo' ? 'Jumbo' : size === 'extra' ? 'Extra' : size?.toUpperCase() || null,
    color,
    pack: pack || (legacyUnits ? 'bandeja' : null),
    units,
  };
}

export function buildRouteManifest(stops) {
  const eggs = new Map();
  const other = new Map();
  let totalEggs = 0;
  let unknownEggPackages = 0;
  let totalPackages = 0;

  for (const stop of stops || []) {
    for (const item of stop.items || []) {
      const quantity = loadQuantity(item);
      if (!quantity) continue;
      totalPackages += quantity;

      const name = itemName(item);
      const egg = eggPackage(item, name);
      if (!egg) {
        const key = item.product_key || fold(name);
        const row = other.get(key) || { key, name: item.product_label || name, quantity: 0 };
        row.quantity += quantity;
        other.set(key, row);
        continue;
      }

      const key = JSON.stringify([egg.color, egg.size, egg.pack, egg.units,
        egg.units ? null : fold(name)]);
      const row = eggs.get(key) || { key, ...egg, name, quantity: 0 };
      row.quantity += quantity;
      eggs.set(key, row);
      if (egg.units === null) unknownEggPackages += quantity;
      else totalEggs += egg.units * quantity;
    }
  }

  return {
    eggs: [...eggs.values()].sort((a, b) =>
      (a.color || 'zz').localeCompare(b.color || 'zz', 'es')
      || (a.size || 'zz').localeCompare(b.size || 'zz', 'es')
      || (a.units || Infinity) - (b.units || Infinity)
      || a.name.localeCompare(b.name, 'es')),
    other: [...other.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name, 'es')),
    totalPackages,
    totalEggs,
    unknownEggPackages,
  };
}

export function summarizeRouteLoad(stops) {
  const totalAmount = (stops || []).reduce((sum, stop) => sum + (Number(stop.totalPrice) || 0), 0);
  const { totalEggs, unknownEggPackages } = buildRouteManifest(stops);
  return { totalAmount, totalEggs, unknownEggPackages };
}

// Explica de dónde sale cada total de carga. Mantiene el nombre exacto porque
// ese mismo valor identifica el ítem persistido en el checklist de la ruta.
export function buildManifestDetails(stops) {
  const details = new Map();
  for (const [stopIndex, st] of (stops || []).entries()) {
    const customer = st.customerName || st.customer_name || `Parada ${stopIndex + 1}`;
    for (const it of (st.items || [])) {
      const qty = loadQuantity(it);
      if (!qty) continue;
      const name = String(it.name || it.title || it.product_name || 'Sin nombre').trim() || 'Sin nombre';
      if (!details.has(name)) details.set(name, { name, quantity: 0, stops: [] });
      const row = details.get(name);
      row.quantity += qty;
      row.stops.push({ customer, quantity: qty, stopNumber: st.stopNumber || stopIndex + 1 });
    }
  }
  return [...details.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name, 'es'));
}
