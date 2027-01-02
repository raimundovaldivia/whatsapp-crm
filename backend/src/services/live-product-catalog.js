const pricing = require('./order-pricing');

function normalize(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function localProductTitle(product) {
  // La ficha 68 de Diez Ríos se publicó con un nombre genérico.
  if (String(product.id) === '68' && normalize(product.title) === 'queso fresco pieza de 700 g') {
    return 'Queso de cabra fresco · pieza de 700 g';
  }
  return product.title;
}

function inStock(stock) {
  return stock == null || Number(stock) === -1 || Number(stock) > 0;
}

function availableProducts(products = []) {
  return products.filter(product => product && product.active !== false && product.available !== false
    && !product.deprecated_at && inStock(product.inventoryQuantity ?? product.stock)
    && pricing.flattenCatalog([product]).some(candidate => {
      const variant = product.variants?.find(row => candidate.variant_id === String(row.id));
      return candidate.available && candidate.price > 0 && inStock(variant?.inventoryQuantity ?? variant?.stock);
    }));
}

function selections(products) {
  return availableProducts(products).flatMap(product => pricing.flattenCatalog([product]).filter(candidate => {
    const variant = product.variants?.find(row => candidate.variant_id === String(row.id));
    return candidate.available && candidate.price > 0 && inStock(variant?.inventoryQuantity ?? variant?.stock);
  }));
}

module.exports = { normalize, localProductTitle, availableProducts, selections };
