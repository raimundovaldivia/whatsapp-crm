'use strict';

/**
 * campaign-offers.js — reglas puras de ofertas personales enviadas por texto libre.
 *
 * Sin efectos externos: no toca base de datos, WhatsApp ni IA. El llamador
 * persiste el resultado. Reglas acordadas:
 *  - Vale la última oferta enviada a un cliente; al enviar una nueva, las
 *    anteriores pendientes quedan `superseded`.
 *  - Alcance por defecto explícito: todas las unidades del producto ofrecido,
 *    salvo que el campo `scope` indique un tope.
 *  - Para crear un pedido nuevo la oferta debe estar `sent` y dentro de vigencia.
 *  - Cancelar un pedido canjeado devuelve la oferta a `sent` solo si sigue vigente;
 *    si no, queda `expired`.
 *  - Un problema de despacho no cambia la oferta: el pedido conserva el precio.
 *  - Una oferta incompleta no puede enviarse: se devuelve la lista de campos faltantes
 *    para completarlos manualmente en la app.
 */

const campaignShipping = require('./campaign-shipping');
const { isPurchasedEggTray } = require('./quantity-pricing');

const combos = require('./campaign-combos');

const REQUIRED_FIELDS = ['product_id', 'offer_price', 'expires_at', 'scope', 'recipients'];

