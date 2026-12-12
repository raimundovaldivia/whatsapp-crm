import { AUDIENCE_SEGMENTS, audienceSegmentLabel } from './audience-segments.mjs';
import { groupedEggOffers, offerExpiryInput, offerProductIds } from './broadcast-drafts.mjs';

export const EVOLUTION_INSTRUCTIONS = [
  { id: 'first', label: 'Primera compra', direction: 'Presenta brevemente el negocio e invita a probar una primera compra. Si el contacto ya mostró interés por un producto, empieza por ese.' },
  { id: 'repeat', label: 'Recompra', direction: 'Retoma la última compra verificable y pregunta si le gustaría volver a pedir. Si hay una oferta configurada para lo que pidió antes, priorízala.' },
  { id: 'inquiry', label: 'Retomar consulta', direction: 'Retoma la última consulta o cotización y pregunta si todavía le interesa. Si no consta qué quería, pregunta por su preferencia.' },
  { id: 'delivery', label: 'Aviso de despacho', direction: 'Redacta un aviso breve sobre el despacho de cada destinatario. Usa la fecha y el estado de su pedido si están confirmados. Si falta algún dato, pide confirmarlo.' },
];

export function recommendedEvolutionInstruction(segment, hasDeliveryCases, orderCountRange) {
  if (hasDeliveryCases) return 'delivery';
  if (segment === 'lead') return 'first';
  const minOrders = segment === 'custom' ? orderCountRange?.min : AUDIENCE_SEGMENTS[segment]?.min;
  if (minOrders >= 1) return 'repeat';
  return 'inquiry';
}

const audience = {
  lead: 'personas sin compras',
  buyer: 'clientes con uno o más pedidos',
  new: 'clientes con un pedido',
  repeat: 'clientes con dos a cuatro pedidos',
  loyal: 'clientes con cinco o más pedidos',
};

const currency = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });

export function evolutionInstruction(type, { segment, orderCountRange, audienceType, offers = [], products = [], shipping } = {}) {
  const preset = EVOLUTION_INSTRUCTIONS.find(option => option.id === type);
  const hasOrderRange = segment === 'custom' ? Boolean(orderCountRange) : AUDIENCE_SEGMENTS[segment]?.min != null;
  const audienceDescription = audience[segment] || (hasOrderRange
    ? 'los contactos con ' + audienceSegmentLabel(segment, orderCountRange).toLowerCase()
    : 'los contactos seleccionados');
  const typeDescription = audienceType === 'empresa' ? ' (empresas)' : audienceType === 'natural' ? ' (personas naturales)' : '';
  const groups = groupedEggOffers(products);
  const terms = offers.flatMap(offer => {
    if (Array.isArray(offer.scope?.combo_groups)) {
      if (!offer.scope.combo_name || !Number.isSafeInteger(offer.offer_price) || offer.offer_price <= 0) return [];
      const contents = offer.scope.combo_groups.map(group => group.quantity + ' × ' + group.label).join(' + ');
      return [offer.scope.combo_name + ' (' + contents + ') por ' + currency.format(offer.offer_price) + ' el combo completo'];
    }
    const ids = offerProductIds(offer);
    const group = groups.find(candidate => candidate.ids.length === ids.length && ids.every(id => candidate.ids.includes(id)));
    const title = group?.title || ids.map(id => products.find(product => String(product.id) === id)?.title).filter(Boolean).join(' / ');
    if (!title || !Number.isSafeInteger(offer.offer_price) || offer.offer_price <= 0) return [];
    const expiry = offerExpiryInput(offer.expires_at);
    const minimum = offer.scope?.min_units ?? 1;
    const cap = offer.scope?.cap_units;
    return [title + ' a ' + currency.format(offer.offer_price) + ' por unidad, desde ' + minimum
      + (minimum === 1 ? ' unidad' : ' unidades') + (cap == null ? '' : ', máximo ' + cap + ' al precio de oferta')
      + (expiry ? ', vigente hasta ' + expiry.replace('T', ' ') + ' hora de Chile' : '') + '.'];
  });
  const fee = shipping?.fee === '' ? NaN : Number(shipping?.fee);
  const freeFrom = Number(shipping?.freeFrom);
  const delivery = terms.length && Number.isSafeInteger(fee) && fee >= 0 && Number.isSafeInteger(freeFrom) && freeFrom >= 2
    ? 'En La Serena y Coquimbo, dentro de cobertura, el despacho de esta campaña cuesta ' + currency.format(fee)
      + ' por pedido y es gratis desde ' + freeFrom + ' bandejas promocionadas. Se pueden combinar calibres y colores.'
    : 'Usa las condiciones de despacho vigentes y pide el sector si hace falta confirmar la cobertura.';

  return [
    'Escribe un WhatsApp breve y cercano para ' + audienceDescription + typeDescription + '. ' + (preset?.direction ?? ''),
    terms.length ? 'Menciona las ofertas pertinentes con estos precios y condiciones:\n' + terms.map(term => '• ' + term).join('\n') : '',
    delivery + ' Usa solo información confirmada sobre disponibilidad, fechas u horarios.',
    'Cierra con una pregunta sencilla para que el cliente pueda responder.',
  ].filter(Boolean).join('\n\n');
}
