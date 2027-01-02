const { dispatchCashReceiver } = require('../utils/payment-breakdown');
const TZ = 'America/Santiago';
const dayOf = value => new Date(value).toLocaleDateString('sv-SE', { timeZone: TZ });
function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}
function summarize(routes, orders, expenses, from, to, warehousePayments = [], cashCollections = [], installments = []) {
  const orderMap = new Map(orders.map(o => [`${o.source}_${o.id}`, o]));
  const warehouseKeys = new Set(warehousePayments.map(order => `bot_${order.id}`));
  const delivered = new Map();
  for (const route of routes) {
    const stops = route.optimized_route?.length ? route.optimized_route : route.orders || [];
    for (const stop of stops) {
      const key = `${stop.source}_${stop.id}`;
      if (warehouseKeys.has(key) || !['entregado', 'partial'].includes(route.stop_statuses?.[key])) continue;
      const at = route.stop_times?.[key] || route.completed_at || route.sent_at || route.created_at;
      // One receipt per order, even if an old route repeats a delivered stop.
      if (delivered.has(key) && new Date(delivered.get(key).at) >= new Date(at)) continue;
      delivered.set(key, { route, stop, key, at });
    }
  }
  for (const [key, order] of orderMap) {
    if (delivered.has(key) || warehouseKeys.has(key)) continue;
    const knownDelivery = order.dispatched_at && order.dispatch_details?.dispatchedBy;
    const receiver = dispatchCashReceiver(order);
    if (!knownDelivery && !receiver) continue;
    const at = order.dispatched_at || order.payment_marked_at;
    delivered.set(key, { key, route: {}, stop: { id: order.id, orderName: order.order_label }, at, manual: true });
  }
  const receipts = [], unresolved = [];
  const cashReceiptsByVisit = new Map();
  const deliveriesByVisit = new Set();
  const drivers = new Map();
  const driverFor = (id, name) => {
    const key = id == null ? `name:${name || 'Sin repartidor'}` : `id:${id}`;
    if (!drivers.has(key)) drivers.set(key, {
      key, driverId: id ?? null, driver: name || 'Sin repartidor',
      deliveries: 0, cashDeliveries: 0, warehouseCashSales: 0, cash: 0, expenses: 0,
      adjustments: 0, unresolved: 0, expectedCash: 0,
    });
    return drivers.get(key);
  };
  for (const { route, stop, key, at, manual } of delivered.values()) {
    const day = dayOf(at);
    const deliveryInRange = day >= from && day <= to;
    const order = orderMap.get(key);
    const amounts = route.stop_payment_amounts?.[key];
    const method = Object.hasOwn(route.stop_payments || {}, key)
      ? route.stop_payments[key] : (amounts?.visitKey ? null : order?.payment_method);
    const extras = (route.stop_extras?.[key] || []).reduce((sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0);
    const total = Number(order?.total_price ?? (Number(stop.totalPrice || 0) + extras));
    const dispatchPerson = order?.dispatch_details?.dispatchedBy;
    const receiver = order && dispatchCashReceiver(order);
    const cash = method === 'efectivo' ? (manual && !receiver ? 0 : (amounts?.cashDeclared || amounts?.visitKey) ? Number(amounts.cash) : total)
      : method === 'mixto' ? Number(amounts?.cash ?? order?.payment_cash_amount) : 0;
    const recordedCashDay = receiver ? dayOf(order.payment_marked_at) : amounts?.cashPaidOn;
    const datedCash = cash > 0 && validDate(recordedCashDay);
    const cashDay = datedCash ? recordedCashDay : day;
    const cashInRange = cash > 0 && cashDay >= from && cashDay <= to;
    if (!deliveryInRange && !cashInRange) continue;
    const driver = deliveryInRange && (!manual || dispatchPerson) ? driverFor(dispatchPerson?.id ?? route.driver_user_id, dispatchPerson?.name || route.driver_name) : null;
    const visitId = amounts?.visitKey ? JSON.stringify([route.id, amounts.visitKey, at]) : key;
    if (driver && !deliveriesByVisit.has(visitId)) {
      driver.deliveries += 1;
      deliveriesByVisit.add(visitId);
    }
    const row = { key, day, at, customer: stop.customerName || order?.customer_name || 'Cliente',
      label: stop.orderName || '#' + stop.id, cash, approximateDate: !manual && !route.stop_times?.[key] };
    if (amounts?.cashPending) continue;
    if (!method || method === 'otro' || !Number.isFinite(cash) || cash < 0 || (method === 'mixto' && (cash <= 0 || cash >= total))) {
      if (!driver) continue;
      unresolved.push({ ...row, driver: driver.driver, driverId: driver.driverId, cash: null });
      driver.unresolved += 1;
    } else if (cashInRange) {
      const collector = driverFor(receiver?.id ?? route.driver_user_id, receiver?.name || route.driver_name);
      const receiptDate = datedCash ? { day: cashDay, at: receiver ? order.payment_marked_at : cashDay + 'T12:00:00.000Z', approximateDate: false } : {};
      const receiptKey = JSON.stringify([visitId, collector.key, cashDay]);
      const current = cashReceiptsByVisit.get(receiptKey);
      if (current) {
        current.cash += cash;
        current.label += ' · ' + row.label;
        current.orders.push({ key, label: row.label, cash });
      } else {
        const receipt = { ...row, ...receiptDate, driver: collector.driver, driverId: collector.driverId,
          ...(amounts?.visitKey ? { orders: [{ key, label: row.label, cash }] } : {}) };
        receipts.push(receipt);
        cashReceiptsByVisit.set(receiptKey, receipt);
        collector.cashDeliveries += 1;
      }
      collector.cash += cash;
    }
  }
  for (const order of warehousePayments) {
    const receiver = dispatchCashReceiver(orderMap.get(`bot_${order.id}`) || {});
    const driver = driverFor(receiver?.id ?? order.driver_user_id, receiver?.name || order.driver_name);
    const cash = Number(order.payment_cash_amount);
    driver.warehouseCashSales += 1;
    driver.cash += cash;
    receipts.push({
      key: `bot_${order.id}`, day: order.day, at: order.paid_at, customer: order.customer_name || 'Cliente',
      label: `#DR-${order.id} · Bodega`, driver: driver.driver, driverId: driver.driverId, cash, approximateDate: false,
    });
  }
  for (const visit of cashCollections) {
    const driver = driverFor(visit.receiver_id, visit.receiver_name);
    const cash = Number(visit.collected_amount);
    driver.cash += cash;
    receipts.push({
      key: `collection_${visit.id}`, day: dayOf(visit.resolved_at), at: visit.resolved_at,
      customer: visit.customer_name, label: `${visit.order_label} · Cobro en ruta`,
      driver: driver.driver, driverId: driver.driverId, cash, approximateDate: false,
    });
  }
  const transferInstallments = [];
  for (const installment of installments) {
    const { id, source, order_id, order_name, customer_name, day, method, amount, received_by, received_by_name } = installment;
    const orderLabel = order_name || (source === 'bot' ? `#DR-${order_id}` : `#${order_id}`);
    const row = { key: `installment_${id}`, day, customer: customer_name || 'Cliente',
      label: `${orderLabel} · Abono`, driver: received_by_name, driverId: received_by, amount: Number(amount) };
    if (method === 'efectivo') {
      driverFor(received_by, received_by_name).cash += row.amount;
      receipts.push({ ...row, cash: row.amount, approximateDate: false });
    } else {
      transferInstallments.push(row);
    }
  }
  const daily = new Map();
  const getDay = day => { if (!daily.has(day)) daily.set(day, { day, cash: 0, expenses: 0 }); return daily.get(day); };
  receipts.forEach(row => { getDay(row.day).cash += row.cash; });
  expenses.forEach(row => {
    const amount = Number(row.amount) || 0;
    getDay(row.day).expenses += amount;
    driverFor(row.driver_user_id, row.driver_name).expenses += amount;
  });
  const byDriver = [...drivers.values()].map(row => ({
    ...row,
    expectedCash: row.cash - row.expenses,
  })).sort((a, b) => b.expectedCash - a.expectedCash || a.driver.localeCompare(b.driver, 'es'));
  return { receipts: receipts.sort((a,b) => b.day.localeCompare(a.day)), unresolved,
    cash: receipts.reduce((sum, row) => sum + row.cash, 0),
    expenses: expenses.reduce((sum, row) => sum + Number(row.amount), 0),
    expenseCount: expenses.length, transferInstallments, byDay: [...daily.values()].sort((a,b) => a.day.localeCompare(b.day)), byDriver };
}
async function report(pool, orgId, from, to) {
  const [routes, orders, expenses, movements, warehousePayments, cashCollections, installments] = await Promise.all([
    // Read all marked routes: an old route can have a delivery during this period.
    pool.query(`SELECT id,orders,optimized_route,stop_statuses,stop_payments,stop_payment_amounts,
      stop_extras,stop_times,completed_at,sent_at,created_at,driver_user_id,driver_name FROM delivery_routes
      WHERE organization_id=$1 AND status <> 'draft' AND stop_statuses IS NOT NULL`, [orgId]),
    pool.query(`SELECT 'bot' AS source,id::text AS id,total_price::text AS total_price,payment_method,payment_cash_amount,customer_name,
        CASE WHEN payment_record_source='dispatch_cash_declared' OR
          (status='paid' AND payment_record_source IS DISTINCT FROM 'collection_cash_reset') THEN payment_marked_at AT TIME ZONE 'UTC' END AS payment_marked_at,
        delivered_at AT TIME ZONE 'UTC' AS dispatched_at, dispatch_details, CONCAT('#DR-',id) AS order_label
      FROM orders WHERE organization_id=$1 UNION ALL
      SELECT 'shopify',shopify_order_id,total_price::text,payment_method,payment_cash_amount,customer_name,
        CASE WHEN payment_record_source='dispatch_cash_declared' OR
          (LOWER(financial_status)='paid' AND payment_record_source IS DISTINCT FROM 'collection_cash_reset') THEN payment_marked_at AT TIME ZONE 'UTC' END,
        delivered_at AT TIME ZONE 'UTC', dispatch_details, shopify_name
      FROM shopify_orders WHERE organization_id=$1`, [orgId]),
    pool.query(`SELECT amount,driver_user_id,driver_name,TO_CHAR(((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Santiago')::date,'YYYY-MM-DD') AS day
      FROM delivery_expenses WHERE organization_id=$1
      AND ((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Santiago')::date BETWEEN $2::date AND $3::date`, [orgId, from, to]),
    pool.query(`SELECT m.return_id,m.amount,m.created_at,r.driver_user_id,u.name AS driver_name,
        TO_CHAR((m.created_at AT TIME ZONE 'America/Santiago')::date, 'YYYY-MM-DD') AS day,
        NULL::bigint AS refund_id, NULL::text AS customer_name, NULL::text AS order_label
      FROM return_money_movements m LEFT JOIN order_returns r ON r.id=m.return_id AND r.organization_id=m.organization_id
      LEFT JOIN users u ON u.id=r.driver_user_id AND u.organization_id=m.organization_id
      WHERE m.organization_id=$1 AND m.method='efectivo'
      AND (m.created_at AT TIME ZONE 'America/Santiago')::date BETWEEN $2::date AND $3::date
      UNION ALL
      SELECT NULL, -r.amount, r.created_at, r.responsible_id, r.responsible_name, TO_CHAR(r.refunded_on, 'YYYY-MM-DD'),
        r.id, c.customer_name, CONCAT('#DR-',c.order_id)
      FROM payment_account_refunds r JOIN payment_account_credits c USING (organization_id, proof_id)
      WHERE r.organization_id=$1 AND r.method='efectivo' AND r.refunded_on BETWEEN $2::date AND $3::date
      ORDER BY day, created_at`, [orgId,from,to]),
    pool.query(`SELECT o.id, o.customer_name, o.payment_cash_amount,
      o.warehouse_payment_receiver_id AS driver_user_id, COALESCE(NULLIF(u.name, ''), u.email) AS driver_name,
      o.payment_marked_at AT TIME ZONE 'UTC' AS paid_at,
      TO_CHAR((o.payment_marked_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date, 'YYYY-MM-DD') AS day
      FROM orders o
      JOIN users u ON u.id=o.warehouse_payment_receiver_id AND u.organization_id=o.organization_id
      WHERE o.organization_id=$1 AND o.warehouse_sale AND o.status='paid'
      AND o.payment_method='efectivo' AND o.payment_cash_amount > 0
      AND (o.payment_marked_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date BETWEEN $2::date AND $3::date`, [orgId, from, to]),
    pool.query(`SELECT id, order_label, customer_name, collected_amount, receiver_id, receiver_name, resolved_at
      FROM delivery_cash_collections WHERE organization_id=$1 AND status='collected'
      AND (resolved_at AT TIME ZONE 'America/Santiago')::date BETWEEN $2::date AND $3::date`, [orgId,from,to]),
    pool.query(`SELECT i.id, i.source, i.order_id, i.method, i.amount, i.received_by, i.received_by_name,
        TO_CHAR(i.received_on, 'YYYY-MM-DD') AS day,
        COALESCE(o.customer_name, s.customer_name) AS customer_name, s.shopify_name AS order_name
      FROM order_installments i
      LEFT JOIN orders o ON i.source='bot' AND o.organization_id=i.organization_id AND o.id::text=i.order_id
      LEFT JOIN shopify_orders s ON i.source='shopify' AND s.organization_id=i.organization_id AND s.shopify_order_id=i.order_id
      WHERE i.organization_id=$1 AND i.received_on BETWEEN $2::date AND $3::date
      ORDER BY i.received_on DESC, i.id DESC`, [orgId, from, to]),
  ]);
  const result=summarize(routes.rows, orders.rows, expenses.rows, from, to, warehousePayments.rows, cashCollections.rows, installments.rows);
  const days=new Map(result.byDay.map(row=>[row.day,{...row,adjustments:0}]));
  const drivers=new Map(result.byDriver.map(row=>[row.driverId == null ? `name:${row.driver}` : `id:${row.driverId}`,{...row}]));
  for(const movement of movements.rows){
    const amount=Number(movement.amount)||0;const day=movement.day;
    if(!days.has(day))days.set(day,{day,cash:0,expenses:0,adjustments:0});days.get(day).adjustments+=amount;
    const key=movement.driver_user_id==null?`name:${movement.driver_name||'Sin repartidor'}`:`id:${movement.driver_user_id}`;
    if(!drivers.has(key))drivers.set(key,{key,driverId:movement.driver_user_id??null,driver:movement.driver_name||'Sin repartidor',deliveries:0,cashDeliveries:0,cash:0,expenses:0,adjustments:0,unresolved:0,expectedCash:0});
    drivers.get(key).adjustments+=amount;
  }
  const byDriver=[...drivers.values()].map(row=>({...row,expectedCash:row.cash+row.adjustments-row.expenses}))
    .sort((a,b)=>b.expectedCash-a.expectedCash||a.driver.localeCompare(b.driver,'es'));
  return {...result, byDriver, movements:movements.rows, adjustments:movements.rows.reduce((sum,row)=>sum+Number(row.amount),0),byDay:[...days.values()].sort((a,b)=>a.day.localeCompare(b.day))};
}
module.exports = { report, summarize, validDate };
