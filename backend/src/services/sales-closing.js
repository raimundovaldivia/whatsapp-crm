'use strict';

const TIME_ZONE = 'America/Santiago';
const SAME_DAY_OFFER_CUTOFF_MINUTES = 12 * 60 + 50;
const SAME_DAY_ORDER_CUTOFF_MINUTES = 13 * 60;
const VERY_HOT_IDLE_MINUTES = 5;
const HOT_IDLE_MINUTES = 15;
const MAX_HOT_FOLLOW_UPS = 2;
const YEAR_END_DISPATCH = { orderDate: '2026-12-30', deliveryDate: '2026-12-31', label: 'mañana, jueves 31 de diciembre' };

function yearEndDispatch(now, isDiezRios) {
  return isDiezRios && chileParts(now).isoDate === YEAR_END_DISPATCH.orderDate ? YEAR_END_DISPATCH : null;
}

function chileParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);
  const hour = Number(values.hour) % 24;
  const minute = Number(values.minute);
  const weekday = new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay();
  return {
    year, month, day, hour, minute, weekday,
    isoDate: `${values.year}-${values.month}-${values.day}`,
    totalMinutes: hour * 60 + minute,
  };
}

function sameChileDay(first, second) {
  if (!first || !second) return false;
  return chileParts(first).isoDate === chileParts(second).isoDate;
}

const DATED_CUTOFF = /(?:^|\s)Corte excepcional (\d{4}-\d{2}-\d{2}): ((?:[01]\d|2[0-3]):[0-5]\d)\.?\s*$/i;

function deliverySchedule(info) {
  return String(info?.schedule || '').replace(DATED_CUTOFF, '').trim();
}

function weekdaysOnlySchedule(info) {
  return /\blunes\s+a\s+viernes\b/i.test(deliverySchedule(info));
}

function deliveryCutoff(info, now = new Date()) {
  const exception = String(info?.schedule || '').match(DATED_CUTOFF);
  if (exception && exception[1] === chileParts(now).isoDate) return exception[2];
  return info?.cutoffTime || String(info?.schedule || '').match(/horario habitual:\s*pedidos hasta las ((?:[01]\d|2[0-3]):[0-5]\d) inclusive/i)?.[1] || null;
}

function cutoffs(cutoffTime) {
  if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(cutoffTime || ''))) {
    const [hours, minutes] = cutoffTime.split(':').map(Number);
    // La hora configurada incluye todo ese minuto: "hasta las 15:00 inclusive".
    const limit = hours * 60 + minutes + 1;
    return { offer: limit, order: limit, offerLabel: cutoffTime, orderLabel: cutoffTime };
  }
  return { offer: SAME_DAY_OFFER_CUTOFF_MINUTES, order: SAME_DAY_ORDER_CUTOFF_MINUTES, offerLabel: '12:50', orderLabel: '13:00' };
}

function startedBeforeOfferCutoff(startedAt, now = new Date(), cutoffTime = null, weekdaysOnly = false) {
  if (!startedAt) return false;
  const started = new Date(startedAt);
  if (Number.isNaN(started.getTime()) || !sameChileDay(started, now)) return false;
  const parts = chileParts(started);
  return parts.weekday >= 1 && parts.weekday <= (weekdaysOnly ? 5 : 6)
    && parts.totalMinutes < cutoffs(cutoffTime).offer;
}

function sameDayPolicy({ now = new Date(), startedAt = null, holdUntil = null, cutoffTime = null, weekdaysOnly = false, yearEnd = null } = {}) {
  const current = chileParts(now);
  const cutoff = cutoffs(cutoffTime);
  const dispatchDay = !yearEnd && current.weekday >= 1 && current.weekday <= (weekdaysOnly ? 5 : 6);
  const offerOpen = dispatchDay && current.totalMinutes < cutoff.offer;
  const orderOpen = dispatchDay && current.totalMinutes < cutoff.order;
  const startedInTime = startedBeforeOfferCutoff(startedAt, now, cutoffTime, weekdaysOnly);
  const holdDate = holdUntil ? new Date(holdUntil) : null;
  const hasHold = !!holdDate && !Number.isNaN(holdDate.getTime()) && sameChileDay(holdDate, now);
  const holdActive = hasHold && holdDate.getTime() > new Date(now).getTime();
  const protectedOrder = dispatchDay && (startedInTime || hasHold);
  return {
    yearEnd,
    dispatchDay,
    offerOpen,
    orderOpen,
    startedInTime,
    hasHold,
    holdActive,
    protectedOrder,
    canContinueSameDay: orderOpen && (offerOpen || startedInTime || holdActive),
    needsHumanReview: protectedOrder && !orderOpen,
    minutesUntilOrderCutoff: orderOpen
      ? Math.max(0, cutoff.order - current.totalMinutes)
      : 0,
  };
}

