const AFFIRMATIVE = /^(?:s[ií]+|claro|dale|ok(?:ey)?|bueno|por\s+favor|me\s+gustar[iía]|quiero)(?:\s|$)/iu;
const NEGATIVE = /^(?:no|mejor\s+no|est[aá]\s+bien|d[eé]jalo|me\s+los\s+quedo)(?:\s|$)/iu;

const FOOD_SAFETY = /\b(podrid[oa]|descompuest[oa]|en\s+mal\s+estado|vencid[oa]|hongos?|moho|mal\s+olor|olor\s+raro|agrio|cortad[oa]|echad[oa]\s+a\s+perder|me\s+enferm[oó]|intoxicaci[oó]n)\b|\b(queso|producto|alimento)\b.{0,30}\b(malo|mala|dañad[oa])\b/iu;
const RECEIVED = /\b(lleg[oó]|llegaron|recib[ií]|trajeron|entregaron|mandaron|ven[iía]|vinieron)\b/iu;
const WRONG_ITEM = /\b(equivocad[oa]s?|incorrect[oa]s?|distint[oa]s?|diferente(?:s)?|otro\s+(?:producto|color|tipo)|no\s+(?:era|eran)\s+(?:el|la|los|las)|ped[ií].{0,45}(?:pero|y).{0,45}(?:lleg|traj|mand)|dos\s+(?:bandejas?|cajas?).{0,35}(?:color|distint))\b/iu;
const EGG_SIZE = /\b(huevos?|bandeja)\b.{0,70}\b(chic(?:o|a|os|as)|pequeñ(?:o|a|os|as)|tamaño|calibre|peso|parecen\s+(?:l|m|s))\b|\b(chic(?:o|a|os|as)|pequeñ(?:o|a|os|as)|tamaño|calibre|peso)\b.{0,70}\b(huevos?|bandeja)\b/iu;
const GENERIC_SIZE_COMPLAINT = /\b(muy\s+)?(chic(?:o|a|os|as)|pequeñ(?:o|a|os|as))\b|\b(no\s+parecen|parecen)\b.{0,20}\b(?:xl|l|grandes?|extra\s+grandes?)\b/iu;
const THIRD_PARTY = /\b(?:pedido|encargo)\b.{0,70}\b(?:de|a\s+nombre\s+de|para)\b.{0,45}\b(?:amig[oa]|conocid[oa]|clienta|vecin[oa]|mam[aá]|pap[aá]|herman[oa]|señor(?:a)?)\b|\b(?:amig[oa]|conocid[oa]|clienta|vecin[oa])\b.{0,70}\b(?:pedido|encargo)\b/iu;
const STATUS = /\b(d[oó]nde|cu[aá]ndo|hora|llega|viene|reparto|despacho|entrega|en\s+camino|estado)\b/iu;

const CHILEAN_EGG_WEIGHTS = Object.freeze({
  muyChico: 'menos de 40 g',
  chico: '40–47 g',
  mediano: '47–54 g',
  grande: '54–61 g',
  extraGrande: '61–68 g',
  especial: 'más de 68 g',
});

const COMMERCIAL_CALIBERS = [
  { name: 'M (Mediano)', pattern: /\b(?:m|medianos?|segunda)\b/i, weight: CHILEAN_EGG_WEIGHTS.mediano },
  { name: 'L (Grande)', pattern: /\b(?:l|primera)\b|(?<!extra )\bgrandes?\b/i, weight: CHILEAN_EGG_WEIGHTS.grande },
  { name: 'XL (Extra grande)', pattern: /\b(?:xl|extra(?: grandes?)?)\b/i, weight: CHILEAN_EGG_WEIGHTS.extraGrande },
  { name: 'Jumbo (Especial)', pattern: /\b(?:jumbo|especial(?:es)?|super extra)\b/i, weight: CHILEAN_EGG_WEIGHTS.especial },
];
const EGG_CLASSIFICATION = COMMERCIAL_CALIBERS.map(({ name, weight }) => `${name}: ${weight}`).join(' · ');
const EGG_WEIGHT_GUIDANCE = `## Peso de los huevos de Diez Ríos
Usa la clasificación chilena NCh1376.Of78. Peso por huevo con cáscara: ${EGG_CLASSIFICATION}. Las otras categorías de la norma son Chico (${CHILEAN_EGG_WEIGHTS.chico}) y Muy chico (${CHILEAN_EGG_WEIGHTS.muyChico}). Jumbo es el nombre comercial de Especial.
Si preguntan por gramos o peso individual, responde primero con el rango del calibre consultado. Usa el calibre del turno anterior para una aclaración como “¿peso de cada huevo?”. Si también preguntan por precio o despacho, responde eso después. Esta ficha prevalece sobre rangos antiguos del catálogo, el historial y las campañas.`;

