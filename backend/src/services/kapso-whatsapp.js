/**
 * kapso-whatsapp.js — Envío y recepción de mensajes via Kapso
 *
 * Kapso actúa como proxy sobre la Meta Cloud API, eliminando todo el proceso
 * de verificación de empresa en Facebook. La API es casi idéntica a Meta
 * pero usa una API key propia en lugar del access_token de Meta.
 *
 * Credenciales requeridas en la config de la org:
 *   kapso_api_key   → API Key de Kapso (desde app.kapso.ai → Settings → API Keys)
 *   phone_number_id → Phone Number ID de WhatsApp (el mismo concepto que en Meta)
 *   webhook_secret  → (Opcional) Secret para verificar firma HMAC de webhooks
 *
 * Webhooks en Kapso:
 *   1. En app.kapso.ai → tu número → Webhooks → crear webhook
 *   2. URL: POST https://whatsapp-crm-api-production-f804.up.railway.app/kapso-webhook
 *   3. Eventos: whatsapp.message.received, whatsapp.message.sent, whatsapp.message.delivered, whatsapp.message.read, whatsapp.message.failed
 *
 * Docs: https://docs.kapso.ai
 */

const axios  = require('axios');
const crypto = require('crypto');

const BASE_URL = 'https://api.kapso.ai/meta/whatsapp';
const PLATFORM_URL = 'https://api.kapso.ai/platform/v1/whatsapp';
const API_VER  = 'v24.0';
// Evita que una campaña quede esperando indefinidamente cuando Kapso o Meta
// no responden. El flujo masivo se detiene y conserva el avance auditable.
const KAPSO_REQUEST_TIMEOUT_MS = 20000;

/**
 * Envía un mensaje de texto por WhatsApp via Kapso.
 * @param {string} to     - Número destino con código de país (ej: 56912345678)
 * @param {string} text   - Texto del mensaje
 * @param {object} config - Config de la org (kapso_api_key, phone_number_id)
 */
/**
 * Detecta si un error de Kapso/Meta es por ventana de 24h expirada.
 * En ese caso solo se pueden enviar templates, no mensajes de texto libre.
 */
function is24hWindowError(err) {
  const body = err.response?.data;
  // Kapso devuelve el error como string o como objeto
  const msg = typeof body === 'string' ? body
    : body?.error || body?.message || JSON.stringify(body || '');
  return typeof msg === 'string' && (
    msg.includes('24-hour window') ||
    msg.includes('non-template') ||
    msg.includes('outside the 24') ||
    // código de error Meta: 131047
    msg.includes('131047')
  );
}