function deliveryAvailabilityReply({ policy, cutoffTime, zone = '' }) {
  if (policy.yearEnd) return `Si agendamos tu pedido hoy, el despacho será ${policy.yearEnd.label}, sujeto a cobertura y cupo. ¿Te acomoda?`;
  if (!policy.dispatchDay) {
    return 'Hoy no hay reparto. Podemos preparar tu pedido para el próximo día de despacho.';
  }
  if (policy.needsHumanReview) {
    return 'Como empezaste el pedido antes del cierre, el equipo puede revisar si todavía alcanza el despacho de hoy.';
  }
  if (!policy.canContinueSameDay) {
    return 'Ya cerraron los pedidos para despacho hoy. Podemos prepararlo para el próximo reparto.';
  }
  const area = zone ? ` en ${zone}` : '';
  return `Puedes confirmar tu pedido para despacho hoy${area} hasta las ${cutoffTime} inclusive, sujeto a cobertura y cupo. ¿Qué te gustaría pedir?`;
}

function contradictsSameDayDelivery(policy, response, message) {
  const fold = text => String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const reply = fold(response);
  if (!policy.canContinueSameDay) {
    return /\b(?:(?:tenemos|hay)\s+(?:despacho|reparto|entrega)|podemos\s+(?:despachar|entregar|repartir))\s+(?:para\s+)?hoy\b/.test(reply)
      && !/\bno\s+(?:tenemos|hay|podemos)\b/.test(reply);
  }
  const hasDeliveryContext = /\b(?:despacho|reparto|entrega)\b/.test(reply)
    || /\b(?:despach\w*|repart\w*|entreg\w*|lleg\w*)\b/.test(fold(message));
  const mentionsCoverage = /\b(?:fuera (?:del|de la|de nuestra) (?:rango de )?cobertura|fuera de (?:la |nuestra )?zona)\b/.test(reply);
  return hasDeliveryContext && !mentionsCoverage && (
    /\b(?:fuera del (?:rango|horario)|(?:ya )?(?:cerro|termino) (?:el |la )?(?:despacho|reparto|horario|entrega|toma de pedidos)|(?:despacho|reparto|entrega|horario)[^.!?\n]{0,35}\b(?:cerrado|cerrada|terminado|terminada))\b/.test(reply)
    || /\b(?:hoy[^.!?\n]{0,30}\bno (?:hay|hacemos|alcanz\w*|podemos|repart\w*|despach\w*|entreg\w*)|no (?:hay|hacemos|alcanz\w*|podemos|repart\w*|despach\w*|entreg\w*)[^.!?\n]{0,35}\bhoy)\b/.test(reply)
  );
}

