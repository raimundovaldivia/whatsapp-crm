'use strict';

// One organization-owned catalog configuration, shared by web and bot.
const SETTING = 'catalog_quantity_prices';
const BOX_DISCOUNT_PCT = 10;
const HOLIDAY_OFFER = {
  percent: 20,
  boxPercent: BOX_DISCOUNT_PCT,
  startsAt: '2026-12-19T00:00:00-03:00',
  endsAt: '2027-01-02T00:00:00-03:00',
};
function parseConfig(raw) {
  let config;
  try { config = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return {}; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  const result = {};
  for (const [sku, rule] of Object.entries(config)) {
    const totals = rule?.totals;
    if (!Array.isArray(totals) || !totals.length || totals.length > 100 ||
        totals.some((p, i) => !Number.isSafeInteger(p) || p <= 0 ||
          (i > 0 && (p < totals[i - 1] || p / (i + 1) > totals[i - 1] / i)))) continue;
    result[sku] = { totals, box_size: Number.isSafeInteger(rule.box_size) && rule.box_size > 1 ? rule.box_size : null,
      units_per_tray: Number.isSafeInteger(rule.units_per_tray) && rule.units_per_tray > 0 ? rule.units_per_tray : null };
  }
  return result;
}
async function loadConfig(db, orgId) { return parseConfig(await db.getSetting(orgId, SETTING)); }
function decorate(products, config) {
  return products.map(p => {
    const rule = config[p.sku];
    // A base-price edit must not silently retain an incompatible old scale.
    if (!rule || Number(p.priceMin ?? p.price) !== rule.totals[0]) return p;
    return { ...p, quantity_prices: rule.totals, box_size: rule.box_size, units_per_tray: rule.units_per_tray };
  });
}
function totalFor(totals, quantity) {
  if (!Array.isArray(totals) || !totals.length || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000) return null;
  if (quantity <= totals.length) return totals[quantity - 1];
  // Beyond one full box, retain the full-box unit rate, rounded only at total.
  return Math.round(totals[totals.length - 1] * quantity / totals.length);
}
function apply(items, products, specialPrices = {}) {
  const purchasedIds = new Set(items.filter(item => item.matched && !item.free_gift).map(item => String(item.product_id)));
  const promotionRule = item => {
    const special = specialPrices[item.product_id];
    return special?.campaignGroup ? special.previousPrice : special;
  };
  const pairQuantities = new Map();
  for (const item of items) {
    const group = promotionRule(item)?.pairGroup;
    if (group && item.matched && !item.free_gift && !item.locked_quote) {
      pairQuantities.set(group, (pairQuantities.get(group) || 0) + Number(item.quantity));
    }
  }
  return items.map(item => {
    const rule = promotionRule(item);
    if (rule?.totals && !item.free_gift && !item.locked_quote) {
      const sharesPair = rule.pairGroup && pairQuantities.get(rule.pairGroup) === 2 && item.matched;
      const quantity = sharesPair ? 2 : item.quantity;
      const total = totalFor(rule.totals, quantity);
      if (total !== null) {
        const includesBox = rule.boxProductId != null && purchasedIds.has(String(rule.boxProductId));
        const price = includesBox ? rule.totals.at(-1) / rule.totals.length : total / quantity;
        return { ...item, price, unit_source: 'promocion_cantidad' };
      }
    }
    const product = products.find(p => String(p.id) === String(item.product_id ?? item.id));
    const total = totalFor(product?.quantity_prices, item.quantity);
    if (total === null || item.locked_quote || item.free_gift || ['especial', 'promocion', 'promocion_cantidad'].includes(item.unit_source)) return item;
    return { ...item, price: total / item.quantity, unit_source: 'escala_catalogo' };
  });
}
function aiText(product) {
  if (!product.quantity_prices?.length) return '';
  const scale = product.quantity_prices.map((p, i) => `${i + 1} bandeja(s): $${p.toLocaleString('es-CL')} total`).join('; ');
  const boxNote = product.box_size ? ` Una caja completa equivale a ${product.box_size} bandejas: registra el producto de bandeja con quantity=${product.box_size}, no como una bandeja.` : '';
  return `  Escala automática por cantidad del MISMO producto: ${scale}. Desde ${product.quantity_prices.length} bandejas se mantiene el precio por bandeja del último tramo. Cada bandeja contiene ${product.units_per_tray} huevos.${boxNote} Los totales son de productos; confirma el despacho según las condiciones de la tienda. No sumes calibres distintos para calcular el descuento.`;
}
function parseShipping(raw) {
  let rule; try { rule = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  return rule && Number.isSafeInteger(rule.fee) && rule.fee >= 0 && Number.isSafeInteger(rule.freeFrom) && rule.freeFrom > 0
    ? { fee: rule.fee, freeFrom: rule.freeFrom } : null;
}
async function loadShipping(db, orgId, freeWithEggTray = false) {
  const rule = parseShipping(await db.getSetting(orgId, 'store_shipping_rule'));
  return shippingForStore(rule, freeWithEggTray);
}
function shippingForStore(rule, freeWithEggTray) {
  return freeWithEggTray ? { ...rule, freeWithEggTray: true } : rule;
}
function isPurchasedEggTray(item) {
  const title = String(item.title || item.product_name || item.name || '').toLowerCase();
  return Number(item.quantity) > 0 && item.matched !== false && !item.free_gift
    && /\bhuevos?\b/.test(title) && /\bbandejas?\b/.test(title) && !/\bcaja\b/.test(title);
}
function withShipping(quote, rule) {
  if (!rule) return quote;
  const freeByTray = rule.freeWithEggTray && quote.items?.some(isPurchasedEggTray);
  if (!freeByTray && rule.fee == null) return quote;
  const productsTotal = Math.round(quote.productsTotal ?? quote.total);
  const deliveryFee = !freeByTray && productsTotal > 0 && productsTotal < rule.freeFrom ? rule.fee : 0;
  return { ...quote, productsTotal, deliveryFee, total: productsTotal + deliveryFee };
}
function holidayOffer(isDiezRios, now = Date.now()) {
  return isDiezRios && now >= Date.parse(HOLIDAY_OFFER.startsAt) && now < Date.parse(HOLIDAY_OFFER.endsAt) ? HOLIDAY_OFFER : null;
}
function isHolidayTray(item) {
  return isPurchasedEggTray(item)
    && /\b(?:xl|l|m)\b/i.test(item.title || '')
    && !/\b(?:combo|pack|promo|promoci[oó]n)\b/i.test(item.title || '');
}
function isHolidayBox(item) {
  const title = require('./product-identity').fold(item.title);
  if (!/\bcajas?\b/u.test(title) || !/\bhuevos?\b/u.test(title)
      || /\b(?:combo|pack|promo|promocion|regalo)\b/u.test(title)) return false;
  const units = Number(title.match(/\bcaja(?: (?:m|l|xl|jumbo|de)){0,2} (\d{2,3})\b/u)?.[1]
    || title.match(/\b(\d{3}) huevos?\b/u)?.[1]);
  return units >= 100 && !(units === 100 && /\b(?:xl|jumbo)\b/u.test(title));
}
function storePrices(items, products, context, now = Date.now()) {
  const xlPricing = require('./xl-welcome-pricing');
  const priced = apply(xlPricing.apply(items, xlPricing.forStore(context)), products);
  const offer = holidayOffer(context?.enabled, now);
  if (!offer) return priced;
  return priced.map(item => {
    const percent = isHolidayTray(item) ? offer.percent : isHolidayBox(item) ? offer.boxPercent : 0;
    if (!percent || item.free_gift || item.matched === false) return item;
    const lineTotal = Math.round(item.price * item.quantity);
    const discount = Math.round(lineTotal * percent / 100);
    return { ...item, price: (lineTotal - discount) / item.quantity, holiday_discount: discount };
  });
}
module.exports = { storePrices, holidayOffer, isHolidayTray, isHolidayBox, BOX_DISCOUNT_PCT, SETTING, parseConfig, loadConfig, decorate, totalFor, apply, aiText, parseShipping, loadShipping, shippingForStore, isPurchasedEggTray, withShipping };
