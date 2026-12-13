'use strict';

const { singleXlTrayPrice } = require('./diez-rios-box-ad');
const salesClosing = require('./sales-closing');
const { addDays, formatDateEs: formatDeliveryDate } = require('./business-date');
const DELIVERY_DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const folded = value => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function scheduleCoversWeekday(schedule, weekday) {
  const text = folded(schedule);
  const wanted = folded(weekday);
  if (!text || !wanted) return null;
  const index = DELIVERY_DAYS.map(folded).indexOf(wanted);
  const range = text.match(/\b(domingo|lunes|martes|miercoles|jueves|viernes|sabado)\s+a\s+(domingo|lunes|martes|miercoles|jueves|viernes|sabado)\b/);
  if (range) {
    const start = DELIVERY_DAYS.map(folded).indexOf(range[1]);
    const end = DELIVERY_DAYS.map(folded).indexOf(range[2]);
    if (start >= 0 && end >= 0) return start <= end ? index >= start && index <= end : index >= start || index <= end;
  }
  return new RegExp(`\\b${wanted}\\b`).test(text) ? true : null;
}

function chileClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find(part => part.type === 'hour')?.value || 0) % 24;
  const minute = Number(parts.find(part => part.type === 'minute')?.value || 0);
  return { totalMinutes: hour * 60 + minute };
}

function deliveryWindowEnded(schedule, now = new Date()) {
  const times = [...String(schedule || '').matchAll(/\b(\d{1,2})[:.](\d{2})\b/g)];
  if (times.length < 2) return false;
  const end = times[times.length - 1];
  const endMinutes = Number(end[1]) * 60 + Number(end[2]);
  return chileClock(now).totalMinutes > endMinutes;
}

function boxAdDeliveryGreeting(schedule, zone, cutoff, now, policy, { brief = false } = {}) {
  const confirmation = brief ? 'Te confirmo el reparto según tu sector.'
    : 'Te confirmamos el día de despacho según tu dirección y el cupo de la ruta.';
  if (!schedule || !zone || (!cutoff && !brief)) return confirmation;
  const day = salesClosing.chileParts(now);
  const window = schedule.match(/\bde\s+(\d{1,2}:\d{2})\s+a\s+(?:las\s+)?(\d{1,2}:\d{2})\b/i);
  const hours = window ? `, entre las ${window[1]} y las ${window[2]}` : '';
  if (cutoff && policy.canContinueSameDay && scheduleCoversWeekday(schedule, DELIVERY_DAYS[day.weekday]) === true &&
      !deliveryWindowEnded(schedule, now)) {
    if (brief) return `Reparto hoy si confirmas hasta las ${cutoff}, sujeto a cupo.`;
    return `🚚 Tenemos despacho hoy en ${zone}${hours}. Confirma tu pedido hasta las ${cutoff}. Sujeto a cobertura y cupo de reparto.`;
  }
  if (cutoff && policy.needsHumanReview) return '🚚 Estamos revisando con el equipo si tu pedido aún alcanza el despacho de hoy.';
  for (let offset = 1; offset <= 7; offset++) {
    const weekday = (day.weekday + offset) % 7;
    if (weekday !== 0 && scheduleCoversWeekday(schedule, DELIVERY_DAYS[weekday]) === true) {
      const next = formatDeliveryDate(addDays(day.isoDate, offset));
      if (brief) return `Próximo reparto el ${next}, sujeto a cupo.`;
      return `🚚 El próximo reparto habitual en ${zone} es el ${next}${hours}. Te confirmamos cobertura y cupo al tomar tu pedido.`;
    }
  }
  return confirmation;
}

function adDeliveryReply(info, now = new Date()) {
  const schedule = salesClosing.deliverySchedule(info);
  const cutoff = salesClosing.deliveryCutoff(info, now);
  const zone = typeof info?.zone === 'string' ? info.zone.trim() : '';
  const policy = salesClosing.sameDayPolicy({ now, cutoffTime: cutoff, weekdaysOnly: salesClosing.weekdaysOnlySchedule(info) });
  const delivery = boxAdDeliveryGreeting(schedule, zone, cutoff, now, policy, { brief: true });
  return `1 bandeja XL de 30 huevos por ${singleXlTrayPrice()}, con despacho gratis en nuestra zona.\n${delivery}`;
}

module.exports = { scheduleCoversWeekday, deliveryWindowEnded, boxAdDeliveryGreeting, adDeliveryReply };
