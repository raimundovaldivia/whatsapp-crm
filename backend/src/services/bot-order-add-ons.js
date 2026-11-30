'use strict';

const { randomUUID } = require('node:crypto');
const addOns = require('./order-add-ons');
const { getOrderProductCatalog } = require('./order-product-catalog');
const { crmOrderLabel } = require('../utils/order-reference');

const marker = /^order-add-on:(\d+):([a-f0-9-]{36})$/;
const money = value => '$' + Number(value).toLocaleString('es-CL');
const words = value => String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const clean = value => words(value).replace(/[^a-z0-9]+/g, ' ').trim();
const productName = product => clean(product.title);
const complement = /\b(?:quesos?|aceitunas?)\b/;

function result(conversation, response, data = {}) {
  return { response, agentType: 'orders', newState: conversation.pipeline_state || 'done', ...data };
}

function withQuote(conversation, id, offer, initial = false) {
  const quantity = offer.quantity === 1 ? '1 unidad de' : offer.quantity + ' unidades de';
  const text = initial
    ? offer.trayPromotion
      ? 'Con la promoción de 2 bandejas, puedes sumar otra (' + offer.title + ') por ' + money(offer.price) + '. ¿La agrego al mismo despacho?'
      : '¿Te gustaría sumar ' + quantity + ' ' + offer.title + ' por ' + money(offer.price) + ' al mismo despacho?'
    : 'Puedo sumar ' + quantity + ' ' + offer.title + ' por ' + money(offer.price) +
      '. El nuevo total sería ' + money(offer.total) + '. ¿Lo agrego al pedido?';
  return result(conversation, text, { promptVersion: 'order-add-on:' + id + ':' + offer.token });
}

function suggested(catalog, items) {
  const trays = items.reduce((sum, item) => {
    const id = item.product_id ?? item.productId;
    const catalogItem = id != null && catalog.find(product => String(product.id) === String(id));
    return sum + (addOns.isEggTray(catalogItem || item) ? Math.max(0, Number(item.quantity) || 0) : 0);
  }, 0);
  if (trays === 1) {
    return catalog.find(p => addOns.isEggTray(p) && addOns.quantityInOrder(items, p) === 1 && addOns.hasStock(p, 2));
  }
  if (trays < 2) return null;
  return catalog.find(p => complement.test(productName(p)) && addOns.quantityInOrder(items, p) === 0 && addOns.hasStock(p));
}

function matches(catalog, term) {
  const exact = catalog.filter(p => productName(p) === term);
  if (exact.length) return exact;
  const tokens = term.split(' ').map(token => /^(?:bandejas|quesos|aceitunas|huevos)$/.test(token) ? token.slice(0, -1) : token);
  return catalog.filter(p => {
    const name = ' ' + productName(p) + ' ';
    return tokens.every(token => name.includes(' ' + token + ' ') || name.includes(' ' + token + 's '));
  });
}

function readReply(text) {
  const value = clean(text);
  if (!/[¿?]/u.test(text)) {
    if (/^(?:no(?: gracias| por ahora| agregues nada| lo dejes fuera)?|solo el pedido|dejalo asi|asi esta bien|sin extras)$/.test(value)) {
      return { kind: 'decline' };
    }
    if (String(text).trim() === '👍' ||
        /^(?:(?:si+|dale|ok(?:ay|ey)?|claro|acepto|confirmo)(?: (?:agregalo|sumalo|agregala|sumala))?|agregalo|sumalo|agregala|sumala)(?: (?:por favor|porfa|gracias))?$/.test(value)) {
      return { kind: 'accept' };
    }
  }
  const product = value.match(/^(?:(?:si|dale|ok) )?(?:tienes|tienen|hay|mejor|prefiero|quiero|agrega(?:me)?|suma(?:me)?|cuanto cuesta|a cuanto esta) (.+)$/);
  if (!product) return null;
  const description = product[1].replace(/ (?:por favor|porfa|gracias)$/, '');
  if (/\b(?:hoy|manana|despacho|pedido|entrega|direccion|horario|pago|transferencia|cancelar|pero|si|o|y|sin|en vez|cambiar)\b/.test(description)) return null;
  const count = description.match(/^(un|una|uno|dos|tres|cuatro|cinco|\d{1,2}) (.+)$/);
  const spelled = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
  const quantity = count ? spelled[count[1]] || Number(count[1]) : 1;
  const term = count ? count[2] : description;
  return quantity >= 1 && quantity <= 20 && term.length <= 120 ? { kind: 'product', term, quantity } : null;
}

