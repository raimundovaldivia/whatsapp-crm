'use strict';

const { isBareAffirmative, isApprovalFragment } = require('./order-input-policy');
const { REVIEW_REMINDER } = require('./order-checkout');

const { M_FOLLOW_UP_QUESTION } = require('./diez-rios-box-ad');

const AGENT_TYPE = 'ad_quote_follow_up';
const PREFIX = 'ad_quote_follow_up:v1:';
const PROMO_QUANTITY_QUESTION = '¿Te acomodan las dos bandejas de la promo o prefieres que te cotice una sola de 30 huevos?';
const fieldGuidance = {
  promo_quantity: 'Distingue si el cliente quiere una bandeja o las dos de la oferta. Si pide una, usa el precio vigente de una bandeja. Si solo pregunta por el despacho, revisa cobertura y cupo sin dar el pedido por confirmado.',
  alternative_size: 'La oferta más reciente agregó dos bandejas M a la opción XL. Si el cliente elige un calibre, continúa con ese y verifica el despacho. Si solo asiente, pídele que elija M o XL.',
  format: 'Aclara la presentación que el cliente quiere antes de continuar.',
  quantity: 'Aclara cuántas bandejas quiere antes de continuar.',
  color: 'Aplica el color al calibre y cantidad que ya están en el borrador. Si sigue ambiguo, pregunta por el color.',
  sector: 'Usa el sector que indicó el cliente para revisar cobertura y despacho, manteniendo su cotización.',
  delivery: 'La pregunta era sobre despacho. Usa el sector, fecha y formato que ya indicó. Distingue el horario habitual de un cupo confirmado.',
};
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const quoteOnly = value => /\b(?:solo (?:queria|estaba) (?:cotizando|cotizar|consultando|consultar|preguntando|preguntar)|solo cotizo|estoy comparando|cotizo no mas)\b/.test(normalize(value));

function expectedAnswer(content) {
  if (String(content || '').endsWith(PROMO_QUANTITY_QUESTION)) return 'promo_quantity';
  if (String(content || '').endsWith(M_FOLLOW_UP_QUESTION)) return 'alternative_size';
  if (content === REVIEW_REMINDER) return 'confirmation';
  const text = normalize(content);
  if (/^¿en que sector estas\?/.test(text)) return 'sector';
  if (/^¿(?:quieres que revise|confirmamos si podemos|te reviso)/.test(text)) return 'delivery';
  if (/^¿(?:te acomoda mas la bandeja|buscas bandejas)/.test(text)) return 'format';
  if (/^¿cuantas bandejas/.test(text)) return 'quantity';
  if (/^para (?:la|las) .*¿(?:prefieres|te sirve|cuantas)/.test(text)) return 'color';
  return null;
}

function replyContext(history) {
  const last = history.findLast(message => message.direction === 'outbound');
  if (last?.sent_by !== 'ai' || last.agent_type !== AGENT_TYPE) return null;
  const version = String(last.prompt_version || '');
  const expected = expectedAnswer(last.content);
  if (!expected || (version.startsWith(PREFIX) && version !== PREFIX + expected)) return null;
  return { expected, reminder: last.content };
}

function respond(context, message, { sector, deliveryReply } = {}) {
  if (!context) return null;
  if (quoteOnly(message)) return { close: true, response: 'Entendido 😊 Si más adelante te interesa, escríbenos y retomamos tu cotización.' };
  if (context.expected === 'confirmation') return null;
  const text = normalize(message);
  const asksToCheck = /^(?:(?:si+|dale|ok|claro)[, ]+)?(?:revis(?:a|ame|emos|alo)|veamos)(?: (?:por favor|porfa|el despacho|el reparto))?[.!]*$/.test(text);
  if (!isBareAffirmative(message) && !isApprovalFragment(message) &&
      !(asksToCheck && ['sector', 'delivery'].includes(context.expected))) return null;
  if (context.expected === 'promo_quantity') return { response: PROMO_QUANTITY_QUESTION };
  if (context.expected === 'alternative_size') return { response: M_FOLLOW_UP_QUESTION };
  if (context.expected === 'format' || context.expected === 'quantity') return { response: context.reminder };
  if (context.expected === 'color') {
    return /\s+o\s+/.test(context.reminder) ? { response: context.reminder } : null;
  }
  if (!sector) return { response: 'Claro. ¿En qué sector o comuna sería el despacho?' };
  return { response: deliveryReply(sector) };
}

function guidance(context) {
  if (!context || !fieldGuidance[context.expected]) return '';
  return '## Respuesta al seguimiento\n' + fieldGuidance[context.expected] +
    ' Una respuesta breve solo se refiere a esa pregunta. Si el cliente cambia explícitamente el producto, la cantidad o la fecha, atiende primero ese cambio. Pide solo un dato pendiente.';
}

module.exports = { AGENT_TYPE, PREFIX, PROMO_QUANTITY_QUESTION, expectedAnswer, quoteOnly, replyContext, respond, guidance };
