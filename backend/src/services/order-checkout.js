const pricing = require('./order-pricing');
const { parseConfirmedSummary } = require('./order-quote');
const { isMarketingOptOut, isPurchaseDecline } = require('./inbound-message-policy');

const key = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const PREVIOUS_REMINDER = 'El resumen sigue igual y el pedido aún no está creado. Para aprobarlo, responde «confirmo el pedido»; si necesitas cambiar algo, dime qué dato.';
const REVIEW_REMINDER = 'Tu pedido sigue pendiente. ¿Confirmas el pedido tal como aparece en el resumen? Si necesitas cambiar algo, dime qué cambiamos.';
const TRANSFER_UNAVAILABLE_REPLY = 'Todavía no puedo confirmarte si la tienda acepta transferencias. Si prefieres consultar el pago con el equipo, dímelo. ¿Confirmas el pedido del resumen anterior?';
const PAYMENT_REVIEW_REPLY = 'Sí, la tienda tiene habilitada la transferencia. Primero confirmemos el pedido; después puedes solicitar los datos de pago por este chat. ¿Confirmas el pedido del resumen anterior?';
const STICKER_REVIEW_REPLY = '¿Me confirmas con un «sí» para dejar listo tu pedido?';
const PRICE_REPLY_PREFIX = 'El precio para la cantidad cotizada es:';
const isReviewFollowup = text => [PREVIOUS_REMINDER, REVIEW_REMINDER, PAYMENT_REVIEW_REPLY, TRANSFER_UNAVAILABLE_REPLY, STICKER_REVIEW_REPLY].includes(String(text || ''))
  || (String(text || '').startsWith(`${PRICE_REPLY_PREFIX}\n`) && String(text).endsWith('¿Confirmas el pedido del resumen anterior?'));

function shouldRequestStickerConfirmation(history, stickerId) {
  for (const message of [...history].reverse()) {
    if (message.direction === 'inbound') {
      if (message.type !== 'sticker' && Number(message.id) > Number(stickerId)) return false;
      continue;
    }
    if (message.content === STICKER_REVIEW_REPLY) return false;
    if (isReviewFollowup(message.content)) continue;
    return message.sent_by === 'ai'
      && Number(message.id) < Number(stickerId)
      && (!message.outbound_queue || message.outbound_queue.state === 'sent')
      && message.status !== 'failed'
      && /^Revisa el resumen antes de crear tu pedido:/i.test(message.content)
      && /¿Todo correcto\?/i.test(message.content);
  }
  return false;
}

function streetAddress(address, city) {
  if (typeof address !== 'string' || !key(city)) return address;
  const parts = address.split(',').map(part => part.trim()).filter(Boolean);
  // Only remove complete trailing city components; preserve street names,
  // numbers and references that merely contain the city's name.
  while (parts.length > 1 && key(parts.at(-1)) === key(city)) parts.pop();
  return parts.join(', ');
}

function normalizeDraft(draft) {
  return { ...draft, address: streetAddress(draft.address, draft.city) };
}

function formatAddress(draft) {
  const address = streetAddress(draft.address, draft.city);
  return [address, draft.address2, key(address) === key(draft.city) ? null : draft.city, draft.addressDescription].filter(Boolean).join(', ');
}

function canonicalReview(reviewed) {
  try {
    const value = JSON.parse(reviewed);
    value.address = key(streetAddress(value.address, value.city));
    return JSON.stringify(value);
  } catch { return null; }
}

// Se usa antes del modelo y de cualquier cotización del historial. Un resumen
// anterior nunca puede volver disponible un producto retirado del catálogo.
function catalogIssue(priced, products) {
  const items = priced.items || [];
  const quantities = new Map();
  const itemKey = item => JSON.stringify([String(item.product_id), String(item.variant_id || '')]);
  for (const item of items) {
    const key = itemKey(item);
    quantities.set(key, (quantities.get(key) || 0) + Number(item.quantity));
  }
  for (const item of items) {
    if (!item.matched) {
      return item.ambiguous
        ? `Para "${item.name}", ¿cuál prefieres: ${item.alternatives.join(' o ')}?`
        : `Necesito confirmar un producto: "${item.name}" no está disponible en el catálogo actual. El pedido todavía no está creado. ¿Quieres consultar otra opción?`;
    }
    if (!item.free_gift && (!Number.isFinite(Number(item.price)) || Number(item.price) <= 0)) {
      return `El precio de "${item.name}" está pendiente de revisión. Todavía no puedo confirmar el pedido.`;
    }
    const product = products.find(p => String(p.id) === String(item.product_id));
    if (!product) continue; // Promociones autorizadas pueden ser formatos compuestos.
    const variant = item.variant_id == null ? null : product.variants?.find(v => String(v.id) === String(item.variant_id));
    const stock = variant ? (variant.inventoryQuantity ?? variant.stock) : (product.inventoryQuantity ?? product.stock);
    if (product.active === false || product.available === false || variant?.available === false
        || (stock != null && Number(stock) !== -1 && (!Number.isFinite(Number(stock)) || Number(stock) < quantities.get(itemKey(item))))) {
      return `No hay disponibilidad suficiente de "${item.name}" para esa cantidad. Todavía no he creado el pedido. ¿Quieres ajustar la cantidad o consultar otra opción?`;
    }
  }
  return null;
}