async function change(pool, orgId, conversationId, id, previousToken, data) {
  const { rowCount } = await pool.query(
    'UPDATE orders SET bot_add_on = $5::jsonb WHERE organization_id = $1 AND conversation_id = $2 AND id = $3 ' +
    "AND (CASE WHEN $4::text IS NULL THEN bot_add_on IS NULL ELSE bot_add_on->>'token' = $4 AND bot_add_on->>'status' = 'open' END) RETURNING id",
    [orgId, conversationId, id, previousToken, JSON.stringify(data)]
  );
  return rowCount === 1;
}

async function quote(db, orgId, id, productId, quantity, context) {
  const prepared = await addOns.prepare(db, db.getPool(), orgId,
    { source: 'bot', id, mode: 'add', products: [{ productId: String(productId), quantity }] }, false, context);
  const { preview, date } = prepared;
  return {
    status: 'open', token: randomUUID(), productId: String(productId), quantity, date,
    title: preview.items[0].title, price: preview.extraTotal, total: preview.total, trayPromotion: preview.trayPromotion,
  };
}

async function catalogFor(db, orgId, order, conversation, pool) {
  const phone = await addOns.customerPhone(pool, orgId, order);
  const chatId = await addOns.findConversation(pool, orgId, order, phone);
  if (String(chatId) !== String(conversation.id)) return null;
  const catalog = await getOrderProductCatalog(pool, orgId, phone);
  return catalog.filter(addOns.isActive);
}

async function offer(db, orgId, conversation, id, { now, cutoffTime }) {
  if ((conversation.source_channel || 'whatsapp') !== 'whatsapp' ||
      (conversation.agent_mode && conversation.agent_mode !== 'ai') ||
      conversation.pipeline_state === 'opted_out' ||
      await db.getSetting(orgId, 'bot_sales_enabled') === 'false') return null;
  const pool = db.getPool();
  const context = { now, cutoffTime, conversationId: conversation.id };
  try {
    const { order, items } = await addOns.getOrder(pool, orgId, 'bot', id, false, context);
    if (order.bot_add_on) return null;
    const catalog = await catalogFor(db, orgId, order, conversation, pool);
    const product = catalog && suggested(catalog, items);
    if (!product) return null;
    const proposal = await quote(db, orgId, id, product.id, 1, context);
    if (addOns.isEggTray(product) ? !proposal.trayPromotion : !(proposal.price > 0)) return null;
    if (!await change(pool, orgId, conversation.id, id, null, proposal)) return null;
    return withQuote(conversation, id, proposal, true);
  } catch (error) {
    if (![400, 404, 409].includes(error.status)) console.warn('[Bot order add-on] No se pudo preparar la oferta:', error.message);
    return null;
  }
}

