// Missing values must stay missing: Number(null) and Number('') both produce 0.
function coordinate(value, min, max) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

export function stopCoordinates(stop) {
  const lat = coordinate(stop?.lat, -90, 90);
  const lng = coordinate(stop?.lng, -180, 180);
  // 0,0 is a common placeholder, not a delivery address.
  return lat === null || lng === null || (lat === 0 && lng === 0) ? null : { lat, lng };
}

export function routeStops(route, { byOrder = false } = {}) {
  if (!byOrder && Array.isArray(route?.delivery_stops)) return route.delivery_stops;
  const optimized = Array.isArray(route?.optimized_route) ? route.optimized_route : [];
  const stops = optimized.length ? optimized : Array.isArray(route?.orders) ? route.orders : [];
  // The saved array order is authoritative, including a driver's manual reorder.
  return stops.map((stop, index) => ({ ...stop, stopNumber: index + 1 }));
}

export function navigationDestination(stop) {
  const coordinates = stopCoordinates(stop);
  if (coordinates) return `${coordinates.lat},${coordinates.lng}`;
  return typeof stop?.fullAddress === 'string' ? stop.fullAddress.trim() : '';
}

export function navigationUrl(stop) {
  const destination = navigationDestination(stop);
  return destination ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}&travelmode=driving` : null;
}

const stopKeyOf = stop => `${stop.source}_${stop.id}`;

export function cashCollectionsByOrder(stops, visits) {
  const stopKeysByOrder = new Map();
  for (const stop of stops) {
    for (const order of stop.visitOrders || [stop]) {
      stopKeysByOrder.set(stopKeyOf(order), stopKeyOf(stop));
    }
  }

  const visitsByStop = new Map();
  const ordersWithoutDelivery = new Map();
  for (const visit of visits) {
    const order = { source: visit.source, id: visit.order_id };
    const orderKey = stopKeyOf(order);
    const stopKey = stopKeysByOrder.get(orderKey);
    if (stopKey) {
      const stopVisits = visitsByStop.get(stopKey) || [];
      stopVisits.push(visit);
      visitsByStop.set(stopKey, stopVisits);
    } else {
      if (!ordersWithoutDelivery.has(orderKey)) {
        ordersWithoutDelivery.set(orderKey, {
          ...order, customerName: visit.customer_name, orderName: visit.order_label, cashVisits: [],
        });
      }
      ordersWithoutDelivery.get(orderKey).cashVisits.push(visit);
    }
  }
  const cashOnlyStops = [...ordersWithoutDelivery.values()].map((order, index) => ({
    ...order, stopNumber: stops.length + index + 1,
  }));
  return { visitsByStop, ordersWithoutDelivery: cashOnlyStops };
}


export function cashCollectionCoordinates(visit) {
  const destination = typeof visit.destination === 'string' ? visit.destination.trim() : '';
  const coordinates = destination.match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/);
  return coordinates ? stopCoordinates({ lat: coordinates[1], lng: coordinates[2] }) : null;
}

export function cashCollectionStatus(visit) {
  const amount = value => `$${Math.round(Number(value) || 0).toLocaleString('es-CL')}`;
  if (visit.status === 'collected') return `${amount(visit.collected_amount)} recibido`;
  if (visit.status === 'not_collected') return 'Visita sin cobro';
  if (visit.status === 'paid_by_transfer') return 'Pagado por transferencia';
  if (visit.status === 'transfer_review') return 'Transferencia en revisión · No cobrar';
  return `${amount(visit.scheduled_balance)} por cobrar`;
}