function signature(draft, priced) {
  return JSON.stringify({
    items: priced.items.map(i => [key(i.name), Number(i.quantity), Number(i.price)]),
    total: Number(priced.total), name: key(draft.customer_name),
    address: key(streetAddress(draft.address, draft.city)), city: key(draft.city),
    ...(draft.address2 ? { address2: key(draft.address2) } : {}),
    ...(draft.addressDescription ? { addressDescription: key(draft.addressDescription) } : {}),
    phone: String(draft.customer_phone || ''), date: String(draft.delivery_date || ''), notes: key(draft.notes),
  });
}

function matchesReview(previous, current, priced, history = []) {
  if (previous._reviewed_order && canonicalReview(previous._reviewed_order) !== signature(current, priced)) return false;
  // Compatibilidad con conversaciones abiertas antes de este cambio: el último
  // mensaje saliente debe ser el resumen, con los mismos productos y total.
  // Solo nuestras aclaraciones de cierre pueden interponerse. Una pregunta
  // distinta, una campaña o una intervención humana invalidan este contexto.
  const reviewIndex = history.findLastIndex(m => m.direction === 'outbound' && !isReviewFollowup(m.content));
  const lastOutbound = history[reviewIndex];
  if (history.slice(reviewIndex + 1).some(m => m.direction === 'inbound'
      && (isMarketingOptOut(m.content) || isPurchaseDecline(m.content)
        || /^(?:no|nop|nope)[.!]*$/i.test(String(m.content || '').trim())))) return false;
  if (previous._reviewed_order) {
    return Boolean(lastOutbound && /todo correcto/i.test(lastOutbound.content)
      && key(lastOutbound.content).includes(key(pricing.summaryBlock(priced))));
  }
  const summary = parseConfirmedSummary(lastOutbound ? [lastOutbound] : []);
  return Boolean(summary && summary.total === Number(priced.total)
    && summary.items.length === priced.items.length && summary.items.length
    && summary.items.every((i, n) => key(i.name) === key(priced.items[n].name)
      && i.quantity === Number(priced.items[n].quantity)
      && i.lineTotal === Number(priced.items[n].price) * i.quantity)
    && key(streetAddress(previous.address, previous.city)) === key(streetAddress(current.address, current.city))
    && ['customer_name', 'city', 'customer_phone', 'delivery_date', 'address2', 'addressDescription'].every(field => key(previous[field]) === key(current[field])));
}

function priceReply(priced, products, { includeSummary = true } = {}) {
  const [item] = priced.items;
  const catalog = pricing.flattenCatalog(products);
  const candidate = item && catalog.find(p => p.product_id === String(item.product_id)
    && p.variant_id === (item.variant_id == null ? null : String(item.variant_id)));
  const single = priced.items.length === 1 && item.quantity > 1 && candidate?.price > 0
    ? `El precio de lista de una unidad de esa misma presentación es ${pricing.fmt(candidate.price)}.\n`
    : '';
  const detail = includeSummary ? pricing.summaryBlock(priced) : `El total es ${pricing.fmt(priced.total)}.`;
  return `${PRICE_REPLY_PREFIX}\n${single}${detail}`;
}

function reviewReply(draft, priced) {
  const phone = draft.requires_customer_phone ? `\n📞 ${draft.customer_phone}` : '';
  const date = draft.delivery_date ? `\n📅 Fecha solicitada: ${draft.delivery_date}` : '';
  const note = draft.notes ? `\n📝 Indicaciones: ${draft.notes}` : '';
  return `Revisa el resumen antes de crear tu pedido:\n\n${pricing.summaryBlock(priced)}\n👤 ${draft.customer_name}\n📍 ${formatAddress(draft)}${phone}${date}${note}\n\n¿Todo correcto? El pedido todavía no está creado y la entrega está pendiente de confirmación.`;
}

module.exports = { catalogIssue, signature, matchesReview, reviewReply, normalizeDraft, formatAddress,
  priceReply, REVIEW_REMINDER, PAYMENT_REVIEW_REPLY, TRANSFER_UNAVAILABLE_REPLY, isReviewFollowup, STICKER_REVIEW_REPLY, shouldRequestStickerConfirmation };
