const axios = require('axios');

// Remember API echoes, including webhooks arriving before the HTTP send returns.
const outboundRequests = new Map();
const outboundIds = new Map();
const outboundKey = config => JSON.stringify([config.organization_id, config.id, config.evolution_api_url, config.evolution_instance]);
async function trackedSend(config, send) {
  const key = outboundKey(config);
  const pending = outboundRequests.get(key) || new Set();
  outboundRequests.set(key, pending);
  const request = Promise.resolve().then(send).then(response => {
    const id = response.data?.key?.id || response.data?.message?.key?.id || response.data?.id;
    if (id) outboundIds.set(`${key}:${id}`, Date.now());
    for (const [entry, time] of outboundIds) if (time < Date.now() - 900000) outboundIds.delete(entry);
    return response;
  });
  pending.add(request);
  try { return await request; }
  finally { pending.delete(request); if (!pending.size) outboundRequests.delete(key); }
}
async function isApiMessage(messageId, config) {
  const key = outboundKey(config);
  await Promise.allSettled([...(outboundRequests.get(key) || [])]);
  return (outboundIds.get(`${key}:${messageId}`) || 0) > Date.now() - 900000;
}


function credentials(config = {}) {
  const baseUrl = String(config.evolution_api_url || '').trim().replace(/\/+$/, '');
  // Clave por canal si existe; si no, la clave global del servidor de Evolution.
  const apiKey = String(config.evolution_api_key || process.env.EVOLUTION_API_KEY || '').trim();
  const instance = String(config.evolution_instance || '').trim();
  if (!baseUrl || !apiKey || !instance) {
    const error = new Error('Evolution API no está configurada completamente');
    error.code = 'EVOLUTION_NOT_CONFIGURED';
    throw error;
  }
  return { baseUrl, apiKey, instance };
}

function client(config) {
  const { baseUrl, apiKey } = credentials(config);
  return axios.create({
    baseURL: baseUrl,
    timeout: 15000,
    headers: { apikey: apiKey, 'Content-Type': 'application/json' },
  });
}

const profilePictures = new Map();
const PROFILE_PICTURE_CACHE_LIMIT = 5000;

function whatsappCdnUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const whatsappHost = url.hostname === 'whatsapp.net' || url.hostname.endsWith('.whatsapp.net');
    if (url.protocol === 'https:' && whatsappHost && !url.port && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchProfilePicture(phone, config) {
  const number = String(phone ?? '').replace(/\D/g, '');
  if (!/^\d{7,15}$/.test(number)) return null;

  const key = JSON.stringify([outboundKey(config), number]);
  const cached = profilePictures.get(key);
  if (cached?.expiresAt > Date.now()) return cached.result;

  const entry = { expiresAt: Infinity };
  entry.result = (async () => {
    try {
      const { instance } = credentials(config);
      const { data } = await client(config).post(
        `/chat/fetchProfilePictureUrl/${encodeURIComponent(instance)}`,
        { number },
        { timeout: 4000, maxRedirects: 0 },
      );
      const url = whatsappCdnUrl(data?.profilePictureUrl);
      entry.expiresAt = Date.now() + (url ? 10 * 60_000 : 2 * 60_000);
      return url;
    } catch {
      entry.expiresAt = Date.now() + 30_000;
      return null;
    }
  })();

  profilePictures.delete(key);
  if (profilePictures.size >= PROFILE_PICTURE_CACHE_LIMIT) {
    profilePictures.delete(profilePictures.keys().next().value);
  }
  profilePictures.set(key, entry);
  return entry.result;
}

async function latestDirectMessage(phone, config) {
  const number = String(phone).replace(/\D/g, '');
  if (!number) return null;
  const jid = number + '@s.whatsapp.net';
  const { instance } = credentials(config);
  const { data } = await client(config).post(`/chat/findMessages/${encodeURIComponent(instance)}`, {
    where: { key: { remoteJid: jid } }, page: 1, offset: 25,
  });
  const records = data?.messages?.records;
  if (!Array.isArray(records)) return null;
  let latest = null;
  for (const row of records) {
    const key = row?.key;
    if (!key?.id || key.remoteJid !== jid || typeof key.fromMe !== 'boolean') continue;
    const at = Number(row.messageTimestamp) * 1000;
    if (!Number.isSafeInteger(at) || at <= 0) continue;
    // Treat unrecognized traffic as a closed turn, never as proof of a customer request.
    const parsed = parseWebhookMessage({ data: row }, { includeOwn: true });
    const direction = !key.fromMe && parsed?.from === number ? 'inbound' : 'outbound';
    if (!latest || at > latest.at || (at === latest.at && direction === 'outbound')) latest = { at, direction };
  }
  return latest;
}

function botTypingDelay(text) {
  const base = Math.min(5400, 1500 + text.trim().length * 23);
  return Math.round(base + Math.random() * 1000);
}

async function sendTextMessage(to, text, config, { botReply = false, replyQuote = null } = {}) {
  const { instance } = credentials(config);
  const number = String(to).replace(/\D/g, '');
  let quoted;
  if (replyQuote) {
    const key = await directMessageKey(replyQuote.messageId, replyQuote.direction === 'outbound', number, config);
    quoted = { key, message: { conversation: replyQuote.content } };
  }
  const response = await trackedSend(config, () => client(config).post(`/message/sendText/${encodeURIComponent(instance)}`, {
    number,
    text,
    ...(quoted ? { quoted } : {}),
    ...(botReply ? { delay: botTypingDelay(text) } : {}),
  }));
  const messageId = response.data?.key?.id || response.data?.message?.key?.id || response.data?.id || null;
  return { ...response.data, messageId };
}

async function sendMediaMessage(to, media, config) {
  const { instance } = credentials(config);
  const number = String(to).replace(/\D/g, '');
  const instancePath = encodeURIComponent(instance);
  const sticker = media.type === 'sticker';
  const method = sticker ? 'sendSticker' : 'sendMedia';
  const payload = sticker ? { number, sticker: media.buffer.toString('base64') } : {
    number,
    mediatype: ['image', 'video'].includes(media.type) ? media.type : 'document',
    mimetype: media.mimeType,
    caption: media.caption || '',
    media: media.mediaUrl || media.buffer?.toString('base64'),
    fileName: media.fileName,
  };
  const response = await trackedSend(config, () => client(config).post(`/message/${method}/${instancePath}`, payload));
  const messageId = response.data?.key?.id || response.data?.message?.key?.id || response.data?.id || null;
  // Evolution identifica el adjunto por canal y mensaje, no por un ID de subida.
  // Reutilizar esa referencia permite conservarlo y abrirlo sin una URL pública.
  const uploadedMediaId = config.id && messageId ? mediaReference(config.id, messageId) : null;
  return { ...response.data, messageId, uploadedMediaId };
}

async function directMessageKey(id, fromMe, phone, config) {
  const { instance } = credentials(config);
  const { data: history } = await client(config).post(`/chat/findMessages/${encodeURIComponent(instance)}`, { where: { key: { id } }, offset: 10, page: 1 });
  const records = history?.messages?.records || history?.records || history;
  const stored = Array.isArray(records) && records.find(row => row.key?.id === id && row.key.fromMe === fromMe);
  const remoteJid = stored?.key.remoteJid || `${String(phone).replace(/\D/g, '')}@s.whatsapp.net`;
  if (!/^\d+(?::\d+)?@(?:s\.whatsapp\.net|lid)$/i.test(remoteJid)) throw new Error('Este mensaje no pertenece a un chat individual');

  return { id, remoteJid, fromMe };
}

async function sendReaction(message, phone, emoji, config) {
  const { instance } = credentials(config);
  const key = await directMessageKey(message.whatsapp_message_id, message.direction === 'outbound', phone, config);
  const timestamp = Date.now();
  const { data } = await client(config).post(`/message/sendReaction/${encodeURIComponent(instance)}`, { key, reaction: emoji });
  const sent = parseWebhookReaction({ event: 'send.message', data });
  return { actor: 'business', emoji, timestamp: sent?.timestamp ?? timestamp };
}

async function deleteMessageForEveryone(message, phone, config) {
  const { instance } = credentials(config);
  const key = await directMessageKey(message.whatsapp_message_id, true, phone, config);
  await client(config).delete(`/chat/deleteMessageForEveryone/${encodeURIComponent(instance)}`, { data: key });
}

async function markAsRead(messageId, remoteJid, config) {
  if (!messageId || !remoteJid) return;
  const { instance } = credentials(config);
  try {
    await client(config).post(`/chat/markMessageAsRead/${encodeURIComponent(instance)}`, {
      readMessages: [{ remoteJid, fromMe: false, id: messageId }],
    });
  } catch { /* No crítico: cambia entre versiones de Evolution. */ }
}

function unwrapData(body) {
  const data = body?.data;
  return Array.isArray(data) ? data[0] : data;
}

function eventName(body) {
  return String(body?.event || '').toLowerCase().replace(/_/g, '.');
}

function textFromMessage(message = {}) {
  return message.conversation
    || message.extendedTextMessage?.text
    || message.imageMessage?.caption
    || message.videoMessage?.caption
    || message.documentMessage?.caption
    || message.buttonsResponseMessage?.selectedDisplayText
    || message.listResponseMessage?.title
    || message.templateButtonReplyMessage?.selectedDisplayText
    || null;
}

function phoneFromJid(value) {
  const raw = String(value || '').trim();
  if (!raw || /@(g\.us|broadcast|lid)$/i.test(raw)) return null;
  if (raw.includes('@') && !/@s\.whatsapp\.net$/i.test(raw)) return null;
  const phone = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
  return /^\d{8,15}$/.test(phone) ? phone : null;
}

function cleanContactName(value) {
  const name = String(value || '').trim();
  if (!name || /@(s\.whatsapp\.net|lid)$/i.test(name) || /^\+?[\d\s()-]+$/.test(name)) return null;
  return name;
}

function parseWebhookReaction(body) {
  if (!['messages.upsert', 'send.message'].includes(eventName(body))) return null;
  const data = unwrapData(body);
  const reaction = data?.message?.reactionMessage;
  if (!reaction?.key?.id || typeof data.key?.fromMe !== 'boolean') return null;
  const jids = [data.key.remoteJid, reaction.key.remoteJid];
  if (!jids.some(Boolean) || jids.some(jid => jid && !/@(?:s\.whatsapp\.net|lid)$/i.test(jid))) return null;
  const emoji = reaction.text ?? '';
  if (typeof emoji !== 'string' || emoji.length > 64) return null;

  const sentAt = Number(reaction.senderTimestampMs);
  const messageAt = Number(data.messageTimestamp) * 1000;
  const timestamp = [sentAt, messageAt].find(value => Number.isSafeInteger(value) && value > 0) || Date.now();
  return { whatsappMessageId: reaction.key.id, actor: data.key.fromMe ? 'business' : 'customer', emoji, timestamp };
}

function parseWebhookMessage(body, { includeOwn = false, ownPhone = null } = {}) {
  const event = eventName(body);
  if (event && event !== 'messages.upsert') return null;
  const data = unwrapData(body);
  const key = data?.key;
  if (!key?.id || (key.fromMe && !includeOwn)) return null;
  const remoteJid = key.remoteJid || data.remoteJid;
  if (!remoteJid || /@(g\.us|broadcast)$/i.test(remoteJid)) return null;
  const own = String(ownPhone || '').replace(/\D/g, '');
  // Evolution/Baileys can emit a private LID as remoteJid. Prefer the paired
  // phone-number JID and never turn the business' own number into a customer.
  const candidates = key.fromMe
    ? [key.remoteJidAlt, data.remoteJidAlt, remoteJid, key.participant, data.participant, data.destination, data.recipient]
    : [key.senderPn, data.senderPn, key.remoteJidAlt, data.remoteJidAlt, remoteJid, key.participant, data.participant];
  const from = candidates.map(phoneFromJid).find(phone => phone && (!own || phone !== own)) || null;
  let message = data.message || {};
  for (let depth = 0; depth < 5; depth++) {
    const nested = message.ephemeralMessage?.message || message.viewOnceMessage?.message
      || message.viewOnceMessageV2?.message || message.documentWithCaptionMessage?.message;
    if (!nested) break;
    message = nested;
  }
  if (message.reactionMessage) return null;
  const location = message.liveLocationMessage || message.locationMessage;
  const pin = require('./shared-delivery-location').pinText(location?.degreesLatitude, location?.degreesLongitude);
  const liveLocation = Boolean(message.liveLocationMessage && pin);
  const type = liveLocation ? 'location' : message.stickerMessage ? 'sticker' : message.imageMessage ? 'image' : message.audioMessage ? 'audio'
    : message.documentMessage ? 'document' : message.videoMessage ? 'video' : 'text';
  const text = liveLocation ? pin.replace('Ubicación compartida', 'Ubicación en tiempo real')
    : type === 'sticker' ? '[Sticker]' : pin || textFromMessage(message);
  const quotedMessageId = message.extendedTextMessage?.contextInfo?.stanzaId;
  const attributionService = require('./whatsapp-attribution');
  const attribution = attributionService.fromEvolution?.(message, data, body) || null;
  const adReferral = require('./ad-attribution').evolutionReferral(message, data);
  if (!from || (!text && type === 'text')) return null;
  return {
    messageId: key.id,
    from,
    remoteJid,
    contactName: key.fromMe ? null : cleanContactName(data.pushName || body.sender),
    ...(key.fromMe ? { fromMe: true } : {}),
    timestamp: data.messageTimestamp || null,
    type,
    text: text || '',
    ...(typeof quotedMessageId === 'string' && quotedMessageId.length <= 256 ? { quotedMessageId } : {}),
    ...(attribution ? { attribution } : {}),
    ...(adReferral ? { adReferral } : {}),
    ...(type !== 'text' && type !== 'location' ? {
      mimeType: message[`${type}Message`]?.mimetype || null,
      fileName: message[`${type}Message`]?.fileName || null,
      mediaMessage: { key, message },
    } : {}),
  };
}

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
function mediaReference(channelId, messageId) {
  return `evolution:${channelId}:${Buffer.from(String(messageId)).toString('base64url')}`;
}

async function downloadMessageMedia(parsed, config) {
  const { instance } = credentials(config);
  const response = await client(config).post(`/chat/getBase64FromMediaMessage/${encodeURIComponent(instance)}`, {
    message: parsed.mediaMessage || { key: { id: parsed.messageId } },
    convertToMp4: false,
  }, { timeout: 30000, maxRedirects: 0, maxContentLength: 15 * 1024 * 1024, maxBodyLength: 1024 * 1024 });
  const payload = response.data;
  const raw = typeof payload?.base64 === 'string' ? payload.base64 : '';
  const base64 = raw.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  if (!base64 || base64.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new Error('Evolution no entregó un archivo válido de hasta 10 MB');
  }
  const data = Buffer.from(base64, 'base64');
  if (!data.length || data.length > MAX_MEDIA_BYTES) throw new Error('Archivo vacío o demasiado grande');
  const contentType = String(payload.mimetype || parsed.mimeType || '').split(';')[0].trim().toLowerCase();
  if (!/^(image\/(jpeg|png|webp|gif)|audio\/(ogg|opus|mpeg|mp3|mp4|aac|wav|x-wav|webm)|video\/(mp4|webm)|application\/pdf)$/.test(contentType)) {
    throw new Error('Tipo de archivo no compatible');
  }
  return { data, contentType };
}

function archivedMedia(event, entry, messageId) {
  const kind = eventName({ event });
  if (kind && kind !== 'messages.upsert') return null;
  if (entry?.key?.id !== messageId || typeof entry.key.fromMe !== 'boolean') return null;
  const jid = entry.key.remoteJid;
  if (typeof jid !== 'string' || !/^\d+(?::\d+)?@(?:s\.whatsapp\.net|lid)$/i.test(jid)) return null;

  // Do not recover view-once media from the archive.
  let message = entry.message;
  for (let depth = 0; message && depth < 5; depth++) {
    if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return null;
    const nested = message.ephemeralMessage?.message || message.documentWithCaptionMessage?.message;
    if (!nested) break;
    message = nested;
  }
  const type = ['imageMessage', 'audioMessage', 'videoMessage', 'documentMessage', 'stickerMessage']
    .find(key => message?.[key]);
  const original = message?.[type];
  if (!original) return null;

  // This envelope causes Evolution to fetch the encrypted file. Only pass
  // WhatsApp CDN URLs or direct paths that stay on the WhatsApp CDN.
  const { url, directPath, ...media } = original;
  const safeUrl = whatsappCdnUrl(url);
  if (safeUrl) media.url = safeUrl;
  if (typeof directPath === 'string' && /^\/v\/[^\\\s]+$/.test(directPath)) media.directPath = directPath;
  if (!media.url && !media.directPath) return null;
  return { messageId, mimeType: media.mimetype, mediaMessage: { key: entry.key, message: { [type]: media } } };
}

async function recoverMediaEnvelope(database, orgId, channelId, messageId) {
  const match = { key: { id: messageId } };
  const { rows } = await database.getPool().query(`
    SELECT payload->>'event' AS event, payload->'data' AS data
    FROM webhook_inbox
    WHERE provider = 'evolution' AND organization_id = $1 AND params->>'channelId' = $2
      AND (payload @> $3::jsonb OR payload @> $4::jsonb)
    ORDER BY id DESC LIMIT 8`,
  [orgId, String(channelId), JSON.stringify({ data: match }), JSON.stringify({ data: [match] })]);
  for (const row of rows) {
    const entries = Array.isArray(row.data) ? row.data : [row.data];
    for (const entry of entries) {
      const media = archivedMedia(row.event, entry, messageId);
      if (media) return media;
    }
  }
  return null;
}

async function downloadMediaReference(orgId, ref, mimeType) {
  const match = /^evolution:(\d+):([A-Za-z0-9_-]+)$/.exec(ref);
  if (!match) throw new Error('Referencia Evolution inválida');
  const database = require('../db/database');
  const channelId = Number(match[1]);
  const channel = await database.getWhatsappChannel(orgId, channelId);
  if (!channel || channel.provider !== 'evolution') throw new Error('Canal no disponible');
  const messageId = Buffer.from(match[2], 'base64url').toString('utf8');
  try {
    return await downloadMessageMedia({ messageId, mimeType }, channel);
  } catch (error) {
    if (![400, 404].includes(error.response?.status)) throw error;
    const archived = await recoverMediaEnvelope(database, orgId, channelId, messageId);
    if (!archived) throw error;
    const media = await downloadMessageMedia({ ...archived, mimeType: archived.mimeType || mimeType }, channel);
    console.log('[EvolutionMedia] Archivo recuperado desde el webhook original');
    return media;
  }
}

function parseStatusUpdate(body) {
  if (eventName(body) !== 'messages.update') return null;
  const data = unwrapData(body);
  const raw = data?.status ?? data?.update?.status;
  const statusMap = {
    ERROR: 'failed', PENDING: 'pending', SERVER_ACK: 'sent',
    DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'read',
    0: 'failed', 1: 'pending', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read',
  };
  const messageId = data?.key?.id || data?.keyId || data?.id;
  if (!messageId || raw === undefined || raw === null) return null;
  return { messageId, status: statusMap[raw] || String(raw).toLowerCase(), error: data?.error || null };
}

function normalizeConnectionState(value) {
  const raw = String(value?.instance?.state || value?.state || value?.status || value || '').toLowerCase();
  if (['open', 'connected'].includes(raw)) return 'connected';
  if (['close', 'closed', 'disconnected'].includes(raw)) return 'disconnected';
  if (['connecting', 'pending'].includes(raw)) return raw;
  return raw || 'pending';
}

function parseConnectionUpdate(body) {
  if (eventName(body) !== 'connection.update') return null;
  const data = unwrapData(body) || body?.data || {};
  const state = data.state || data.status || data.instance?.state || data.instance?.status;
  if (typeof state !== 'string' || !state.trim()) return null;
  const status = normalizeConnectionState(state.trim());
  if (!['connected', 'disconnected', 'connecting', 'pending'].includes(status)) return null;
  const identity = data?.wuid || data?.me?.id || data?.user?.id || body?.sender || '';
  const phoneNumber = String(identity).split('@')[0].split(':')[0].replace(/\D/g, '') || null;
  return { status, phoneNumber };
}

async function getConnectionState(config, options = {}) {
  const { instance } = credentials(config);
  const response = await client(config).get(`/instance/connectionState/${encodeURIComponent(instance)}`, options);
  return response.data;
}

// Only return the connected identity; never expose instance tokens from fetchInstances.
async function getConnectedPhone(config) {
  const { instance } = credentials(config);
  const response = await client(config).get('/instance/fetchInstances', { params: { instanceName: instance } });
  const entries = Array.isArray(response.data) ? response.data : [response.data];
  const found = entries.map(row => row?.instance || row).find(row => (row?.name || row?.instanceName) === instance);
  return String(found?.ownerJid || found?.owner || '').split('@')[0].split(':')[0].replace(/\D/g, '') || null;
}

async function createInstance(config, { number } = {}) {
  const { instance } = credentials(config);
  const response = await client(config).post('/instance/create', {
    instanceName: instance,
    integration: 'WHATSAPP-BAILEYS',
    qrcode: true,
    ...(number && { number }),
  });
  return response.data;
}

async function getConnectQr(config, { number } = {}) {
  const { instance } = credentials(config);
  const response = await client(config).get(`/instance/connect/${encodeURIComponent(instance)}`,
    number ? { params: { number } } : undefined);
  return response.data;
}

async function configureWebhook(config, webhookUrl, options = {}) {
  const { instance } = credentials(config);
  const response = await client(config).post(`/webhook/set/${encodeURIComponent(instance)}`, {
    webhook: {
      enabled: true,
      url: webhookUrl,
      webhookByEvents: false,
      webhookBase64: false,
      events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE'],
    },
  }, options);
  return response.data;
}

module.exports = {
  fetchProfilePicture, latestDirectMessage, isApiMessage, mediaReference, downloadMessageMedia, downloadMediaReference,
  sendTextMessage, sendMediaMessage, sendReaction, deleteMessageForEveryone, markAsRead, parseWebhookMessage, parseWebhookReaction, parseStatusUpdate,
  parseConnectionUpdate, normalizeConnectionState,
  getConnectionState, getConnectedPhone, createInstance, getConnectQr, configureWebhook,
};
