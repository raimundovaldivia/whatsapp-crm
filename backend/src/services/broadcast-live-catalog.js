const { availableProducts, localProductTitle, normalize, selections } = require('./live-product-catalog');
const { details, categoryOf } = require('./order-category-selection');
const { offerCatalogForAudience, offerProductIds } = require('./campaign-offers');

function forAudience(products, audience) {
  return offerCatalogForAudience(availableProducts(products).map(product => ({
    ...product, title: localProductTitle(product), product_id: String(product.id), available: true,
  })), audience);
}

const EGG_MENTION = /\b(?:huevos?|huevitos?|bandejas?\s+(?:de\s+)?(?:jumbo|xl|l|m|s|20|30)|cajas?\s+(?:de\s+)?(?:jumbo|xl|l|m|s|100|120|180))\b/;
const CHEESE_MENTION = /\b(?:quesos?|quesitos?)\b/;
const OLIVE_MENTION = /\baceitunas?\b/;

function mismatch(message, catalog, offers = []) {
  const ids = new Set(catalog.map(product => String(product.id)));
  if (offers.some(offer => offerProductIds(offer).some(id => !ids.has(String(id))))) {
    return 'Un producto de la oferta ya no está disponible en el catálogo vigente.';
  }
  const candidates = selections(catalog).map(item => normalize(item.title));
  for (const sentence of String(message || '').split(/[!\n?]+|\.(?=\s|$)/)) {
    const text = normalize(sentence);
    const commercialCue = /\b(?:hoy|tenemos|contamos|ofrecemos|disponibles?|reserva|reservarte|reservar|descuento|oferta|promocion|llevate|puedes pedir)\b/.test(text);
    if (!commercialCue && /\b(?:compraste|pediste|llevaste|compra anterior|ultima compra|ultima entrega|tu pedido|ya recibiste)\b/.test(text)) continue;
    if (CHEESE_MENTION.test(text)) {
      const cheeseText = text.slice(text.search(CHEESE_MENTION));
      const fields = details('cheese', cheeseText);
      if (!candidates.some(title => categoryOf(title) === 'cheese'
          && Object.entries(fields).every(([key, value]) => details('cheese', title)[key] === value))) {
        return 'El mensaje menciona un queso que ya no está disponible en el catálogo vigente.';
      }
    }
    if (EGG_MENTION.test(text) && !(!commercialCue && /\bdespacho gratis\b/.test(text))) {
      const eggText = text.split(/\b(?:quesos?|aceitunas?)\b/).find(part => EGG_MENTION.test(part));
      const fields = details('eggs', eggText);
      if (!candidates.some(title => (EGG_MENTION.test(title) || categoryOf(title) === 'eggs')
          && Object.entries(fields).every(([key, value]) => details('eggs', title)[key] === value))) {
        return 'El mensaje menciona huevos o una presentación sin disponibilidad en el catálogo vigente.';
      }
    }
    if (OLIVE_MENTION.test(text) && !candidates.some(title => OLIVE_MENTION.test(title))) {
      return 'El mensaje menciona aceitunas sin disponibilidad en el catálogo vigente.';
    }
  }
  return null;
}

module.exports = { forAudience, mismatch };
