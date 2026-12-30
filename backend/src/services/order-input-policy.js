function normalize(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function ambiguousQuantityToken(value = '') {
  const match = normalize(value).match(/\b\d{1,3}o\b/);
  return match?.[0] || null;
}

// Only unambiguous, current customer declarations override model extraction.
// Old summaries and contact/profile names are fallbacks, not new instructions.
function explicitCustomerName(value = '') {
  const clauses = String(value).normalize('NFC').split(/[,;!\n]+|(?<!\b[A-ZÁÉÍÓÚÜÑ])\./u);
  let name = null;
  for (const clause of clauses) {
    if (/[¿?]/u.test(clause)) continue;
    const match = clause.match(/\b(?:(?:a\s+nombre\s+de|mi\s+nombre\s+es|me\s+llamo)\s+|nombre\s*(?:del\s+cliente)?\s*:\s*)(.+)$/iu);
    if (!match) continue;
    const before = normalize(clause.slice(0, match.index));
    if (/\b(?:no|ni|nunca|antes|anterior|anteriormente|ayer|si)\b/u.test(before)) continue;
    const candidate = match[1].split(/\s+(?:(?:y|pero)\s+)?(?:sin\s+cobro|sin\s+despacho|con\s+(?:entrega|despacho)|para\s+(?:hoy|mañana)|por\s+favor\b|porfa\b|gracias\b|quiero\b|necesito\b|quisiera\b|vivo\b|pago\b|mi\s+(?:direcci[oó]n|tel[eé]fono)\b)/iu)[0].trim();
    if (candidate.length > 120 || candidate.split(/\s+/u).length > 12) continue;
    if (!/^[\p{L}\p{M}][\p{L}\p{M}\p{N}'’.\- ]*$/u.test(candidate)) continue;
    if (/^(?:quien|cual|pendiente|por confirmar|nombre|telefono|direccion)$/u.test(normalize(candidate))) continue;
    name = candidate.replace(/\s+/gu, ' ');
  }
  return name;
}

function resolveCustomerName(message, previousName, extractedName) {
  const explicit = explicitCustomerName(message);
  if (explicit) return explicit;
  // A later address/payment message cannot restore a name from an old order.
  // Other natural wording remains supported when the model's name is actually
  // present in the current message, or there is no previously collected name.
  const words = value => normalize(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const candidate = words(extractedName || '');
  if (!previousName || (candidate && ` ${words(message)} `.includes(` ${candidate} `))) {
    return extractedName || previousName;
  }
  return previousName;
}

const approvalWords = ['bueno', 'claro', 'dale', 'perfecto', 'correcto', 'confirmo', 'listo'];

function isApprovalFragment(value) {
  const part = normalize(value);
  return part.length >= 2 && approvalWords.some(word => word !== part && word.startsWith(part));
}

function isBareAffirmative(value = '') {
  // Reconocer la frase completa, sin un límite de 20 caracteres ni prefijos
  // abiertos ("si cambio...", "ok pero..."). No contiene productos nuevos.
  if (/[¿?]/u.test(String(value))) return false;
  // WhatsApp agrupa mensajes con saltos de línea. Solo omitir el fragmento
  // si el siguiente mensaje lo completa con una palabra de aprobación.
  const lines = String(value).split(/\r?\n/);
  const completed = lines.filter((line, index) => {
    if (!isApprovalFragment(line)) return true;
    const nextWord = normalize(lines[index + 1]).match(/^[a-z]+\b/u)?.[0];
    return !approvalWords.includes(nextWord) || !nextWord.startsWith(normalize(line));
  });
  const text = normalize(completed.join(' ')).replace(/[,.!;:¡\p{Emoji_Modifier}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const approval = '(?:si+|sip|yes|claro|dale|ok(?:ay|ey|a)?|bueno|perfecto|(?:es )?correcto|confirmo(?: (?:el|mi|este) (?:pedido|resumen)(?: de prueba)?)?|confirmado|adelante|procede|listo|vamos?|por supuesto|de acuerdo|(?:esta )?todo (?:correcto|bien|ok(?:ay|ey|a)?)|esta (?:correcto|bien)|necesito (?:que )?me lo envien|👍)';
  const courtesy = '(?:(?:lo|la|los|las) espero|(?:aca|aqui) estoy|estoy en casa|(?:muchas )?gracias|por favor|porfa|😊)';
  return new RegExp(`^${approval}(?: (?:${approval}|${courtesy}))*$`, 'u').test(text);
}

// Compare complete instructions, never substrings ("pago" is not "no pago").
// A shared "no" in a coordinated list keeps its scope over every action.
function instructionClauses(value = '') {
  const text = normalize(String(value).replace(/\n/g, ';')).replace(
    /\bno\s+(?:preparar|cobrar|despachar)\b(?:\s*(?:,|ni|y)\s*(?:no\s+)?(?:preparar|cobrar|despachar)\b)+/gu,
    list => list.match(/preparar|cobrar|despachar/gu).map(action => `no ${action}`).join(';')
  );
  return text.split(/[.;,!]+/u).map(part => part.trim()).filter(Boolean);
}

const orderApproval = /^(?:(?:esta )?ok(?:ay|ey|a)? (?:con )?(?:el|mi|este) pedido|(?:el|mi|este) pedido esta ok(?:ay|ey|a)?|confirmo (?:(?:el|mi|este) )?pedido|(?:si+|dale|ok(?:ay|ey|a)?)[, .]+(?:por favor[, .]+)?confirm(?:ar|a|alo)(?: (?:(?:el|mi|este) )?pedido)?(?:[, ]+por favor)?)(?:[,. ]+(?:muchas )?gracias)?[.!]*$/u;

function checkoutCheeseQuestion(value = '') {
  const text = normalize(value);
  const question = text.match(/(?:^|[,.;]\s*)[¿\s]*(?:(?:y|consulta|de paso|tambien)[ :,]+)*(?:tienen|hay|venden) (quesos?( de cabra)?(?: (?:o|y) aceitunas)?|aceitunas(?: (?:o|y) quesos?( de cabra)?)?)[?!.]*$/u);
  if (!question) return null;
  const prefix = text.slice(0, question.index).trim();
  if (prefix && !isBareAffirmative(prefix) && !orderApproval.test(prefix)) return null;
  return { cheese: /queso/u.test(question[1]), olives: /aceitunas/u.test(question[1]),
    goat: Boolean(question[2] || question[3]), confirms: orderApproval.test(prefix) };
}

function isReviewedAffirmative(value = '', draft = {}) {
  if (isBareAffirmative(value)) return true;
  if (orderApproval.test(normalize(value)) || checkoutCheeseQuestion(value)?.confirms || checkoutPaymentOptions(value)?.accepts) return true;
  const text = normalize(value);
  if (/^(?:si[, .]+)?(?:los |mis )?datos (?:estan (?:bien|correctos)|son correctos)[.!]*$/u.test(text)) return true;
  if (/^(?:(?:el|mi) )?pedido(?: realizado)? (?:esta bien|esta correcto|es correcto)(?:[,. ]+nada que cambiar)?(?:[,. ]+(?:muchas )?gracias)?[.!]*$/u.test(text)) return true;
  if (!draft._reviewed_order || String(value).length > 1000 || /[¿?]/u.test(value)) return false;
  let reviewed;
  try { reviewed = JSON.parse(draft._reviewed_order); } catch { return false; }
  if (!reviewed?.notes || normalize(reviewed.notes) !== normalize(draft.notes)) return false;
  const approved = new Set(instructionClauses(reviewed.notes));
  const words = String(value).trim().split(/\s+/u);
  for (let i = words.length - 1; i > 0; i--) {
    if (!isBareAffirmative(words.slice(0, i).join(' '))) continue;
    const rest = words.slice(i).join(' ').replace(/^[,;.!\s]+/u, '');
    // Unresolved conditions, changes or withdrawals still need clarification,
    // even if those words were accidentally included in an earlier note.
    if (/\b(?:si|pero|depende|cambia\w*|cancel\w*|anul\w*)\b|\bno\s+(?:confirmo|quiero|acepto)\b/u.test(normalize(rest))) return false;
    const instructions = instructionClauses(rest);
    return instructions.length > 0 && instructions.every(part => approved.has(part));
  }
  return false;
}

// Separate a complete payment question from a preceding approval.
function checkoutPaymentOptions(value = '') {
  const text = normalize(value).replace(/\btranferencia\b/gu, 'transferencia');
  const atDelivery = '(?:al (?:entregar|recibir|momento de la entrega)|contra entrega)';
  const transfer = '(?:(?:por|con) )?transferencia';
  const question = [
    `(?:se paga|(?:puedo|se puede|puede) pagar) (?:en efectivo )?${atDelivery}(?: o ${transfer})?`,
    `(?:puedo|se puede) (?:transferir|pagar ${transfer})`,
    `${transfer} o (?:en )?efectivo ${atDelivery}`,
    'como se paga',
    'cuales son los medios de pago',
  ].join('|');
  const match = text.match(new RegExp(`(?:^|[\\s,.;])[¿\\s]*(?:y\\s+)?(?:${question})[?!.]*$`, 'u'));
  if (!match) return null;
  const prefix = text.slice(0, match.index).trim().replace(/[,.;]+$/u, '');
  if (!prefix && isCheckoutPaymentQuestion(text)) return null;
  const accepts = isBareAffirmative(prefix) || orderApproval.test(prefix);
  return !prefix || accepts ? { accepts } : null;
}

// Solo consultas de pago completas: una corrección añadida debe ir al extractor.
function isCheckoutPaymentQuestion(value = '') {
  const text = normalize(value).replace(/[¿?¡!.,;:]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return /^(?:(?:puedo|se puede) (?:transferir|pagar (?:por|con) transferencia)|(?:como|donde) (?:pago|transfiero)|(?:me (?:das|envias|mandas) (?:los )?)?datos (?:para transferir|bancarios))(?: por favor| gracias| porfa)?$/u.test(text);
}

function requestsDispatchInstead(value = '') {
  return /\b(?:prefiero (?:el )?despacho|mejor (?:con )?despacho|mejor (?:me lo (?:envian|despachan)|a domicilio)|prefiero (?:envio|envio a domicilio))\b/.test(normalize(value));
}

function isPickupRequest(value = '') {
  const text = normalize(value);
  if (/\b(?:no (?:quiero|puedo|voy a) (?:ir a )?(?:retirar|buscar|recoger)|prefiero (?:el )?despacho|mejor (?:con )?despacho)\b/.test(text)) return false;
  return /\b(?:ir (?:yo )?a (?:buscarl[oa]s?|recogerl[oa]s?|retirarl[oa]s?|buscar|recoger|retirar)|pas(?:o|ar|are) (?:yo )?(?:a|por) (?:buscarl[oa]s?|recogerl[oa]s?|retirarl[oa]s?|buscar|recoger|retirar|el pedido)|(?:puedo|quiero|prefiero|donde|como|cuando) (?:pasar a )?(?:retirar|recoger)|retiro (?:en tienda|en local|en persona))\b/.test(text);
}

function isStandaloneDeliveryPreference(value) {
  return /^(?:para )?(?:hoy|manana)(?: (?:en la |por la )?(?:manana|tarde|noche))?(?: (?:tipo|a las|como a las) (?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*(?:am|pm|h|horas))?)?[.!]?$/u.test(normalize(value));
}

function isExplicitPriceRequest(value = '') {
  const text = normalize(value).replace(/[¿?¡!.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
  return /^(?:por favor )?cantidad de huevos y (?:el )?(?:valor|precio) de (?:la|las) bandejas?(?: por favor)?$/u.test(text)
    || /^(?:me gustaria|quisiera|quiero) saber (?:el )?(?:valor|precio)(?: de (?:la|las) bandejas?)?(?: por favor)?$/u.test(text);
}

function isCheckoutPriceQuestion(value = '') {
  if (isExplicitPriceRequest(value)) return true;
  const text = normalize(value).replace(/[¿?¡!.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
  return /^(?:(?:y )?(?:en )?cuanto (?:saldria|sale|cuesta|queda|seria)(?: (?:en )?total)?|(?:y )?(?:el )?(?:precio?|total) (?:varia|cambia)(?: si (?:son|llevo|compro) (?:\d+|una|dos|tres|cuatro)(?: bandejas?)?)?|(?:y )?cuanto (?:sale[n]?|cuesta[n]?) (?:las |los )?(?:\d+|una|dos|tres|cuatro)(?: bandejas?)?|(?:y )?(?:hay|hacen|tiene) descuento por (?:llevar )?(?:\d+|una|dos|tres|cuatro)(?: bandejas?)?)$/u.test(text);
}

function isRepeatedSummaryComplaint(value = '') {
  const text = normalize(value);
  return /\b(?:mismo mensaje|mismo resumen|lo mismo)\b/.test(text)
    && /\b(?:veces|repit\w*|repet\w*|vuelv\w*|otra vez|nuevamente)\b/.test(text);
}

function itemName(item = {}) {
  return normalize(item.product_name || item.name || item.title || '');
}

function itemTokens(item) {
  const ignored = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'por']);
  return new Set(itemName(item).split(/[^a-z0-9]+/).filter(token => token.length > 1 && !ignored.has(token)));
}

function sameItem(left, right) {
  const a = itemName(left);
  const b = itemName(right);
  if (!a || !b) return false;
  if (a === b || (a.length >= 8 && b.includes(a)) || (b.length >= 8 && a.includes(b))) return true;
  const aTokens = itemTokens(left);
  const bTokens = itemTokens(right);
  const category = token => token.startsWith('huevo') ? 'huevo'
    : token.startsWith('queso') ? 'queso'
      : token.startsWith('aceituna') ? 'aceituna' : null;
  const aCategories = [...new Set([...aTokens].map(category).filter(Boolean))];
  const bCategories = [...new Set([...bTokens].map(category).filter(Boolean))];
  if (aCategories.length || bCategories.length) {
    if (aCategories.length !== bCategories.length || aCategories.some(token => !bCategories.includes(token))) return false;
  }
  const overlap = [...aTokens].filter(token => bTokens.has(token)).length;
  return overlap >= 2 && overlap / Math.min(aTokens.size, bTokens.size) >= 0.6;
}

/**
 * Un "sí" puede confirmar el resumen existente, pero no introducir un SKU que
 * solo apareció en un mensaje saliente o tarjeta promocional. Los productos
 * nuevos se deben volver a nombrar junto con su cantidad.
 */
function unexpectedItemsFromBareAffirmative(message, previousDraft = {}, nextDraft = {}) {
  if (!isBareAffirmative(message)) return [];
  const previous = Array.isArray(previousDraft.items) ? previousDraft.items : [];
  const next = Array.isArray(nextDraft.items) ? nextDraft.items : [];
  if (!previous.length) return [];
  return next.filter(item => !previous.some(existing => sameItem(existing, item)));
}

function minimumTrayPurchaseQuestion(value = '') {
  const text = normalize(value).replace(/[¿?¡!.,:;]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  const minimum = '(?:(?:solo |solamente )?venden?(?: solo| solamente)?|es (?:solo|solamente)) (?:al )?por mayor';
  const tray = '(?:cuanto (?:vale|cuesta|sale)|(?:cual es )?el (?:precio|valor) de|(?:se puede|puedo) comprar) (?:la|una) bandeja de (\\d{1,3})(?: huevos?)?';
  const match = text.match(new RegExp(`^${tray} o ${minimum}$`, 'u'))
    || text.match(new RegExp(`^${minimum} (?:o )?${tray}$`, 'u'));
  return match ? Number(match[1]) : null;
}

function isWholesaleInquiry(value = '') {
  const text = normalize(value);
  if (!text || text.length > 800) return false;
  if (/\b(?:por mayor|mayorista|mayoreo|precio(?:s)? (?:de |para )?empresa|venta(?:s)? mayorista(?:s)?)\b/.test(text)) return true;
  if (/\b(?:pallets?|palets?|paleds?)\b/.test(text)) return true;
  const boxes = text.match(/\b(\d{1,3})\s+cajas?\b/);
  return Boolean(boxes && Number(boxes[1]) >= 3);
}

module.exports = {
  explicitCustomerName,
  resolveCustomerName,
  ambiguousQuantityToken,
  isBareAffirmative,
  isReviewedAffirmative,
  checkoutCheeseQuestion,
  isApprovalFragment,
  isCheckoutPaymentQuestion,
  checkoutPaymentOptions,
  isPickupRequest,
  requestsDispatchInstead,
  isCheckoutPriceQuestion,
  isExplicitPriceRequest,
  isStandaloneDeliveryPreference,
  isRepeatedSummaryComplaint,
  unexpectedItemsFromBareAffirmative,
  isWholesaleInquiry,
  minimumTrayPurchaseQuestion,
  _sameItem: sameItem,
};
