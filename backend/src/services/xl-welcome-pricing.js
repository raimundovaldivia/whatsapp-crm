// A single commercial rule for the bot and the public checkout. Never changes old orders.
const TIERS = { 30: 11000, 60: 22000, 100: 36500, 180: 54000 };
const WEB_TIERS = { ...TIERS, 30: 12000, 90: 30000 };
const forStore = ctx => ({ ...ctx, eligible: ctx.enabled, tiers: WEB_TIERS, web: true });
const STORE_SLUG = 'diez-rios-mrs96z69';
const money = value => `$${Math.round(Number(value) || 0).toLocaleString('es-CL')}`;
const normalize = value => String(value || '')
  .toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9\s]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
function packSize(item) {
  const title = String(item.product_name || item.name || item.title || '').toLowerCase();
  // Una caja activa ya tiene un precio final de catálogo. No debe volver a
  // pasar por la escala que combina presentaciones XL sueltas.
  if (/\bcaja\b/.test(title)) return 0;
  if (/^huevos (m|l|xl|jumbo) (blancos|mixtos|cafés) · bandeja de/.test(title)) return 0;
  if (!/\bxl\b/.test(title) || /queso|aceituna|combo|especial|empresa/.test(title)) return 0;
  if (!/huevo|bandeja|caja|promo/.test(title)) return 0;
  const sizes = title.match(/\b(?:20|30|60|100|180)\b/g) || [];
  return sizes.length === 1 && TIERS[Number(sizes[0])] ? Number(sizes[0]) : 0;
}
function scaleTotal(units, tiers = TIERS) {
  if (!Number.isSafeInteger(units) || units < 1 || units > 180000) return null;
  const dp = Array(units + 1).fill(Infinity); dp[0] = 0;
  for (let n = 1; n <= units; n++) for (const [pack, price] of Object.entries(tiers)) {
    if (n >= Number(pack)) dp[n] = Math.min(dp[n], dp[n - Number(pack)] + price);
  }
  return Number.isFinite(dp[units]) ? dp[units] : null;
}
function parseItems(value) {
  if (Array.isArray(value)) return value;
  try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}
