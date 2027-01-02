const db = require('../db/database');
const { checkSendWindow, sendWindowLabel } = require('./broadcast-send-window');
const { DISCONNECTED_CODE, DISCONNECTED_MESSAGE } = require('./broadcast-evolution-disconnect');
const DIRECT_INTERVAL_SECONDS = 60;
const DIRECT_BATCH_SIZE = 10;
const DIRECT_BATCH_PAUSE_SECONDS = 300;
const error = (message, status = 400) => Object.assign(new Error(message), { status });
async function resolveSender(orgId, provider, channelId) {
  if (provider === 'evolution') {
    if (!Number.isSafeInteger(Number(channelId)) || Number(channelId) < 1) throw error('Selecciona una conexión directa');
    const { refreshChannel } = require('./evolution-connection');
    const checkConnection = () => refreshChannel(orgId, Number(channelId), { force: true });
    let connection = await checkConnection();
    // A reconnect can briefly report 'connecting' before WhatsApp opens again.
    // These checks run before any provider send, so retrying them cannot duplicate a message.
    for (let retry = 0; retry < 2 && connection.state === 'connecting'; retry++) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      connection = await checkConnection();
    }
    const { channel, state, warning } = connection;
    if (state !== 'connected') throw Object.assign(error(DISCONNECTED_MESSAGE, 409), { code: DISCONNECTED_CODE });
    if (warning) throw error(warning, 503);
    return channel;
  }
  if (!['kapso', 'meta'].includes(provider)) throw error('Método de envío inválido');
  const config = await db.getWhatsappConfig(orgId);
  if (!config || config.provider !== provider) throw error('El proveedor de esta campaña ya no está conectado. Prepara el envío con la conexión actual.', 409);
  return config;
}
async function sendingMethods(orgId) {
  const [config, channels] = await Promise.all([db.getWhatsappConfig(orgId), require('./evolution-connection').refreshedChannels(orgId)]);
  return [
    { provider: config?.provider === 'meta' ? 'meta' : 'kapso', channelId: null, label: config?.provider === 'meta' ? 'Meta · API oficial directa' : 'Kapso · API oficial', available: ['kapso', 'meta'].includes(config?.provider) },
    ...channels.filter(c => c.provider === 'evolution').map(c => ({
      provider: 'evolution', channelId: c.id, label: `Directo · ${c.name || c.phone_number || 'Evolution'}`,
      phoneEnding: String(c.phone_number || '').replace(/\D/g, '').slice(-4),
      available: c.status === 'connected' && !c.connection_warning, connectionStatus: c.status,
      warning: c.connection_warning || null, checkedAt: c.checked_at, intervalSeconds: DIRECT_INTERVAL_SECONDS,
      batchSize: DIRECT_BATCH_SIZE, batchPauseSeconds: DIRECT_BATCH_PAUSE_SECONDS, sendWindowLabel: sendWindowLabel(),
    })),
  ];
}
function pacingSettings(input = {}) {
  input = input || {};
  const defaults = { intervalSeconds: 60, batchSize: 10, batchPauseSeconds: 300 };
  const result = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = Number(input[key] ?? fallback);
    const min = key === 'batchPauseSeconds' ? 0 : 1;
    const max = key === 'batchSize' ? 5000 : 86400;
    if (!Number.isInteger(value) || value < min || value > max) throw error(`Valor inválido para ${key}`, 400);
    result[key] = value;
  }
  return result;
}
// Shared by all tabs using this channel. Campaign changes do not bypass an active wait.
async function claimDirectSlot(orgId, channelId, settings = {}, campaignId = null) {
  const { intervalSeconds, batchSize, batchPauseSeconds } = pacingSettings(settings);
  const pool = db.getPool();
  const window = await checkSendWindow(pool);
  if (!window.allowed) return window;
  const messageDelay = 1 + Math.floor(Math.random() * intervalSeconds);
  const batchDelay = batchPauseSeconds === 0 ? messageDelay : 1 + Math.floor(Math.random() * batchPauseSeconds);
  // Closing with probability 1/n among the n remaining lengths gives a uniform batch size.
  const batchRoll = Math.random();
  const closesFirstBatch = batchRoll < 1 / batchSize;
  const { rows } = await pool.query(
    `INSERT INTO broadcast_channel_pacing (organization_id, channel_id, campaign_id, batch_count, next_send_at)
     VALUES ($1, $2, $3, $4, NOW() + $5::integer * INTERVAL '1 second')
     ON CONFLICT (organization_id, channel_id) DO UPDATE SET
       campaign_id = EXCLUDED.campaign_id,
       (batch_count, next_send_at) = (
         SELECT CASE WHEN same_campaign THEN CASE WHEN closes_batch THEN 0 ELSE message_count END ELSE EXCLUDED.batch_count END,
                CASE WHEN same_campaign THEN NOW() + CASE WHEN closes_batch THEN $9::integer ELSE $8::integer END * INTERVAL '1 second'
                     ELSE EXCLUDED.next_send_at END
         FROM (SELECT broadcast_channel_pacing.campaign_id IS NOT DISTINCT FROM EXCLUDED.campaign_id AS same_campaign,
                      (broadcast_channel_pacing.batch_count % $7::integer) + 1 AS message_count) current_batch
         CROSS JOIN LATERAL (SELECT $6::double precision < 1.0 / ($7::integer - message_count + 1) AS closes_batch) decision
       )
     WHERE broadcast_channel_pacing.next_send_at <= NOW()
     RETURNING EXTRACT(EPOCH FROM (next_send_at - NOW()))::int AS delay_seconds`,
    [orgId, channelId, campaignId, closesFirstBatch ? 0 : 1, closesFirstBatch ? batchDelay : messageDelay,
      batchRoll, batchSize, messageDelay, batchDelay]);
  if (rows.length) return { allowed: true, retryAfterSeconds: 0, nextSendDelaySeconds: rows[0].delay_seconds };
  const result = await pool.query(
    `SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (next_send_at - NOW()))))::int AS wait_seconds
     FROM broadcast_channel_pacing WHERE organization_id = $1 AND channel_id = $2`, [orgId, channelId]);
  return { allowed: false, retryAfterSeconds: result.rows[0]?.wait_seconds || intervalSeconds };
}
module.exports = { resolveSender, sendingMethods, claimDirectSlot, pacingSettings, DIRECT_INTERVAL_SECONDS, DIRECT_BATCH_SIZE, DIRECT_BATCH_PAUSE_SECONDS };
