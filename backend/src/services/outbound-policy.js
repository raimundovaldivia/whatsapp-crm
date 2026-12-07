const CUSTOMER_TIME_ZONE = 'America/Santiago';
const CUSTOMER_WINDOW_START_HOUR = 9;
const CUSTOMER_WINDOW_END_HOUR = 21;
const CHAT_QUEUE_WINDOW_START_MINUTES = 8 * 60 + 30;

function chileTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CUSTOMER_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

/**
 * Los mensajes automáticos hacia clientes solo salen entre las 09:00 y 20:59
 * de Chile. Intl aplica automáticamente el cambio entre horario de verano e
 * invierno, por lo que no dependemos de una diferencia UTC fija.
 */
function isCustomerMessagingHour(date = new Date(), startMinutes = CUSTOMER_WINDOW_START_HOUR * 60) {
  const parts = chileTimeParts(date);
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return minute >= startMinutes && minute < CUSTOMER_WINDOW_END_HOUR * 60;
}

// The chat queue opens at 08:30; specialized follow-ups keep their own policy.
function isChatMessagingHour(date = new Date()) {
  return isCustomerMessagingHour(date, CHAT_QUEUE_WINDOW_START_MINUTES);
}

function normalizeText(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const CUSTOMER_PAUSED_PATTERNS = [
  /^(?:no|nop|nope)[, .!]*(?:muchas )?gracias\b/,
  /^no (?:voy a querer|agendare nada|necesito por ahora)\b/,
  /\bpor ahora[, ]+(gracias|no|nada|estoy|tengo)\b/,
  /\bpor el momento\b/,
  /\bcuando pueda\b/,
  /\bmas adelante\b/,
  /\ben otro momento\b/,
  /\b(familiar|amigo|conocido).{0,35}\bproveedor\b/,
  /\btengo.{0,35}\bproveedor\b/,
  /\b(no necesito|no requiero|estoy abastecid[oa]|tengo suficiente)\b/,
  /\bno lo (tomare|quiero)\b/,
  /\b(ya )?(compre|compramos|lo compre).{0,35}\b(otro medio|otro lado|otra parte|otra tienda|otro proveedor)\b/,
  /\bno\s+(aun|todavia)\b/,
  /\bme\s+(regalaron|dieron|trajeron)\b/,
];

const RENEWED_PURCHASE_PATTERNS = [
  /\bahora si\b(?![ ,.!]*(?:te|les?)?\s*aviso\b)/,
  /\b(?:si quiero|quiero comprar|quiero pedir|quiero (?:una?|dos|tres|\d+)\s+(?:bandejas?|cajas?|docenas?)|deme|dame|mandame|enviame|anotame|agregame)\b/,
  /\b(encargo|pedido)\b.{0,30}\b(hoy|ahora)\b/,
];

const STORE_CLOSED_PATTERNS = [
  /\baqui estaremos cuando (lo|la) necesites\b/,
  /\bcualquier cosa (me|nos) escribes\b/,
  /\bhasta pronto\b/,
  /\bque todo te vaya bien\b/,
];

function isCustomerDeferredPurchase(value) {
  const text = normalizeText(value).replace(/[’']/g, '');
  if (/\b(?:te|le|les|yo) (?:aviso|avisare)\b(?!\s+(?:que (?!cuando\b)|si ya pague\b))/.test(text)) return true;
  return /\b(?:vere|voy a ver|veo) si (?:puedo|alcanzo|me alcanza)\b/.test(text);
}

function isOrderConfusion(value) {
  const text = normalizeText(value);
  return /^(?:[¿¡?!.,\s]*)(?:que pedido|(?:yo )?no (?:he pedido(?: nada)?|pedi(?: nada)?|hice (?:ningun|un) pedido))[?!.…\s]*$/.test(text)
    || /^(?:(?:ja){2,}\s*[.,]*\s*)?(?:(?:no s[e]|nose)[,.\s]+)?(?:creo|cr4o) que (?:te equivocaste|se equivoco)[?!.…\s]*$/.test(text);
}

function customerPausedFollowUp(history = []) {
  let paused = false;
  for (const message of history) {
    if (message.direction !== 'inbound') continue;
    const text = normalizeText(message.content);
    if (isCustomerDeferredPurchase(text) || isOrderConfusion(text) ||
        CUSTOMER_PAUSED_PATTERNS.some(pattern => pattern.test(text))) {
      paused = true;
    } else if (RENEWED_PURCHASE_PATTERNS.some(pattern => pattern.test(text))) {
      paused = false;
    }
  }
  return paused;
}

function pausedSalesReply(value, alreadyPaused) {
  if (isOrderConfusion(value)) return 'Me adelanté. Solo habíamos conversado sobre las opciones y no hay un pedido en curso.';
  if (isCustomerDeferredPurchase(value)) return 'Entendido 😊 Quedo pendiente de tu mensaje.';
  if (!alreadyPaused) return null;

  const text = normalizeText(value).replace(/^[¿¡?!.…,\s]+|[¿¡?!.…,\s]+$/g, '');
  if (/^(?:usas? respuestas con ia|eres (?:una? )?(?:ia|bot|asistente virtual))$/.test(text)) {
    return 'Sí, soy el asistente virtual de Diez Ríos 😊';
  }
  if (/^(?:como|que onda|que hondis|que ondis)$/.test(text)) {
    return 'Solo quería aclarar el mensaje anterior 😊';
  }
  if (/^(?:ok|bueno|dale|perfecto|(?:muchas )?gracias)$/.test(text)) return '';
  return null;
}

/**
 * Un nuevo mensaje con intención de compra permite volver a ofrecer seguimiento.
 */
function shouldSkipAutomatedFollowUp(history = []) {
  const recent = history.slice(-10);
  if (customerPausedFollowUp(recent)) return true;

  const lastMessage = recent.at(-1);
  if (lastMessage?.direction === 'outbound') {
    const text = normalizeText(lastMessage.content);
    if (STORE_CLOSED_PATTERNS.some(pattern => pattern.test(text))) return true;
  }

  return false;
}

module.exports = {
  CUSTOMER_TIME_ZONE,
  CUSTOMER_WINDOW_START_HOUR,
  CUSTOMER_WINDOW_END_HOUR,
  CHAT_QUEUE_WINDOW_START_MINUTES,
  chileTimeParts,
  isCustomerMessagingHour,
  isChatMessagingHour,
  shouldSkipAutomatedFollowUp,
  customerPausedFollowUp,
  pausedSalesReply,
};