function historicalScale(order) {
  const items = parseItems(order.items).filter(i => packSize(i) && Number(i.quantity) > 0);
  const units = items.reduce((s, i) => s + packSize(i) * Number(i.quantity), 0);
  const actual = items.reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0);
  return units > 0 && Number.isFinite(actual) && Math.abs(actual - scaleTotal(units)) < 1;
}
async function context(queryable, orgId, phone) {
  const { rows: orgs } = await queryable.query('SELECT slug FROM organizations WHERE id = $1', [orgId]);
  if (orgs[0]?.slug !== STORE_SLUG) return { enabled: false, eligible: false };
  const clean = String(phone || '').replace(/\D/g, '');
  if (!/^(?:56)?9\d{8}$/.test(clean)) return { enabled: true, eligible: false };
  const national = clean.slice(-9);
  const variants = [national, '56' + national];
  const { rows } = await queryable.query(`
    SELECT items FROM orders WHERE organization_id = $1
      AND regexp_replace(customer_phone, '[^0-9]', '', 'g') = ANY($2::text[])
      AND status NOT IN ('cancelled','refunded')
    UNION ALL
    SELECT items::text FROM shopify_orders WHERE organization_id = $1
      AND regexp_replace(customer_phone, '[^0-9]', '', 'g') = ANY($2::text[])
      AND COALESCE(UPPER(financial_status),'') NOT IN ('VOIDED','REFUNDED')
      AND COALESCE(raw_json->>'cancelled_at','') = ''`, [orgId, variants]);
  const { rows: overrides } = await queryable.query(`SELECT product_id, product_title, custom_price
    FROM contact_price_overrides WHERE organization_id = $1
    AND regexp_replace(phone, '[^0-9]', '', 'g') = ANY($2::text[])`, [orgId, variants]);
  return { enabled: true, eligible: rows.length === 0 || rows.some(historicalScale), overrides };
}
function trayTotal(item) {
  const name=String(item.title||item.name||item.product_name||'').toLowerCase(),q=Number(item.quantity),price=Number(item.price);
  if(/\bm\b/.test(name)||!/huevo/.test(name)||/queso|aceituna|combo|pack|promo|empresa|caja|granel|\b(?:60|100|180)\b/.test(name)||!Number.isSafeInteger(q)||q<1||price<1000)return price*q;
  return Math.floor(q/3)*Math.round(price*2.5/100)*100+(q%3===2?Math.round(price*11/6/100)*100:(q%3)*price);
}
function apply(items, ctx) {
  const result = items.map(i => ({ ...i }));
  if (!ctx?.enabled) return result;
  for (const item of result) {
    const memberPrice = ctx.adCustomerPrices?.[item.product_id ?? item.id];
    if (memberPrice && !item.free_gift && !item.locked_quote) {
      if (item.unit_source === 'promocion_cantidad') continue;
      const total = require('./quantity-pricing').totalFor(memberPrice.totals, Number(item.quantity));
      if (total !== null || typeof memberPrice === 'number') {
        item.price = total === null ? memberPrice : total / item.quantity;
        item.unit_source = total === null ? 'especial' : 'promocion_cantidad';
        continue;
      }
    }
    const override = ctx.overrides?.find(o => String(o.product_id) === String(item.product_id ?? item.id)
      || (o.product_title && o.product_title === (item.title || item.name || item.product_name)));
    if (override && Number(override.custom_price) > 0) {
      item.price = Number(override.custom_price); item.unit_source = 'especial';
    }
  }
  if (!ctx.eligible) return result;
  if(ctx.web)for(const i of result){
    if(i.locked_quote||i.free_gift||['especial','promocion','promocion_cantidad','escala_catalogo'].includes(i.unit_source))continue;
    const catalogTotal = require('./quantity-pricing').totalFor(i.quantity_prices, Number(i.quantity));
    if (catalogTotal !== null) {
      i.price = catalogTotal / Number(i.quantity);
      i.unit_source = 'escala_catalogo';
      continue;
    }
    const total=trayTotal(i);if(total<Number(i.price)*Number(i.quantity)){i.price=total/Number(i.quantity);i.unit_source='escala_bandejas';}
  }
  const selected = result.filter(i => packSize(i) && !i.locked_quote && !i.free_gift
    && !['especial','promocion','promocion_cantidad','escala_catalogo'].includes(i.unit_source));
  const units = selected.reduce((s, i) => s + packSize(i) * Number(i.quantity), 0);
  const current = selected.reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0);
  const target = scaleTotal(units, ctx.tiers || TIERS);
  if (target === null || target > current) return result;
  let allocated = 0;
  selected.forEach((item, index) => {
    const amount = index === selected.length - 1 ? target - allocated
      : Math.round(target * Number(item.price) * Number(item.quantity) / current);
    allocated += amount; item.price = amount / Number(item.quantity); item.unit_source = 'escala_xl';
  });
  return result;
}
function applyQuote(quote, ctx) {
  if (!ctx?.eligible) return quote;
  const items = apply(quote.items, ctx);
  const total = Math.round(items.reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0));
  // Choose the better complete quote; do not stack the welcome price with other discounts.
  if (!items.some(i => ['escala_xl','escala_bandejas'].includes(i.unit_source)) || total > quote.total) return quote;
  return { ...quote, items, subtotal: total, total, discountPct: 0, discountAmount: 0,
    categoryDiscounts: [], secondUnitDiscounts: [] };
}

function eggSize(value) {
  const text = normalize(value);
  if (/\bjumbo\b/.test(text)) return 'Jumbo';
  if (/\bxl\b/.test(text)) return 'XL';
  if (/(?:^|\s)l(?:\s|$)/.test(text)) return 'L';
  if (/(?:^|\s)m(?:\s|$)/.test(text)) return 'M';
  return null;
}

function eggColor(product) {
  const configured = normalize(product?.egg_color);
  const text = `${configured} ${normalize(product?.title || product?.name)}`;
  if (/\bblanc/.test(text)) return 'blancos';
  if (/\bmixt/.test(text)) return 'mixtos';
  if (/\bcafe/.test(text)) return 'cafés';
  return null;
}

function presentationUnits(product) {
  const configured = Number(product?.pack_units);
  if (Number.isSafeInteger(configured) && configured > 0) return configured;
  const text = normalize(product?.title || product?.name);
  const match = text.match(/\bbandeja\s*(?:de\s*)?(\d{1,3})\b/)
    || text.match(/\b(\d{1,3})\s*(?:huevos?|unidades?)\b/);
  return Number(match?.[1]) || null;
}

function quantityTargets(text) {
  const result = [];
  for (const match of String(text || '').matchAll(/\b(\d{2,3})\b/g)) {
    const value = Number(match[1]);
    if (value >= 20 && value <= 500 && !result.includes(value)) result.push(value);
  }
  return result;
}

