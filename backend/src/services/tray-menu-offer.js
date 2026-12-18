'use strict';

const pricing = require('./order-pricing');
const { chileDay } = require('./promotion-context');
const { withShipping } = require('./quantity-pricing');

const months = 'enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre'.split(' ');
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function readMenu(message, now) {
  if (message.direction !== 'outbound' || !message.created_at || message.status === 'failed') return null;
  // Los envíos masivos se registran como AI sin agente ni traza de modelo.
  // Una respuesta generada por Diva en un turno normal no autoriza un precio.
  const sentByStore = message.sent_by === 'human'
    || (message.sent_by === 'ai' && !message.agent_type && !message.ai_model && !message.prompt_version);
  if (!sentByStore) return null;
  const text = normalize(message.content);
  const sentDay = chileDay(message.created_at);
  const today = chileDay(now);
  if (!sentDay || !today || sentDay > today) return null;

  // Un menú enviado por la tienda puede publicar un total común para dos
  // alternativas. Solo se cotiza aquí la línea que contiene bandejas solas.
  const amount = text.match(/\blas dos a \$\s*(\d{1,3}(?:\.\d{3})+|\d{4,6}) en total:\s*$/m);
  const trays = [...text.matchAll(/^\d+\) combo (?:dos|2) bandejas (jumbo|xl|l|m): 2 bandejas \1 de (20|30) huevos, cada una en blancos, cafes o mixtos\.?\s*$/gm)];
  const terms = text.match(/^ambos con despacho gratis en la serena y coquimbo, y la promo vale hasta el (?:lunes|martes|miercoles|jueves|viernes|sabado|domingo) (\d{1,2}) de ([a-z]+) a las 23:59\.?\s*$/m);
  if (!amount || trays.length !== 1 || !terms) return null;
  const month = months.indexOf(terms[2]) + 1;
  const day = Number(terms[1]);
  if (!month || day < 1 || day > 31) return null;
  const year = Number(sentDay.slice(0, 4));
  const sent = Date.parse(sentDay);
  let expiry = new Date(Date.UTC(year, month - 1, day));
  if (expiry.getTime() < sent) expiry = new Date(Date.UTC(year + 1, month - 1, day));
  if (expiry.getUTCDate() !== day || expiry.getTime() - sent > 31 * 86400000) return null;
  const expiresOn = expiry.toISOString().slice(0, 10);
  if (today > expiresOn) return null;
  const total = Number(amount[1].replace(/\./g, ''));
  return { format: trays[0][1].toUpperCase() + '-' + trays[0][2], total, expiresOn };
}

function cartFormat(priced, products) {
  if (!priced.items?.length || priced.items.some(item => !item.matched || item.free_gift || item.locked_quote)) return null;
  if (priced.items.reduce((quantity, item) => quantity + item.quantity, 0) !== 2) return null;
  const formats = priced.items.map(item => {
    const product = products.find(candidate => String(candidate.id) === String(item.product_id));
    return /^DR-EGG-V2-(JUMBO|XL|L|M)-(20|30)-(?:MIXTO|CAFE|BLANCO)$/.exec(product?.sku || '')?.slice(1).join('-');
  });
  return formats.every(format => format === formats[0]) ? formats[0] || null : null;
}

function quote(priced, products, draft, history, now, shippingRule) {
  const format = cartFormat(priced, products);
  if (!format) return null;
  const city = normalize(draft.city).trim();
  const freeShipping = city === 'la serena' || city === 'coquimbo';
  if (city && !freeShipping) return null;

  const offer = history.reduce((best, message) => {
    const candidate = readMenu(message, now);
    if (!candidate || candidate.format !== format || (draft.delivery_date && draft.delivery_date > candidate.expiresOn)) return best;
    return !best || candidate.total < best.total ? candidate : best;
  }, null);
  if (!offer) return null;

  const specialPrices = Object.fromEntries(priced.items.map(item => [item.product_id, {
    unitPrice: offer.total / 2, campaignUnitPrice: true,
  }]));
  const menuPrice = pricing.priceItems(priced.items, products, { specialPrices });
  return freeShipping ? { ...menuPrice, deliveryFee: 0, productsTotal: menuPrice.total }
    : withShipping(menuPrice, shippingRule);
}

module.exports = { cartFormat, quote };