// Dates without an offset are business dates/times in Chile, never server-local
// midnight. A date alone remains valid through that business day's end.
function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const local = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw);
  const day = raw.slice(0, 10);
  if (!require('./business-date').isValidISODate(day)) return null;
  if (!local) {
    if (!/T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const [year, month, date] = day.split('-').map(Number);
  const hour = local[2] == null ? 23 : Number(local[2]);
  const minute = local[3] == null ? 59 : Number(local[3]);
  const second = local[2] == null ? 59 : Number(local[4] || 0);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const target = Date.UTC(year, month - 1, date, hour, minute, second);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const localStamp = ms => {
    const p = Object.fromEntries(formatter.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  };
  let instant = target;
  for (let i = 0; i < 3; i++) instant += target - localStamp(instant);
  // Reject a local hour that does not exist during a daylight-saving transition.
  if (localStamp(instant) !== target) return null;
  return new Date(instant + (local[2] == null ? 999 : 0));
}

function offerProductIds(offer = {}) {
  const combo = combos.groupsOf(offer);
  if (combo) return combos.productIds(combo);
  return Array.isArray(offer.scope?.product_ids)
    ? offer.scope.product_ids
    : offer.product_id ? [String(offer.product_id)] : [];
}

function hasOfferConflicts(offers) {
  return offers.some((offer, index) => offers.slice(index + 1).some(other => {
    if (combos.groupsOf(offer) && combos.groupsOf(other)) {
      const name = combos.comboNameKey(offer);
      return name !== '' && name === combos.comboNameKey(other);
    }
    const left = offer.scope?.shipping;
    const right = other.scope?.shipping;
    if (Boolean(combos.groupsOf(offer)) !== Boolean(combos.groupsOf(other)) && left?.max_units != null
      && ['max_units', 'city', 'fee', 'free_from_units'].every(key => left[key] === right?.[key])) return false;
    const ids = offerProductIds(other);
    return offerProductIds(offer).some(id => ids.includes(id));
  }));
}

function eggOfferVariant(title) {
  const text = String(title || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /^huevos (m|l|xl|jumbo) (blancos|cafes|mixtos) · (bandeja|caja) de ([1-9]\d*)$/.exec(text);
}

function validateScope(scope) {
  const { min_units: minimum, cap_units: cap, shipping } = scope || {};
  if (shipping != null && !campaignShipping.parse(shipping)) {
    return 'El despacho de campaña requiere un costo válido y un mínimo de 2 bandejas para despacho gratis';
  }
  if (minimum != null && (!Number.isSafeInteger(minimum) || minimum < 1)) {
    return 'La compra mínima debe ser un entero mayor que cero';
  }
  if (minimum != null && cap != null && minimum > cap) {
    return 'La compra mínima no puede superar el tope por cliente';
  }
  if (Array.isArray(scope?.product_ids)) {
    const ids = scope.product_ids;
    if (ids.length < 2 || ids.length > 3 || ids.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id))
      || new Set(ids).size !== ids.length || (scope.cap_units != null && (!Number.isSafeInteger(scope.cap_units) || scope.cap_units < 1))) {
      return 'Los colores o el tope de la oferta no son válidos';
    }
    return null;
  }
  if (scope === 'all_units') return null;
  if ((Number.isSafeInteger(cap) && cap > 0) || (cap == null && (minimum != null || shipping != null))) return null;
  return 'Indica un mínimo o un tope válido para la oferta';
}

/**
 * @param {object} fields  campos extraídos de la instrucción (pueden faltar)
 * @param {{catalog: Array<{product_id, title, available, unit_cost?, min_margin_pct?}>, now?: Date}} opts
 * @returns {{ok: boolean, missing: string[], errors: string[]}}
 */
function validateOfferDraft(fields = {}, { catalog = [], now = new Date() } = {}) {
  const missing = REQUIRED_FIELDS.filter(key => {
    const value = fields[key];
    if (value === undefined || value === null || value === '') return true;
    if (Array.isArray(value)) return value.length === 0;
    return false;
  });
  const errors = [];
  const warnings = [];

  const combo = combos.groupsOf(fields);
  if (combo) {
    const { shipping, ...comboScope } = fields.scope;
    const result = combos.validate({ ...fields, scope: comboScope }, catalog);
    if (shipping != null) {
      const ids = offerProductIds(fields);
      const actualTrays = new Set(catalog.filter(product => ids.includes(String(product.product_id))
        && isPurchasedEggTray({ title: product.title, quantity: 1 })).map(product => String(product.product_id)));
      const suppliedTrays = shipping.tray_product_ids;
      if (!campaignShipping.parse(shipping) || !Array.isArray(suppliedTrays) || !actualTrays.size
        || suppliedTrays.length !== actualTrays.size || new Set(suppliedTrays).size !== actualTrays.size
        || suppliedTrays.some(id => !actualTrays.has(id))) {
        errors.push('Indica exactamente las bandejas de huevos del combo para el despacho de campaña.');
      }
    }
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    if (warnings.length && fields.margin_confirmed !== true) missing.push('margin_confirmed');
  } else if (!missing.includes('product_id')) {
    const ids = offerProductIds(fields);
    const grouped = Array.isArray(fields.scope?.product_ids);
    const matches = ids.map(id => catalog.find(p => p.available !== false && String(p.product_id) === id
      && (!grouped || p.stock == null || Number(p.stock) === -1 || Number(p.stock) > 0)));
    if (!matches.length || matches.some(p => !p)) errors.push(grouped ? 'Cada producto de la oferta debe estar disponible' : 'product_id debe corresponder a exactamente un producto disponible');
    else {
      if (fields.scope?.shipping != null && matches.some(p => !isPurchasedEggTray({ title: p.title, quantity: 1 }))) {
        errors.push('El despacho de campaña solo admite ofertas de bandejas de huevos');
      }
      if (grouped) {
        const variants = matches.map(p => eggOfferVariant(p.title));
        const format = v => [v[1], v[3], v[4]].join(':');
        if (!ids.includes(String(fields.product_id)) || variants.some(v => !v)
          || new Set(variants.map(v => v?.[2])).size !== ids.length
          || variants.some(v => v && variants[0] && format(v) !== format(variants[0]))
          || matches.some(p => Boolean(p.is_business) !== Boolean(matches[0].is_business))) {
          errors.push('Selecciona colores distintos del mismo calibre, formato y tipo de cliente');
        }
      }
      if (!missing.includes('offer_price')) {
        const price = Number(fields.offer_price);
        if (!Number.isSafeInteger(price) || price <= 0) errors.push('offer_price debe ser un entero mayor que cero');
        else for (const product of matches) {
          if (product.unit_cost != null && product.min_margin_pct != null) {
            const floor = Math.ceil(Number(product.unit_cost) * (1 + Number(product.min_margin_pct) / 100));
            if (price < floor) errors.push(`${product.title}: offer_price ${price} está bajo el mínimo con margen (${floor})`);
          } else {
            warnings.push(`margen sin verificar: ${product.title} no tiene costo o margen mínimo`);
            if (fields.margin_confirmed !== true && !missing.includes('margin_confirmed')) missing.push('margin_confirmed');
          }
        }
      }
    }
  }

  if (!missing.includes('expires_at')) {
    const expires = toDate(fields.expires_at);
    if (!expires) errors.push('expires_at debe ser una fecha válida');
    else if (expires.getTime() <= now.getTime()) errors.push('expires_at ya pasó');
  }

  if (!combo && !missing.includes('scope')) {
    const scopeError = validateScope(fields.scope);
    if (scopeError) errors.push(scopeError);
  }

  return { ok: missing.length === 0 && errors.length === 0, missing, errors, warnings };
}

const isExpired = (offer, now) => {
  const expires = toDate(offer.expires_at);
  return !expires || expires.getTime() <= now.getTime();
};

/** Marca como `superseded` las ofertas pendientes anteriores al envío de una nueva. */
function supersedePending(offers, now = new Date()) {
  return offers.map(o => (o.status === 'sent' ? { ...o, status: 'superseded', superseded_at: now.toISOString() } : o));
}

/**
 * La última oferta enviada decide. Si es la última y está vigente y `sent`,
 * es la oferta usable para un pedido nuevo; en cualquier otro caso no hay oferta.
 */
function activeOfferForNewOrder(offers, now = new Date()) {
  const latest = [...offers]
    .filter(o => o.status !== 'failed')
    .sort((a, b) => new Date(b.sent_at || b.created_at) - new Date(a.sent_at || a.created_at))[0];
  if (!latest || latest.status !== 'sent' || isExpired(latest, now)) return null;
  return latest;
}

/** Aplica el precio de la oferta a las líneas del pedido del mismo producto (todas las unidades o hasta el tope). */
function applyOfferToItems(items, offer, orderId = null, now = new Date()) {
  const usableNew = offer && offer.status === 'sent' && !isExpired(offer, now);
  const usableForThisOrder = offer && offer.status === 'redeemed' && offer.redeemed_order_id === orderId;
  if (!usableNew && !usableForThisOrder) return { items, applied: false };
  const cap = offer.scope && typeof offer.scope === 'object' ? offer.scope.cap_units : null;
  const ids = offerProductIds(offer);
  const eligibleUnits = items.reduce((sum, item) => {
    const quantity = Number(item.quantity);
    return ids.includes(String(item.product_id)) && !item.free_gift && quantity > 0 ? sum + quantity : sum;
  }, 0);
  if (eligibleUnits < (offer.scope?.min_units ?? 1)) return { items, applied: false };
  let remaining = cap ?? Infinity;
  const next = [];
  for (const item of items) {
    const quantity = Number(item.quantity) || 0;
    if (!ids.includes(String(item.product_id)) || item.free_gift || remaining <= 0 || quantity <= 0) { next.push(item); continue; }
    const units = Math.min(quantity, remaining);
    remaining -= units;
    next.push({ ...item, quantity: units, price: Number(offer.offer_price), unit_price: Number(offer.offer_price), offer_id: offer.id, offer_units: units, offer_applied: true });
    // Tope parcial: el resto del pedido vuelve al precio normal.
    if (units < quantity) next.push({ ...item, quantity: quantity - units });
  }
  return { items: next, applied: next.some(i => i.offer_applied) };
}

/** Pasa la oferta a `redeemed` al crear un pedido con ella. */
function redeem(offer, orderId, now = new Date()) {
  if (!(offer.status === 'sent' && !isExpired(offer, now))) throw new Error('La oferta no está disponible para un pedido nuevo');
  return { ...offer, status: 'redeemed', redeemed_order_id: orderId, redeemed_at: now.toISOString() };
}

/** Cancelar el pedido canjeado: vuelve a `sent` solo si la vigencia aún corresponde. */
function onOrderCancelled(offer, now = new Date()) {
  if (offer.status !== 'redeemed') return offer;
  const next = isExpired(offer, now) ? 'expired' : 'sent';
  return { ...offer, status: next, redeemed_order_id: null, redeemed_at: null };
}

/** Problema de despacho: la oferta sigue asociada al pedido aunque haya vencido. */
function onDispatchProblem(offer) {
  return offer;
}

/** Marca como `expired` las ofertas enviadas cuya vigencia ya pasó. */
function expireDue(offers, now = new Date()) {
  return offers.map(o => (o.status === 'sent' && isExpired(o, now) ? { ...o, status: 'expired' } : o));
}

/**
 * Convierte la oferta vigente al formato de promoción que ya usa el bot
 * (specialPrices por producto), para que el precio se aplique por el mismo
 * camino que las promociones de plantilla. Sin tope: unitPrice para cualquier
 * cantidad. Con tope: precios exactos hasta el tope; sobre el tope, catálogo.
 */
const TEMPLATE = 'oferta_personal_campana';

function usesGroupPricing(offer) {
  const scope = offer.scope;
  return combos.groupsOf(offer) != null || Array.isArray(scope?.product_ids) || scope?.min_units != null
    || scope?.cap_units != null || campaignShipping.parse(scope?.shipping) != null;
}

function toPromotionContext(offer, now = new Date()) {
  if (!offer || combos.groupsOf(offer) || offer.product_id == null || offer.offer_price == null) return null;
  const ids = offerProductIds(offer);
  const grouped = Array.isArray(offer.scope?.product_ids);
  const price = Number(offer.offer_price);
  const cap = offer.scope && typeof offer.scope === 'object' ? offer.scope.cap_units : null;
  const minimum = offer.scope?.min_units ?? null;
  const shipping = campaignShipping.parse(offer.scope?.shipping);
  const useGroupPricing = usesGroupPricing(offer);
  const expiresAt = toDate(offer.expires_at)?.toISOString() || null;
  const active = offer.status === 'sent' && !isExpired(offer, now);
  return {
    templateName: TEMPLATE,
    offerId: offer.id ?? null,
    ...(active && shipping && offer.id != null ? {
      campaignShippingOffers: [{ offerId: offer.id, messageId: offer.message_id, rule: shipping }],
    } : {}),
    body: '',
    offers: ids.map(key => ({ units: null, quantity: cap || null, descriptor: key,
      label: offer.product_titles?.[key] || offer.product_title || key, price, named: true, direct: true,
      productId: key,
      ...(useGroupPricing ? { campaignGroupId: offer.id, sharedCap: cap, minimumUnits: minimum, combinesColors: grouped } : {}),
    })),
    discountPct: 0,
    categoryDiscounts: [],
    secondUnitDiscounts: [],
    freeGift: null,
    specialPrices: Object.fromEntries(ids.map(key => [key, useGroupPricing
      ? { campaignGroup: { id: offer.id, cap, price, minimum } }
      : { unitPrice: price, campaignUnitPrice: true }])),
    sentDay: null,
    validUntil: expiresAt ? expiresAt.slice(0, 10) : null,
    validOnlyToday: false,
    deliveryWeekOnly: false,
    freeShippingMin: 0,
    orderCutoffOnlyToday: false,
    usesDefaultValidity: false,
    expiresAt,
    cutoff: null,
    sameDayConditional: false,
    stockConditional: false,
    active,
  };
}

const isExpiredOffer = (offer, now = new Date()) => isExpired(offer, now);

/** Varias ofertas vigentes (una por producto) como un solo contexto de precios. */
function toPromotionContextMany(offers, now = new Date()) {
  const contexts = (offers || []).map(o => toPromotionContext(o, now)).filter(Boolean);
  if (!contexts.length) return null;
  return {
    ...contexts[0],
    offerId: null,
    offerIds: contexts.map(c => c.offerId),
    campaignShippingOffers: contexts.flatMap(c => c.campaignShippingOffers ?? []),
    offers: contexts.flatMap(c => c.offers),
    specialPrices: Object.assign({}, ...contexts.map(c => c.specialPrices)),
    active: contexts.some(c => c.active),
  };
}

/** Lista de ofertas de un destinatario: `offers` (varias) o `offer` (una, compatibilidad). */
function offerListFrom(item) {
  if (Array.isArray(item?.offers)) return item.offers.filter(Boolean);
  return item?.offer ? [item.offer] : [];
}

function offerCatalogForAudience(catalog, audience) {
  if (audience === 'all') return catalog;
  return catalog.filter(product => (product.is_business === true) === (audience === 'empresa'));
}

module.exports = {
  TEMPLATE, usesGroupPricing,
  offerCatalogForAudience,
  offerProductIds,
  hasOfferConflicts,
  offerExpiryDate: toDate,
  offerListFrom,
  toPromotionContextMany,
  isExpiredOffer,
  REQUIRED_FIELDS,
  validateOfferDraft,
  supersedePending,
  activeOfferForNewOrder,
  applyOfferToItems,
  redeem,
  onOrderCancelled,
  onDispatchProblem,
  expireDue,
  toPromotionContext,
};
