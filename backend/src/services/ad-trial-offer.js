'use strict';

const { normalizePhone } = require('./customer-identity');
const { fmt } = require('./order-pricing');
const { isPurchasedEggTray } = require('./quantity-pricing');
const { resolveCoveredPlace } = require('./delivery-coverage');

const FLOORS = { M: 6500, L: 7500 };
const PREFIX = 'ad_trial:';
const textOf = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const gradeOfSku = sku => /^DR-EGG-V2-(M|L)-30-(?:MIXTO|CAFE)$/.exec(sku || '')?.[1];
const isObjection = message => /\b(?:car[oa]s?|costos[oa]s?|muy (?:alto|elevado)|fuera de (?:mi )?presupuesto|se me va del presupuesto)\b/.test(textOf(message))
  && !/\b(?:no (?:es|esta|estan|son|me parecio|me parece)|nada)\s+car[oa]s?\b/.test(textOf(message));
const gradesIn = message => [...new Set((textOf(message).match(/\b(?:m|l|xl|jumbo|segunda|primera|super extra|extra)\b/g) || [])
  .map(grade => ({ segunda: 'M', primera: 'L', extra: 'XL', 'super extra': 'JUMBO' })[grade] || grade.toUpperCase()))];

function proposedAmount(message) {
  const text = textOf(message).trim();
  if (/\b(?:no|hasta|entre)\b|\d\s*(?:a|o|[-–])\s*\d/.test(text)) return null;
  const matches = [...text.matchAll(/(?:\$\s*)?\b(\d{1,2}(?:[,.]\d{1,2})?\s*(?:mil|lucas?)\b|\d{1,2}[.,]\d{3}\b|\d{4,5}\b)/g)];
  if (matches.length !== 1) return null;
  const raw = matches[0][1];
  const amount = /mil|luca/.test(raw)
    ? Math.round(parseFloat(raw.replace(',', '.')) * 1000)
    : Number(raw.replace(/\D/g, ''));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

function activeTrays(prices, grade) {
  return (prices?.offers || []).filter(product => gradeOfSku(product.sku) === grade
    && prices.specialPrices[product.id]?.totals?.length >= 2);
}

function offerText(offer) {
  return `Para probar, 1 bandeja ${offer.grade} por ${fmt(offer.unit_price)} o 2 por ${fmt(offer.pair_price)}, con despacho gratis dentro de cobertura. Es por única vez. ¿Prefiere una o dos?`;
}

function quoteFor(prices, grade, proposed) {
  const tray = activeTrays(prices, grade)[0];
  if (!tray) return null;
  const [single, pair] = prices.specialPrices[tray.id].totals;
  const unit = Math.min(single, Math.max(FLOORS[grade], proposed));
  return { grade, unit_price: unit, pair_price: Math.min(pair, unit * 2) };
}

async function turn(pool, { orgId, conversationId, phone, message, history, prices }) {
  phone = normalizePhone(phone);
  if (!/^569\d{8}$/.test(phone || '')) return {};
  const { rows: [saved] } = await pool.query(
    'SELECT * FROM ad_trial_offers WHERE organization_id = $1 AND phone = $2', [orgId, phone]);
  const last = history.findLast(entry => entry.direction === 'outbound');
  const pending = last?.sent_by === 'ai' && String(last.prompt_version || '').startsWith(PREFIX)
    ? last.prompt_version.slice(PREFIX.length) : '';
  const explicit = gradesIn(message);
  const objection = isObjection(message);
  const waiting = pending === 'grade' || pending.startsWith('price:');
  const respond = (response, version) => ({ response, promptVersion: PREFIX + version });
  if (saved?.redeemed_order_id != null) {
    return objection || waiting ? respond('La oferta de prueba ya fue usada. Puedo cotizarle al precio vigente.', 'used') : {};
  }
  if (saved) {
    if (pending === 'offer' && /^(?:si|dale|ok|perfecto)[.! ]*$/.test(textOf(message))) {
      return { ...respond('¿Prefiere una o dos bandejas?', 'offer'), offer: saved };
    }
    const asksPrice = /\b(?:precio|valor|cuanto|sale|cuesta)\b/.test(textOf(message))
      && !/\b(?:caja|cajas|tres|[3-9] bandejas|queso|manjar|aceitunas)\b/.test(textOf(message))
      && (!explicit.length || explicit.every(grade => grade === saved.grade));
    return { offer: saved, ...((objection || asksPrice) && activeTrays(prices, saved.grade).length
      ? respond(offerText(saved), 'offer') : {}) };
  }
  if (!objection && !waiting) return {};
  if (/\b(?:no gracias|ya compre|otro dia|mas adelante|no quiero)\b/.test(textOf(message))) return {};
  if (waiting && /\b(?:cajas?|180|120|compra al por mayor)\b/.test(textOf(message))) return {};
  const mentioned = explicit.length ? explicit : gradesIn(last?.content?.split('¿')[0]);
  const grade = explicit.length
    ? (explicit.length === 1 ? explicit[0] : null)
    : pending.startsWith('price:') ? pending.slice(6) : mentioned.length === 1 ? mentioned[0] : null;
  const available = Object.keys(FLOORS).filter(g => activeTrays(prices, g).length);
  if (!available.length) return {};
  if (!available.includes(grade)) {
    return respond(`Para la oferta de prueba tenemos ${available.join(' y ')}. ¿Cuál prefiere?`, 'grade');
  }
  const proposed = waiting ? proposedAmount(message) : null;
  if (!proposed) return respond(`¿A qué precio compraría una bandeja ${grade} para probar nuestros huevos?`, 'price:' + grade);
  const offer = quoteFor(prices, grade, proposed);
  const { rows: [record] } = await pool.query(
    `INSERT INTO ad_trial_offers (organization_id, phone, conversation_id, grade, unit_price, pair_price)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (organization_id, phone) DO UPDATE SET conversation_id = ad_trial_offers.conversation_id
       WHERE ad_trial_offers.redeemed_order_id IS NULL
     RETURNING *`, [orgId, phone, conversationId, offer.grade, offer.unit_price, offer.pair_price]);
  if (!record) return respond('La oferta de prueba ya fue usada. Puedo cotizarle al precio vigente.', 'used');
  return { ...respond(offerText(record), 'offer'), offer: record };
}

function applyQuote(quote, products, offer, draft, zone) {
  if (!offer || draft.editing_order_id || draft.fulfillment_mode === 'pickup' || quote.discountAmount
    || quote.items.some(item => item.free_gift || item.promotion_offer)) return quote;
  if (!resolveCoveredPlace(draft.city, zone)) return quote;
  const onlyGrade = new Set(products.filter(product => gradeOfSku(product.sku) === offer.grade).map(product => String(product.id)));
  const isTarget = item => item.matched && !item.locked_quote && onlyGrade.has(String(item.product_id));
  const trayCount = quote.items.filter(isPurchasedEggTray).reduce((sum, item) => sum + Number(item.quantity), 0);
  const selected = quote.items.filter(isTarget);
  const quantity = selected.reduce((sum, item) => sum + Number(item.quantity), 0);
  if (![1, 2].includes(quantity) || trayCount > 2) return quote;
  const priorTotal = selected.reduce((sum, item) => sum + item.quantity * item.price, 0);
  const agreed = Math.min(priorTotal, Number(quantity === 1 ? offer.unit_price : offer.pair_price));
  const total = Math.round(quote.total - priorTotal + agreed);
  return { ...quote, items: quote.items.map(item => isTarget(item)
    ? { ...item, price: agreed / quantity, unit_source: 'promocion_cantidad' } : item),
  subtotal: Math.round(quote.subtotal - priorTotal + agreed), total, productsTotal: total, deliveryFee: 0,
  trialOfferPhone: offer.phone };
}

async function redeem(client, orgId, phone, orderId) {
  const { rowCount } = await client.query(
    `UPDATE ad_trial_offers SET redeemed_order_id = $3, redeemed_at = NOW()
      WHERE organization_id = $1 AND phone = $2 AND redeemed_order_id IS NULL`,
    [orgId, normalizePhone(phone), orderId]);
  if (rowCount !== 1) throw Object.assign(new Error('La oferta de prueba ya fue usada o el teléfono cambió.'), { code: 'AD_TRIAL_UNAVAILABLE' });
}

module.exports = { turn, applyQuote, redeem, proposedAmount, quoteFor };