async function reply(db, orgId, conversation, text, history, now) {
  if ((conversation.source_channel || 'whatsapp') !== 'whatsapp' ||
      (conversation.agent_mode && conversation.agent_mode !== 'ai') ||
      conversation.pipeline_state === 'opted_out') return null;
  const outbound = history.findLast(message => message.direction === 'outbound');
  const ref = outbound?.sent_by === 'ai' && outbound.status !== 'failed' && marker.exec(outbound.prompt_version || '');
  if (!ref) return null;
  const [, id, token] = ref;
  const pool = db.getPool();
  const action = readReply(text);
  try {
    const { rows: [row] } = await pool.query(
      'SELECT bot_add_on FROM orders WHERE organization_id = $1 AND conversation_id = $2 AND id = $3',
      [orgId, conversation.id, id]
    );
    const current = row?.bot_add_on;
    if (current?.token !== token) return action?.kind === 'accept'
      ? result(conversation, 'Revisa la última oferta antes de confirmar el extra.') : null;
    if (current.status !== 'open') return action?.kind === 'accept'
      ? result(conversation, null, { skipped: true, reason: 'ORDER_ADD_ON_HANDLED' }) : null;
    const close = () => change(pool, orgId, conversation.id, id, token, { ...current, status: 'closed' });
    let selected = action;
    if (current.choices) {
      const label = clean(text);
      const term = /^[1-5]$/.test(label) ? current.choices[Number(label) - 1] : current.choices.find(choice => choice === label);
      if (term) selected = { kind: 'product', term, quantity: current.quantity };
    }
    if (!selected || selected.kind === 'decline') {
      await close();
      return selected ? result(conversation, 'Claro 😊 Tu pedido sigue agendado como estaba.') : null;
    }
    let cutoffTime = null;
    const deliveryInfo = await db.getSetting(orgId, 'delivery_info');
    try {
      const delivery = JSON.parse(deliveryInfo || '{}');
      cutoffTime = delivery.cutoffTime || delivery.schedule?.match(/horario habitual:\s*pedidos hasta las ((?:[01]\d|2[0-3]):[0-5]\d) inclusive/i)?.[1] || null;
    } catch { /* Usar el horario de cierre habitual. */ }
    const context = { now, cutoffTime, conversationId: conversation.id, token };
    try {
      if (await db.getSetting(orgId, 'bot_sales_enabled') === 'false') {
        throw Object.assign(new Error('Las ventas están pausadas.'), { status: 409 });
      }
      const { order, items, date } = await addOns.getOrder(pool, orgId, 'bot', id, false, context);
      if (current.date !== date) throw Object.assign(new Error('Cambió la fecha del pedido.'), { status: 409 });
      const catalog = await catalogFor(db, orgId, order, conversation, pool);
      if (!catalog) {
        await close();
        return null;
      }
      if (selected.kind === 'accept' && current.productId) {
        try {
          const { after } = await addOns.apply(db, orgId, {
            source: 'bot', id, products: [{ productId: current.productId, quantity: current.quantity }],
          }, context);
          return result(conversation, '¡Listo! Agregué ' + current.quantity + ' × ' + current.title +
            ' al pedido ' + crmOrderLabel(id) + '. El nuevo total es ' + money(after.total_price) + ' 😊',
          { orderUpdated: { orderId: Number(id) } });
        } catch (error) {
          if (error.code !== 'ADD_ON_PRICE_CHANGED') throw error;
          const next = await quote(db, orgId, id, current.productId, current.quantity, context);
          if (!await change(pool, orgId, conversation.id, id, token, next)) return result(conversation, null, { skipped: true });
          const quoted = withQuote(conversation, id, next);
          return { ...quoted, response: 'El precio del extra cambió. ' + quoted.response };
        }
      }
      if (selected.kind === 'accept') {
        return result(conversation, 'Indícame el número o nombre de la opción que prefieres.', { promptVersion: outbound.prompt_version });
      }
      const named = matches(catalog, selected.term);
      if (!named.length) {
        await close();
        return null;
      }
      const inStock = named.filter(product => addOns.hasStock(product, addOns.quantityInOrder(items, product) + selected.quantity));
      if (!inStock.length) {
        await close();
        return result(conversation, 'Por ahora no tengo stock suficiente de ese extra. Tu pedido sigue agendado.');
      }
      if (inStock.length > 1) {
        const options = inStock.slice(0, 5);
        const next = { status: 'open', token: randomUUID(), date, quantity: selected.quantity, choices: options.map(productName) };
        if (!await change(pool, orgId, conversation.id, id, token, next)) return result(conversation, null, { skipped: true });
        return result(conversation, '¿Cuál de estas opciones quieres que cotice para tu pedido?\n' +
          options.map((p, index) => (index + 1) + '. ' + p.title).join('\n'),
        { promptVersion: 'order-add-on:' + id + ':' + next.token });
      }
      const next = await quote(db, orgId, id, inStock[0].id, selected.quantity, context);
      if (!await change(pool, orgId, conversation.id, id, token, next)) return result(conversation, null, { skipped: true });
      return withQuote(conversation, id, next);
    } catch (error) {
      if (error.status === 409 && await close()) {
        return result(conversation, error.message.includes('stock')
          ? 'Ya no tengo stock suficiente para agregar ese extra. Tu pedido sigue agendado.'
          : error.message.startsWith('Un producto')
            ? 'Ese extra dejó de estar disponible. Tu pedido sigue agendado.'
            : 'El pedido ya no está disponible para sumar ese extra.');
      }
      if (error.status === 409) return result(conversation, null, { skipped: true, reason: 'ORDER_ADD_ON_HANDLED' });
      throw error;
    }
  } catch (error) {
    console.warn('[Bot order add-on] No se pudo resolver la respuesta:', error.message);
    return action ? result(conversation, 'Por ahora no puedo confirmar el extra. Tu pedido sigue registrado.') : null;
  }
}

module.exports = { offer, reply };
