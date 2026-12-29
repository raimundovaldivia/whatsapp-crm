/**
 * order-pricing.js — Carrito multi-producto con precios desde el catálogo
 *
 * POR QUÉ EXISTE
 * Antes el pedido tenía UN producto (product_name + quantity) y el precio lo
 * "extraía" el modelo de la conversación: si nadie lo mencionó, el total
 * quedaba en null; los descuentos que el bot prometía nunca se aplicaban.
 *
 * Ahora el borrador lleva `items: [{ product_name, quantity }]`, cada ítem se
 * resuelve contra el catálogo real (producto o variante), el precio unitario
 * sale de la DB (precio especial del contacto > precio por volumen > precio
 * de lista) y el total se calcula acá, en código, con el descuento acordado.
 *
 * El modelo sigue decidiendo QUÉ pidió el cliente; nunca CUÁNTO cuesta.
 */

const MAX_DISCOUNT_PCT = 10;

// ─── Normalización de texto ──────────────────────────────────────────────────

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')   // sin acentos
    .replace(/[^a-z0-9ñ\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'de', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'con', 'para', 'por', 'del', 'al', 'x',
  // números en palabras: la cantidad va aparte, no es parte del nombre
  'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'docena', 'media', 'par',
  'quiero', 'pedir', 'mandame', 'mandar', 'porfa', 'favor',
]);

