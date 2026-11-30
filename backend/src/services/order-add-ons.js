'use strict';

const { createHash } = require('node:crypto');
const { formatDateEs, toISODate, todayISOChile } = require('./business-date');
const { getOrderProductCatalog, phoneVariants } = require('./order-product-catalog');
const { quoteOrder } = require('./manual-order-pricing');
const { syncOrderIntoUnstartedRoutes } = require('./delivery-items');
const { paymentBreakdown } = require('../utils/payment-breakdown');
const { crmOrderLabel } = require('../utils/order-reference');

const sources = {
  bot: { table: 'orders', key: 'id', status: 'status' },
  shopify: { table: 'shopify_orders', key: 'shopify_order_id', status: 'crm_status' },
};
const beforeDispatch = new Set(['draft', 'sent', 'nuevo', 'por_despachar', 'asignado_ruta', 'no_entregado']);
const payableShopify = new Set(['', 'pending', 'unpaid']);
const money = amount => '$' + Number(amount).toLocaleString('es-CL');

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function getOrder(client, orgId, source, id, lock = false) {
  const config = Object.hasOwn(sources, source) && sources[source];
  if (!config || !/^\d{1,32}$/.test(String(id)) ||
      (source === 'bot' && (Number(id) < 1 || Number(id) > 2147483647))) {
    fail(400, 'Pedido inválido.');
  }
  const { rows: [order] } = await client.query(
    'SELECT * FROM ' + config.table + ' WHERE ' + config.key + ' = $1 AND organization_id = $2' + (lock ? ' FOR UPDATE' : ''),
    [id, orgId]
  );
  if (!order) fail(404, 'Pedido no encontrado.');
  if (!beforeDispatch.has(order[config.status] || 'nuevo') || order.delivered_at ||
      (source === 'shopify' && (order.raw_json?.cancelledAt ||
        ['fulfilled', 'partial'].includes(String(order.fulfillment_status || '').toLowerCase())))) {
    fail(409, 'El pedido ya no está disponible para agregar productos antes del despacho.');
  }
  const date = toISODate(order.delivery_date);
  if (!date || date < todayISOChile()) fail(409, 'El pedido necesita una fecha de entrega vigente.');
  if (order.payment_marked_at || order.payment_method === 'mixto' ||
      (source === 'shopify' && !payableShopify.has(String(order.financial_status || '').toLowerCase()))) {
    fail(409, 'El pedido tiene un pago registrado o requiere revisar su medio de pago.');
  }
  if (source === 'bot') {
    const { rowCount } = await client.query(
      "SELECT 1 FROM payment_proofs WHERE organization_id = $1 AND order_id = $2 AND status IN ('pending', 'verified', 'pre_verified') LIMIT 1",
      [orgId, id]
    );
    if (rowCount) fail(409, 'El pedido tiene un comprobante de pago pendiente o verificado.');
  }
  const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
  if (!Array.isArray(items) || !items.length || order.total_price == null) {
    fail(409, 'El pedido necesita productos y un total registrados.');
  }
  return { order, items, date };
}

async function customerPhone(client, orgId, order) {
  if (order.customer_phone) return phoneVariants(order.customer_phone)[0];
  if (order.conversation_id) {
    const { rows: [chat] } = await client.query(
      "SELECT phone_number FROM conversations WHERE organization_id = $1 AND id = $2 AND source_channel = 'whatsapp'",
      [orgId, order.conversation_id]
    );
    if (chat) return phoneVariants(chat.phone_number)[0];
  }
  fail(409, 'El pedido necesita un teléfono de WhatsApp.');
}

async function findConversation(client, orgId, order, phone) {
  const phoneSQL = column => {
    const digits = "REGEXP_REPLACE(" + column + ", '[^0-9]', '', 'g')";
    return "(CASE WHEN " + digits + " ~ '^9[0-9]{8}$' THEN '56' || " + digits + " ELSE " + digits + " END)";
  };
  const { rows: [contact] } = await client.query(
    'SELECT 1 FROM contacts WHERE organization_id = $1 AND opt_out IS TRUE AND ' + phoneSQL('phone') + ' = $2 LIMIT 1',
    [orgId, phone]
  );
  if (contact) fail(409, 'El cliente pidió dejar de recibir ofertas.');
  const { rows: [chat] } = await client.query(
    "SELECT c.id, c.pipeline_state FROM conversations c WHERE c.organization_id = $1 AND c.source_channel = 'whatsapp'" +
    ' AND ' + phoneSQL('c.phone_number') + ' = $2' +
    ' AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)' +
    ' ORDER BY (c.id = $3) DESC NULLS LAST, c.last_message_at DESC NULLS LAST, c.id DESC LIMIT 1',
    [orgId, phone, order.conversation_id || null]
  );
  if (!chat) fail(409, 'Abre primero una conversación de WhatsApp con este cliente desde Chats.');
  if (chat.pipeline_state === 'opted_out') fail(409, 'El cliente pidió dejar de recibir ofertas.');
  return chat.id;
}

