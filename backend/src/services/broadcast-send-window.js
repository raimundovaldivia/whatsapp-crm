// Minutes in America/Santiago; PostgreSQL resolves daylight saving transitions.
const OPEN_MINUTE = 8 * 60;
const CLOSE_MINUTE = 21 * 60;
const chileDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit',
});

function sendWindow(env = process.env, now = new Date()) {
  const extendedDate = env.EVOLUTION_EXTENDED_SEND_DATE;
  const closesLate = Boolean(extendedDate) && chileDate.format(now) === extendedDate;
  const closingMinute = closesLate ? 22 * 60 + 30 : CLOSE_MINUTE;
  const configuredStart = Number(env.EVOLUTION_SEND_HOUR_START ?? 8) * 60;
  const configuredEnd = Number(env.EVOLUTION_SEND_HOUR_END ?? closingMinute / 60) * 60;
  const start = Math.max(OPEN_MINUTE, configuredStart);
  const end = Math.min(closingMinute, configuredEnd);
  if (!Number.isInteger(configuredStart) || !Number.isInteger(configuredEnd)
      || configuredStart < 0 || configuredEnd > 1440 || start >= end) {
    throw new Error('Horario Evolution inválido: verifica el inicio y el cierre configurados');
  }
  return { start, end };
}

function sendWindowLabel() {
  const { start, end } = sendWindow();
  const format = minute => [Math.floor(minute / 60), minute % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  return `${format(start)}–${format(end)}`;
}

async function checkSendWindow(pool) {
  const { start, end } = sendWindow();
  const { rows: [row] } = await pool.query(`WITH clock AS (
    SELECT NOW() AS instant, NOW() AT TIME ZONE 'America/Santiago' AS local
  ), permitted_window AS (
    SELECT *, EXTRACT(HOUR FROM local) * 60 + EXTRACT(MINUTE FROM local) AS minute FROM clock
  ) SELECT CASE WHEN minute >= $1 AND minute < $2 THEN 0 ELSE
    GREATEST(1, CEIL(EXTRACT(EPOCH FROM (
      ((local::date + CASE WHEN minute >= $2 THEN 1 ELSE 0 END)
        + make_interval(mins => $1::int)) AT TIME ZONE 'America/Santiago' - instant
    ))))::int END AS retry_after_seconds FROM permitted_window`, [start, end]);
  const seconds = Number(row?.retry_after_seconds);
  if (!Number.isFinite(seconds)) throw new Error('No se pudo verificar el horario de envío');
  return { allowed: seconds === 0, retryAfterSeconds: seconds, outsideSendWindow: seconds > 0 };
}
module.exports = { sendWindow, sendWindowLabel, checkSendWindow };
