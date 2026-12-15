'use strict';

const { createHash } = require('node:crypto');
const { getOrderProductCatalog, phoneVariants } = require('./order-product-catalog');
const boxAd = require('./diez-rios-box-ad');
const quantityPricing = require('./quantity-pricing');
const xlPricing = require('./xl-welcome-pricing');

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 });
}
const present = value => value !== undefined && value !== null && value !== '';
function number(value, label, { integer = true, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') invalid(label);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > max || (integer && !Number.isSafeInteger(n))) invalid(label);
  return n;
}
function reduction(base, value, type = 'percent') {
  if (!present(value)) return 0;
  if (!['percent', 'fixed'].includes(type)) invalid('Elige un descuento en pesos o porcentaje.');
  const pct = type === 'percent';
  const n = number(value, pct ? 'El porcentaje debe estar entre 0 y 100.' : 'El descuento en pesos supera el importe disponible.', { integer: !pct, max: pct ? 100 : base });
  return pct ? Math.round(base * n / 100) : n;
}

function calculate(input, catalog, context, promotionPrices = {}, manualPromotion = false) {
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100) invalid('Agrega entre 1 y 100 líneas de productos.');
  const groups = new Map();
  const lines = input.items.map(item => {
    const qty = number(item?.quantity, 'Ingresa una cantidad entre 1 y 1000.', { max: 1000 });
    if (!qty) invalid('La cantidad debe ser mayor que cero.');
    const p = present(item.productId) ? catalog.find(p => String(p.id) === String(item.productId)) : null;
    if (present(item.productId) && !p) invalid('Un producto ya no está disponible para este cliente. Revisa el pedido.');
    const title = p?.title || (typeof item.name === 'string' && item.name.trim());
    if (!title || title.length > 300) invalid('Completa el nombre de cada producto.');
    const override = present(item.unitPrice);
    const price = number(override ? item.unitPrice : p?.price, 'Ingresa un precio válido en pesos.');
    const base = number(price * qty, 'El importe de la línea es demasiado alto.');
    const line = { name: title, title, quantity: qty, base_total: base, volume_total: base, discount_type: item.discountType || 'percent', discount_value: item.discount || 0 };
    if (p) {
      line.product_id = p.id;
      line.productId = p.id;
      if (!override && !p.is_business && (!p.special_price || promotionPrices[p.id])) {
        let group = groups.get(p.id);
        if (!group) {
          group = { id: p.id, title, price, quantity: 0, lines: [] };
          groups.set(p.id, group);
        }
        group.quantity += qty;
        if (group.quantity > 1000) invalid('El máximo por producto es 1000 unidades.');
        group.lines.push(line);
      }
    }
    return line;
  });
  const regular = [], promotional = [];
  for (const { lines, ...item } of groups.values()) {
    const rule = promotionPrices[item.id];
    if (!rule) regular.push(item);
    else promotional.push({ ...item, product_id: item.id, matched: true,
      price: typeof rule === 'number' ? rule : item.price, unit_source: 'especial' });
  }
  const priced = [
    ...quantityPricing.storePrices(regular, catalog, context),
    ...quantityPricing.apply(promotional, catalog, promotionPrices),
  ];
  for (const product of priced) {
    const group = groups.get(product.id);
    let qty = 0, assigned = 0;
    for (const line of group.lines) {
      qty += line.quantity;
      const running = Math.round(product.price * qty);
      line.volume_total = running - assigned;
      if (promotionPrices[product.id]) line.pricing_source = manualPromotion ? 'customer_promotion' : 'ad_promotion';
      assigned = running;
    }
  }
  let subtotal = 0, baseTotal = 0, volumeSaving = 0, lineSaving = 0;
  for (const line of lines) {
    line.item_discount = reduction(line.volume_total, line.discount_value, line.discount_type);
    line.before_order_discount = line.volume_total - line.item_discount;
    subtotal += line.before_order_discount;
    baseTotal += line.base_total;
    volumeSaving += line.base_total - line.volume_total;
    lineSaving += line.item_discount;
  }
  number(baseTotal, 'El total de los productos es demasiado alto.');
  const productsTotal = present(input.manualTotal) ? number(input.manualTotal, 'Ingresa un total válido en pesos.')
    : subtotal - reduction(subtotal, input.discount, input.discountType);
  const deliveryFee = present(input.deliveryFee)
    ? number(input.deliveryFee, 'Ingresa un cargo de despacho válido en pesos.') : 0;
  const total = number(productsTotal + deliveryFee, 'El total del pedido es demasiado alto.');
  // Allocate the order adjustment in whole pesos. Legacy consumers multiply price by quantity.
  const weightTotal = subtotal || lines.reduce((sum, line) => sum + line.quantity, 0);
  let weight = 0, assigned = 0;
  for (const line of lines) {
    weight += subtotal ? line.before_order_discount : line.quantity;
    const running = weight === weightTotal ? productsTotal : Math.round(productsTotal * (weight / weightTotal));
    line.line_total = running - assigned;
    line.order_adjustment = line.line_total - line.before_order_discount;
    line.price = line.line_total / line.quantity;
    assigned = running;
  }
  const quote = { items: lines, baseTotal, volumeSaving, lineSaving, subtotal, orderAdjustment: productsTotal - subtotal, total, saving: baseTotal - productsTotal,
    ...(deliveryFee > 0 ? { deliveryFee, productsTotal } : {}) };
  quote.signature = createHash('sha256').update(JSON.stringify(quote)).digest('hex');
  return quote;
}
async function resolvePromotion(pool, orgId, phone, catalog, context) {
  if (!context.enabled) return null;
  const [normalized] = phoneVariants(phone);
  if (!normalized) return null;
  const products = catalog
    .filter(product => product.customer_type !== 'empresa' && !product.is_business)
    .map(product => ({ ...product, inventoryQuantity: product.stock === -1 ? null : product.stock }));
  if (!products.length) return null;
  return boxAd.resolve({
    pool, orgId, isDiezRios: true, phone: normalized, products, allowEnrollment: false,
  });
}

