const { phoneVariants } = require('./customer-identity');
const { norm } = require('./promotion-context');
const { priceItems, fmt } = require('./order-pricing');

const REASON = 'En la caja de 100 quedaba espacio libre. Con 120, la presentación queda más completa y los huevos viajan más seguros.';
const GUIDANCE = 'Las cajas XL y Jumbo vigentes son de 120. Antes de registrar, el cliente debe aprobar el resumen con la cantidad de huevos y su precio vigente. Explica el cambio solo si pregunta por el formato anterior o si compró la caja de 100 y vuelve a consultar por esa presentación.';

function boxSku(size) {
  return `DR-EGG-BOX-${size}-120`;
}

function sizeOf(text) {
  const sizes = ['XL', 'JUMBO'].filter(size => norm(text).split(' ').includes(size.toLowerCase()));
  return sizes.length === 1 ? sizes[0] : null;
}

function purchaseSizes(items) {
  const list = typeof items === 'string' ? JSON.parse(items) : items;
  return (Array.isArray(list) ? list : []).flatMap(item => {
    const title = norm(item.name || item.title || item.product_name);
    return /\bcaja\b/.test(title) && /\b100\b/.test(title) ? [sizeOf(title)] : [];
  });
}

async function previousSizes(pool, orgId, phone) {
  if (!phone) return [];
  const { rows } = await pool.query(`
    SELECT items::text AS items FROM orders
    WHERE organization_id = $1 AND customer_phone = ANY($2::text[])
      AND status NOT IN ('cancelled', 'refunded')
    UNION ALL
    SELECT items::text FROM shopify_orders
    WHERE organization_id = $1 AND customer_phone = ANY($2::text[])
      AND COALESCE(UPPER(financial_status), '') NOT IN ('VOIDED', 'REFUNDED')
      AND COALESCE(raw_json->>'cancelled_at', '') = ''
  `, [orgId, phoneVariants(phone)]);
  return [...new Set(rows.flatMap(row => purchaseSizes(row.items)).filter(Boolean))];
}

function isLegacyRequest(message) {
  const text = norm(message);
  const count = /\b100\b(?!\s*%)/.test(String(message || ''));
  return count && (/\bcajas?\b/.test(text) || /\b(xl|jumbo)\b/.test(text));
}

function refersToPreviousBox(message) {
  const text = norm(message);
  return /\bcajas?\b/.test(text) && (/\b(misma|anterior|repito|repetir|otra|siempre|antes)\b/.test(text) || sizeOf(text))
    && !/\b(120|180)\b/.test(text);
}

function findBox(products, size) {
  return products.find(p => p.sku === boxSku(size) && p.active !== false && p.available !== false
    && Number(p.inventoryQuantity ?? p.stock ?? -1) !== 0);
}

function transitionPromotion(context, products) {
  if (!context?.active) return context;
  const specialPrices = { ...context.specialPrices };
  const offers = (context.offers || []).flatMap(offer => {
    const label = norm(`${offer.label || ''} ${offer.descriptor || ''}`);
    if (!isLegacyRequest(label) && Number(offer.units) !== 100) return [offer];
    const size = sizeOf(label);
    if (!size || offer.promotionCombo || offer.components?.length) return [offer];
    const product = findBox(products, size);
    if (offer.productId != null) delete specialPrices[String(offer.productId)];
    if (!product) return [];
    const price = Math.round(Number(offer.price) * 1.2);
    if (!(price > 0)) return [];
    specialPrices[String(product.id)] = price;
    return [{
      ...offer, units: 120, quantity: null, label: product.title, descriptor: size,
      productId: String(product.id), productTitle: product.title, named: true, price,
    }];
  });
  return { ...context, offers, specialPrices };
}

function quote(message, historicalSizes, products, specialPrices, overrides = []) {
  const explicit = isLegacyRequest(message);
  const size = sizeOf(message);
  const text = norm(message);
  const namedLegacySize = text.match(/\b(xl|jumbo)\s+(?:de\s+)?100\b|\b100\s+(?:huevos?\s+)?(xl|jumbo)\b/);
  const chosenSize = size || (namedLegacySize?.[1] || namedLegacySize?.[2])?.toUpperCase();
  const sizes = chosenSize ? [chosenSize] : explicit ? ['XL', 'JUMBO'] : historicalSizes;
  if (!explicit && !refersToPreviousBox(message)) return null;
  if (!explicit && !sizes.some(s => historicalSizes.includes(s))) return null;
  const boxes = sizes.flatMap(s => {
    const product = findBox(products, s);
    if (!product) return [];
    const item = { product_name: product.title, product_id: String(product.id), quantity: 1 };
    const override = overrides.find(entry => String(entry.product_id) === item.product_id);
    const prices = override && !Object.hasOwn(specialPrices, item.product_id)
      ? { ...specialPrices, [item.product_id]: Number(override.custom_price) } : specialPrices;
    const [priced] = priceItems([item], products, { specialPrices: prices }).items;
    return priced?.matched && priced.price > 0 ? [{ item, line: `${product.title} por ${fmt(priced.price)}` }] : [];
  });
  if (!boxes.length) return { response: `${REASON} Por ahora esa caja de 120 no figura disponible. ¿Quieres que revise otras presentaciones?` };
  if (boxes.length > 1 || (explicit && !chosenSize)) {
    return { response: `${REASON}\n\n${boxes.map(box => box.line).join('\n')}\n\n¿Qué calibre prefieres?` };
  }
  const [box] = boxes;
  const wantsBox = /\b(quiero|pedir|dame|deme|llevo|encargar|necesito|compro|repetir|repito)\b/.test(text);
  return { response: `${REASON}\n\n¿Confirmas ${box.line}?`, item: wantsBox ? box.item : null };
}

module.exports = { GUIDANCE, isLegacyRequest, refersToPreviousBox, previousSizes, transitionPromotion, quote, sizeOf, findBox };
