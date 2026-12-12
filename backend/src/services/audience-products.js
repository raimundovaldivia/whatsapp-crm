const { fold, canonicalizeProductItem } = require('./product-identity');

const productFamilies = [
  { id: 'huevos', label: 'Huevos', pattern: /\bhuevos?\b/ },
  { id: 'quesos', label: 'Quesos', pattern: /\bquesos?\b/ },
  { id: 'aceitunas', label: 'Aceitunas', pattern: /\baceitunas?\b/ },
  { id: 'manjar', label: 'Manjar', pattern: /\bmanjar(?:es)?\b/ },
  { id: 'miel', label: 'Miel', pattern: /\bmiel(?:es)?\b/ },
];

function itemTitles(item) {
  const variant = item.variantTitle || item.variant_title;
  // Shopify can store both the line title and the base product title.
  const names = [item.name, item.title, item.product_name, item.productTitle].filter(Boolean);
  return variant ? [...names, ...names.map(name => `${name} ${variant}`)] : names;
}

function productType(product) {
  const category = String(product.category || product.product_type || '').trim();
  const categoryKey = fold(category);
  const title = fold(product.title);
  const family = productFamilies.find(({ pattern }) => pattern.test(categoryKey)) ||
    productFamilies.find(({ pattern }) => pattern.test(title));
  return family || (categoryKey ? { id: categoryKey, label: category } : null);
}

function productTypeOptions(catalog) {
  const types = new Map(productFamilies.map(({ id, label }) => [id, { id, label }]));
  for (const product of catalog) {
    const type = productType(product);
    if (type && !types.has(type.id)) types.set(type.id, { id: type.id, label: type.label });
  }
  return [...types.values()].sort((a, b) => a.label.localeCompare(b.label, 'es'));
}

function cheeseKey(title) {
  const identity = canonicalizeProductItem({ title });
  return identity.product_family === 'cheese_goat' && identity.pack_size
    ? identity.product_key : null;
}

async function loadAudienceCatalog(db, orgId) {
  if (await db.getSetting(orgId, 'catalog_source') !== 'local') {
    const cached = await db.getCachedProducts(orgId);
    if (cached.length) return cached.map(p => ({ ...p, id: p.external_id, shopify: true }));
  }
  return db.getProducts(orgId);
}

// Prefer stable identifiers. Imported orders can predate the local catalog and
// may only have the SKU or the original title of a discontinued product.
function catalogPurchaseMatcher(catalog, requestedIds) {
  const selected = new Set(requestedIds.map(String));
  const catalogIds = new Set(catalog.map(p => String(p.id)));
  if ([...selected].some(id => !catalogIds.has(id))) return null;

  const wanted = catalog.filter(p => selected.has(String(p.id)) ||
    (p.replacement_product_id != null && selected.has(String(p.replacement_product_id))));
  const idKey = id => String(id ?? '').replace(/^gid:\/\/shopify\/Product\//, '');
  const knownIds = new Set(catalog.map(p => idKey(p.id)));
  const wantedIds = new Set(wanted.map(p => idKey(p.id)));
  const skuKey = sku => String(sku ?? '').trim().toLowerCase();
  const knownSkus = new Set(catalog.map(p => skuKey(p.sku)).filter(Boolean));
  const wantedSkus = new Set(wanted.map(p => skuKey(p.sku)).filter(Boolean));
  const titles = new Set(wanted.map(p => fold(p.title)).filter(Boolean));
  const cheeseKeys = new Set(wanted.map(p => cheeseKey(p.title)).filter(Boolean));
  const shopifyCatalog = catalog.some(p => p.shopify);
  return (item, fromShopify) => {
    if (!item || item._deliveryExtra) return false;
    const id = idKey(item.product_id ?? item.productId);
    if ((!fromShopify || shopifyCatalog) && knownIds.has(id)) return wantedIds.has(id);
    const sku = skuKey(item.sku);
    if (knownSkus.has(sku)) return wantedSkus.has(sku);
    const names = itemTitles(item);
    return names.some(name => titles.has(fold(name)) || (cheeseKeys.size > 0 && cheeseKeys.has(cheeseKey(name))));
  };
}

function audiencePurchaseMatcher(catalog, productIds, productTypes) {
  if (!productTypes.length) return catalogPurchaseMatcher(catalog, productIds);
  const types = new Set(productTypes);
  const options = new Set(productTypeOptions(catalog).map(type => type.id));
  if ([...types].some(type => !options.has(type))) return null;

  const idsByType = catalog.filter(product => types.has(productType(product)?.id)).map(product => String(product.id));
  const catalogMatches = catalogPurchaseMatcher(catalog, [...productIds, ...idsByType]);
  if (!catalogMatches) return null;
  const historicalFamilies = productFamilies.filter(type => types.has(type.id));
  return (item, fromShopify) => {
    if (!item || item._deliveryExtra) return false;
    if (catalogMatches(item, fromShopify)) return true;
    if (!historicalFamilies.length) return false;
    const names = itemTitles(item).map(fold);
    return historicalFamilies.some(({ pattern }) => names.some(name => pattern.test(name)));
  };
}

module.exports = { loadAudienceCatalog, catalogPurchaseMatcher, audiencePurchaseMatcher, productTypeOptions };
