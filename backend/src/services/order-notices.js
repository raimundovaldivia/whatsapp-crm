const { createHash } = require('node:crypto');
const db = require('../db/database');
const ai = require('./ai-provider');
const noticeQueue = require('./order-notice-queue');
const { STORE_SLUG } = require('./xl-welcome-pricing');
const { normalizeOrderLabel } = require('../utils/order-reference');
const { getTransferDetails } = require('./transfer-details');
const noticeMarkers = /\b(?:NOMBRE|PEDIDO|TOTAL|FECHA|ESCALA|PRODUCTO|PRIMERA|SEGUNDA|TERCERA)\b/g;

const instructions = {
  web_order: 'Confirma que recibimos la compra e indica que la fecha de despacho se confirmará después. El detalle de compra y el pago contra entrega se muestran debajo; no los repitas.',
  order_summary: 'El pedido se registró. Indica que abajo está el detalle y que coordinaremos entrega y pago por este chat.',
  payment_received: 'Confirma que se recibió el pago por TOTAL y agradece la compra.',
  payment_link: 'Envía el enlace de pago solicitado para el pedido. El enlace auténtico va en la línea siguiente.',
  charge: 'El pago por TOTAL sigue pendiente de confirmación en nuestros registros. Pide el comprobante si transfirió o que indique si usó otro medio. No asegures que el cliente debe dinero.',
  charge_reminder: 'Cada marcador disponible corresponde a una lista de pedidos seleccionados. ' +
    'Para PRIMERA, solo pide amablemente el comprobante de transferencia de esos pedidos, sin mencionar mensajes previos. ' +
    'Para SEGUNDA, pregunta si alcanzó a ver el mensaje anterior sobre el comprobante de esos pedidos, sin asumir que lo leyó. ' +
    'Para TERCERA, pide de nuevo el comprobante de esos pedidos e incluye expresamente «por favor». ' +
    'Cuando haya distintos marcadores, usa una frase breve para cada grupo, en el orden PRIMERA, SEGUNDA, TERCERA. ' +
    'No pidas que pague ni digas que está en mora. No menciones números de intento, montos ni datos bancarios.',
  voucher: 'Pide ayuda para verificar el pago por TOTAL. Si pagó por transferencia solicita el comprobante por este chat; si pagó de otra manera pídele que lo indique.',
  scheduled_order: 'Llegó la fecha de compra coordinada. Si hay PRODUCTO pregunta si lo confirmamos; si no hay producto, pregunta qué le gustaría pedir. No digas que hay un despacho confirmado.',
  delivery_consolidated: 'Comunica que el pedido está con el repartidor y que pueden coordinar la entrega por este chat. Presenta PEDIDO como el número del pedido, sin usar «tu PEDIDO» a secas.',
  delivery: 'El repartidor va en camino para entregar el pedido. Pide estar pendiente para recibirlo.',
  entregado: 'La entrega del pedido quedó registrada. Agradece la compra. No afirmes quién lo recibió ni que fue pagado.',
  partial: 'Se entregó solo parte del pedido. El resto quedó programado para FECHA. Invita a consultar por este chat.',
  postponed: 'La entrega quedó reprogramada para FECHA. Pregunta si esa fecha le acomoda.',
  cancelled: 'El pedido fue cancelado. Ofrece revisar el caso por este chat.',
  not_delivered: 'No se pudo entregar el pedido. Pregunta cómo coordinar un nuevo intento, sin atribuir la causa al cliente.',
  delivery_follow_up_pending: 'Queda pendiente una entrega asociada a PEDIDO. Pregunta qué día u horario le acomodaría para coordinarla. No prometas disponibilidad ni atribuyas motivos.',
  delivery_follow_up: 'Estamos haciendo seguimiento de la entrega asociada a PEDIDO. Pregunta si quedó todo bien o si necesita ayuda con algo de la entrega. No afirmes que se entregó, que falta entregar ni que hay un nuevo despacho.',
  order_edit: 'Se actualizaron los datos del pedido. Invita a revisar el detalle que aparece debajo y a responder si hay algo que corregir.',
  customer_feedback: 'Pide evaluar la primera compra en la escala ESCALA e invita a comentar qué podríamos mejorar.',
};

async function enabled(orgId) {
  const org = await db.getOrgById(orgId);
  if (!org) throw new Error('No se pudo identificar la organización del aviso.');
  return org.slug === STORE_SLUG;
}

async function channel(orgId, includeDisconnected = false) {
  const preferred = await db.getEvolutionWhatsappChannel(orgId, noticeQueue.ORDER_NOTICE_PHONE);
  if (preferred?.provider === 'evolution' && preferred.status === 'connected' && !preferred.assigned_user_id) return preferred;

  const { refreshChannel } = require('./evolution-connection');
  const candidates = (await db.listWhatsappChannels(orgId)).filter(item => item.provider === 'evolution'
    && db.normalizePhone(item.phone_number || '') === noticeQueue.ORDER_NOTICE_PHONE);
  let disconnected = preferred;
  for (const candidate of candidates) {
    const checked = await refreshChannel(orgId, candidate.id).catch(() => null);
    if (checked?.state === 'connected') return checked.channel;
    if (!disconnected && checked?.state === 'disconnected') disconnected = checked.channel;
  }
  return includeDisconnected ? disconnected : null;
}

