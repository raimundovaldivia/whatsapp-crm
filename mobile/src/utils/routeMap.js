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

export function cashCollectionStops(route) {
  const visits = Array.isArray(route?.cash_collections) ? route.cash_collections : [];
  return visits.filter(visit => ['pending', 'transfer_review'].includes(visit.status)).map(visit => {
    const destination = typeof visit.destination === 'string' ? visit.destination.trim() : '';
    const pair = destination.match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/)
      || destination.match(/^([+-]?\d+(?:[.,]\d+)?)\s*(?:;|\s)\s*([+-]?\d+(?:[.,]\d+)?)$/);
    const position = pair ? stopCoordinates({ lat: pair[1].replace(',', '.'), lng: pair[2].replace(',', '.') }) : null;
    return {
      ...position,
      source: 'cash_collection',
      id: visit.id,
      customerName: visit.customer_name,
      orderName: visit.order_label,
      collectionStatus: visit.status,
      fullAddress: destination,
    };
  });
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

export function cashCollectionStatus(visit) {
  const amount = value => `$${Math.round(Number(value) || 0).toLocaleString('es-CL')}`;
  if (visit.status === 'collected') return `${amount(visit.collected_amount)} recibido`;
  if (visit.status === 'not_collected') return 'Visita sin cobro';
  if (visit.status === 'paid_by_transfer') return 'Pagado por transferencia';
  if (visit.status === 'transfer_review') return 'Transferencia en revisión · No cobrar';
  return `${amount(visit.scheduled_balance)} por cobrar`;
}