// Singular tosco: bandejas → bandeja, huevos → huevo, cajas → caja
function stem(t) {
  if(t==='cafes')return 'cafe';
  if (t.length > 4 && t.endsWith('es') && !/[aeiou]es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s')) return t.slice(0, -1);
  return t;
}

function tokens(s) {
  return norm(s).split(' ').filter(t => t && !STOPWORDS.has(t)).map(stem);
}

const PACKAGE_TOKENS = new Set(['caja', 'bandeja']);

function explicitPackageType(value) {
  const text = norm(value);
  if (/\bcaja\b/.test(text)) return 'caja';
  if (/\bbandeja\b/.test(text)) return 'bandeja';
  return null;
}

function boxUnits(text) {
  const match = text.match(/\bcaja\s+(?:(?:m|l|xl|jumbo|extra|super extra)\s+)?(?:de\s+)?(\d{2,3})\b/)
    || text.match(/\b(\d{2,3})\s*(?:huevos?|unidades?)\b/);
  return match ? Number(match[1]) : null;
}

function candidatePackageType(candidate) {
  const explicit = explicitPackageType(candidate?.title);
  if (explicit) return explicit;

  // Los nombres históricos de cajas de Diez Ríos no siempre incluían la
  // palabra "caja", pero sí la presentación completa de 100 o 180 huevos.
  // Una bandeja actual siempre la declara en su título, así que no se infiere
  // una caja a partir de cantidades pequeñas o promociones agrupadas.
  const title = norm(candidate?.title);
  const units = [...title.matchAll(/\b(\d{2,3})\s*(?:huevos?|unidades?)\b/g)]
    .map(match => Number(match[1]));
  if (units.some(amount => amount >= 100)) return 'caja';
  return null;
}

// ─── Catálogo plano ──────────────────────────────────────────────────────────

/**
 * Convierte los productos del pipeline (Shopify raw_json o tabla products) en
 * una lista plana de candidatos: un candidato por variante real, o uno por
 * producto si no tiene variantes.
 *
 * @returns {Array<{key, product_id, variant_id, title, price, bulk_price, bulk_min_qty, available}>}
 */
function flattenCatalog(products = []) {
  const out = [];
  for (const p of products) {
    if (!p) continue;
    const realVariants = (p.variants || []).filter(v => v && v.title && norm(v.title) !== 'default title');
    if (realVariants.length) {
      for (const v of realVariants) {
        out.push({
          key:          `${p.id}:${v.id}`,
          product_id:   p.id != null ? String(p.id) : null,
          variant_id:   v.id != null ? String(v.id) : null,
          title:        `${p.title} ${v.title}`.trim(),
          product_title: p.title,
          variant_title: v.title,
          price:        Number(v.price) || Number(p.priceMin) || Number(p.price) || 0,
          bulk_price:   null,
          bulk_min_qty: null,
          available:    v.available !== false && v.stock !== 0,
        });
      }
    } else {
      out.push({
        key:          String(p.id),
        product_id:   p.id != null ? String(p.id) : null,
        variant_id:   null,
        title:        p.title,
        product_title: p.title,
        variant_title: null,
        price:        Number(p.priceMin) || Number(p.price) || 0,
        bulk_price:   p.bulk_price != null ? Number(p.bulk_price) : (p.bulkPrice != null ? Number(p.bulkPrice) : null),
        bulk_min_qty: p.bulk_min_qty != null ? Number(p.bulk_min_qty) : (p.bulkMinQty != null ? Number(p.bulkMinQty) : null),
        quantity_prices: p.quantity_prices, box_size: p.box_size, units_per_tray: p.units_per_tray,
        available:    p.available !== false,
      });
    }
  }
  return out;
}

// ─── Matching ────────────────────────────────────────────────────────────────

/**
 * Busca el candidato del catálogo que mejor corresponde a un nombre libre
 * ("bandeja 30 huevos xl", "la XL", "caja de 180").
 *
 * Estrategia, de más a menos estricta:
 *  1. Título normalizado idéntico.
 *  2. Uno contiene al otro.
 *  3. Mayor solapamiento de tokens (Jaccard sobre tokens), mínimo 0.5.
 *
 * @returns {{ candidate, score } | null}
 */
function matchProduct(name, catalog) {
  const q = norm(name);
  if (!q || !catalog?.length) return null;

  const requestedPackage = explicitPackageType(q);
  if (requestedPackage === 'caja') {
    const boxCandidates = catalog.filter(c => c.box_size && c.quantity_prices?.length);
    const requestedUnits = q.match(/\b(\d{2,3})\b/);
    const requestedSuper = /\bsuper\b/.test(q);
    const requestedExtra = /\bextra\b/.test(q);
    const matches = boxCandidates.filter(c =>
      (requestedUnits ? Number(requestedUnits[1]) === c.box_size * c.units_per_tray : requestedExtra) &&
      (!requestedExtra || /\bsuper\b/.test(norm(c.title)) === requestedSuper));
    if (matches.length === 1) return { candidate: matches[0], score: 1, quantityMultiplier: matches[0].box_size };
  }
  let candidates = requestedPackage
    ? catalog.filter(candidate => candidatePackageType(candidate) === requestedPackage)
    : catalog;
  // "Caja" y "bandeja" son presentaciones distintas. Si el catálogo no
  // contiene el formato pedido, no se permite que la similitud de calibre o
  // cantidad lo convierta silenciosamente en el otro formato.
  if (!candidates.length) return null;

  if (requestedPackage === 'caja') {
    // "La caja" no identifica una presentación: para Diez Ríos la cantidad
    // de huevos es el dato que distingue el formato. No se deduce del calibre,
    // del historial ni de un número que podría ser un precio.
    const requestedUnits = boxUnits(q);
    if (!requestedUnits) return null;
    candidates = candidates.filter(candidate => boxUnits(norm(candidate.title)) === requestedUnits);
    if (!candidates.length) return null;
  }

  // 1. exacto
  const exact = candidates.find(c => norm(c.title) === q);
  if (exact) return { candidate: exact, score: 1 };

  // 2a. El título cabe dentro de lo que dijo el cliente → específico, sin ambigüedad
  //     ("quiero huevos xl bandeja 30 porfa" contiene "huevos xl bandeja 30")
  const titleInQuery = candidates
    .filter(c => { const t = norm(c.title); return t && q.includes(t); })
    .sort((a, b) => norm(b.title).length - norm(a.title).length);
  if (titleInQuery.length) return { candidate: titleInQuery[0], score: 0.95 };

  // 2b. Lo que dijo cabe dentro de varios títulos ("huevos xl" → Bandeja 30 / Caja 180)
  //     → hay que preguntar, no adivinar. Se devuelve el más corto como
  //     candidato pero marcado como ambiguo con las alternativas.
  const queryInTitle = candidates
    .filter(c => { const t = norm(c.title); return t && t.includes(q); })
    .sort((a, b) => norm(a.title).length - norm(b.title).length);
  if (queryInTitle.length === 1) return { candidate: queryInTitle[0], score: 0.9 };
  if (queryInTitle.length > 1) {
    return { candidate: queryInTitle[0], score: 0.6, ambiguous: true, alternatives: queryInTitle.map(c => c.title) };
  }

  // 3. tokens
  const qt = new Set(tokens(name).filter(token => !PACKAGE_TOKENS.has(token)));
  if (!qt.size) return null;
  let best = null;
  let ties = [];
  for (const c of candidates) {
    const ct = new Set(tokens(c.title).filter(token => !PACKAGE_TOKENS.has(token)));
    if (!ct.size) continue;
    let inter = 0;
    for (const t of qt) if (ct.has(t)) inter++;
    const union = new Set([...qt, ...ct]).size;
    const jaccard = inter / union;
    // Bonus si todos los tokens de la consulta están en el título (consulta corta: "xl", "caja 180")
    const coverage = inter / qt.size;
    const score = Math.max(jaccard, coverage * 0.75);
    if (score >= 0.5 && (!best || score > best.score)) { best = { candidate: c, score }; ties = [c.title]; }
    else if(best && Math.abs(score-best.score)<0.000001) ties.push(c.title);
  }
  if(best && ties.length>1 && ties.every(t=>/^Huevos (M|L|XL|Jumbo) (blancos|mixtos|cafés) · Bandeja de/.test(t)))return {...best,ambiguous:true,alternatives:ties};
  return best;
}

// ─── Precios ─────────────────────────────────────────────────────────────────

/**
 * Precio unitario para un candidato y una cantidad.
 * Prioridad: precio especial del contacto > precio por volumen > lista.
 */
function unitPriceFor(candidate, qty, specialPrices = {}) {
  const productRule = specialPrices[candidate.product_id];
  const rule = productRule?.campaignUnitPrice || productRule?.campaignGroup
    ? productRule
    : specialPrices[candidate.key] ?? productRule ?? specialPrices[norm(candidate.product_title)] ?? specialPrices[norm(candidate.title)];
  const sp = rule?.campaignGroup ? rule.previousPrice : rule;
  if (sp && typeof sp === 'object') {
    const total = Number(sp.quantities?.[String(qty)]);
    if (total > 0) return { price: total / qty, source: 'promocion_cantidad' };
    if (Number(sp.unitPrice) > 0) {
      return { price: Number(sp.unitPrice), source: sp.campaignUnitPrice ? 'promocion' : 'especial' };
    }
  }
  if (sp != null && Number(sp) > 0) return { price: Number(sp), source: 'especial' };
  if (candidate.bulk_price && candidate.bulk_min_qty && qty >= candidate.bulk_min_qty) {
    return { price: Number(candidate.bulk_price), source: 'volumen' };
  }
  return { price: Number(candidate.price) || 0, source: 'lista' };
}

/**
 * Resuelve y valoriza los ítems del borrador.
 *
 * @param {Array<{product_name, quantity}>} items
 * @param {Array} products   — productos del pipeline (sin aplanar)
 * @param {object} opts      — { specialPrices: {product_id|título → precio}, discountPct, fixedDiscountAmount }
 * @returns {{ items, subtotal, discountPct, fixedDiscountAmount, discountAmount, total, unmatched: string[] }}
 */
function priceItems(items = [], products = [], opts = {}) {
  const catalog = flattenCatalog(products);
  const specialPrices = opts.specialPrices || {};
  const priced = [];
  const unmatched = [];

  for (const raw of items) {
    if (!raw) continue;
    const name = raw.product_name || raw.name || raw.title || '';
    let qty  = Math.max(1, parseInt(raw.quantity, 10) || 1);
    if (!name.trim()) continue;

    // Las promociones con presentaciones que no existen como SKU (por ejemplo
    // "60 Jumbo $23.500") llegan como una cotización cerrada. Conservar esa
    // línea exacta evita que el matcher la cambie por XL/100 unidades o que
    // pierda el precio al no encontrarla en el catálogo.
    if (raw.locked_quote && (Number(raw.price) > 0 || (raw.free_gift && Number(raw.price) === 0))) {
      priced.push({
        product_name: name, name, title: name, quantity: qty,
        price: Number(raw.price), unit_source: 'promocion', matched: true,
        locked_quote: true, promotion_offer: !!raw.promotion_offer,
        ...(raw.free_gift ? { free_gift: true } : {}),
        ...(raw.promotion_combo ? { promotion_combo: raw.promotion_combo } : {}),
        ...(raw.product_id != null ? { product_id: raw.product_id } : {}),
        ...(raw.variant_id != null ? { variant_id: raw.variant_id } : {}),
      });
      continue;
    }

    const m = matchProduct(name, catalog);
    if (!m) {
      unmatched.push(name);
      priced.push({ product_name: name, name, title: name, quantity: qty, price: Number(raw.price) || 0, unit_source: 'desconocido', matched: false });
      continue;
    }
    qty *= m.quantityMultiplier || 1;
    const { price, source } = unitPriceFor(m.candidate, qty, specialPrices);
    if (m.ambiguous) {
      // No valorizar un producto que no está claro: el agente pregunta cuál es
      unmatched.push(name);
      priced.push({ product_name: name, name, title: name, quantity: qty, price: 0, unit_source: 'ambiguo', matched: false, ambiguous: true, alternatives: m.alternatives });
      continue;
    }
    priced.push({
      product_name: m.candidate.title,
      name:         m.candidate.title,   // lo que leen CRM, app de reparto y manifiesto
      title:        m.candidate.title,
      quantity:     qty,
      price,
      unit_source:  source,
      ...(source === 'promocion' ? { promotion_offer: true } : {}),
      product_id:   m.candidate.product_id,
      variant_id:   m.candidate.variant_id,
      matched:      true,
    });
  }

  // Fusionar líneas repetidas del mismo producto (el cliente dijo "una XL" y luego "otra XL")
  const merged = [];
  for (const it of priced) {
    const k = it.product_id ? `${it.product_id}:${it.variant_id || ''}` : norm(it.name);
    const prev = merged.find(x => x._k === k);
    if (prev) { prev.quantity += it.quantity; continue; }
    merged.push({ ...it, _k: k });
  }
  merged.forEach(x => delete x._k);
  // Reprice AFTER merging: "one tray + another tray" uses the two-tray tier.
  const quantityPricing = require('./quantity-pricing');
  const scaled = quantityPricing.apply(merged, products, specialPrices);
  const combo = opts.campaignCombo;
  const combined = combo
    ? require('./campaign-combos').allocate(scaled, combo.offer, combo.choices, (item, quantity) => {
      const candidate = catalog.find(p => String(p.product_id) === String(item.product_id)
        && String(p.variant_id || '') === String(item.variant_id || ''));
      const { price, source } = unitPriceFor(candidate, quantity, specialPrices);
      return quantityPricing.apply([{ ...item, quantity, price, unit_source: source }], products, specialPrices);
    })
    : scaled;
  const eligibleGroup = item => item.matched && !item.locked_quote && !item.free_gift && item.campaign_group_id == null
    ? specialPrices[item.product_id]?.campaignGroup : null;
  const quantityByGroup = new Map();
  for (const item of combined) {
    const group = eligibleGroup(item);
    if (group) quantityByGroup.set(group.id, (quantityByGroup.get(group.id) ?? 0) + item.quantity);
  }
  const remainingByGroup = new Map();
  const allocated = combined.flatMap(item => {
    const group = eligibleGroup(item);
    if (!group || quantityByGroup.get(group.id) < (group.minimum ?? 1)) return [item];
    const remaining = remainingByGroup.get(group.id) ?? group.cap ?? Infinity;
    const units = Math.min(remaining, item.quantity);
    if (units <= 0) return [item];
    remainingByGroup.set(group.id, remaining - units);
    const promoted = { ...item, quantity: units, price: group.price,
      campaign_group_id: group.id, unit_source: 'promocion', promotion_offer: true };
    if (units === item.quantity) return [promoted];
    const ordinary = { ...item, quantity: item.quantity - units };
    const candidate = catalog.find(p => String(p.product_id) === String(item.product_id)
      && String(p.variant_id || '') === String(item.variant_id || ''));
    if (candidate) {
      const { price, source } = unitPriceFor(candidate, ordinary.quantity, specialPrices);
      ordinary.price = price;
      ordinary.unit_source = source;
    }
    return [promoted, ...quantityPricing.apply([ordinary], products, specialPrices)];
  });
  const customerPriced = opts.campaignDiscounts?.length && opts.customerPricing?.enabled
    ? require('./xl-welcome-pricing').apply(allocated, opts.customerPricing)
    : allocated;
  const holidayTrayIds = new Set((opts.campaignDiscounts || []).filter(rule => rule.perTray)
    .flatMap(rule => rule.productIds || []));
  const campaignBase = customerPriced.map(item => {
    if (!holidayTrayIds.has(String(item.product_id)) || item.quantity === 1 || item.locked_quote
        || item.free_gift || item.promotion_offer || item.campaign_group_id != null) return item;
    const candidate = catalog.find(product => String(product.product_id) === String(item.product_id)
      && String(product.variant_id || '') === String(item.variant_id || ''));
    if (!candidate) return item;
    // Use the same base as the single-tray price advertised in the menu.
    const { price, source } = unitPriceFor(candidate, 1, specialPrices);
    const single = { ...item, quantity: 1, price, unit_source: source };
    const [base] = require('./xl-welcome-pricing').apply(
      quantityPricing.apply([single], products, specialPrices), opts.customerPricing,
    );
    return { ...item, price: base.price };
  });
  const discounted = require('./campaign-offers').applyCampaignDiscounts(campaignBase, opts.campaignDiscounts);
  merged.splice(0, merged.length, ...discounted);

  const subtotal = merged.reduce((s, it) => s + it.price * it.quantity, 0);
  const categoryDiscounts = Array.isArray(opts.categoryDiscounts) ? opts.categoryDiscounts : [];
  const secondUnitDiscounts = Array.isArray(opts.secondUnitDiscounts) ? opts.secondUnitDiscounts : [];
  let categoryDiscountAmount = 0;
  for (const item of merged) {
    const itemName = norm(item.name);
    const rule = categoryDiscounts.find(candidate => {
      const targetTokens = tokens(candidate.target);
      return targetTokens.length > 0 && targetTokens.some(token => itemName.includes(token));
    });
    if (!rule) continue;
    const pct = Math.min(100, Math.max(0, Number(rule.pct) || 0));
    item.promotion_discount_pct = pct;
    item.promotion_discount_amount = Math.round(item.price * item.quantity * pct / 100);
    categoryDiscountAmount += item.promotion_discount_amount;
  }
  let secondUnitDiscountAmount = 0;
  for (const item of merged) {
    const itemName = norm(item.name);
    const rule = secondUnitDiscounts.find(candidate => {
      const targetTokens = tokens(candidate.target);
      const packTokens = tokens(candidate.packSize);
      return targetTokens.some(token => itemName.includes(token))
        && (packTokens.length === 0 || packTokens.every(token => itemName.includes(token)));
    });
    if (!rule || item.quantity < (rule.minQty || 2)) continue;
    const pairs = Math.floor(item.quantity / 2);
    const pct = Math.min(100, Math.max(0, Number(rule.pct) || 0));
    item.second_unit_discount_pct = pct;
    item.second_unit_discount_count = pairs;
    item.second_unit_discount_amount = Math.round(item.price * pairs * pct / 100);
    secondUnitDiscountAmount += item.second_unit_discount_amount;
  }
  const maxDiscountPct = Math.min(100, Math.max(0, Number(opts.maxDiscountPct ?? MAX_DISCOUNT_PCT) || 0));
  const discountPct = Math.min(maxDiscountPct, Math.max(0, Number(opts.discountPct) || 0));
  const itemDiscountAmount = categoryDiscountAmount + secondUnitDiscountAmount;
  const percentageDiscountAmount = Math.round((subtotal - itemDiscountAmount) * discountPct / 100);
  const fixedDiscountAmount = Math.min(
    Math.max(0, subtotal - itemDiscountAmount - percentageDiscountAmount),
    Math.max(0, Math.round(Number(opts.fixedDiscountAmount) || 0))
  );
  const discountAmount = itemDiscountAmount + percentageDiscountAmount + fixedDiscountAmount;
  const total = subtotal - discountAmount;

  return { items: merged, subtotal, discountPct, fixedDiscountAmount, categoryDiscounts, secondUnitDiscounts, discountAmount, total, unmatched };
}

// ─── Presentación ────────────────────────────────────────────────────────────

function fmt(n) { return `$${Math.round(Number(n) || 0).toLocaleString('es-CL')}`; }

/** Líneas "📦 2x Bandeja 30 XL — $24.000" para el resumen al cliente. */
function itemLines(items = []) {
  return items.map(it => `📦 ${it.quantity}x ${it.name}${it.free_gift ? ' — GRATIS 🎁' : (it.price ? ` — ${fmt(it.price * it.quantity)}` : '')}`).join('\n');
}

/** Texto para el prompt del agente de pedidos: qué hay valorizado y qué no. */
function pricingContext(pricing) {
  if (!pricing || !pricing.items?.length) return 'Aún no hay productos en el pedido.';
  const lines = pricing.items.map(it => {
    if (it.ambiguous) return `- ${it.quantity}x "${it.name}"  ⚠️ AMBIGUO: puede ser ${it.alternatives.join(' o ')} — pregunta al cliente cuál (no muestres el resumen todavía)`;
    if (!it.matched) return `- ${it.quantity}x "${it.name}"  ⚠️ NO está en el catálogo tal cual — pide al cliente que aclare cuál es (no muestres el resumen todavía)`;
    if (it.free_gift) return `- ${it.quantity}x ${it.name} = GRATIS (beneficio promocional; no cobrar)`;
    return `- ${it.quantity}x ${it.name} @ ${fmt(it.price)} c/u = ${fmt(it.price * it.quantity)}`;
  });
  const saving = campaignSavings(pricing.items);
  const out = [`Subtotal: ${fmt(pricing.subtotal)}`];
  if (saving) out.push('Descuento de campaña incluido en los precios: ' + fmt(saving));
  if (pricing.discountAmount) out.push(pricing.fixedDiscountAmount
    ? `Regalo personal aplicado: −${fmt(pricing.fixedDiscountAmount)}`
    : (pricing.discountPct
      ? `Descuento acordado: ${pricing.discountPct}% (−${fmt(pricing.discountAmount)})`
      : `Descuento promocional por producto: −${fmt(pricing.discountAmount)}`));
  if (pricing.deliveryFee != null) out.push(`Despacho: ${pricing.deliveryFee ? fmt(pricing.deliveryFee) : 'Gratis'}`);
  out.push(`TOTAL: ${fmt(pricing.total)}`);
  return `${lines.join('\n')}\n${out.join('\n')}`;
}

/** Bloque que se manda al cliente al confirmar. */
function campaignSavings(items) {
  return Math.round(items.reduce((sum, item) => item.campaign_discount_base_price == null
    ? sum : sum + (item.campaign_discount_base_price - item.price) * item.quantity, 0));
}

function summaryBlock(pricing) {
  const lines = [itemLines(pricing.items)];
  const saving = campaignSavings(pricing.items);
  if (saving) lines.push('Descuento de campaña incluido: ' + fmt(saving));
  if (pricing.discountAmount) lines.push(pricing.fixedDiscountAmount
    ? `🎁 Regalo personal: −${fmt(pricing.fixedDiscountAmount)}`
    : (pricing.discountPct
      ? `🏷️ Descuento ${pricing.discountPct}%: −${fmt(pricing.discountAmount)}`
      : `🏷️ Descuento promocional: −${fmt(pricing.discountAmount)}`));
  if (pricing.deliveryFee != null) lines.push(`🚚 Despacho: ${pricing.deliveryFee ? fmt(pricing.deliveryFee) : 'Gratis'}`);
  lines.push(`💰 Total: ${fmt(pricing.total)}`);
  return lines.join('\n');
}

/**
 * Convierte un borrador viejo (product_name/quantity/price) al formato de
 * ítems, y limpia campos que ya no se usan. Idempotente.
 */
function normalizeDraft(draft = {}) {
  const d = { ...draft };
  if (!Array.isArray(d.items)) d.items = [];
  if (d.product_name && d.items.length === 0) {
    d.items = [{ product_name: d.product_name, quantity: parseInt(d.quantity, 10) || 1, price: d.price || null }];
  }
  delete d.product_name; delete d.quantity; delete d.price;
  return d;
}

module.exports = {
  flattenCatalog,
  matchProduct,
  priceItems,
  pricingContext,
  summaryBlock,
  itemLines,
  normalizeDraft,
  fmt,
  MAX_DISCOUNT_PCT,
};