function wording(text) {
  return text.split('\n')[0].toLocaleLowerCase('es').replace(/#(?:[a-z]+-)?[\w-]+/gu, '#').replace(/[^\p{L}#]+/gu, ' ').trim();
}

async function reserveNoticeWording(orgId, body) {
  // Compare the prose before inserting personal data, prices or order references.
  const prose = body.replace(noticeMarkers, '').normalize('NFD')
    .replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim();
  if (!prose) return false;
  const hash = createHash('sha256').update(prose).digest('hex');
  const result = await db.getPool().query(
    `INSERT INTO web_order_notice_wordings (organization_id, wording_hash)
     VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING wording_hash`, [orgId, hash]
  );
  return result.rows.length === 1;
}

function respectsChargeStages(body, fields) {
  const phrases = body.match(/[^.!?]+[.!?]?/g) || [];
  const phraseFor = marker => phrases.find(phrase => phrase.includes(marker)) || '';
  const proof = /\bcomprobantes?\b/i;
  const previousMessage = /\b(?:mensaje|mensajito|aviso)\b/i;
  const first = phraseFor('PRIMERA');
  const second = phraseFor('SEGUNDA');
  const third = phraseFor('TERCERA');
  return (!fields.PRIMERA || (proof.test(first) && !previousMessage.test(first)))
    && (!fields.SEGUNDA || (second.includes('?') && previousMessage.test(second) && second !== third))
    && (!fields.TERCERA || (proof.test(third) && /\bpor favor\b/i.test(third) && third !== first));
}

async function draft(orgId, kind, fields, recent) {
  const instruction = instructions[kind];
  if (!instruction) throw new Error('Tipo de aviso desconocido.');
  const keys = Object.keys(fields);
  const system = 'Redacta un único aviso transaccional de Diez Ríos en español de Chile para WhatsApp. ' +
    (kind === 'charge_reminder'
      ? 'Escribe frases breves y naturales en primera persona plural, con redacción propia para esta ocasión. '
      : 'Escribe una o dos frases naturales en primera persona plural, con redacción propia para esta ocasión. ') +
    'Usa solamente el hecho y la acción indicados. No inventes plazos, pagos, motivos, productos, enlaces, cifras ni promociones. ' +
    'Usa exactamente una vez cada marcador indicado, respetando las mayúsculas. NOMBRE es el nombre de pila; PEDIDO identifica la compra o las compras. FECHA identifica el día; TOTAL es el importe; ESCALA se reemplaza por «1 al 5» y PRODUCTO por el producto solicitado. ' +
    'Si no hay un marcador, omite ese dato. Devuelve solo el mensaje, sin comillas, notas ni etiquetas.';
  const prompt = [instruction, 'Marcadores disponibles: ' + (keys.join(', ') || 'ninguno')].join('\n');
  // El modelo recibe el evento y los nombres de los marcadores, nunca datos personales ni enlaces privados.
  const rejected = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const retry = attempt ? '\nRedacta de otra manera y comprueba los marcadores. No añadas cifras ni enlaces.' : '';
    const avoid = rejected.length ? '\nCambia la estructura y el vocabulario de estas redacciones ya usadas:\n' + rejected.join('\n') : '';
    const response = await ai.client.messages.create({
      model: ai.modelFor('fast'), max_tokens: 260, system,
      messages: [{ role: 'user', content: prompt + retry + avoid }],
    });
    const body = ai.responseText(response).replace(/\s+/g, ' ').trim();
    if (!body || body.length > 750 || /(?:https?:|www\.|[#\d$<>\[\]{}]|\b(?:undefined|null)\b)/i.test(body)) continue;
    const tokens = body.match(noticeMarkers) || [];
    if (tokens.length !== keys.length || !keys.every(k => tokens.includes(k))) continue;
    if (kind === 'delivery_consolidated' && /\b[Tt]u\s+PEDIDO\b/.test(body)) {
      rejected.push(body);
      continue;
    }
    if (kind === 'charge_reminder' && !respectsChargeStages(body, fields)) {
      rejected.push(body);
      continue;
    }
    const message = body.replace(noticeMarkers, key => fields[key]);
    if (!recent.has(wording(message)) && await reserveNoticeWording(orgId, body)) return message;
    rejected.push(body);
  }
  throw Object.assign(new Error('La IA no produjo un aviso válido.'), { code: 'AI_NOTICE_INVALID', status: 503 });
}

async function send(orgId, stop, { kind, fields = {}, details, trackingUrl, paymentMethod, transferBalance, prepaid = false, receiptUnderReview = false, orderCount = 1, agentType = kind, respectSendingHours = false, queueRef = {}, chat = null, io = null }) {
  const config = chat ? chat.config : await channel(orgId, true);
  if (!config) throw Object.assign(new Error('El canal Evolution de la tienda no está conectado.'), { code: 'EVOLUTION_UNAVAILABLE', status: 409 });
  const rawPhone = String(stop.phone || '').trim();
  const phone = db.normalizePhone(rawPhone);
  if (!/^\+?[\d ()-]+(?:@s\.whatsapp\.net)?$/i.test(rawPhone) || !/^[1-9]\d{7,14}$/.test(phone)) throw Object.assign(new Error('El pedido no tiene teléfono.'), { code: 'NO_PHONE', status: 400 });
  const firstName = String(stop.customerName || stop.customer_name || '').trim().split(/\s+/)[0];
  const label = normalizeOrderLabel(stop.orderName) || (stop.id != null && normalizeOrderLabel(stop.orderName, stop.source, stop.id)) || '';
  const values = { ...fields };
  if (firstName && !/^(?:cliente|[+\d()-]+)$/i.test(firstName)) values.NOMBRE = firstName;
  if (label) values.PEDIDO = label;
  const conversation = chat?.conversation ?? await db.upsertConversation(orgId, phone, stop.customerName || stop.customer_name, config.id);
  const ref = stop.queueRef || queueRef;
  if (ref.key || ref.charges?.length) {
    const prior = await noticeQueue.existing(db.getPool(), conversation.id, ref);
    if (prior) return noticeQueue.resultFor(prior);
  }
  if (kind === 'entregado' && (prepaid || receiptUnderReview)) {
    const greeting = values.NOMBRE ? `Hola, ${values.NOMBRE} 😊` : 'Hola 😊';
    const order = orderCount > 1 ? 'tus pedidos' : 'tu pedido';
    const reference = values.PEDIDO ? ` ${values.PEDIDO}` : '';
    const review = !prepaid && receiptUnderReview ? '\nRecibimos un comprobante y lo estamos revisando.' : '';
    const text = `${greeting} Confirmamos la entrega de ${order}${reference}. ¡Gracias por comprar en Diez Ríos! 🥚${review}`;
    return noticeQueue.enqueue({ orgId, conversationId: conversation.id, phone, channelId: config.id,
      kind, text, agentType, respectSendingHours, ref, io });
  }
  const { rows } = await db.getPool().query(
    `SELECT content FROM messages WHERE conversation_id = $1 AND direction = 'outbound' AND agent_type = $2
      ORDER BY id DESC LIMIT 3`, [conversation.id, agentType]
  );
  const recent = new Set(rows.filter(row => row.content).map(row => wording(row.content)));
  const transferDelivery = ['entregado', 'partial'].includes(kind) && ['transferencia', 'mixto'].includes(paymentMethod);
  const body = await draft(orgId, kind, values, recent).catch(error => {
    if (kind === 'charge_reminder' && ref.dailyDay && error.code === 'AI_NOTICE_INVALID') {
      const stages = [
        values.PRIMERA && `¿Nos compartes el comprobante de transferencia para ${values.PRIMERA}?`,
        values.SEGUNDA && `¿Alcanzaste a ver nuestro mensaje anterior sobre el comprobante de ${values.SEGUNDA}?`,
        values.TERCERA && `Te volvemos a pedir, por favor, el comprobante de ${values.TERCERA}.`,
      ].filter(Boolean);
      if (stages.length) {
        console.warn('[OrderNotices] Cobranza diaria con texto estándar:', error.code);
        return [values.NOMBRE ? `Hola, ${values.NOMBRE}.` : 'Hola.', ...stages].join(' ');
      }
    }
    if (kind !== 'order_summary' || !chat || !label) throw error;
    console.warn('[OrderNotices] Resumen con texto estándar:', error.code || error.name);
    return `Registramos tu pedido ${label}. Coordinaremos la entrega y el pago por este chat.`;
  });
  // El medio elegido por el repartidor no acredita que el dinero haya ingresado.
  const paymentLine = transferDelivery
    ? 'Medio de pago registrado: ' + (paymentMethod === 'mixto' ? 'efectivo y transferencia' : 'transferencia')
    : null;
  const hasTransferBalance = transferDelivery && !prepaid && !receiptUnderReview && Number.isSafeInteger(transferBalance) && transferBalance > 0;
  const balanceLine = hasTransferBalance ? `Monto a pagar por transferencia: $${transferBalance.toLocaleString('es-CL')}` : null;
  const account = hasTransferBalance ? await getTransferDetails(orgId) : null;
  const receiptLine = hasTransferBalance ? 'Por favor, envíanos el comprobante de la transferencia por este chat.' : null;
  const text = [body, details, paymentLine, balanceLine, account && `\n${account}`, receiptLine && `\n${receiptLine}`, trackingUrl].filter(Boolean).join('\n');
  return noticeQueue.enqueue({ orgId, conversationId: conversation.id, phone, channelId: config.id,
    kind, text, agentType, respectSendingHours, ref, io });
}

module.exports = { enabled, channel, send };
