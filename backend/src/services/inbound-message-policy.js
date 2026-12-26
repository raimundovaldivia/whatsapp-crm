function normalizeInboundText(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const HIGH_CONFIDENCE_AUTOREPLY_PATTERNS = [
  /^gracias por comunicarte con .{2,80}[.!]? ¿?(como|en que) podemos ayudarte\??$/,
  /^gracias por (escribirnos|contactarnos|tu mensaje)[.!]? ¿?(como|en que) podemos ayudarte\??$/,
  /^hemos recibido tu mensaje[.!]? (te responderemos|nos pondremos en contacto|pronto te responderemos).{0,100}$/,
  /^gracias por tu mensaje[.!]? en este momento no (podemos|estamos disponibles).{0,140}$/,
  /^este es un mensaje autom[aá]tico.{0,180}$/,
];

function isLikelyAutomaticReply(value) {
  const text = normalizeInboundText(value);
  if (!text || text.length > 260) return false;
  return HIGH_CONFIDENCE_AUTOREPLY_PATTERNS.some(pattern => pattern.test(text));
}

function isMarketingOptOut(value) {
  return String(value || '').split(/\r?\n/).some(line => {
    const text = normalizeInboundText(line).replace(/^[¡!]+|[.!]+$/g, '').trim();
    return /^(?:salir|baja|stop|unsubscribe|eliminame)(?:[, ]+(?:por favor|gracias))?$/.test(text)
      || /\b(?:dame|denme|darme) de baja\b/.test(text)
      || /\bno (?:quiero|deseo) (?:recibir )?(?:mas )?(?:mensajes?|avisos?|noticias|publicidad|promociones|mas info)\b/.test(text)
      || /\bno me (?:escribas?|escriban|mandes?|manden|envies?|envien|molestes?|molesten)(?: mas| (?:mensajes|avisos|publicidad|promociones)|[.!]*$)\b/.test(text)
      || /\b(?:no me contacten?|dejar de recibir (?:mensajes|avisos|publicidad|promociones)|(?:sacame|saquenme|eliminame|eliminenme) de (?:la|su) lista)\b/.test(text);
  });
}

function isPurchaseDecline(value) {
  const text = normalizeInboundText(String(value || '').replace(/\r?\n/g, '; '));
  // Si el cliente propone un cambio o hace una pregunta, el pedido sigue abierto.
  if (/[?¿]/u.test(text)
    || /\b(?:pero|sino|en vez|mejor|solo|solamente|excepto|a menos que|si (?:hay|tienen|pueden))\b/u.test(text)
    || /(?:[,.;]|\by\b)\s*(?:si\s+)?(?:quiero|necesito|mandame|enviame|agregame)\b/u.test(text)) return false;
  return String(value || '').split(/\r?\n/).map(normalizeInboundText).some(line =>
    TERMINAL_DECLINE_PATTERNS.some(pattern => pattern.test(line))
    || /^(?:no[, ]+)?(?:ya )?no (?:quiero|necesito|deseo|voy a querer) (?:mas )?(?:(?:hacer|crear|confirmar|realizar) (?:un |el |ningun )?pedido|(?:el |este |ningun )?pedido|huevitos|huevos|nada)(?:[,.! ]*$| +(?:ni\b|por ahora\b|porque\b|gracias\b))/u.test(line));
}

function isGiftedStockReply(value) {
  const text = normalizeInboundText(value);
  return /\bme\s+(regalaron|dieron|trajeron)\b.{0,80}\b(huev|producto|mercaderia|mercancia|comida)/.test(text);
}

/**
 * Un enlace compartido sin una pregunta o instrucción no expresa una intención
 * suficiente para vender, escalar o reactivar campañas. Se permiten alrededor
 * del enlace espacios, signos y emojis, pero no palabras ni números.
 */
function isBareLinkMessage(value) {
  const text = String(value || '').trim();
  if (!text) return false;

  const urlPattern = /(?:https?:\/\/|www\.)[^\s<>()]+/giu;
  if (!urlPattern.test(text)) return false;

  const remainder = text
    .replace(urlPattern, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();

  return remainder.length === 0;
}

const TERMINAL_DECLINE_PATTERNS = [
  /^(?:no|nop|nope)[, .!]*(?:muchas )?gracias[.!]*$/,
  /^por ahora no(?: necesito| gracias|, gracias| necesito, gracias)?[.!]*$/,
  /^no (?:voy a querer|agendare nada|necesito por ahora)[.!]*$/,
  /^(?:yo|te|les?) aviso[.!]*$/,
  /^(?:muchas )?gracias[, .!]*(?:aun no[, .!]*)?(?:yo |les? )?aviso(?: con tiempo)?(?:[, .!]*ya)?(?:[, .!]*chao)?[.!]*$/,
];

const TERMINAL_ACKNOWLEDGEMENT_PATTERNS = [
  /^(?:gracias|gracias!+|muchas gracias|mil gracias|grs|gracias gracias|grssias)[.!]*$/,
  /^(?:muchas )?gracias[, .!]*(?:por todo|por la ayuda|excelente servicio|muy amable|a ustedes|igualmente)[.!]*$/,
  /^(?:ok|okay|oki|listo|perfecto|super|excelente)[, .!]*(?:muchas )?gracias[.!]*$/,
  /^(?:de nada|buena|vale)[.!]*$/,
];

const COURTESY_THANKS = '(?:(?:muchas|muchisimas|mil) )?gracias(?: (?:por el saludo|por los saludos|por sus buenos deseos|por tus buenos deseos|a ti|a ustedes|igualmente|por todo))?';
const COURTESY_GREETING = '(?:feliz navidad|felices fiestas|feliz ano nuevo|prospero ano nuevo)(?: (?:para|a) (?:ti(?: y tu familia)?|usted(?: y su familia)?|ustedes|todos(?: ustedes)?|toda tu familia|toda su familia|todo el equipo))?(?: tambien| igualmente)?';
const COURTESY_ONLY = new RegExp(`^(?:${COURTESY_THANKS}(?: (?:e |y )?${COURTESY_GREETING})?|${COURTESY_GREETING}(?: (?:y )?${COURTESY_THANKS})?|igualmente|para (?:ti|usted|ustedes) tambien)$`);

function isCourtesyOnly(value) {
  if (/[¿?]/u.test(String(value || ''))) return false;
  const text = normalizeInboundText(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return Boolean(text) && text.length <= 180 && COURTESY_ONLY.test(text);
}

function isEmojiAcknowledgement(value) {
  const compact = String(value || '').replace(/[\uFE0F\u200D\u{1F3FB}-\u{1F3FF}\s]/gu, '');
  return /^(?:👌|👍|🙏|✅|🙌|😊|🙂|❤️|❤)+$/u.test(compact);
}

/**
 * Mensajes que cierran el hilo y no requieren que otra persona responda.
 * Es intencionalmente estricto: no incluye saludos, direcciones, preguntas ni
 * aceptaciones como "sí porfa".
 */
function isNoResponseNeeded(value) {
  const withoutMediaLabel = String(value || '').replace(/^[🎤🎙️]+\s*/u, '');
  const text = normalizeInboundText(withoutMediaLabel).replace(/[¿?]/g, '').trim();
  if (!text || text.length > 180) return false;
  return isEmojiAcknowledgement(value)
    || isLikelyAutomaticReply(value)
    || TERMINAL_DECLINE_PATTERNS.some(pattern => pattern.test(text))
    || TERMINAL_ACKNOWLEDGEMENT_PATTERNS.some(pattern => pattern.test(text));
}

// Al cambiar de modo humano a Diva exigimos además que el último mensaje del
// equipo no sea una pregunta. Así un "gracias" no corta una aclaración abierta.
function isTerminalConversationReply(value, history = []) {
  const text = normalizeInboundText(value).replace(/[¿?]/g, '').trim();
  if (TERMINAL_DECLINE_PATTERNS.some(pattern => pattern.test(text)) || isLikelyAutomaticReply(value)) return true;
  if (!isNoResponseNeeded(value)) return false;
  const lastOutbound = [...history].reverse().find(message => message.direction === 'outbound');
  return Boolean(lastOutbound?.content) && !/[?¿]/.test(lastOutbound.content);
}

// Only acknowledgements after a closed statement, never answers to questions.
function isClosingAcknowledgement(value, history = [], state) {
  if (!['scheduled', 'confirmed', 'awaiting_payment', 'delivered'].includes(state)) return false;
  const acknowledgement = String(value || '').replace(/[\uFE0F\u200D\u{1F3FB}-\u{1F3FF}\s]/gu, '');
  if (!/^(?:👌|👍|🙏|✅|🙌|😊|🙂|❤️|❤)+$/u.test(acknowledgement)) return false;
  const lastOutbound = [...history].reverse().find(message => message.direction === 'outbound');
  const text = lastOutbound?.content || '';
  if (!text || /[?¿]/.test(text)) return false;
  return /(?:anotado|agendado|pedido confirmado|pedido registrado|listo|gracias|buen[a-z]* (?:dia|día|semana|tarde|noche))/i.test(text);
}

function isInternalSilenceResponse(value) {
  const text = normalizeInboundText(value).replace(/^[\s*`]+/, '');
  return /^(?:\[?no_response\]?|\[?silence\]?)$/.test(text)
    || /^(?:no respondo|no respondere|no responder|no debo responder|no es necesario responder|no se requiere respuesta|sin respuesta)(?:[. :;!]|$)/.test(text)
    || /^el cliente solo (?:confirmo|agradecio|envio un emoji)/.test(text)
    || /^el ultimo mensaje esta incompleto\. espero el resto/.test(text);
}

module.exports = {
  isClosingAcknowledgement,
  isInternalSilenceResponse,
  normalizeInboundText,
  isLikelyAutomaticReply,
  isMarketingOptOut,
  isPurchaseDecline,
  isGiftedStockReply,
  isBareLinkMessage,
  isNoResponseNeeded,
  isCourtesyOnly,
  isTerminalConversationReply,
};