function normalizedDraft(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function hasItems(draft) {
  return Array.isArray(draft.items) && draft.items.length > 0;
}

function closingStage(conversation = {}) {
  const draft = normalizedDraft(conversation.order_draft);
  if (!hasItems(draft)) return 'product';
  if (!draft.customer_name && !conversation.contact_name) return 'name';
  if (!draft.address) return 'address';
  if (!draft.city) return 'city';
  return 'confirmation';
}

function leadTemperature(conversation = {}) {
  const draft = normalizedDraft(conversation.order_draft);
  if (conversation.pipeline_state === 'collecting_order') {
    const concreteSignals = [
      hasItems(draft), draft.customer_name, draft.address, draft.city,
      draft.delivery_requested_today, draft.customer_phone,
    ].filter(Boolean).length;
    return concreteSignals >= 1 ? 'very_hot' : 'hot';
  }
  return conversation.pipeline_state === 'interested' ? 'hot' : 'warm';
}

function followUpDelayMinutes(conversation = {}) {
  const temperature = leadTemperature(conversation);
  if (temperature === 'very_hot') return VERY_HOT_IDLE_MINUTES;
  if (temperature === 'hot') return HOT_IDLE_MINUTES;
  return null;
}

function buildHotFollowUpMessage(conversation = {}, now = new Date(), { cutoffTime = null, weekdaysOnly = false } = {}) {
  const stage = closingStage(conversation);
  const policy = sameDayPolicy({
    now,
    cutoffTime,
    weekdaysOnly,
    startedAt: conversation.sales_started_at,
    holdUntil: conversation.same_day_hold_until,
  });
  const firstName = String(conversation.contact_name || '').trim().split(/\s+/)[0];
  const greeting = firstName && !/^(cliente|\+?\d+)$/i.test(firstName) ? `${firstName}, ` : '';
  const requests = {
    product: '¿qué producto y cantidad necesitas?',
    name: 'solo me falta tu nombre para continuar.',
    address: 'solo me falta la dirección de entrega.',
    city: 'solo me falta confirmar la comuna o ciudad.',
    confirmation: 'ya tengo los datos. ¿Confirmas que está todo correcto?',
  };
  const request = requests[stage] || requests.confirmation;

  if (policy.canContinueSameDay && policy.protectedOrder && !policy.offerOpen) {
    return `${greeting}como comenzaste tu pedido antes del cierre, mantengo la opción de despacho para hoy 😊 ${request}`;
  }
  if (policy.offerOpen) {
    if (cutoffTime) return `${greeting}para el despacho de hoy puedes confirmar hasta las ${cutoffs(cutoffTime).orderLabel} 😊 ${request}`;
    return `${greeting}para alcanzar el despacho de hoy, ${request} 😊`;
  }
  return `${greeting}${request.charAt(0).toUpperCase()}${request.slice(1)}`;
}

function closingPromptSection(conversation = {}, now = new Date(), { cutoffTime = null, weekdaysOnly = false } = {}) {
  const cutoff = cutoffs(cutoffTime);
  const policy = sameDayPolicy({
    now,
    cutoffTime,
    weekdaysOnly,
    startedAt: conversation.sales_started_at,
    holdUntil: conversation.same_day_hold_until,
  });
  if (!policy.dispatchDay) {
    return 'Hoy no hay reparto. Toma pedidos para el próximo día de reparto disponible sin prometer despacho hoy.';
  }
  if (policy.canContinueSameDay && policy.protectedOrder && !policy.offerOpen) {
    return `## Protección de cierre comercial\nEl cliente comenzó el pedido antes del cierre. Mantén la opción de despacho para hoy mientras completa el pedido, hasta las ${cutoff.orderLabel}. No le digas que perdió el despacho por haber respondido después del inicio del cierre. Pide únicamente el dato pendiente.`;
  }
  if (policy.offerOpen) {
    return `## Cierre comercial de hoy\nTodavía se puede iniciar un pedido con opción de despacho para hoy. Hora límite para iniciar: ${cutoff.offerLabel}${cutoffTime ? ' inclusive' : ''}. Hora límite para completar: ${cutoff.orderLabel}${cutoffTime ? ' inclusive' : ''}. Sujeto a disponibilidad y cobertura.`;
  }
  if (policy.needsHumanReview) {
    return `## Pedido iniciado antes del corte, pendiente de revisión\nEl pedido comenzó antes del cierre pero ya pasó la hora límite de ${cutoff.orderLabel}. Continúa ayudando a completar los datos, no le digas que perdió el despacho y no prometas hoy. Indica que estás confirmando el despacho con el equipo y deriva a atención humana.`;
  }
  return `## Cierre comercial de hoy\nYa pasó la hora para ofrecer despacho el mismo día. Para pedidos nuevos, ofrece el próximo día de despacho disponible; no digas “mañana” sin verificar el calendario.`;
}

function isHotClosingHour(now = new Date()) {
  const parts = chileParts(now);
  return parts.weekday >= 1 && parts.weekday <= 6
    && parts.totalMinutes >= 9 * 60
    && parts.totalMinutes <= SAME_DAY_ORDER_CUTOFF_MINUTES;
}

module.exports = {
  TIME_ZONE,
  yearEndDispatch,
  SAME_DAY_OFFER_CUTOFF_MINUTES,
  SAME_DAY_ORDER_CUTOFF_MINUTES,
  VERY_HOT_IDLE_MINUTES,
  HOT_IDLE_MINUTES,
  MAX_HOT_FOLLOW_UPS,
  chileParts,
  deliveryCutoff,
  deliverySchedule,
  weekdaysOnlySchedule,
  startedBeforeOfferCutoff,
  sameDayPolicy,
  closingStage,
  leadTemperature,
  followUpDelayMinutes,
  buildHotFollowUpMessage,
  closingPromptSection,
  deliveryAvailabilityReply,
  contradictsSameDayDelivery,
  isHotClosingHour,
};
