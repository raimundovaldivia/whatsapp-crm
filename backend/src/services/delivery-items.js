const db = require('../db/database');
const { orderDeliveryFee, withOrderDeliveryFee } = require('../utils/address-details');
const { orderIsPaid } = require('../utils/payment-breakdown');
const deliveryNotifications = require('./delivery-notifications');

async function sendOrderEditNotification(...args) {
  if (typeof deliveryNotifications.sendOrderEditNotification !== 'function') {
    return { sent: false, skipped: true, reason: 'NOTIFICATION_UNAVAILABLE' };
  }
  try {
    return await deliveryNotifications.sendOrderEditNotification(...args);
  } catch (error) {
    return { sent: false, skipped: true, reason: 'SEND_FAILED', error: error.message };
  }
}

function replaceRouteOrder(rawStops, source, id, items, total) {
  const stops = Array.isArray(rawStops) ? rawStops : JSON.parse(rawStops || '[]');
  return stops.map(stop => stop.source === source && String(stop.id) === String(id)
    ? { ...stop, items, totalPrice: total, total_price: total }
    : stop);
}

async function syncOrderIntoUnstartedRoutes(client, organizationId, source, id, items, total) {
  const { rows: routes } = await client.query(
    `SELECT id, status, orders, optimized_route
       FROM delivery_routes
      WHERE organization_id = $1
        AND status IN ('draft', 'sent')
        AND started_at IS NULL
      FOR UPDATE`,
    [organizationId]
  );
  let updated = 0;
  for (const route of routes) {
    const members = Array.isArray(route.orders) ? route.orders : JSON.parse(route.orders || '[]');
    if (!members.some(stop => stop.source === source && String(stop.id) === String(id))) continue;
    await client.query(
      `UPDATE delivery_routes
          SET orders = $1::jsonb,
              optimized_route = $2::jsonb,
              load_checklist = CASE WHEN status = 'sent' THEN '{}'::jsonb ELSE load_checklist END
        WHERE id = $3 AND organization_id = $4`,
      [
        JSON.stringify(replaceRouteOrder(route.orders, source, id, items, total)),
        JSON.stringify(replaceRouteOrder(route.optimized_route, source, id, items, total)),
        route.id,
        organizationId,
      ]
    );
    updated += 1;
  }
  return updated;
}

async function routeItems(req, res) {
  let client;
  try {
    const raw = await db.getSetting(req.orgId, 'modules');
    const modules = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw || {};
    if (modules.edit_delivered_items !== true) return res.status(403).json({ error: 'Edición de productos desactivada' });
    const { source, id, items } = req.method === 'GET' ? req.query : req.body;
    if (!['bot','shopify'].includes(source)) return res.status(400).json({ error: 'Pedido inválido' });
    client = await db.getPool().connect();
    await client.query('BEGIN');
    const driver = ['repartidor','coordinador'].includes(req.role) ? req.userId : null;
    const { rows: [route] } = await client.query(`SELECT * FROM delivery_routes WHERE id=$1 AND organization_id=$2
      AND ($3::int IS NULL OR driver_user_id=$3 OR driver_user_id IS NULL) FOR UPDATE`, [Number(req.params.id), req.orgId, driver]);
    const members = Array.isArray(route?.orders) ? route.orders : JSON.parse(route?.orders || '[]');
    if (!route || !members.some(o => o.source === source && String(o.id) === String(id))) throw Object.assign(new Error('Pedido fuera de tu ruta'), { status: 404 });
    if (!['sent','in_progress','completed'].includes(route.status)) throw Object.assign(new Error('Ruta no disponible'), { status: 409 });
    const table = source === 'bot' ? 'orders' : 'shopify_orders', column = source === 'bot' ? 'id' : 'shopify_order_id';
    const key = source === 'bot' ? Number(id) : String(id);
    const { rows: [order] } = await client.query(`SELECT * FROM ${table} WHERE ${column}=$1 AND organization_id=$2 FOR UPDATE`, [key,req.orgId]);
    if (!order) throw Object.assign(new Error('Pedido no encontrado'), { status: 404 });
    let result;
    if (req.method === 'GET') {
      const list = Array.isArray(order.items) ? order.items : JSON.parse(order.items || '[]');
      result = { items: list.map(i => ({ name:i.name || i.title || '',quantity:Number(i.quantity)||0,price:Number(i.price)||0,extra:!!i._deliveryExtra })),total:Number(order.total_price)||0 };
    } else {
      if (!Array.isArray(items) || items.length > 100 || items.some(i => !i || typeof i.name !== 'string' || !i.name.trim() || !Number.isSafeInteger(i.quantity) || i.quantity < 0 || i.quantity > 1000 || !Number.isSafeInteger(i.price) || i.price < 0 || i.price > 100000000)) throw Object.assign(new Error('Productos inválidos'), { status: 400 });
      const clean = items.filter(i => i.quantity > 0).map(i => ({ name:i.name.slice(0,200), title:i.name.slice(0,200), quantity:i.quantity, price:i.price, ...(i.extra ? {_deliveryExtra:true}: {}) }));
      const deliveryFee = source === 'bot' ? orderDeliveryFee(order.shipping_address) : 0;
      const total = clean.reduce((s,i) => s+i.quantity*i.price,0) + deliveryFee;
      if (!Number.isSafeInteger(total)) throw Object.assign(new Error('Total inválido'), {status:400});
      if (orderIsPaid(source, order) && total !== Number(order.total_price)) {
        throw Object.assign(new Error('Este pedido ya fue pagado. Conserva el total y registra cualquier venta adicional en otro pedido.'), { status: 409 });
      }
      const params = [JSON.stringify(clean), String(total), key, req.orgId];
      if (deliveryFee) params.push(JSON.stringify(withOrderDeliveryFee(order.shipping_address, deliveryFee, total)));
      await client.query(`UPDATE ${table} SET items=$1,total_price=$2,delivery_modified=TRUE
        ${deliveryFee ? ', shipping_address=$5' : ''} WHERE ${column}=$3 AND organization_id=$4`, params);
      // La ruta conserva una copia de cada pedido para funcionar sin conexión.
      // Mantenerla sincronizada evita que la carga muestre cantidades antiguas
      // después de una corrección hecha por el repartidor o el administrador.
      const syncedOrders = replaceRouteOrder(route.orders, source, id, clean, total);
      const syncedOptimized = replaceRouteOrder(route.optimized_route, source, id, clean, total);
      await client.query(
        `UPDATE delivery_routes
            SET orders=$1, optimized_route=$2,
                load_checklist=CASE WHEN status='sent' THEN '{}'::jsonb ELSE load_checklist END
          WHERE id=$3 AND organization_id=$4`,
        [JSON.stringify(syncedOrders), JSON.stringify(syncedOptimized), route.id, req.orgId]
      );
      if (route.status === 'draft' || route.status === 'sent') {
        await syncOrderIntoUnstartedRoutes(client, req.orgId, source, id, clean, total);
      }
      result = {items:clean,total};
    }
    await client.query('COMMIT');
    if (req.method !== 'GET') {
      result.notification = await sendOrderEditNotification(req.orgId, {
        source,
        id,
        before: order,
        after: { ...order, items: result.items, total_price: String(result.total) },
      });
    }
    res.json({success:true,...result});
  } catch (err) {
    if(client) await client.query('ROLLBACK');
    res.status(err.status || 500).json({error:err.message});
  } finally {client?.release();}
}
module.exports = { routeItems, syncOrderIntoUnstartedRoutes };
