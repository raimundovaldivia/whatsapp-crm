const { canonicalizeProductItem, fold } = require('./product-identity');

function validUnits(value) {
  const units = Number(value);
  return Number.isSafeInteger(units) && units > 0 ? units : null;
}

function normalizeDeliveryItem(item) {
  const normalized = canonicalizeProductItem(item);
  const recordedUnits = validUnits(item.content_units)
    || (item.pack_unit === 'huevos' ? validUnits(item.pack_size) : null);
  if (recordedUnits && (item.product_family === 'eggs' || item.pack_unit === 'huevos' || normalized.product_family === 'eggs')) {
    return { ...normalized, product_family: 'eggs', content_units: recordedUnits };
  }
  return normalized;
}

function deliveryBusinessEggFormats(products) {
  const byId = new Map();
  const byTitle = new Map();
  for (const product of products) {
    const title = fold(product.title);
    let units = null;
    if (product.is_business && (product.egg_size || /\bhuevos?\b/.test(title)
      || /^caja (?:(?:empresa|mayorista) )?(?:jumbo|xl|l|m|s|(?:super )?extra)\b/.test(title))) {
      const titleUnits = title.match(/\bcaja (?:de )?([1-9]\d{0,3})\b/)?.[1];
      const boxSizes = new Set(Array.from(fold(product.description)
        .matchAll(/\bcaja de ([1-9]\d*) huevos?\b/g), match => Number(match[1])));
      units = validUnits(product.pack_units) || validUnits(titleUnits)
        || (boxSizes.size === 1 ? validUnits(boxSizes.values().next().value) : null);
    }
    byId.set(String(product.id), units);
    byTitle.set(title, byTitle.has(title) ? null : units);
  }

  return item => {
    const normalized = normalizeDeliveryItem(item);
    const productId = item.productId ?? item.product_id;
    const units = productId == null ? byTitle.get(fold(normalized.raw_name)) : byId.get(String(productId));
    return units ? { ...normalized, catalog_egg_pack_units: units } : normalized;
  };
}

module.exports = { normalizeDeliveryItem, deliveryBusinessEggFormats };