function eggWeightReply(message, history = []) {
  const normalize = value => String(value || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const text = normalize(message);
  if (FOOD_SAFETY.test(message) || RECEIVED.test(message)
      || /\b(?:queso|manjar|aceitunas?|caja|bandeja|total|kilos?|kg|precios?|cuestan?|valen?|valor|despacho|envio|entrega|quiero|comprar|pedir|anota|agrega|manda|llevo)\b/.test(text)) return null;
  if (!/\b(?:cuant[oa]s?\b.{0,25}\b(?:pesan?|gramos?)|pesos?)\b/.test(text)) return null;

  const calibersIn = value => {
    const normalized = normalize(value).replace(/\bsuper extra\b/g, 'jumbo');
    return COMMERCIAL_CALIBERS.filter(({ pattern }) => pattern.test(normalized));
  };
  let calibers = calibersIn(text);
  if (!calibers.length && /^[¿?\s]*(?:y\s+)?(?:el\s+)?(?:peso|cuanto pesa)\s+(?:de\s+)?cada huevo[?!.\s]*$/.test(text)) {
    const previousQuestion = history.slice().reverse().find(entry =>
      entry.direction === 'inbound' && normalize(entry.content) !== text);
    calibers = calibersIn(previousQuestion?.content);
  }
  if (!calibers.length && !/\bhuevos?\b/.test(text)) return null;
  const classification = calibers.length
    ? calibers.map(({ name, weight }) => `${name}: ${weight}`).join(' · ')
    : EGG_CLASSIFICATION;
  return `Por huevo con cáscara: ${classification}.`;
}

function detectPostSaleResolution(message, { pendingExchange = false, hasRecentDeliveredOrder = false, recentOrderHasEggs = false } = {}) {
  const text = String(message || '').trim();
  if (!text) return null;

  if (pendingExchange) {
    const answer = text.replace(/[¡!¿?.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (NEGATIVE.test(answer)) return { kind: 'exchange_decline' };
    if (AFFIRMATIVE.test(answer)) return { kind: 'exchange_accept' };
  }

  // Inocuidad y productos en mal estado siempre quedan en manos humanas.
  if (FOOD_SAFETY.test(text)) return null;

  if (hasRecentDeliveredOrder && RECEIVED.test(text) && WRONG_ITEM.test(text)) {
    return { kind: 'exchange_offer' };
  }

  if ((EGG_SIZE.test(text) && (hasRecentDeliveredOrder || RECEIVED.test(text)))
      || (recentOrderHasEggs && GENERIC_SIZE_COMPLAINT.test(text))) {
    return { kind: 'egg_weight_explanation', weights: CHILEAN_EGG_WEIGHTS };
  }

  if (THIRD_PARTY.test(text) && STATUS.test(text)) {
    return { kind: 'third_party_delivery_status' };
  }

  return null;
}

function exchangeOfferText(firstName = '') {
  const name = String(firstName || '').trim().split(/\s+/)[0];
  return `${name ? `${name}, ` : ''}lamento que el pedido no haya llegado como lo pediste. Como fue entregado recientemente, ¿te gustaría que coordinemos un cambio?`;
}

function eggWeightExplanationText(firstName = '') {
  const name = String(firstName || '').trim().split(/\s+/)[0];
  return `${name ? `${name}, ` : ''}gracias por contarnos. Sí podemos revisar el tema del tamaño: los huevos se clasifican por peso, no solo por cómo se ven. ¿Alcanzaste a pesar alguno? Si puedes, envíanos una foto de 2 o 3 huevos sobre la balanza o cuéntanos cuántos gramos marcaron. Usamos como referencia la norma chilena NCh1376.Of78: Mediano ${CHILEAN_EGG_WEIGHTS.mediano}, Grande ${CHILEAN_EGG_WEIGHTS.grande}, Extra Grande ${CHILEAN_EGG_WEIGHTS.extraGrande} y Especial ${CHILEAN_EGG_WEIGHTS.especial} por unidad. Con ese dato revisamos si correspondían al calibre indicado y te damos una respuesta concreta.`;
}

function thirdPartyStatusText() {
  return 'Claro, puedo ayudarte con el estado general del despacho. Envíame el número de pedido o el teléfono con que se hizo la compra. Por privacidad no compartiré otros datos de la clienta.';
}

module.exports = {
  CHILEAN_EGG_WEIGHTS,
  EGG_WEIGHT_GUIDANCE,
  eggWeightReply,
  detectPostSaleResolution,
  exchangeOfferText,
  eggWeightExplanationText,
  thirdPartyStatusText,
};
