export const AUDIENCE_SEGMENTS = {
  all: { label: 'Todos' },
  lead: { label: 'Sin compras' },
  buyer: { label: '1 o más pedidos', min: 1 },
  new: { label: '1 pedido', min: 1, max: 1 },
  repeat: { label: '2 a 4 pedidos', min: 2, max: 4 },
  two: { label: '2 pedidos', min: 2, max: 2 },
  three: { label: '3 pedidos', min: 3, max: 3 },
  four: { label: '4 pedidos', min: 4, max: 4 },
  loyal: { label: '5 o más pedidos', min: 5 },
  fiveToNine: { label: '5 a 9 pedidos', min: 5, max: 9 },
  tenToNineteen: { label: '10 a 19 pedidos', min: 10, max: 19 },
  twentyPlus: { label: '20 o más pedidos', min: 20 },
  custom: { label: 'Rango personalizado' },
};

export function parseOrderCountRange({ min, max }) {
  const lower = String(min ?? '').trim();
  const upper = String(max ?? '').trim();
  if ((!lower && !upper) || (lower && !/^\d+$/.test(lower)) || (upper && !/^\d+$/.test(upper))) return null;
  const minimum = lower ? Number(lower) : 0;
  const maximum = upper ? Number(upper) : null;
  if (!Number.isSafeInteger(minimum) || (maximum !== null && (!Number.isSafeInteger(maximum) || maximum < minimum))) return null;
  return { min: minimum, max: maximum };
}

export function matchesAudienceSegment(contact, segment, range) {
  const count = Number(contact.total_orders || 0);
  if (segment === 'lead') return contact.contact_type !== 'customer' && count <= 0;
  const bounds = segment === 'custom' ? range : AUDIENCE_SEGMENTS[segment];
  if (segment === 'custom' && !bounds) return false;
  if (bounds?.min == null) return true;
  return Number.isSafeInteger(count) && count >= bounds.min && (bounds.max == null || count <= bounds.max);
}

export function audienceSegmentLabel(segment, range) {
  if (segment !== 'custom' || !range) return AUDIENCE_SEGMENTS[segment]?.label ?? AUDIENCE_SEGMENTS.all.label;
  if (range.max === range.min) return range.min === 1 ? '1 pedido' : `${range.min} pedidos`;
  if (range.max == null) return `${range.min} o más pedidos`;
  return `${range.min} a ${range.max} pedidos`;
}
