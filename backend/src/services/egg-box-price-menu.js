'use strict';

const pricing = require('./order-pricing');
const holiday = require('./holiday-whatsapp-offer');
const { fold } = require('./product-identity');

const GRADES = { m: 'M', l: 'L', xl: 'XL', jumbo: 'Jumbo' };
const COLORS = { blanco: 'blancos', mixto: 'mixtos', cafe: 'cafés' };

function formatOf(title) {
  const text = fold(title);
  if (/\b(?:combo|pack|regalo)\b/u.test(text)) return null;
  const units = text.match(/\b(?:caja|bandeja)(?: (?:m|l|xl|jumbo|de)){0,2} (\d{2,3})\b|\b(\d{3}) huevos?\b/u)?.slice(1).find(Boolean);
  if (!units) return null;
  const grade = text.match(/\b(m|l|xl|jumbo)\b/u)?.[1];
  const color = text.match(/\b(blanc|mixt)[oa]s?\b|\b(cafe)s?\b/u)?.slice(1).find(Boolean);
  return { units: Number(units), grade, color: color === 'blanc' ? 'blanco' : color === 'mixt' ? 'mixto' : color };
}

function matches(format, text) {
  const units = text.match(/\b\d{2,3}\b/gu) || [];
  const grades = text.match(/\b(?:m|l|xl|jumbo)\b/gu) || [];
  const colors = [...text.matchAll(/\b(blanc|mixt)[oa]s?\b|\b(cafe)s?\b/gu)].map(match => match[1] || match[2]);
  return (!units.length || units.includes(String(format.units)))
    && (!grades.length || grades.includes(format.grade))
    && (!colors.length || colors.some(color => format.color?.startsWith(color)));
}

function boxMenu(text, products, pricingOptions, basePricingOptions, holidayBoxOfferIds) {
  const groups = new Map();
  let unitPrice;
  for (const product of products) {
    const name = fold(product.title);
    if (/\bbandejas?\b/u.test(name)) continue;
    const format = formatOf(product.title);
    if (!format || format.units < 100 || (format.units === 100 && ['xl', 'jumbo'].includes(format.grade)) || !matches(format, text) || product.active === false || product.available === false
        || Number(product.inventoryQuantity ?? product.stock ?? -1) === 0) continue;
    const input = { product_name: product.title, product_id: String(product.id), quantity: 1 };
    const quote = pricing.priceItems([input], products, pricingOptions);
    if (!quote.items[0]?.matched || quote.total <= 0 || !Number.isFinite(quote.total)) continue;
    unitPrice = quote.total;
    const regular = pricing.priceItems([input], products, basePricingOptions).total;
    const label = format.grade ? [GRADES[format.grade], COLORS[format.color]].filter(Boolean).join(' ') : product.title;
    const holidayLabel = holidayBoxOfferIds.has(String(quote.items[0].campaign_group_id))
      ? ` · ${holiday.BOX_DISCOUNT_PCT}% navideño` : '';
    const saving = regular > quote.total ? ` · Ahorras ${pricing.fmt(regular - quote.total)}` : '';
    if (!groups.has(format.units)) groups.set(format.units, []);
    groups.get(format.units).push(`• ${label}: *${pricing.fmt(quote.total)}*${holidayLabel}${saving}`);
  }
  if (!groups.size) return null;
  const sections = [...groups].sort(([a], [b]) => a - b).map(([units, lines]) =>
    [`📦 *CAJA DE ${units} HUEVOS*`, ...lines].join('\n'));
  const singleOption = groups.size === 1 && [...groups.values()][0].length === 1;
  return { sections: ['🥚 *CAJAS DE HUEVOS DIEZ RÍOS*', ...sections].join('\n\n'), singleOption, unitPrice };
}

function boxPriceReply(message, products, pricingOptions, basePricingOptions, holidayPrices, holidayBoxOfferIds = new Set()) {
  const text = fold(message);
  const allFormats = holidayPrices.length > 0 && holidayBoxOfferIds.size > 0
    && /\b(?:tod[oa]s? (?:los |las )?(?:precios?|valores|opciones|formatos)|(?:precios?|valores) (?:de )?tod[oa]s?)\b/u.test(text)
    && !/\b(?:bandejas?|cajas?|m|l|xl|jumbo|blancos?|mixtos?|cafes?|despacho|reparto)\b/u.test(text);
  const asksBoxPrices = /\bcajas?\b/u.test(text)
    && /\b(?:precios?|valor(?:es)?|cuanto|cuestan?|cotiz\w*|descuento|vend\w*|tienen?|hay)\b/u.test(text);
  if ((!allFormats && !asksBoxPrices)
      || /\b(?:ques\w*|aceitunas?|manjar|factura|por mayor|mayorista)\b/u.test(text)
      || /\b(?:[2-9]|\d{2,}|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez) (?:cajas?|bandejas?)\b/u.test(text)) return null;

  if (allFormats) {
    const menu = boxMenu('', products, pricingOptions, basePricingOptions, holidayBoxOfferIds);
    return menu && holiday.priceMenu(holidayPrices, { boxSection: menu.sections });
  }

  const mixed = /\bbandejas?\b/u.test(text);
  if (mixed && !holidayPrices.length) return null;
  const parts = text.split(/\by\b/u);
  const boxText = mixed ? parts.find(part => /\bcajas?\b/u.test(part) && !/\bbandejas?\b/u.test(part)) || '' : text;
  const menu = boxMenu(boxText, products, pricingOptions, basePricingOptions, holidayBoxOfferIds);
  if (!menu) return null;
  if (mixed) {
    const trayText = parts.find(part => /\bbandejas?\b/u.test(part) && !/\bcajas?\b/u.test(part)) || '';
    const trays = holidayPrices.filter(({ title }) => matches(formatOf(title) || {}, trayText));
    const explicitOneEach = /\b(?:una|1) caja\b/u.test(boxText) && /\b(?:una|1) bandeja\b/u.test(trayText);
    const productsTotal = explicitOneEach && menu.singleOption && trays.length === 1
      ? menu.unitPrice + trays[0].price : undefined;
    return trays.length ? menu.sections + '\n\n' + holiday.priceMenu(trays, { productsTotal }) : null;
  }
  const question = menu.singleOption ? '¿Cuántas cajas necesitas? 😊' : '¿Qué caja te gustaría llevar? 😊';
  return `${menu.sections}\n\n${question}`;
}

module.exports = { boxPriceReply };
