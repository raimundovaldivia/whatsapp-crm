'use strict';

const { configuredPlaces, resolveCoveredPlace } = require('./delivery-coverage');
const CAMPAIGN_ZONE = 'La Serena y Coquimbo';

function parse(value) {
  if (!['La Serena', CAMPAIGN_ZONE].includes(value?.city)
    || !Number.isSafeInteger(value.fee) || value.fee < 0
    || !Number.isSafeInteger(value.free_from_units) || value.free_from_units < 2
    || (value.max_units != null && (!Number.isSafeInteger(value.max_units) || value.max_units < value.free_from_units))) return null;
  return { city: value.city, fee: value.fee, free_from_units: value.free_from_units,
    ...(value.max_units == null ? {} : { max_units: value.max_units }),
    ...(Array.isArray(value.tray_product_ids) ? { tray_product_ids: value.tray_product_ids } : {}) };
}

function terms(rule) {
  return 'En ' + rule.city + ', dentro de cobertura, el despacho de esta campaña cuesta $' + rule.fee.toLocaleString('es-CL')
    + ' por pedido y es gratis desde ' + rule.free_from_units
    + ' bandejas con precio de esta campaña. Se pueden combinar calibres y colores de la campaña. En otros sectores rige la tarifa habitual.'
    + (rule.max_units == null ? '' : ' Máximo de ' + rule.max_units + ' bandejas en total por cliente, sumando calibres y colores.');
}

function guidance(promotion) {
  const offer = promotion?.active && promotion.campaignShippingOffers?.[0];
  return offer ? terms(offer.rule) : '';
}

function apply(quote, promotion, city, zone) {
  if (!promotion?.active || !promotion.campaignShippingOffers?.length) return null;
  const commune = resolveCoveredPlace(city, zone || CAMPAIGN_ZONE);
  if (!commune) return null;
  const totalsByMessage = new Map();
  for (const offer of promotion.campaignShippingOffers) {
    if (!configuredPlaces(offer.rule.city).includes(commune)) continue;
    const units = quote.items.reduce((total, item) => (
      String(item.campaign_group_id) === String(offer.offerId) && !item.free_gift
        && (!offer.rule.tray_product_ids || offer.rule.tray_product_ids.includes(String(item.product_id)))
        ? total + Number(item.quantity) : total
    ), 0);
    if (!units) continue;
    const { fee, free_from_units } = offer.rule;
    const key = JSON.stringify([offer.messageId ?? ('offer:' + offer.offerId), fee, free_from_units]);
    const total = totalsByMessage.get(key)?.units ?? 0;
    totalsByMessage.set(key, { units: total + units, fee, free_from_units });
  }
  if (!totalsByMessage.size) return null;
  // Distinct campaigns can each qualify, but delivery is charged only once.
  const deliveryFee = Math.min(...[...totalsByMessage.values()].map(rule =>
    rule.units >= rule.free_from_units ? 0 : rule.fee));
  const productsTotal = Math.round(quote.productsTotal ?? quote.total);
  return { ...quote, productsTotal, deliveryFee, total: productsTotal + deliveryFee, campaignShippingApplied: true };
}

module.exports = { parse, terms, guidance, apply };