function trayCountFromText(value) {
  const text = normalize(value);
  const words = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6 };
  const match = text.match(/\b(\d{1,2}|un|una|uno|dos|tres|cuatro|cinco|seis)\s+bandejas?\b/);
  const count = match ? (words[match[1]] || Number(match[1])) : null;
  return Number.isSafeInteger(count) && count >= 2 && count <= 10 ? count : null;
}

/**
 * Resuelve en código las consultas de 2+ bandejas. Es el caso que más se
 * presta a que un modelo multiplique el precio unitario y omita la escala.
 */
function trayCountPriceReply(userMessage, history = [], products = [], ctx = {}) {
  if (!ctx?.web) return null;
  const current = String(userMessage || '');
  const lastOutbound = [...history].reverse().find(message => message?.direction === 'outbound');
  const bareCountMatch = normalize(current).match(/^(\d{1,2}|dos|tres|cuatro|cinco|seis)$/);
  const followsTrayQuestion = bareCountMatch && /[?¿]/.test(lastOutbound?.content || '')
    && /\b(?:cuantas?|cantidad de)\s+bandejas?\b/.test(normalize(lastOutbound.content));
  const count = trayCountFromText(current)
    || (followsTrayQuestion ? trayCountFromText(`${bareCountMatch[1]} bandejas`) : null);
  if (!count) return null;

  // El catálogo completo suele aparecer en mensajes salientes; inferir sólo
  // desde lo que el cliente dijo evita escoger talla o color por accidente.
  const inboundContext = [current, ...history.slice().reverse()
    .filter(message => message?.direction === 'inbound')
    .map(message => String(message.content || ''))].slice(0, 6);
  const size = inboundContext.map(eggSize).find(Boolean);
  if (!size) return null;
  const requestedColor = inboundContext.map(text => eggColor({ title: text })).find(Boolean);
  const requestedUnits = inboundContext.map(text => presentationUnits({ title: text })
    || Number(normalize(text).match(/\bde (20|30)\b(?! (?:mil|pesos)\b)/)?.[1]))
    .find(units => units === 20 || units === 30) || null;

  const choices = new Map();
  for (const product of products) {
    const title = product?.title || product?.name || '';
    const price = Number(product?.price ?? product?.priceMin);
    const units = presentationUnits(product);
    const color = eggColor(product);
    if (!quantityAvailable(product, count) || price <= 0) continue;
    if (eggSize(product?.egg_size || title) !== size || !/\bbandeja\b/.test(normalize(title))) continue;
    if (!color || (requestedColor && color !== requestedColor) || (requestedUnits && units !== requestedUnits)) continue;
    if (![20, 30].includes(units)) continue;
    const [priced] = apply([{ ...product, title, price, quantity: count }], ctx);
    const total = Math.round(Number(priced.price) * count);
    const [single] = apply([{ ...product, title, price, quantity: 1 }], ctx);
    const regular = Math.round(single.price * count);
    const option = { color, units, total, one: Math.round(single.price), saving: Math.max(0, regular - total) };
    const key = `${color}:${units}`;
    const previous = choices.get(key);
    if (!previous || option.total < previous.total) choices.set(key, option);
  }
  const colorOrder = ['blancos', 'mixtos', 'cafés'];
  const options = [...choices.values()].sort((a, b) => b.units - a.units || colorOrder.indexOf(a.color) - colorOrder.indexOf(b.color));
  if (!options.length) return null;

  const format = option => {
    const label = `${option.color[0].toUpperCase()}${option.color.slice(1)}, bandeja de ${option.units}`;
    if (count === 2) {
      const savings = /ahorr|descuento/i.test(current) && option.saving > 0 ? ` Ahorras ${money(option.saving)}.` : '';
      return `${label}. ${pairQuote(option.one, option.total)}${savings}`;
    }
    return `${label}: ${money(option.total)}${option.saving ? ` (ahorras ${money(option.saving)})` : ''}`;
  };
  const condition = size === 'M' && !products.some(p => p.quantity_prices?.length) && !options.some(option => option.saving > 0) && count > 1
    ? 'Las bandejas M mantienen su precio normal y no tienen descuento por cantidad.'
    : 'El total corresponde a esa cantidad de bandejas iguales; no se mezclan colores ni formatos.';
  const close = requestedColor && options.length > 1 ? '¿Prefieres la bandeja de 30 o la de 20?'
    : requestedColor ? '¿Confirmamos esa opción?' : '¿Qué color prefieres?';
  return `Para ${count} bandejas ${size}${requestedUnits ? ` de ${requestedUnits} huevos cada una` : ''}:\n${options.map(format).join('\n')}\n\n${condition} ${close}`;
}

