const keyOf = order => `${order.source}_${order.id}`;

export function getLoadExtras(route, pendingOrders) {
  const metadata = route?.load_checklist?.__routeLoadExtras || {};
  const initial = [];
  const pending = [];
  const review = [];
  for (const order of pendingOrders) {
    const key = keyOf(order);
    const extra = metadata[key];
    if (!extra) initial.push(order);
    else if (extra.reviewed === false) {
      pending.push(order);
      review.push({ key, revision: extra.revision });
    }
  }
  return { initial, pending, review, pendingKeys: new Set(review.map(order => order.key)) };
}

export function isNewStop(stop, pendingKeys) {
  return (stop.visitOrders?.length ? stop.visitOrders : [stop])
    .some(order => pendingKeys.has(keyOf(order)));
}