async function orderOptions(db, orgId, phone, { availablePrices = false } = {}) {
  const pool = db.getPool();
  const catalog = await getOrderProductCatalog(pool, orgId, phone);
  if (!phone || !catalog.length) return catalog;
  const context = await xlPricing.context(pool, orgId, phone);
  const offer = await resolvePromotion(pool, orgId, phone, catalog, context);
  if (availablePrices) {
    const config = await quantityPricing.loadConfig(db, orgId);
    const pricedCatalog = quantityPricing.decorate(catalog, config);
    return catalog.filter(product => product.stock == null || Number(product.stock) === -1 || Number(product.stock) > 0)
      .map(product => {
        // Price one presentation on its own so a bundle offer cannot affect another line.
        const quote = calculate({ items: [{ productId: product.id, quantity: 1 }] }, pricedCatalog,
          context, offer?.specialPrices, offer?.manual);
        return { id: product.id, title: product.title, price: quote.total };
      });
  }
  return catalog.map(product => {
    const rule = offer?.specialPrices[product.id];
    return rule ? { ...product, promotion_price: rule.totals?.[0] ?? rule } : product;
  });
}

async function quoteOrder(db, orgId, phone, input) {
  const pool = db.getPool();
  const [catalog, config, context] = await Promise.all([
    getOrderProductCatalog(pool, orgId, phone),
    quantityPricing.loadConfig(db, orgId),
    xlPricing.context(pool, orgId, phone),
  ]);
  const offer = await resolvePromotion(pool, orgId, phone, catalog, context);
  return calculate(input, quantityPricing.decorate(catalog, config), context, offer?.specialPrices, offer?.manual);
}
function verify(quote, signature) {
  if (quote.signature !== signature) throw Object.assign(new Error('Los precios cambiaron. Revisa el total actualizado antes de crear el pedido.'), { status: 409 });
}
const money = n => '$' + n.toLocaleString('es-CL');
function summary(quote) {
  const lines = quote.items.map(i => {
    const savings = [];
    if (i.base_total > i.volume_total) {
      const label = { ad_promotion: 'promoción del anuncio', customer_promotion: 'promoción del cliente' }[i.pricing_source] || 'por cantidad';
      savings.push(label + ' -' + money(i.base_total - i.volume_total));
    }
    if (i.item_discount) savings.push('descuento del producto −' + money(i.item_discount));
    return '• ' + i.title + ' ×' + i.quantity + ' — ' + money(i.before_order_discount) + (savings.length ? ' (' + savings.join(', ') + ')' : '');
  });
  if (quote.orderAdjustment < 0) lines.push('Descuento adicional: −' + money(-quote.orderAdjustment));
  if (quote.orderAdjustment > 0) lines.push('Ajuste adicional: +' + money(quote.orderAdjustment));
  if (quote.saving > 0) {
    const percent = (100 * quote.saving / quote.baseTotal).toLocaleString('es-CL', { maximumFractionDigits: 2 });
    lines.push('Ahorro total: ' + money(quote.saving) + ' (' + percent + '%)');
  }
  if (quote.deliveryFee > 0) {
    lines.push('Subtotal productos: ' + money(quote.productsTotal), 'Despacho: ' + money(quote.deliveryFee));
  }
  lines.push('Total: ' + money(quote.total));
  return lines.join('\n');
}

module.exports = { calculate, orderOptions, quoteOrder, verify, summary };