function deliveryThreshold(rawThreshold) {
  const parsed = Number(String(rawThreshold ?? '').replace(/[^0-9]/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10000;
}

function deliveryPriceLine(ctx, rawThreshold, shippingRule) {
  if (shippingRule?.freeWithEggTray) {
    const threshold = shippingRule.freeFrom ?? deliveryThreshold(rawThreshold);
    const fee = shippingRule.fee ?? 1500;
    return `🚚 El despacho es gratis automáticamente con al menos una bandeja de huevos en La Serena y Coquimbo, dentro de cobertura. Para pedidos sin bandejas, despacho gratis desde ${money(threshold)}; bajo ese monto cuesta ${money(fee)}.`;
  }
  if (!ctx?.web) return '';
  const threshold = deliveryThreshold(rawThreshold);
  return `🚚 Costo de despacho en La Serena y Coquimbo: $1.500 en pedidos menores a ${money(threshold)}; gratis desde ${money(threshold)}.`;
}

function deliveryPriceReply(message, ctx, rawThreshold, shippingRule) {
  if (!ctx?.web && !shippingRule?.freeWithEggTray) return null;
  const text = normalize(message);
  // Relacionar la tarifa con el reparto, no dos palabras aisladas de una
  // compra (por ejemplo, «sin cobro ni despacho» en una nota de prueba).
  const service = '(?:despachos?|delivery|envios?|repartos?)';
  const asksPrice = [
    `\\b(?:precio|valor|costo|cobro|tarifa)\\s+(?:(?:de|del|por|el|un)\\s+){0,3}${service}\\b`,
    `\\b(?:cuanto\\s+(?:(?:me|nos|se)\\s+)?(?:cuesta|vale|sale)|(?:(?:me|nos)\\s+)?cobran)\\s+(?:(?:por|el|un)\\s+){0,3}${service}\\b`,
    `\\b${service}\\s+(?:(?:es|son|sera|tiene|tienen|con|algun|un)\\s+){0,3}(?:gratis|gratuito|sin costo|costo|cobro|precio|valor)\\b`,
  ].some(pattern => new RegExp(pattern).test(text));
  if (!asksPrice) return null;
  if (shippingRule?.freeWithEggTray) return deliveryPriceLine(ctx, rawThreshold, shippingRule);
  const threshold = deliveryThreshold(rawThreshold);
  return `Sí 😊 El despacho es gratis en compras desde ${money(threshold)} en todo La Serena y Coquimbo. Si tu compra es menor a ${money(threshold)}, el despacho cuesta $1.500.`;
}

/**
 * Cotiza en código cantidades expresadas como número de huevos (p. ej. 100 XL).
 * Evita que el modelo confunda una caja eliminada con las bandejas activas o
 * describa un "descuento automático" sin mostrar el total final.
 */
function quantityPriceReply(userMessage, history = [], products = [], ctx = {}) {
  const current = String(userMessage || '');
  if (!ctx?.web || !/(?:cu[aá]nto|cu[aá]l|qu[eé]).{0,24}(?:vale|valen|valor|cuesta|cuestan|sale|salen)|\bprecio\b/iu.test(current)) return null;
  const targets = quantityTargets(current);
  if (!targets.length) return null;

  const recentInbound = [current, ...history.slice().reverse()
    .filter(message => message?.direction === 'inbound')
    .map(message => String(message.content || ''))].slice(0, 6);
  const size = recentInbound.map(eggSize).find(Boolean);
  if (!size) return null;
  const requestedColor = recentInbound.map(text => eggColor({ title: text })).find(Boolean);
  const askedForBox = recentInbound.some(text => /\bcaja\b/iu.test(text));

  const available = products.filter(product => {
    const title = product?.title || product?.name || '';
    const price = Number(product?.price ?? product?.priceMin);
    return quantityAvailable(product, 1)
      && price > 0 && eggSize(product?.egg_size || title) === size;
  });
  if (!available.length) return null;

  // Si existe la caja exacta activa, el agente debe usarla tal cual; este
  // atajo sólo resuelve equivalencias con bandejas cuando esa caja no existe.
  if (targets.some(target => available.some(product => {
    const title = normalize(product?.title || product?.name);
    return /\bcaja\b/.test(title) && presentationUnits(product) === target;
  }))) return null;

  const sections = [];
  for (const target of targets.slice(0, 2)) {
    const bestByColor = new Map();
    for (const product of available) {
      const title = product?.title || product?.name || '';
      const normalizedTitle = normalize(title);
      const units = presentationUnits(product);
      const color = eggColor(product);
      if (!/\bbandeja\b/.test(normalizedTitle) || !units || !color || target % units !== 0) continue;
      if (requestedColor && color !== requestedColor) continue;
      const quantity = target / units;
      if (!Number.isSafeInteger(quantity) || quantity < 2 || quantity > 30 || !quantityAvailable(product, quantity)) continue;
      const [priced] = apply([{ ...product, title, quantity, price: Number(product.price ?? product.priceMin) }], ctx);
      const total = Math.round(Number(priced?.price) * quantity);
      if (!Number.isFinite(total) || total <= 0) continue;
      const [single] = apply([{ ...product, title, quantity: 1, price: Number(product.price ?? product.priceMin) }], ctx);
      const option = { color, quantity, units, total, one: Math.round(single.price), saving: Math.max(0, Math.round(quantity * single.price - total)) };
      const previous = bestByColor.get(color);
      if (!previous || total < previous.total || (total === previous.total && quantity < previous.quantity)) {
        bestByColor.set(color, option);
      }
    }
    const options = ['blancos', 'mixtos', 'cafés'].map(color => bestByColor.get(color)).filter(Boolean);
    if (!options.length) continue;
    const heading = `${target} huevos ${size} exactos`;
    const lines = options.map(option => option.quantity === 2
      ? `${option.color[0].toUpperCase()}${option.color.slice(1)}, bandeja de ${option.units}. ${pairQuote(option.one, option.total)}`
      : `${option.color[0].toUpperCase()}${option.color.slice(1)}: ${option.quantity} bandejas de ${option.units} — ${money(option.total)}${option.saving ? ` (ahorras ${money(option.saving)})` : ''}`);
    sections.push({ target, heading, lines, hasSavings: options.some(option => option.saving) });
  }
  if (!sections.length) return null;

  const first = sections[0];
  const intro = askedForBox
    ? `No tenemos una caja activa de ${first.target} huevos ${size}, pero sí podemos completar ${first.heading} con bandejas de la misma variedad:`
    : `Para completar ${first.heading} con bandejas de la misma variedad:`;
  const extra = sections.slice(1).map(section => `Para ${section.heading}:\n${section.lines.join('\n')}`);
  const detail = [first.lines.join('\n'), ...extra].join('\n\n');
  const condition = size === 'M' && !products.some(p => p.quantity_prices?.length) && !sections.some(section => section.hasSavings)
    ? 'En las bandejas M no hay descuento por cantidad.'
    : 'Estos totales corresponden a bandejas iguales; no se mezclan colores ni formatos.';
  const close = requestedColor ? '¿Te preparo esa opción?' : '¿Qué color prefieres?';
  return `${intro}\n${detail}\n\n${condition} ${close}`;
}

function quantityAvailable(product, quantity) {
  const stock = product.stock ?? product.inventoryQuantity;
  return product.active !== false && product.available !== false &&
    (stock == null || Number(stock) === -1 || Number(stock) >= quantity);
}

function pairQuote(one, two) {
  const average = two / 2;
  const each = Number.isInteger(average) ? money(average)
    : '$' + average.toLocaleString('es-CL', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  const qualifier = Number.isInteger(average) ? '' : ' en promedio';
  return `Una sale ${money(one)}. Si llevas dos iguales, quedan a ${each} cada una${qualifier} (${money(two)} en total).`;
}

function lowestPricePerEgg(options, quantity = 1) {
  const candidates = options.filter(p => p.units > 0 && (quantity === 1 || p.two != null));
  const rate = p => (quantity === 1 ? p.one : p.two) / (quantity * p.units);
  return candidates.reduce((best, option) => !best || rate(option) < rate(best) ? option : best, null);
}

function trayComparisons(ctx, products) {
  const trays = products.filter(product => product.quantity_prices?.length &&
    quantityAvailable(product, 1) && !product.is_business);
  return trays.map(product => {
    const base = Number(product.price ?? product.priceMin);
    const totalFor = quantity => {
      const [line] = apply([{...product, price: base, quantity}], ctx);
      return Math.round(line.price * quantity);
    };
    const one = totalFor(1);
    const two = quantityAvailable(product, 2) ? totalFor(2) : null;
    const title = product.title || product.name;
    const units = presentationUnits(product);
    const size = eggSize(title);
    const color = eggColor(product);
    const label = units && size && color ? `bandeja de ${units} huevos ${size} ${color}` : title;
    const prices = two == null ? `Una sale ${money(one)}.` : pairQuote(one, two);
    return {title, one, two, label, prices, units, text: `${title}. ${prices}`};
  }).sort((a, b) => a.one - b.one);
}

function openingTray(options) {
  return options.find(option => option.units === 30) || options[0];
}

function customerTrayGuidance(ctx, products, funnel, lastPurchase) {
  const comparisons = trayComparisons(ctx, products);
  if (!comparisons.length) return '';
  const evidence = lastPurchase?.detalleCompleto ? lastPurchase.productos : [];
  const cheapest = comparisons[0];
  const bestSingle = lowestPricePerEgg(comparisons);
  const bestPair = lowestPricePerEgg(comparisons, 2);
  const priorItems = evidence.map(item => `${item.cantidad} × ${item.producto}`).join(', ');
  const audience = funnel === 'customer'
    ? `Cliente con compra verificada. ${priorItems ? 'Última compra verificada: ' + priorItems + '.' : 'El detalle de su última compra no está verificado.'} Si consulta en general, empieza por una bandeja de 30 disponible. Si ya llevó una de 30 que sigue disponible, puedes empezar por esa. Si pide repetir, parte por la cantidad y presentación exactas de su último pedido y el total vigente para él. Si faltan datos o el formato ya no figura, pregunta. Si hoy pide otra variedad, esa tiene prioridad.`
    : funnel === 'lead'
      ? 'Primera compra. Si pregunta en general por precios de huevos, abre con un ejemplo concreto y pregunta qué formato o calibre prefiere.'
      : 'Historial sin verificar. Ante una pregunta general de precios de huevos, da un ejemplo concreto y pregunta qué formato o calibre busca.';
  return [audience,
    'En consultas generales sobre huevos, abre con una bandeja de 30. Si indica calibre o color sin formato, prioriza las de 30 que cumplan lo pedido. Si ninguna está disponible, ofrece el formato disponible. Para una consulta abierta, la primera opción es: ' + openingTray(comparisons).text,
    'Si pide explícitamente la bandeja más barata o gastar lo mínimo, compara todos los formatos permitidos: ' + cheapest.text,
    bestSingle && 'Si busca que le rinda, más huevos por su plata o menor precio por huevo, la bandeja con menor precio por huevo comprando una es: ' + bestSingle.text,
    bestPair && 'Si compara específicamente dos bandejas por rendimiento, el menor precio por huevo para dos bandejas iguales es: ' + bestPair.text,
    'La preferencia explícita de calibre, color y formato manda: compara solo entre bandejas que la cumplan y calcula con la tarifa del contacto. Para cotizar una y dos iguales, usa este orden: precio de una, precio de cada una llevando dos, total por las dos. Si el total es impar, muestra el promedio exacto por bandeja. Añade el ahorro en pesos si lo pregunta o si está comparando descuentos. Para otras cantidades, da el total solicitado. Menciona una alternativa como máximo, salvo que pida todas las opciones o la escala completa. Si ya eligió cantidad o rechazó llevar más, continúa con el pedido. Si tiene tarifa especial, usa el total que le corresponde; habla de ahorro solo si aparece. Omite esta explicación en saludos, pagos, reclamos o seguimiento de pedidos.',
    ...comparisons.map(option => option.text)
  ].filter(Boolean).join('\n');
}

function introductoryTrayReply(message, history, products, ctx, funnel, lastPurchase) {
  // Only standalone egg-price questions. Follow-ups and mixed requests need the full conversation.
  const question = normalize(message).replace(/^(?:hola|buenos dias|buenas tardes|buenas noches|buenas)\s+/, '');
  const asksPrice = /^(?:(?:que |cuales son los )?(?:precios?|valores?) (?:tienen |tienen los |de los |de |los |tienen de )?huevos|(?:cuanto (?:cuestan|valen|salen|estan)|a cuanto(?: estan| tienen)?) (?:los )?huevos)(?: por favor)?$/.test(question);
  const asksCheapest = /^(?:(?:cual es |cuanto (?:vale|sale|cuesta) )?la bandeja(?: de huevos)? mas (?:barata|economica)|(?:cuales son |a cuanto estan )?los huevos mas baratos)(?: por favor)?$/.test(question);
  const asksValue = /^(?:(?:que|cuales) (?:huevos|bandejas) (?:rinden mas|salen mas (?:baratos|baratas) por huevo)|(?:busco|quiero) huevos que (?:me )?rindan(?: mas)?|(?:que|cual) bandeja(?: de huevos)? (?:rinde mas|sale mas barata por huevo))(?: por favor)?$/.test(question);
  if (!asksPrice && !asksCheapest && !asksValue) return null;
  if (history.some(m => m.direction === 'outbound')) return null;
  if (history.some(m => m.direction === 'inbound' && normalize(m.content) !== normalize(message) &&
      !/^(hola|buenos dias|buenas tardes|buenas noches|buenas)$/.test(normalize(m.content)))) return null;
  const options = trayComparisons(ctx, products);
  if (!options.length) return null;
  const opening = openingTray(options);
  const previous = asksPrice && funnel === 'customer' && lastPurchase?.detalleCompleto
    ? options.filter(option => option.units === opening.units &&
        lastPurchase.productos.some(item => normalize(item.producto) === normalize(option.title)))
    : [];
  let selected = opening;
  if (asksCheapest) selected = options[0];
  if (asksValue) selected = lowestPricePerEgg(options);
  if (previous.length === 1) selected = previous[0];
  if (!selected) return null;
  let intro = 'Tenemos ' + selected.label + '.';
  if (asksValue) intro = 'El menor precio por huevo lo tiene la ' + selected.label + '.';
  else if (asksCheapest) intro = 'La más económica es la ' + selected.label + '.';
  else if (previous.length === 1) intro = 'La última vez llevaste la ' + selected.label + '.';
  if (previous.length === 1) return intro + ' ' + selected.prices + ' ¿Quieres repetir esa bandeja?';
  return intro + ' ' + selected.prices + ' ¿Te acomoda esa bandeja?';
}

function prompt(ctx, products = [], funnel = 'unknown', lastPurchase) {
  if (!ctx.enabled) return '';
  if(ctx.web){
    const table=products.filter(p=>quantityAvailable(p,1)&&p.is_business!==true&&/huevo/i.test(p.title||p.name||'')).map(p=>{
      const name=p.title||p.name;
      const totals=[1,2,3,4,5,6].map(quantity=>{const lines=apply([{...p,title:name,quantity,price:Number(p.price ?? p.priceMin)}],ctx);return Math.round(lines[0].price*quantity)});
      const normalized=String(name||'').toLowerCase();
      const units=Number((normalized.match(/\bbandeja\s*(?:de\s*)?(\d{1,3})\b/)||normalized.match(/\b(\d{1,3})\s*(?:huevos?|unidades?)\b/)||[])[1])||null;
      const packageName=/\bcaja\b/.test(normalized)||(!/\bbandeja\b/.test(normalized)&&units>=100)?'caja':/\bbandeja\b/.test(normalized)?'bandeja':'presentación';
      const exactPresentation=`1 ${packageName}${units?` de ${units} huevos`:''}`;
      const packagePlural=packageName==='presentación'?'presentaciones':`${packageName}s`;
      return `- ${name}: presentación exacta = ${exactPresentation}; ${totals.map((total,index)=>`${index+1} ${index===0?packageName:packagePlural} $${total}`).join('; ')}.`;
    }).join('\n');
    return `## Precios de huevos para particulares: misma tabla del ecommerce
${table}
${customerTrayGuidance(ctx, products, funnel, lastPurchase)}
Origen confirmado por Diez Ríos: todos nuestros huevos son 100% de campo, incluidos blancos, cafés y mixtos. Destaca este atributo de forma natural al presentar los huevos o responder por su origen; no lo repitas en cada mensaje. No deduzcas del término "de campo" certificación orgánica, crianza libre, alimentación específica ni otras condiciones no verificadas.
Nueva metodología comercial vigente desde el 9 de octubre de 2026: en la primera consulta de precios o inicio de pedido, explica brevemente que el descuento se calcula al repetir exactamente la misma bandeja: misma talla, mismo color y misma cantidad de huevos por bandeja. No se calcula por el total general de huevos ni se mezclan colores o formatos. Nunca respondas solamente "hay descuento automático": muestra los precios en pesos para la opción consultada y el total exacto a pagar. Usa la tabla vigente para todos los calibres, incluida la M. Revisa el historial y no repitas esta introducción si ya se explicó en la conversación. No interrumpas una consulta de pago, reclamo o despacho con publicidad. No digas "desde hoy" en fechas posteriores ni sugieras que cambió un pedido anterior ya confirmado.
Si pregunta por precios, puedes comparar una bandeja con dos iguales. Si ya eligió cuántas comprar, sigue con esa cantidad. Solo ofrece productos con stock. Nunca agregues cantidades sin aceptación. Ofrece un descuento solo cuando el total de la tabla muestre un ahorro. Si falta color o cantidad por bandeja, pregunta antes de escoger un producto.
Si pide una cantidad total de huevos cuya caja ya no existe, intenta formar esa cantidad exacta con bandejas activas antes de decir que no se puede. Ejemplo obligatorio: 100 huevos XL pueden formarse con 5 bandejas XL de 20; conserva el nombre "bandejas", calcula el total de esa misma variedad y pregunta el color si falta. Para 120 huevos compara las combinaciones exactas activas y ofrece la de menor total para cada color. No revivas cajas legacy ni presentes una suma de bandejas como caja.
Referencia NCh1376.Of78 divulgada por Chilehuevos: Muy chico hasta 40 g; Chico más de 40 y hasta 47 g; Mediano (M) más de 47 y hasta 54 g; Grande (L) más de 54 y hasta 61 g; Extra grande (XL) más de 61 y hasta 68 g; Especial más de 68 g. Estos son los rangos de la referencia chilena, no los rangos comerciales que anunciamos para L y XL. En Diez Ríos elevamos 2 g los extremos de referencia para nuestra selección comercial: L de 56 a 63 g y XL (Extra grande) de 63 a 70 g. Al ofrecer nuestros productos usa estos rangos comerciales y explica la diferencia si preguntan. No digas que la norma chilena fija L en 56–63 ni XL en 63–70. Los rangos comerciales comparten el límite 63 g: no reasignes un producto por ese peso; conserva su variante registrada. No extiendas el ajuste de 2 g a M, Especial o Jumbo. Es peso individual del huevo con cáscara. En la tabla normativa los límites superiores están incluidos: 54 g es M, 61 g es L y 68 g es XL. Jumbo no es una categoría independiente de esta norma: es el nombre comercial de nuestra selección sobre 74 g, que pertenece a Especial. Habla de categoría de peso, no de apariencia. No afirmes certificación, cumplimiento de un lote ni obligatoriedad legal sin verificación. El color no determina el peso. Explica esto si preguntan por tamaños o diferencias.
DEFINICIÓN COMERCIAL OBLIGATORIA: una bandeja es la presentación individual de 20 o 30 huevos indicada en el nombre. Una caja es un formato diferente y de mayor cantidad; sólo existe si el catálogo activo dice "Caja" o muestra una presentación cerrada de 100 o 180 huevos. Una caja NO es sinónimo de una bandeja y varias bandejas con descuento NO pasan a llamarse caja. Los precios de la tabla anterior corresponden a la presentación exacta escrita en cada línea. Si todas las líneas activas dicen bandeja y preguntan "¿esos precios son por caja?", responde directamente que son precios por bandeja e indica cuántos huevos trae cada una. Cada vez que el cliente diga "caja" sin indicar su contenido, la PRIMERA pregunta debe ser: "¿De cuántos huevos necesitas la caja?". Sólo después pregunta calibre o color si todavía hace falta; no deduzcas la cantidad desde el historial. Si no hay una caja activa en el catálogo, dilo y ofrece calcular el total de las bandejas disponibles; nunca inventes un precio de caja ni conviertas una caja en bandeja por tu cuenta.
Cada unidad de venta es una bandeja o caja según el nombre: nunca confundas cantidad de huevos con cantidad de bandejas. Las promociones son para el mismo producto, según los totales de la tabla. No acumules estos precios con otros descuentos. Respeta precios especiales y promociones ya acordadas si son mejores. No uses la antigua escala de primera compra ni inventes colores, disponibilidad o precios. Si no está definido el color, no prometas blanco, café ni mixto.
Para entrega el mismo día sigue exactamente la sección “Cierre comercial de hoy” del contexto: no deduzcas el corte solo desde la hora escrita aquí. Confirma el pedido solamente después de guardarlo.`;
  }
  return `## Escala XL autorizada\n${ctx.eligible ? 'Cliente elegible por primera compra o compra previa en esta escala. Precios finales: 30 XL $11.000; 60 XL $22.000; 100 XL $36.500; 180 XL $54.000.' : 'Cliente sin beneficio de bienvenida: usa sus tarifas vigentes, no ofrezcas esta escala.'}
No acumules descuentos. Respeta tarifas especiales y ofertas mejores. No uses la antigua escalera de 5%, 7% o 10%. Responde precios directamente; prioriza 30 y 60 XL sin ocultar otros formatos si los pide.
Para entrega el mismo día sigue exactamente la sección “Cierre comercial de hoy” del contexto. No prometas envío gratis adicional. No registres un pedido sin aceptación ni confirmes antes de guardarlo.`;
}
module.exports = { trayTotal, WEB_TIERS, forStore, TIERS, STORE_SLUG, packSize, scaleTotal, historicalScale, context, apply, applyQuote, introductoryTrayReply, quantityPriceReply, trayCountPriceReply, deliveryPriceLine, deliveryPriceReply, prompt };