async function prepare(db, client, orgId, input, lock = false) {
  const { source, id, products, mode } = input;
  if (!['offer', 'add'].includes(mode) || !Array.isArray(products) || !products.length || products.length > 5 ||
      products.some(item => !/^\d{1,10}$/.test(String(item?.productId)) ||
        !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) ||
      new Set(products.map(item => String(Number(item.productId)))).size !== products.length) {
    fail(400, 'Selecciona entre 1 y 5 productos distintos e ingresa cantidades válidas.');
  }
  const { order, items, date } = await getOrder(client, orgId, source, id, lock);
  const phone = await customerPhone(client, orgId, order);
  const catalog = await getOrderProductCatalog(client, orgId, phone);
  const requested = products.map(({ productId, quantity }) => {
    const product = catalog.find(candidate => String(candidate.id) === String(productId));
    if (!product || (Number(product.stock) !== -1 && Number(product.stock) < quantity)) {
      fail(409, 'Un producto ya no tiene stock suficiente o dejó de estar disponible.');
    }
    return { productId, quantity };
  });
  const quote = await quoteOrder(db, orgId, phone, { items: requested });
  // Cada opción se puede aceptar por sí sola. Una promoción de combinación
  // pertenece a la cotización de los extras que el cliente confirma.
  const offeredItems = mode === 'offer' && requested.length > 1
    ? (await Promise.all(requested.map(item => quoteOrder(db, orgId, phone, { items: [item] })))).flatMap(option => option.items)
    : quote.items;
  const originalTotal = Number(order.total_price);
  const total = originalTotal + quote.total;
  if (!Number.isFinite(total) || originalTotal < 0) fail(409, 'Revisa el total del pedido.');
  const signature = createHash('sha256').update(JSON.stringify([orgId, source, id, date, order.updated_at,
    order.synced_at, order.payment_method, originalTotal, items, quote.signature])).digest('hex');
  const orderLabel = source === 'bot' ? crmOrderLabel(order.id) : order.shopify_name || '#' + id;
  const preview = { orderLabel, items: quote.items, originalTotal, extraTotal: quote.total, total, signature };
  if (mode === 'offer') {
    preview.conversationId = await findConversation(client, orgId, order, phone);
    preview.message = [
      '¡Hola! Tu pedido ' + orderLabel + ' está agendado para el ' + formatDateEs(date) + '. ¿Te gustaría sumar algo al mismo despacho?',
      ...offeredItems.map(item => '• ' + item.title + (item.quantity > 1 ? ' × ' + item.quantity : '') + ' — ' + money(item.line_total)),
      'Si te interesa alguna opción, dime cuál y te confirmo el total.',
    ].join('\n');
  }
  return { order, items, preview };
}

async function preview(db, orgId, input) {
  const result = await prepare(db, db.getPool(), orgId, input);
  return result.preview;
}

async function apply(db, orgId, input) {
  const { source, id, signature } = input;
  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    const { order, items, preview: result } = await prepare(db, client, orgId, { ...input, mode: 'add' }, true);
    if (signature !== result.signature) fail(409, 'El pedido o los precios cambiaron. Vuelve a revisar el total.');
    const updatedItems = [...items, ...result.items];
    const payment = paymentBreakdown(order.payment_method, result.total);
    const config = sources[source];
    const updateState = source === 'bot' ? 'updated_at = NOW()' : 'delivery_modified = TRUE';
    const { rows: [updated] } = await client.query(
      'UPDATE ' + config.table + ' SET items = $1, total_price = $2, payment_cash_amount = $3, payment_transfer_amount = $4, ' +
        updateState +
        ' WHERE ' + config.key + ' = $5 AND organization_id = $6 RETURNING *',
      [JSON.stringify(updatedItems), result.total, payment.cash, payment.transfer, id, orgId]
    );
    const syncedRoutes = await syncOrderIntoUnstartedRoutes(client, orgId, source, id, updatedItems, result.total);
    await client.query('COMMIT');
    return { before: order, after: updated, syncedRoutes };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '40P01') fail(409, 'La ruta se está actualizando. Revisa el pedido e inténtalo de nuevo.');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { preview, apply };