async function sendTextMessage(to, text, config) {
  // Compatibility for callers predating whatsapp-provider: never use Kapso credentials for Meta.
  if (config?.provider === 'meta') return require('./whatsapp').sendTextMessage(to, text, config);
  const { phone_number_id } = config;
  // Preferir la API Key de la org; si no existe (flujo Setup Links), usar la key de plataforma
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey) throw new Error('No hay Kapso API Key disponible (ni por org ni como KAPSO_API_KEY env var)');

  try {
    const response = await axios.post(
      `${BASE_URL}/${API_VER}/${phone_number_id}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type:    'individual',
        to,
        type: 'text',
        text: { body: text },
      },
      {
        headers: {
          'X-API-Key':     apiKey,
          'Content-Type':  'application/json',
        },
      }
    );
    return response.data;
  } catch (err) {
    const status  = err.response?.status;
    const errBody = err.response?.data;
    const detail  = errBody ? JSON.stringify(errBody) : err.message;

    // Marcar el error con un flag especial para que los callers lo detecten
    if (is24hWindowError(err)) {
      console.warn(`[KapsoWA] ⏰ Ventana 24h expirada para ${to} — solo se pueden enviar templates`);
      const windowErr = new Error('WINDOW_EXPIRED: ventana de 24 horas expirada');
      windowErr.is24hWindow = true;
      throw windowErr;
    }

    console.error(`[KapsoWA] sendTextMessage FAILED — to:${to} phone_number_id:${phone_number_id} status:${status} — ${detail}`);
    throw err;
  }
}

function normalizeMediaError(err) {
  const providerError = err.response?.data?.error;
  if (providerError) {
    const code = providerError.code;
    const detail = providerError.error_data?.details || providerError.message || 'Archivo rechazado';
    err.message = `${code ? `WhatsApp (${code}): ` : 'WhatsApp: '}${detail}`;
  }
  return err;
}

async function sendMediaMessage(to, media, config) {
  // Compatibility for callers predating whatsapp-provider: never use Kapso credentials for Meta.
  if (config?.provider === 'meta') return require('./whatsapp').sendMediaMessage(to, media, config);
  const { phone_number_id } = config;
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey) throw new Error('No hay Kapso API Key disponible');
  const type = ['image', 'video'].includes(media.type) ? media.type : 'document';
  let uploadedMediaId = null;
  if (!media.mediaUrl) {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('file', new Blob([media.buffer], { type: media.mimeType }), media.fileName);
    let upload;
    try {
      upload = await axios.post(`${BASE_URL}/${API_VER}/${phone_number_id}/media`, form, {
        headers: { 'X-API-Key': apiKey },
        timeout: KAPSO_REQUEST_TIMEOUT_MS,
        maxBodyLength: 8 * 1024 * 1024,
      });
    } catch (err) {
      throw normalizeMediaError(err);
    }
    uploadedMediaId = upload.data?.id;
    if (!uploadedMediaId) throw new Error('WhatsApp no devolvió el identificador del archivo');
  }
  const content = media.mediaUrl ? { link: media.mediaUrl } : { id: uploadedMediaId };
  if (media.caption) content.caption = media.caption;
  if (type === 'document' && media.fileName) content.filename = media.fileName;
  try {
    const response = await axios.post(
      `${BASE_URL}/${API_VER}/${phone_number_id}/messages`,
      { messaging_product: 'whatsapp', recipient_type: 'individual', to, type, [type]: content },
      {
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        timeout: KAPSO_REQUEST_TIMEOUT_MS,
      }
    );
    return { ...response.data, uploadedMediaId };
  } catch (err) {
    if (is24hWindowError(err)) {
      const windowErr = new Error('WINDOW_EXPIRED: ventana de 24 horas expirada');
      windowErr.is24hWindow = true;
      throw windowErr;
    }
    throw normalizeMediaError(err);
  }
}

/**
 * Marca un mensaje como leído via Kapso.
 * @param {string} messageId - WAMID del mensaje
 * @param {object} config    - Config de la org (kapso_api_key, phone_number_id)
 */
async function markAsRead(messageId, config) {
  // Compatibility for callers predating whatsapp-provider: never use Kapso credentials for Meta.
  if (config?.provider === 'meta') return require('./whatsapp').markAsRead(messageId, config);
  const { phone_number_id } = config;
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey) return; // Sin key, saltar silenciosamente
  try {
    await axios.post(
      `${BASE_URL}/${API_VER}/${phone_number_id}/messages`,
      { messaging_product: 'whatsapp', status: 'read', message_id: messageId },
      { headers: { 'X-API-Key': apiKey } }
    );
  } catch { /* No crítico */ }
}

/**
 * Parsea el payload de un webhook de Kapso (v2 format).
 *
 * Kapso envía eventos como:
 * {
 *   event: 'whatsapp.message.received',
 *   message: { id, type, text: { body }, kapso: { direction, content, ... } },
 *   conversation: { phone_number, kapso: { contact_name } },
 *   phone_number_id: '...'
 * }
 *
 * @param {object} body - req.body ya parseado
 * @returns {{ messageId, from, contactName, text, type }} | null
 */
/**
 * parseWebhookMessage — soporta Kapso v2
 *
 * En v2 el evento llega en el header X-Webhook-Event, no en body.event.
 * Se pasa explícitamente como parámetro `event`.
 *
 * Payload v2 reference:
 *   https://docs.kapso.ai/docs/platform/webhooks/event-types.md
 */
function parseWebhookMessage(body, event) {
  try {
    // Aceptar tanto el header como body.event (por si acaso)
    const evtName = event || body.event;
    if (evtName !== 'whatsapp.message.received') return null;

    const message  = body.message;
    const conv     = body.conversation;
    if (!message) return null;

    // Solo mensajes entrantes (inbound)
    const direction = message.kapso?.direction;
    if (direction && direction !== 'inbound') return null;

    // Ignorar reacciones (👍, ❤️, etc.) — no son mensajes que requieran respuesta del bot
    if (message.type === 'reaction') {
      console.log(`[KapsoWA] Reacción ignorada (${message.reaction?.emoji || '?'}) — no activa pipeline`);
      return null;
    }

    // Texto: v2 usa message.text.body para texto;
    // Para audio Kapso genera transcript en message.kapso.transcript
    // Para otros tipos usa message.kapso.content como fallback
    let text = null;
    let mediaId = null;
    let mediaUrl = null; // URL directa de Kapso (disponible en message.kapso.media_url)
    let location = null;      // { lat, lng, name, address } para type 'location'
    let interactiveId = null; // id del botón / opción elegida (interactive)
    let unsupported = false;

    if (message.type === 'text') {
      text = message.text?.body;
    } else if (message.type === 'audio') {
      mediaId  = message.audio?.id || message.media?.id || null;
      // URL directa: Kapso puede proveerla en kapso.media_url, kapso.media_data.url, o audio.link
      mediaUrl = message.kapso?.media_url || message.kapso?.media_data?.url || message.audio?.link || null;
      text = message.kapso?.transcript?.text ? `🎤 ${message.kapso.transcript.text}` : null;
    } else if (message.type === 'image') {
      // Las imágenes no tienen texto — se manejan aparte en el webhook
      mediaId  = message.image?.id || message.media?.id || null;
      // URL directa: intentar múltiples campos donde Kapso puede proveerla
      mediaUrl = message.kapso?.media_url
             || message.kapso?.media_data?.url
             || message.image?.link
             || message.image?.url
             || body.media_url       // top-level fallback
             || body.kapso?.media_url
             || null;
      // Último recurso: regex en el body completo buscando cualquier URL de app.kapso.ai
      if (!mediaUrl) {
        const bodyStr = JSON.stringify(body);
        const match = bodyStr.match(/"(https:\/\/app\.kapso\.ai\/rails\/active_storage[^"]+)"/);
        if (match) {
          mediaUrl = match[1];
          console.log('[KapsoWA] mediaUrl extraído via regex fallback:', mediaUrl.slice(0, 80));
        }
      }
      if (!mediaUrl) {
        console.warn('[KapsoWA] imagen sin mediaUrl — raw body:', JSON.stringify(body).slice(0, 1500));
      }
      text = null;
    } else if (message.type === 'document') {
      // Documentos que pueden ser imágenes (PNG/JPG enviados como archivo)
      mediaId  = message.document?.id || null;
      mediaUrl = message.kapso?.media_url
             || message.kapso?.media_data?.url
             || message.document?.link
             || message.document?.url
             || body.media_url
             || null;
      // Fallback: extraer URL del campo kapso.content ("... URL: https://...")
      if (!mediaUrl && message.kapso?.content) {
        const urlMatch = message.kapso.content.match(/URL:\s*(https?:\/\/\S+)/);
        if (urlMatch) mediaUrl = urlMatch[1];
      }
      // Último recurso: regex en body
      if (!mediaUrl) {
        const bodyStr = JSON.stringify(body);
        const match = bodyStr.match(/"(https:\/\/app\.kapso\.ai\/rails\/active_storage[^"]+)"/);
        if (match) mediaUrl = match[1];
      }
      text = null;
    } else if (message.type === 'location') {
      // Pin de ubicación: lo más natural para dar una dirección de reparto.
      // El webhook lo convierte a texto (con geocodificación inversa si hay key).
      location = {
        lat:     Number(message.location?.latitude),
        lng:     Number(message.location?.longitude),
        name:    message.location?.name    || null,
        address: message.location?.address || null,
      };
      if (!Number.isFinite(location.lat) || !Number.isFinite(location.lng)) location = null;
      text = null;
    } else if (message.type === 'interactive') {
      // Respuesta a botones o lista interactiva → el título elegido es el texto
      const r = message.interactive?.button_reply || message.interactive?.list_reply || null;
      text = r?.title || r?.description || message.kapso?.content || null;
      interactiveId = r?.id || null;
    } else if (message.type === 'button') {
      // Quick reply de un template aprobado
      text = message.button?.text || message.button?.payload || message.kapso?.content || null;
    } else if (message.type === 'sticker') {
      console.log('[KapsoWA] Sticker ignorado — no activa pipeline');
      return null;
    } else if (message.type === 'video') {
      mediaId  = message.video?.id || null;
      mediaUrl = message.kapso?.media_url || message.kapso?.media_data?.url
        || message.video?.url || message.video?.link || body.media_url || body.kapso?.media_url
        || JSON.stringify(body).match(/https:\/\/app\.kapso\.ai\/rails\/active_storage[^"\\]+/)?.[0]
        || null;
      text = null;
    } else if (message.type === 'contacts') {
      const c = message.contacts?.[0];
      const cname = c?.name?.formatted_name || [c?.name?.first_name, c?.name?.last_name].filter(Boolean).join(' ');
      const cphone = c?.phones?.[0]?.phone || c?.phones?.[0]?.wa_id || '';
      text = (cname || cphone) ? `[Contacto compartido: ${[cname, cphone].filter(Boolean).join(' ')}]` : null;
    } else {
      text = message.kapso?.content || null;
      if (/^\[Unsupported message\b/i.test(String(text || '')) || /\bError\s*131051\b/i.test(String(text || ''))) {
        unsupported = true;
        text = '📎 [Mensaje no compatible de WhatsApp]';
      }
    }
    // Solo retornar null si no hay texto NI media NI ubicación
    if (!text && !mediaId && !mediaUrl && !location) return null;

    // Número del remitente: v2 usa conversation.phone_number (con +)
    // Fallback a message.from (también presente en v2)
    const fromRaw = conv?.phone_number || message.from || null;
    const from    = fromRaw?.replace(/^\+/, ''); // sin "+" para consistencia interna

    const attributionService = require('./whatsapp-attribution');
    const attribution = attributionService.fromKapso?.(body, message, conv) || null;
    const adReferral = require('./ad-attribution').normalizeAdReferral?.(
      message.referral || message.kapso?.referral || body.referral || body.data?.referral,
      'kapso'
    ) || null;
    return {
      messageId:   message.id,
      from,
      contactName: conv?.kapso?.contact_name || null,
      timestamp:   message.timestamp,
      type:        message.type,
      text,
      mediaId,
      ...(message.type === 'document' ? { mimeType: message.document?.mime_type, fileName: message.document?.filename } : {}),
      mediaUrl,   // URL directa de descarga (usar esta cuando esté disponible)
      location,
      interactiveId,
      unsupported,
      ...(attribution ? { attribution } : {}),
      ...(adReferral ? { adReferral } : {}),
    };
  } catch { return null; }
}

/**
 * Parsea eventos de estado (delivered, read, failed) del webhook de Kapso.
 *
 * Eventos de estado: whatsapp.message.delivered, whatsapp.message.read, whatsapp.message.failed
 *
 * @param {object} body
 * @returns {{ messageId, status, recipientId }} | null
 */
/**
 * parseStatusUpdate — soporta Kapso v2 (evento en header, no en body)
 */
function parseStatusUpdate(body, event) {
  try {
    const evtName = event || body.event;
    const statusEvents = [
      'whatsapp.message.sent',
      'whatsapp.message.delivered',
      'whatsapp.message.read',
      'whatsapp.message.failed',
    ];
    if (!statusEvents.includes(evtName)) return null;

    const message = body.message;
    if (!message?.id) return null;

    // Extraer status limpio del event name: "whatsapp.message.delivered" → "delivered"
    const status = evtName.split('.').pop();
    const receipts = Array.isArray(message.kapso?.statuses) ? message.kapso.statuses : [];
    const receipt = [...receipts].reverse().find(item => item.status === status);

    return {
      messageId:   message.id,
      status,
      recipientId: body.conversation?.phone_number || null,
      error: receipt?.errors || message.errors || message.error || null,
    };
  } catch { return null; }
}

/**
 * Verifica la firma HMAC-SHA256 del webhook de Kapso.
 *
 * Kapso envía la firma en el header X-Webhook-Signature.
 * La firma se calcula sobre el JSON.stringify del payload.
 *
 * @param {string} rawBody  - Body como string (JSON.stringify del parsed body)
 * @param {string} signature - Valor del header X-Webhook-Signature
 * @param {string} secret    - Webhook secret configurado en Kapso
 * @returns {boolean}
 */
function verifySignature(rawBody, signature, secret) {
  try {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');
    return crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expected)
    );
  } catch { return false; }
}

/**
 * Obtiene la lista de templates aprobados de la cuenta de WhatsApp Business.
 * @param {object} config - Config de la org (kapso_api_key, business_account_id)
 * @returns {Array} Lista de templates
 */
async function getTemplates(config) {
  // Compatibility for callers predating whatsapp-provider: never use Kapso credentials for Meta.
  if (config?.provider === 'meta') return require('./whatsapp').getTemplates(config);
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  const wabaId = config.business_account_id || process.env.KAPSO_WABA_ID;

  if (!apiKey) throw new Error('No hay Kapso API Key disponible');
  if (!wabaId) throw new Error('No hay WABA ID configurado. Agrégalo en la config de WhatsApp o como variable KAPSO_WABA_ID.');

  try {
    const response = await axios.get(
      `${BASE_URL}/${API_VER}/${wabaId}/message_templates?limit=100&status=APPROVED`,
      { headers: { 'X-API-Key': apiKey }, timeout: KAPSO_REQUEST_TIMEOUT_MS }
    );
    return response.data?.data || response.data || [];
  } catch (err) {
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    console.error(`[KapsoWA] getTemplates FAILED — waba_id:${wabaId} — ${detail}`);
    throw err;
  }
}

/**
 * Envía un mensaje de template de WhatsApp via Kapso.
 * @param {string} to             - Número destino (ej: 56912345678)
 * @param {string} templateName   - Nombre del template aprobado
 * @param {string} languageCode   - Código de idioma (ej: 'es', 'es_MX', 'en_US')
 * @param {Array}  components     - Componentes con variables (body params, etc.)
 * @param {object} config         - Config de la org
 *
 * Ejemplo components para body con {{1}}:
 *   [{ type: 'body', parameters: [{ type: 'text', text: 'Juan' }] }]
 */
async function sendTemplate(to, templateName, languageCode = 'es', components = [], config) {
  // Compatibility for callers predating whatsapp-provider: never use Kapso credentials for Meta.
  if (config?.provider === 'meta') return require('./whatsapp').sendTemplate(to, templateName, languageCode, components, config);
  const { phone_number_id } = config;
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey) throw new Error('No hay Kapso API Key disponible');

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type:    'individual',
    to,
    type:     'template',
    template: {
      name:     templateName,
      language: { code: languageCode },
    },
  };

  if (components && components.length > 0) {
    payload.template.components = components;
  }

  try {
    const response = await axios.post(
      `${BASE_URL}/${API_VER}/${phone_number_id}/messages`,
      payload,
      {
        headers: {
          'X-API-Key':    apiKey,
          'Content-Type': 'application/json',
        },
        timeout: KAPSO_REQUEST_TIMEOUT_MS,
      }
    );
    if (response.data?.error) {
      const failure = new Error(response.data.error.message || 'WhatsApp rechazó la plantilla');
      failure.response = { status: 400, data: response.data };
      throw failure;
    }
    if (!response.data?.messages?.[0]?.id) throw new Error('WhatsApp no confirmó la aceptación de la plantilla. No se registró como enviada.');
    return response.data;
  } catch (err) {
    const providerError = err.response?.data?.error;
    if (providerError) {
      const code = providerError.code;
      const detail = providerError.error_data?.details || providerError.message || 'Plantilla rechazada';
      err.message = `${code ? `WhatsApp (${code}): ` : 'WhatsApp: '}${detail}${String(code) === '131042' ? ' Revisa la facturación y el método de pago de la cuenta de WhatsApp en Meta.' : ''}`;
    }
    throw err;
  }
}

/**
 * Las campañas deben usar la API asíncrona de Broadcasts de Kapso. Así el
 * servidor no mantiene cientos de solicitudes individuales abiertas mientras
 * Meta procesa cada destinatario.
 */
async function createBroadcast(name, whatsappTemplateId, config) {
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey) throw new Error('No hay Kapso API Key disponible');
  const response = await axios.post(`${PLATFORM_URL}/broadcasts`, {
    whatsapp_broadcast: {
      name,
      phone_number_id: config.phone_number_id,
      whatsapp_template_id: whatsappTemplateId,
    },
  }, {
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    timeout: KAPSO_REQUEST_TIMEOUT_MS,
  });
  return response.data?.data || response.data;
}

async function addBroadcastRecipients(broadcastId, recipients, config) {
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey) throw new Error('No hay Kapso API Key disponible');
  const response = await axios.post(`${PLATFORM_URL}/broadcasts/${broadcastId}/recipients`, {
    whatsapp_broadcast: { recipients },
  }, {
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    timeout: KAPSO_REQUEST_TIMEOUT_MS,
  });
  return response.data?.data || response.data;
}

async function startBroadcast(broadcastId, config) {
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey) throw new Error('No hay Kapso API Key disponible');
  const response = await axios.post(`${PLATFORM_URL}/broadcasts/${broadcastId}/send`, null, {
    headers: { 'X-API-Key': apiKey },
    timeout: KAPSO_REQUEST_TIMEOUT_MS,
  });
  return response.data?.data || response.data;
}

/**
 * Crea un template de WhatsApp en Meta Business Manager via Kapso.
 * El template queda en estado PENDING hasta que Meta lo aprueba (1-3 días).
 * @param {Object} templateData - { name, language, category, components }
 * @param {Object} config       - { kapso_api_key, business_account_id }
 */
async function createTemplate(templateData, config) {
  // Compatibility for callers predating whatsapp-provider: never use Kapso credentials for Meta.
  if (config?.provider === 'meta') return require('./whatsapp').createTemplate(templateData, config);
  const wabaId = config.business_account_id || process.env.KAPSO_WABA_ID;
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!wabaId) throw new Error('business_account_id requerido para crear templates');
  if (!apiKey) throw new Error('Kapso API Key no disponible');

  try {
    const response = await axios.post(
      `${BASE_URL}/${API_VER}/${wabaId}/message_templates`,
      templateData,
      {
        headers: {
          'X-API-Key':    apiKey,
          'Content-Type': 'application/json',
        },
      }
    );
    return response.data;
  } catch (err) {
    const status  = err.response?.status;
    const detail  = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    console.error(`[KapsoWA] createTemplate FAILED — name:${templateData.name} status:${status} — ${detail}`);
    throw err;
  }
}

/**
 * Obtiene la URL de descarga de un media de WhatsApp.
 * La URL expira, pero el media_id es permanente.
 */
async function getMediaUrl(mediaId, config) {
  // Compatibility for callers predating whatsapp-provider: never use Kapso credentials for Meta.
  if (config?.provider === 'meta') return require('./whatsapp').getMediaUrl(mediaId, config);
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  const resp = await axios.get(
    `${BASE_URL}/${API_VER}/${mediaId}`,
    { headers: { 'X-API-Key': apiKey } }
  );
  return resp.data; // { url, mime_type, file_size, id }
}

/**
 * Descarga el binario de un media dado su URL.
 * - URLs de api.kapso.ai → necesitan X-API-Key
 * - URLs de app.kapso.ai/rails/active_storage → auto-autenticadas (firmadas), sin auth
 * - URLs de lookaside.fbsbx.com (Facebook CDN) → sin auth
 */
const { downloadMedia } = require('./safe-media');

async function getMessageStatus(messageId, config) {
  const apiKey = config.kapso_api_key || process.env.KAPSO_API_KEY;
  if (!apiKey || !config.phone_number_id) throw new Error('Falta conexión con Kapso');
  const { data } = await axios.get(`${BASE_URL}/${API_VER}/${encodeURIComponent(config.phone_number_id)}/messages/${encodeURIComponent(messageId)}`, {
    headers: { 'X-API-Key': apiKey }, params: { fields: 'kapso()' }, timeout: 8000,
  });
  if (data?.id !== messageId || data?.kapso?.direction !== 'outbound') throw new Error('Mensaje no verificable');
  const status = data.kapso.status;
  if (!['sent','delivered','read','failed'].includes(status)) return null;
  return parseStatusUpdate({ message: data }, `whatsapp.message.${status}`);
}

module.exports = { getMessageStatus, sendTextMessage, sendMediaMessage, markAsRead, parseWebhookMessage, parseStatusUpdate, verifySignature, is24hWindowError, getTemplates, sendTemplate, createBroadcast, addBroadcastRecipients, startBroadcast, createTemplate, getMediaUrl, downloadMedia };
