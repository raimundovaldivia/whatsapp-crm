function eggsPerPackage(item) {
  const name = String(item.name || item.title || item.product_name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const isEggProduct = item.product_family === 'eggs' || item.pack_unit === 'huevos'
    || /\bhuevos?\b/.test(name)
    || /^caja\s+(?:jumbo|xl|l|m|s|extra)\b/.test(name);
  if (!isEggProduct) return 0;

  const units = Number(item.content_units);
  if (Number.isSafeInteger(units) && units > 0) return units;

  // Nombre del producto anterior a la estandarización del catálogo.
  if (name === 'bandeja huevo xl mixta') return 30;

  const size = name.match(/\b(?:bandeja|caja)\s+(?:(?:jumbo|xl|l|m|s|extra)\s+)?(?:de\s+)?([1-9]\d*)\b/)
    || name.match(/\b([1-9]\d*)\s+huevos?\b/);
  return size ? Number(size[1]) : null;
}

export function summarizeRouteLoad(stops) {
  let totalAmount = 0;
  let totalEggs = 0;
  let unknownEggPackages = 0;
  for (const stop of stops) {
    totalAmount += Number(stop.totalPrice) || 0;
    for (const item of stop.items || []) {
      const quantity = Number(item?.quantity);
      if (item?.loadItem === false || !Number.isFinite(quantity) || quantity <= 0) continue;
      const units = eggsPerPackage(item);
      if (units === null) unknownEggPackages += quantity;
      else totalEggs += units * quantity;
    }
  }
  return { totalAmount, totalEggs, unknownEggPackages };
}
