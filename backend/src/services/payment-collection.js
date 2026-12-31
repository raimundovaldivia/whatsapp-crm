const { transferBalanceSQL } = require('./order-installments');
/**
 * payment-collection.js — Cobranza de pedidos pagados por transferencia
 *
 * Un pedido queda "por cobrar" cuando el repartidor lo marcó como entregado
 * con medio de pago = transferencia, y el cliente todavía no mandó el
 * comprobante aprobado (no hay payment_proof verificado). Si existe un
 * voucher pendiente o pre-verificado, la deuda sigue visible pero se bloquea
 * un nuevo cobro hasta que el equipo lo revise.
 *
 * Este servicio arma y envía el mensaje de cobro. Lo usan dos caminos:
 *   1. Envío manual desde el tab "Por cobrar" del CRM (selección múltiple).
 *   2. Envío automático cuando el repartidor marca transferencia, si está
 *      activado el setting `auto_charge_on_transfer`.
 *
 * En ambos casos se registra charge_requested_at y charge_request_count en el
 * pedido, para no cobrarle dos veces al mismo cliente por error.
 */

const db            = require('../db/database');
const { getPool }   = require('../db/database');
const { getTransferDetails } = require('./transfer-details');
const kapsoService  = require('./kapso-whatsapp');
const twilioService = require('./twilio-whatsapp');
const metaService   = require('./whatsapp');
const evolutionService = require('./evolution-whatsapp');
const { normalizeOrderLabel } = require('../utils/order-reference');

// Espera mínima entre dos cobros al mismo pedido (evita spam por doble click
// o por reintentos de la app del repartidor).
const MIN_HOURS_BETWEEN_CHARGES = 6;

const DEFAULT_TEMPLATE =
  'Hola {nombre} 👋 Te escribimos por tu pedido {pedido}, por un total de {total}.\n\n' +
  'En nuestros registros todavía aparece sin pago confirmado. Si pagaste por transferencia, ' +
  'mándanos el comprobante por acá. Si ya pagaste por otro medio, avísanos para revisarlo. ¡Gracias!';

// ─── Settings de cobranza ────────────────────────────────────────────────────

async function readChargeSettings(orgId) {
  let raw = null;
  try {
    raw = await db.getSetting(orgId, 'charge_settings');
  } catch { /* settings no disponible → defaults */ }

  let parsed = {};
  if (raw) {
    try { parsed = JSON.parse(raw); } catch { parsed = {}; }
  }

  return parsed || {};
}

async function getChargeSettings(orgId) {
  const parsed = await readChargeSettings(orgId);
  return {
    ...formatChargeSettings(parsed),
    bankDetails: await getTransferDetails(orgId, parsed),
  };
}

function formatChargeSettings(parsed) {
  return {
    template:           parsed.template           || DEFAULT_TEMPLATE,
    bankDetails:        parsed.bankDetails        || '',
    autoSendOnTransfer: parsed.autoSendOnTransfer === true,
    // Template de Meta para cobrar cuando el cliente lleva más de 24 h sin
    // escribir (ahí WhatsApp no deja mandar texto libre). Lo crea el CRM
    // (submitChargeTemplate) y queda PENDING hasta que Meta lo apruebe.
    // Parámetros del body, en orden: {{1}} nombre · {{2}} pedido con fecha
    // de entrega · {{3}} total · {{4}} datos banco
    waTemplate:            (parsed.waTemplate || '').trim(),
    waTemplateLanguage:    (parsed.waTemplateLanguage || 'es').trim(),
    waTemplateStatus:      parsed.waTemplateStatus || null,      // PENDING | APPROVED | REJECTED | null
    waTemplateReason:      parsed.waTemplateReason || null,
    waTemplateSubmittedAt: parsed.waTemplateSubmittedAt || null,
  };
}

async function saveChargeSettings(orgId, { template, bankDetails, autoSendOnTransfer, waTemplate, waTemplateLanguage, waTemplateStatus, waTemplateReason, waTemplateSubmittedAt } = {}) {
  const current = formatChargeSettings(await readChargeSettings(orgId));
  const next = {
    template:              template              ?? current.template,
    bankDetails:           bankDetails           ?? current.bankDetails,
    autoSendOnTransfer:    autoSendOnTransfer    ?? current.autoSendOnTransfer,
    waTemplate:            waTemplate            ?? current.waTemplate,
    waTemplateLanguage:    waTemplateLanguage    ?? current.waTemplateLanguage,
    waTemplateStatus:      waTemplateStatus      ?? current.waTemplateStatus,
    waTemplateReason:      waTemplateReason      ?? current.waTemplateReason,
    waTemplateSubmittedAt: waTemplateSubmittedAt ?? current.waTemplateSubmittedAt,
  };
  await db.setSetting(orgId, 'charge_settings', JSON.stringify(next));
  return { ...next, bankDetails: await getTransferDetails(orgId, next) };
}

// ─── Template de Meta: crear y consultar ─────────────────────────────────────

const CHARGE_TEMPLATE_NAME = 'cobro_transferencia';
const CHARGE_TEMPLATE_BODY =
  'Hola {{1}}, te entregamos tu pedido {{2}} por {{3}} y quedó pendiente el comprobante de la transferencia. ' +
  'Datos: {{4}}. Cuando lo tengas, mándalo por este chat y listo. ¡Gracias!';

function kapsoCreds(wc) {
  return {
    apiKey: wc?.provider === 'meta' ? wc.access_token : (wc?.kapso_api_key || process.env.KAPSO_API_KEY),
    wabaId: wc?.business_account_id || (wc?.provider === 'kapso' ? process.env.KAPSO_WABA_ID : null),
    baseUrl: wc?.provider === 'meta' ? require('./meta-platform').GRAPH_URL : 'https://api.kapso.ai/meta/whatsapp/v24.0',
    headers: wc?.provider === 'meta' ? { Authorization: `Bearer ${wc.access_token}` } : { 'X-API-Key': wc?.kapso_api_key || process.env.KAPSO_API_KEY },
  };
}

/**
 * Crea el template de cobranza en Meta (vía Kapso) y lo deja registrado en
 * charge_settings. Idempotente: si Meta dice que ya existe, se adopta y se
 * consulta su estado. Con { resubmit: true } primero lo borra (para reenviar
 * uno rechazado).
 *
 * @returns {{ ok, name, status, reason?, error? }}
 */
async function submitChargeTemplate(orgId, { resubmit = false } = {}) {
  await require('./commercial').assertModule(orgId,'payments');
  const wc = await db.getWhatsappConfig(orgId);
  if (!wc || !['kapso', 'meta'].includes(wc.provider)) return { ok: false, error: 'Se necesita una conexión oficial de WhatsApp.' };
  const { apiKey, wabaId, baseUrl, headers } = kapsoCreds(wc);
  if (!apiKey) return { ok: false, error: 'Falta la API Key de Kapso (Ajustes → WhatsApp).' };
  if (!wabaId) return { ok: false, error: 'Falta el WABA ID (Ajustes → WhatsApp).' };

  const axios    = require('axios');
  const settings = await getChargeSettings(orgId);
  const oneLine  = v => String(v || '').replace(/\s+/g, ' ').trim();
  const bankSample = oneLine(settings.bankDetails) || 'Banco Ejemplo, Cta. Cte. 123456789, RUT 76.123.456-7';
  const name = CHARGE_TEMPLATE_NAME;
  const base = `${baseUrl}/${wabaId}/message_templates`;

  if (resubmit) {
    try { await axios.delete(`${base}?name=${encodeURIComponent(name)}`, { headers }); }
    catch (e) { console.warn('[Cobranza] no se pudo borrar el template anterior:', e.response?.data ? JSON.stringify(e.response.data) : e.message); }
  }

  const payload = {
    name,
    language: 'es',
    category: 'UTILITY',
    components: [{
      type: 'BODY',
      text: CHARGE_TEMPLATE_BODY,
      example: { body_text: [[ 'María', '#1042', '$40.000', bankSample.slice(0, 120) ]] },
    }],
  };

  let status = 'PENDING', reason = null;
  try {
    const { data } = await axios.post(base, payload, { headers });
    status = data?.status || 'PENDING';
    console.log(`[Cobranza] 📤 Template "${name}" enviado a Meta — status ${status}`);
  } catch (err) {
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    if (/already exists|ya existe|duplicate/i.test(detail)) {
      console.log(`[Cobranza] Template "${name}" ya existía en Meta — se adopta`);
      const st = await fetchTemplateStatus(orgId, name).catch(() => null);
      status = st?.status || 'PENDING'; reason = st?.reason || null;
    } else {
      console.error('[Cobranza] createTemplate falló:', detail);
      return { ok: false, error: detail };
    }
  }

  await saveChargeSettings(orgId, {
    waTemplate: name, waTemplateStatus: status, waTemplateReason: reason,
    waTemplateSubmittedAt: new Date().toISOString(),
  });
  return { ok: true, name, status, reason };
}

/** Consulta en Meta el estado actual del template (cualquier estado) y lo guarda. */
async function fetchTemplateStatus(orgId, name = null) {
  const settings = await getChargeSettings(orgId);
  const tplName = name || settings.waTemplate;
  if (!tplName) return { ok: false, error: 'No hay template configurado' };
  const wc = await db.getWhatsappConfig(orgId);
  const { apiKey, wabaId, baseUrl, headers } = kapsoCreds(wc);
  if (!apiKey || !wabaId) return { ok: false, error: 'Kapso no configurado' };

  const axios = require('axios');
  const { data } = await axios.get(
    `${baseUrl}/${wabaId}/message_templates?limit=100&name=${encodeURIComponent(tplName)}`,
    { headers, timeout: 20000 }
  );
  const list = (data?.data || data || []).filter(t => t.name === tplName);
  if (!list.length) {
    await saveChargeSettings(orgId, { waTemplateStatus: 'MISSING' });
    return { ok: true, name: tplName, status: 'MISSING', reason: 'Meta no tiene un template con ese nombre' };
  }
  // Preferir español; si hay varios idiomas, el aprobado
  const t = list.find(x => String(x.language).startsWith('es') && x.status === 'APPROVED') || list.find(x => String(x.language).startsWith('es')) || list[0];
  const reason = t.rejected_reason || t.rejection_reason || t.quality_score?.reasons?.[0] || null;
  await saveChargeSettings(orgId, { waTemplateStatus: t.status || 'PENDING', waTemplateReason: reason });
  return { ok: true, name: tplName, status: t.status || 'PENDING', reason, language: t.language };
}

// ─── Armado del mensaje ──────────────────────────────────────────────────────

function formatCLP(value) {
  const n = Math.round(parseFloat(value) || 0);
  return `$${n.toLocaleString('es-CL')}`;
}

function firstName(name) {
  const clean = (name || '').trim();
  if (!clean || /^\d+$/.test(clean)) return '';
  const first = clean.split(/\s+/)[0];
  // Estandarizar: primera letra mayuscula, resto minuscula (GEORGA -> Georga)
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

function formatDeliveryDate(order) {
  const value = order?.delivered_at || order?.payment_marked_at || null;
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('es-CL', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Santiago',
  });
}

function orderReference(order) {
  if (Array.isArray(order?.group_orders) && order.group_orders.length > 0) {
    return order.group_orders.map(item => orderReference(item)).join(', ');
  }
  const label = normalizeOrderLabel(order?.order_label || `#${order?.id}`, order?.source, order?.id);
  const delivered = formatDeliveryDate(order);
  return delivered ? `${label} (entregado el ${delivered})` : label;
}

function buildVoucherRequestMessage(order) {
  const name = firstName(order?.customer_name);
  const greeting = name ? `Hola ${name}` : 'Hola';
  const plural = Array.isArray(order?.group_orders) && order.group_orders.length > 1;
  return `${greeting} 👋 Queremos confirmar el pago de ${plural ? 'tus pedidos' : 'tu pedido'} ${orderReference(order)}, por un total de ${formatCLP(order?.total_price)}.\n\n` +
    'Si ya pagaste por transferencia, mándanos el comprobante por acá. Si pagaste por otro medio, avísanos para revisarlo. ¡Gracias!';
}

function buildGroupedOrder(orders) {
  const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
  if (!list.length) return null;
  return {
    ...list[0],
    id: list.map(order => `${order.source}:${order.id}`).join(','),
    order_label: list.length === 1 ? list[0].order_label : `${list.length} pedidos`,
    total_price: list.reduce((sum, order) => sum + (Number(order.total_price) || 0), 0),
    group_orders: list,
  };
}

/**
 * Reemplaza los placeholders del template con los datos del pedido.
 * Placeholders soportados: {nombre} {pedido} {fecha_entrega} {total} {datos_banco}
 * {pedido} siempre incluye la fecha de entrega cuando está disponible, para
 * que incluso los templates personalizados antiguos identifiquen la deuda.
 */
function buildChargeMessage(order, settings) {
  const name = firstName(order.customer_name);
  let msg = settings.template
    .replace(/\{nombre\}/g,       name || 'Hola')
    .replace(/\{pedido\}/g,       orderReference(order))
    .replace(/\{fecha_entrega\}/g, formatDeliveryDate(order) || 'fecha no registrada')
    .replace(/\{total\}/g,        formatCLP(order.total_price))
    .replace(/\{datos_banco\}/g,  settings.bankDetails || '');

  // Si el template no usa {datos_banco} pero hay datos configurados, anexarlos.
  if (settings.bankDetails && !/\{datos_banco\}/.test(settings.template)) {
    msg += `\n\n${settings.bankDetails}`;
  }

  // Si el nombre venía vacío, "Hola Hola" queda feo.
  return msg.replace(/^Hola Hola\b/, 'Hola').trim();
}

// ─── Envío ───────────────────────────────────────────────────────────────────

async function sendByProvider(phone, text, wc) {
  if (wc.provider === 'twilio') return twilioService.sendTextMessage(phone, text, wc);
  if (wc.provider === 'kapso') return kapsoService.sendTextMessage(phone, text, wc);
  if (wc.provider === 'evolution') return evolutionService.sendTextMessage(phone, text, wc);
  return metaService.sendTextMessage(phone, text, wc);
}

/**
 * Marca el cobro como enviado en la tabla que corresponda.
 */
async function registerChargeSent(source, orderId, orgId, messageId, pool = getPool(), collectionPhone = null) {
  if (source === 'shopify') {
    await pool.query(
      `UPDATE shopify_orders
          SET charge_requested_at  = NOW(),
              charge_message_id = $3,
              charge_request_count = COALESCE(charge_request_count, 0) + 1,
              collection_phone = COALESCE($4, collection_phone)
        WHERE shopify_order_id = $1 AND organization_id = $2 AND charge_message_id IS DISTINCT FROM $3`,
      [String(orderId), orgId, messageId, collectionPhone]
    );
  } else {
    await pool.query(
      `UPDATE orders
          SET charge_requested_at  = NOW(),
              charge_message_id = $3,
              charge_request_count = COALESCE(charge_request_count, 0) + 1,
              collection_phone = COALESCE($4, collection_phone)
        WHERE id = $1 AND organization_id = $2 AND charge_message_id IS DISTINCT FROM $3`,
      [parseInt(orderId), orgId, messageId, collectionPhone]
    );
  }
}

async function getCustomerReviewableProofs(orgId, pool = getPool(), normalizePhone = db.normalizePhone, orders = [], { forDelivery = false } = {}) {
  const orderDates = orders.map(order => order.created_at ? new Date(order.created_at).getTime() : NaN);
  const scoped = orderDates.length > 0 && orderDates.every(Number.isFinite);
  const orderIds = orders.filter(order => order.source === 'bot').map(order => order.id);
  const firstOrderAt = scoped ? new Date(Math.min(...orderDates)).toISOString() : null;
  // Para el aviso de entrega, un comprobante de otro pedido no reemplaza al del pedido entregado.
  const scopeCondition = forDelivery
    ? `AND (pp.order_id = ANY($3::int[]) OR pp.order_ids && $3::int[]
         OR (pp.order_id IS NULL AND COALESCE(cardinality(pp.order_ids), 0) = 0
             AND pp.created_at >= ($2::timestamptz AT TIME ZONE 'UTC')))`
    : (scoped ? `AND (pp.order_id IS NULL OR pp.order_id = ANY($3::int[]) OR pp.created_at IS NULL
        OR pp.created_at >= ($2::timestamptz AT TIME ZONE 'UTC'))` : '');
  const { rows } = await pool.query(
    `SELECT pp.id, pp.customer_phone, c.phone_number AS conversation_phone, o.customer_phone AS order_phone
       FROM payment_proofs pp
       LEFT JOIN conversations c ON c.id = pp.conversation_id AND c.organization_id = pp.organization_id
       LEFT JOIN orders o ON o.id = pp.order_id AND o.organization_id = pp.organization_id
      WHERE pp.organization_id = $1 AND pp.status IN ('pending', 'pre_verified')
      ${scopeCondition}
      ORDER BY pp.created_at DESC, pp.id DESC`,
    scoped || forDelivery ? [orgId, firstOrderAt, orderIds] : [orgId]
  );
  const byPhone = new Map();
  for (const proof of rows) {
    for (const value of [proof.customer_phone, proof.conversation_phone, proof.order_phone]) {
      const phone = normalizePhone(value);
      if (phone && !byPhone.has(phone)) byPhone.set(phone, proof.id);
    }
  }
  return byPhone;
}

async function hasUnreviewedReceiptAttachment(orgId, phone, orders, pool = getPool()) {
  // Search all of the customer's WhatsApp channels from the creation of the
  // oldest order being charged, including attachments received before delivery.
  const dates = orders.map(order => order.created_at || order.reference_date)
    .filter(Boolean).map(value => new Date(value).getTime()).filter(Number.isFinite);
  if (!phone || !dates.length) return false;
  const since = new Date(Math.min(...dates));
  const localPhone = /^569\d{8}$/.test(phone) ? phone.slice(2) : phone;
  const { rows } = await pool.query(
    `SELECT 1 FROM conversations c
      JOIN messages m ON m.conversation_id = c.id
     WHERE c.organization_id = $1
       AND c.phone_number IN ($2, $3)
       AND m.direction = 'inbound'
       AND m.type IN ('image', 'document')
       AND NULLIF(m.media_id, '') IS NOT NULL
       AND m.created_at >= ($4::text::timestamptz AT TIME ZONE 'UTC')
       AND (m.content ~* '(comprobante|voucher|recibo de (pago|transferencia))'
            OR (m.type = 'image' AND m.content ~* '^[^[:alnum:]]*imagen[^[:alnum:]]*$'))
       AND NOT EXISTS (
         SELECT 1 FROM payment_proofs pp
          WHERE pp.organization_id = c.organization_id
            AND pp.conversation_id = c.id AND pp.media_id = m.media_id
       )
     LIMIT 1`,
    [orgId, phone, localPhone, since.toISOString()]
  );
  return rows.length > 0;
}

async function getCollectionState(orgId, value, pool = getPool(), normalizePhone = db.normalizePhone) {
  const phone = normalizePhone(value);
  if (!phone) return null;
  const { rows: [candidate] } = await pool.query(`
    SELECT EXISTS (
      SELECT 1 FROM orders WHERE organization_id = $1 AND collection_phone = $2 AND status = 'entregado'
      UNION ALL
      SELECT 1 FROM shopify_orders WHERE organization_id = $1 AND collection_phone = $2 AND crm_status = 'entregado'
    ) AS present`, [orgId, phone]);
  if (!candidate?.present) return null;
  const orders = await getPendingCharges(orgId, {}, { pool, collectionPhone: phone, collectionOnly: true });
  if (!orders.length) return null;
  const proofId = (await getCustomerReviewableProofs(orgId, pool, normalizePhone)).get(phone) || null;
  return { status: proofId ? 'proof_under_review' : 'in_collection', proofId, orders };
}

/**
 * Envía el cobro de UN pedido.
 *
 * @param {number} orgId
 * @param {object} order  - fila de pending-charge: { source, id, customer_name, customer_phone, total_price, order_label, charge_requested_at }
 * @param {object} [opts] - { force: ignora la espera mínima entre cobros, io: socket.io }
 * @returns {{ ok: boolean, reason?: string, message?: string }}
 */
async function sendChargeRequest(orgId, order, opts = {}) {
  if (!order || !['bot','shopify'].includes(order.source)) return { ok: false, reason: 'pedido_invalido' };
  const client = await getPool().connect();
  const lockKey = `charge:${orgId}:${order.source}:${order.id}`;
  let locked = false;
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [lockKey]);
    locked = !!lock.locked;
    if (!locked) return { ok: false, reason: 'envio_en_curso' };
    const current = await getOrderForCharge(orgId, order.source, order.id);
    if (!current) return { ok: false, reason: 'no_por_cobrar' };
    return await sendChargeRequestLocked(orgId, current, opts);
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
    client.release();
  }
}

async function sendChargeRequestLocked(orgId, order, opts = {}) {
  if (!await require('./commercial').permitted(orgId,'payments')) return { ok:false, reason:'modulo_no_contratado' };
  const { force = false, io = null, templateOverride = null, mode = 'charge', aiOnly = false, dailyDay = null } = opts;
  const trackingOrders = Array.isArray(opts.trackingOrders) && opts.trackingOrders.length
    ? opts.trackingOrders
    : [order];

  if (!['charge', 'voucher'].includes(mode)) return { ok: false, reason: 'modo_invalido' };

  if (!order?.customer_phone) {
    return { ok: false, reason: 'sin_telefono' };
  }

  // Do not resend unconfirmed attempts. A confirmed failure may retry immediately.
  if (trackingOrders.some(item => item.charge_status === 'pending' || item.charge_status === 'sent')) return { ok: false, reason: 'envio_pendiente', error: 'Un envío anterior espera confirmación. No se duplicó.' };
  if (trackingOrders.some(item => item.charge_requested_at && !item.charge_status)) return { ok: false, reason: 'envio_sin_verificar', error: 'Un envío anterior no tiene confirmación verificable. Revisa su historial antes de reenviar.' };
  // Anti-duplicado: no volver a cobrar si se cobró hace poco.
  const recentAttempt = trackingOrders
    .filter(item => item.charge_status !== 'failed' && item.charge_requested_at)
    .sort((a, b) => new Date(b.charge_requested_at) - new Date(a.charge_requested_at))[0];
  if (!force && recentAttempt) {
    const hours = (Date.now() - new Date(recentAttempt.charge_requested_at).getTime()) / 3600000;
    if (hours < MIN_HOURS_BETWEEN_CHARGES) {
      return { ok: false, reason: 'cobrado_recien', hoursAgo: Math.round(hours * 10) / 10 };
    }
  }

  const orderNotices = require('./order-notices');
  const useNotices = await orderNotices.enabled(orgId);
  if (useNotices || dailyDay || opts.automatic) {
    const phone = db.normalizePhone(order.customer_phone);
    const proofs = await getCustomerReviewableProofs(orgId, undefined, undefined, dailyDay ? [] : trackingOrders);
    const proofId = proofs.get(phone);
    if (proofId) return { ok: false, reason: 'voucher_por_revisar', proofId };
    if ((dailyDay || opts.automatic) && await hasUnreviewedReceiptAttachment(orgId, phone, trackingOrders)) {
      return { ok: false, reason: 'adjunto_de_pago_por_revisar' };
    }
  }

  if (useNotices) {
    const staged = aiOnly && mode === 'charge';
    const groups = new Map();
    if (staged) {
      for (const item of trackingOrders) {
        const count = Number(item.charge_request_count) || 0;
        const marker = count === 0 ? 'PRIMERA' : count === 1 ? 'SEGUNDA' : 'TERCERA';
        if (!groups.has(marker)) groups.set(marker, []);
        groups.get(marker).push(normalizeOrderLabel(item.order_label, item.source, item.id) || `#${item.id}`);
      }
    }
    const fields = staged
      ? Object.fromEntries([...groups].map(([marker, labels]) => [marker, labels.join(', ')]))
      : { TOTAL: formatCLP(order.total_price) };
    const details = mode === 'charge' && !staged ? (await getChargeSettings(orgId)).bankDetails : null;
    let notice;
    try {
      notice = await orderNotices.send(orgId, { phone: order.customer_phone, customerName: order.customer_name,
        orderName: staged ? undefined : orderReference(order) }, {
        kind: staged ? 'charge_reminder' : mode, fields,
        queueRef: { ...(dailyDay && { key: `daily-charge:${dailyDay}`, dailyDay }),
          ...(opts.automatic && { automatic: true }), charges: trackingOrders.map(item => ({
          source: item.source, id: String(item.id), total: Number(item.total_price),
          ...(staged && { count: Number(item.charge_request_count) || 0 }),
        })) },
        details, agentType: mode === 'voucher' ? 'solicitud_comprobante' : 'cobranza',
        respectSendingHours: aiOnly, io,
      });
    } catch (error) {
      const diagnostic = dailyDay ? [error.code || error.name, error.status].filter(Boolean).join(':') : undefined;
      return { ok: false, reason: error.code || 'error_envio', error: error.message, diagnostic };
    }
    if (notice.queued) return { ok: true, queued: true, status: 'queued', message: notice.text, via: 'evolution', mode,
      orders: trackingOrders.map(item => ({ source: item.source, id: item.id, label: item.order_label })) };
    if (dailyDay) return { ok: false, reason: 'automatico_ya_registrado' };
    for (const tracked of trackingOrders) await registerChargeSent(tracked.source, tracked.id, orgId, notice.messageId);
    return { ok: true, status: 'pending', message: notice.text, via: 'evolution', mode,
      orders: trackingOrders.map(item => ({ source: item.source, id: item.id, label: item.order_label })) };
  }
  if (aiOnly) return { ok: false, reason: 'ia_no_disponible', error: 'La redacción con IA por Evolution no está habilitada para esta tienda.' };

  let conversation = null;
  let wc = null;
  if (db.getDefaultWhatsappChannel) {
    ({ rows: [conversation] } = await getPool().query(
      `SELECT * FROM conversations WHERE organization_id=$1
        AND regexp_replace(phone_number, '[^0-9]', '', 'g')=regexp_replace($2, '[^0-9]', '', 'g')
        ORDER BY last_message_at DESC LIMIT 1`,
      [orgId, order.customer_phone]
    ));
    if (conversation?.whatsapp_channel_id) wc = await db.getWhatsappChannel(orgId, conversation.whatsapp_channel_id);
    if (!wc && conversation) wc = await db.getWhatsappConfig(orgId);
    if (!wc) wc = await db.getDefaultWhatsappChannel(orgId);
  }
  if (!wc) wc = await db.getWhatsappConfig(orgId);
  if (!wc) return { ok: false, reason: 'whatsapp_no_configurado' };

  const settings = await getChargeSettings(orgId);
  // Template puntual elegido en Despachos para este envío (sobrescribe el de Ajustes).
  if (templateOverride) { settings.waTemplate = templateOverride; settings.waTemplateStatus = 'APPROVED'; }
  const text = mode === 'voucher'
    ? buildVoucherRequestMessage(order)
    : buildChargeMessage(order, settings);

  let sent = null;
  let via  = 'texto';
  try {
    sent = await sendByProvider(order.customer_phone, text, wc);
  } catch (err) {
    if (!err.is24hWindow) return { ok: false, reason: 'error_envio', error: err.message };

    // Fuera de la ventana de 24h solo se pueden mandar templates aprobados.
    // Si la org configuró uno, se usa; si no, queda en "Por cobrar" para reintentar.
    if (!settings.waTemplate || !['kapso', 'meta'].includes(wc.provider) || ['REJECTED', 'MISSING'].includes(settings.waTemplateStatus)) {
      return { ok: false, reason: 'ventana_24h', message: text };
    }
    try {
      sent = await sendChargeTemplate(order, settings, wc);
      via  = `template:${settings.waTemplate}`;
    } catch (tplErr) {
      const detail = tplErr.response?.data?.error?.message || tplErr.message;
      console.error(`[Cobranza] Template "${settings.waTemplate}" falló:`, detail);
      return { ok: false, reason: 'template_fallo', error: detail, message: text };
    }
  }

  const messageId = sent?.messageId || sent?.messages?.[0]?.id || sent?.sid;
  if (!messageId) return { ok: false, reason: 'sin_confirmacion', error: 'El proveedor no confirmó la aceptación del mensaje.' };

  // Dejar el mensaje en el hilo de la conversación, para que quede trazabilidad
  // en el CRM y el bot vea el contexto.
  try {
    const conv = await db.upsertConversation(
      orgId, order.customer_phone, order.customer_name,
      wc.provider === 'evolution' ? wc.id : null
    );
    if (conv?.id) {
      const outMsg = await db.saveMessage({
        conversationId:    conv.id,
        whatsappMessageId: messageId,
        direction:         'outbound',
        content:           via.startsWith('template:') ? `[Template: ${settings.waTemplate}] ${text}` : text,
        sentBy:            'system',
        agentType:         mode === 'voucher' ? 'solicitud_comprobante' : 'cobranza',
        status:            'pending',
      });
      await db.updateConversationLastMessage(conv.id, text);
      if (io && outMsg) {
        const finalConv = await db.getConversationById(conv.id);
        io.to(`org_${orgId}`).emit(`new_message_${orgId}`, { message: outMsg, conversation: finalConv });
      }
    }
  } catch (err) {
    console.error('[Cobranza] Mensaje enviado pero no se pudo guardar en el hilo:', err.message);
  }

  for (const tracked of trackingOrders) {
    await registerChargeSent(tracked.source, tracked.id, orgId, messageId);
  }
  console.log(`[Cobranza] 💸 ${mode === 'voucher' ? 'Solicitud de voucher' : 'Cobro'} enviado a ${order.customer_phone} — ${trackingOrders.length} pedido(s) (${via})`);

  return {
    ok: true,
    status: 'pending',
    message: text,
    via,
    mode,
    orders: trackingOrders.map(item => ({ source: item.source, id: item.id, label: item.order_label })),
  };
}

/**
 * Envía un único mensaje a un cliente por uno o varios pedidos pendientes.
 * Vuelve a consultar la deuda bajo un lock por cliente antes de enviar para
 * evitar cruces entre operadores, organizaciones o reintentos simultáneos.
 */
async function sendChargeGroupRequest(orgId, requestedOrders, opts = {}) {
  const requested = Array.isArray(requestedOrders) ? requestedOrders : [];
  if (!requested.length) return { ok: false, reason: 'sin_pedidos' };

  const normalizeCustomerPhone = value => db.normalizePhone
    ? db.normalizePhone(value || '')
    : String(value || '').replace(/\D/g, '');
  const phone = normalizeCustomerPhone(requested[0]?.customer_phone);
  if (!phone) return { ok: false, reason: 'sin_telefono' };
  if (requested.some(order => normalizeCustomerPhone(order.customer_phone) !== phone)) {
    return { ok: false, reason: 'clientes_mezclados' };
  }

  const client = await getPool().connect();
  const lockKey = `charge:${orgId}:customer:${phone}`;
  let locked = false;
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [lockKey]);
    locked = !!lock.locked;
    if (!locked) return { ok: false, reason: 'envio_en_curso' };

    let pending = await getPendingCharges(orgId, {}, { includeFuturePromises: !!opts.dailyDay });
    if (opts.dailyDay) {
      const { groupEligibleCollections } = require('./daily-collection-policy');
      const proofs = await getCustomerReviewableProofs(orgId);
      const { groups } = groupEligibleCollections(pending.filter(item => normalizeCustomerPhone(item.customer_phone) === phone),
        proofs, normalizeCustomerPhone, opts.now || new Date());
      pending = groups.flat();
    }
    const keys = new Set(requested.map(order => `${order.source}:${order.id}`));
    const current = pending.filter(order => keys.has(`${order.source}:${order.id}`));
    if (current.length !== keys.size) return { ok: false, reason: 'no_por_cobrar' };
    if (current.some(order => ['pending', 'pre_verified'].includes(order.proof_status))) {
      return { ok: false, reason: 'voucher_por_revisar' };
    }
    if (current.some(order => normalizeCustomerPhone(order.customer_phone) !== phone)) {
      return { ok: false, reason: 'cliente_cambio' };
    }

    const grouped = buildGroupedOrder(current);
    return await sendChargeRequestLocked(orgId, grouped, { ...opts, trackingOrders: current });
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
    client.release();
  }
}

/**
 * Envía el cobro como template aprobado (cliente fuera de la ventana de 24 h).
 * Prueba con 4 parámetros (nombre, pedido con fecha de entrega, total, datos banco) y, si Meta
 * responde que el template tiene menos (código 132000), reintenta con 3 y
 * luego con 1, igual que el template de despacho.
 */
async function sendChargeTemplate(order, settings, wc) {
  const kapso = require('./kapso-whatsapp');
  // Los parámetros de template no admiten saltos de línea ni tabs.
  const oneLine = v => String(v || '').replace(/\s+/g, ' ').trim();
  const params = [
    oneLine(firstName(order.customer_name) || 'Hola'),
    oneLine(orderReference(order)),
    oneLine(formatCLP(order.total_price)),
    oneLine(settings.bankDetails || '-'),
  ];
  const attempt = n => kapso.sendTemplate(order.customer_phone, settings.waTemplate, settings.waTemplateLanguage || 'es', [{
    type: 'body',
    parameters: params.slice(0, n).map(text => ({ type: 'text', text })),
  }], wc);

  for (const n of [4, 3, 1]) {
    try { return await attempt(n); }
    catch (err) {
      if (err.response?.data?.error?.code === 132000 && n > 1) continue;
      throw err;
    }
  }
}

// ─── Consulta: pedidos por cobrar ────────────────────────────────────────────

/**
 * Pedidos entregados, marcados como transferencia, sin comprobante válido.
 *
 * Une pedidos del bot (orders) y de Shopify (shopify_orders) en una sola lista.
 * Solo un comprobante 'verified' cierra la deuda. Los 'pending' y
 * 'pre_verified' siguen por cobrar, pero se exponen para que el equipo revise
 * el voucher en vez de volver a enviarle un cobro al cliente.
 */
function normalizeChargeDateRange({ from = null, to = null } = {}) {
  const normalize = (value, label) => {
    if (value == null || value === '') return null;
    const text = String(value).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      throw Object.assign(new Error(`${label} debe usar formato YYYY-MM-DD`), { status: 400 });
    }
    const [year, month, day] = text.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      throw Object.assign(new Error(`${label} no es una fecha válida`), { status: 400 });
    }
    return text;
  };
  const range = { from: normalize(from, 'Desde'), to: normalize(to, 'Hasta') };
  if (range.from && range.to && range.from > range.to) {
    throw Object.assign(new Error('La fecha Desde no puede ser posterior a Hasta'), { status: 400 });
  }
  return range;
}

async function getPendingCharges(orgId, dateRange = {}, { pool = getPool(), collectionPhone = null, collectionOnly = false, includeFuturePromises = false } = {}) {
  const range = normalizeChargeDateRange(dateRange);
  const { rows } = await pool.query(
    `WITH reconciled_orders AS (
       SELECT matched->>'source' AS source, matched->>'id' AS id
         FROM bank_movements bm
         CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(bm.matched_orders) = 'array' THEN bm.matched_orders ELSE '[]'::jsonb END
         ) matched
        WHERE bm.organization_id = $1 AND bm.status = 'matched'
     )
     SELECT 'bot'                        AS source,
            o.id::text                   AS id,
            COALESCE(NULLIF(o.customer_name, ''), c.contact_name) AS customer_name,
            COALESCE(NULLIF(o.customer_phone, ''), c.phone_number) AS customer_phone,
            c.id::text                    AS conversation_id,
            COALESCE(customer_contact.client_type, 'personal') AS client_type,
            CASE WHEN COALESCE(customer_contact.client_type, 'personal') = 'empresa'
                 THEN 'factura' ELSE 'boleta' END AS tax_document_type,
            'not_issued'                  AS tax_document_status,
            ${transferBalanceSQL('o', 'bot')}::text AS total_price,
            CONCAT('#DR-', o.id::text)   AS order_label,
            o.status                     AS order_status,
            o.created_at                 AS created_at,
            o.delivered_at               AS delivered_at,
            COALESCE(o.delivered_at, o.payment_marked_at, o.created_at) AS reference_date,
            o.items::text                AS items,
            o.payment_marked_at          AS payment_marked_at,
            o.charge_requested_at        AS charge_requested_at,
            o.collection_phone            AS collection_phone,
            o.payment_promised_for       AS payment_promised_for,
            o.payment_promise_followed_up_at AS payment_promise_followed_up_at,
            o.charge_message_id AS charge_message_id,
            (SELECT m.status FROM messages m JOIN conversations mc ON mc.id=m.conversation_id WHERE m.whatsapp_message_id=o.charge_message_id AND mc.organization_id=o.organization_id) AS charge_status,
            COALESCE(o.charge_request_count, 0) AS charge_request_count,
            (SELECT pp.id FROM payment_proofs pp
              WHERE pp.organization_id = o.organization_id
                AND pp.status IN ('pending', 'pre_verified')
                AND (pp.order_id = o.id OR (
                  pp.conversation_id = o.conversation_id AND pp.order_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM orders proof_order
                     WHERE proof_order.id = pp.order_id
                       AND proof_order.organization_id = o.organization_id
                       AND proof_order.conversation_id = o.conversation_id
                       AND proof_order.id <> o.id
                       AND COALESCE(NULLIF(proof_order.total_price::text, ''), '0')::numeric = COALESCE(NULLIF(o.total_price::text, ''), '0')::numeric
                       AND ABS(EXTRACT(EPOCH FROM (proof_order.created_at - o.created_at))) <= 172800
                       AND (proof_order.status IN ('paid', 'payment_received')
                         OR COALESCE(proof_order.notes, '') ~* '(no[[:space:]]*cobrar|pagad[oa]|duplicad[oa])'
                         OR COALESCE(proof_order.delivery_note, '') ~* '(no[[:space:]]*cobrar|pagad[oa]|duplicad[oa])')
                  )
                ))
              ORDER BY (pp.order_id = o.id) DESC, pp.created_at DESC LIMIT 1) AS proof_id,
            (SELECT pp.status FROM payment_proofs pp
              WHERE pp.organization_id = o.organization_id
                AND pp.status IN ('pending', 'pre_verified')
                AND (pp.order_id = o.id OR (
                  pp.conversation_id = o.conversation_id AND pp.order_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM orders proof_order
                     WHERE proof_order.id = pp.order_id
                       AND proof_order.organization_id = o.organization_id
                       AND proof_order.conversation_id = o.conversation_id
                       AND proof_order.id <> o.id
                       AND COALESCE(NULLIF(proof_order.total_price::text, ''), '0')::numeric = COALESCE(NULLIF(o.total_price::text, ''), '0')::numeric
                       AND ABS(EXTRACT(EPOCH FROM (proof_order.created_at - o.created_at))) <= 172800
                       AND (proof_order.status IN ('paid', 'payment_received')
                         OR COALESCE(proof_order.notes, '') ~* '(no[[:space:]]*cobrar|pagad[oa]|duplicad[oa])'
                         OR COALESCE(proof_order.delivery_note, '') ~* '(no[[:space:]]*cobrar|pagad[oa]|duplicad[oa])')
                  )
                ))
              ORDER BY (pp.order_id = o.id) DESC, pp.created_at DESC LIMIT 1) AS proof_status,
            (SELECT COUNT(*) FROM payment_proofs pp
              WHERE pp.organization_id = o.organization_id
                AND pp.order_id = o.id
                AND pp.status IN ('pending', 'pre_verified'))::int AS proofs_pending,
            (SELECT COUNT(*) FROM payment_proofs pp
              WHERE pp.organization_id = o.organization_id
                AND pp.order_id = o.id
                AND pp.status = 'pre_verified')::int AS proofs_pre_verified
            ,(SELECT COUNT(*) FROM payment_proofs pp
              WHERE pp.organization_id = o.organization_id
                AND pp.order_id = o.id
                AND pp.status = 'rejected')::int AS proofs_rejected
       FROM orders o
       LEFT JOIN conversations c ON c.id = o.conversation_id
       LEFT JOIN LATERAL (
         SELECT co.client_type
           FROM contacts co
          WHERE co.organization_id = o.organization_id
            AND regexp_replace(co.phone, '[^0-9]', '', 'g') = regexp_replace(COALESCE(NULLIF(o.customer_phone, ''), c.phone_number, ''), '[^0-9]', '', 'g')
          ORDER BY co.updated_at DESC NULLS LAST
          LIMIT 1
       ) customer_contact ON TRUE
      WHERE o.organization_id = $1
        AND (NOT $5::boolean OR o.collection_phone IS NOT NULL)
        AND ($4::text IS NULL OR o.collection_phone = $4)
        AND o.payment_method IN ('transferencia', 'mixto')
        AND ${transferBalanceSQL('o', 'bot')} > 0
        AND o.status = 'entregado'
        AND COALESCE(NULLIF(o.total_price::text, ''), '0')::numeric > 0
        AND ($5::boolean OR (COALESCE(o.notes, '') !~* '(no[[:space:]]*cobrar|pagad[oa]|sin[[:space:]]*cobro)'
          AND COALESCE(o.delivery_note, '') !~* '(no[[:space:]]*cobrar|pagad[oa]|sin[[:space:]]*cobro)'))
        AND ($5::boolean OR $6::boolean OR o.payment_promised_for IS NULL OR o.payment_promised_for <= (NOW() AT TIME ZONE 'America/Santiago')::date)
        AND ($2::date IS NULL OR (COALESCE(o.delivered_at, o.payment_marked_at, o.created_at) AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date >= $2::date)
        AND ($3::date IS NULL OR (COALESCE(o.delivered_at, o.payment_marked_at, o.created_at) AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date <= $3::date)
        AND NOT EXISTS (
          SELECT 1 FROM reconciled_orders r WHERE r.source = 'bot' AND r.id = o.id::text
        )
        AND NOT EXISTS (
          SELECT 1 FROM payment_proofs pp
           WHERE pp.organization_id = o.organization_id
             AND pp.status = 'verified'
             AND pp.verification_method IS DISTINCT FROM 'chat_installment'
             AND (pp.order_id = o.id OR (
               NOT $5::boolean AND pp.conversation_id = o.conversation_id AND pp.order_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM orders proof_order
                  WHERE proof_order.id = pp.order_id
                    AND proof_order.organization_id = o.organization_id
                    AND proof_order.conversation_id = o.conversation_id
                    AND proof_order.id <> o.id
                    AND COALESCE(NULLIF(proof_order.total_price::text, ''), '0')::numeric = COALESCE(NULLIF(o.total_price::text, ''), '0')::numeric
                    AND ABS(EXTRACT(EPOCH FROM (proof_order.created_at - o.created_at))) <= 172800
                    AND (proof_order.status IN ('paid', 'payment_received')
                      OR COALESCE(proof_order.notes, '') ~* '(no[[:space:]]*cobrar|pagad[oa]|duplicad[oa])'
                      OR COALESCE(proof_order.delivery_note, '') ~* '(no[[:space:]]*cobrar|pagad[oa]|duplicad[oa])')
               )
             ))
        )

      UNION ALL

     SELECT 'shopify'                    AS source,
            s.shopify_order_id           AS id,
            s.customer_name              AS customer_name,
            s.customer_phone             AS customer_phone,
            (SELECT c.id::text FROM conversations c
              WHERE c.organization_id = s.organization_id
                AND regexp_replace(c.phone_number, '[^0-9]', '', 'g') = regexp_replace(COALESCE(s.customer_phone, ''), '[^0-9]', '', 'g')
              ORDER BY c.updated_at DESC NULLS LAST, c.id DESC LIMIT 1) AS conversation_id,
            COALESCE(customer_contact.client_type, 'personal') AS client_type,
            CASE WHEN COALESCE(customer_contact.client_type, 'personal') = 'empresa'
                 THEN 'factura' ELSE 'boleta' END AS tax_document_type,
            'not_issued'                  AS tax_document_status,
            ${transferBalanceSQL('s', 'shopify')}::text AS total_price,
            COALESCE(NULLIF(s.shopify_name, ''), CONCAT('#', s.shopify_order_id)) AS order_label,
            s.crm_status                 AS order_status,
            s.shopify_created_at         AS created_at,
            s.delivered_at               AS delivered_at,
            COALESCE(s.delivered_at, s.payment_marked_at, s.shopify_created_at, s.synced_at) AS reference_date,
            s.items::text                AS items,
            s.payment_marked_at          AS payment_marked_at,
            s.charge_requested_at        AS charge_requested_at,
            s.collection_phone            AS collection_phone,
            s.payment_promised_for       AS payment_promised_for,
            s.payment_promise_followed_up_at AS payment_promise_followed_up_at,
            s.charge_message_id AS charge_message_id,
            (SELECT m.status FROM messages m JOIN conversations mc ON mc.id=m.conversation_id WHERE m.whatsapp_message_id=s.charge_message_id AND mc.organization_id=s.organization_id) AS charge_status,
            COALESCE(s.charge_request_count, 0) AS charge_request_count,
            NULL::int                       AS proof_id,
            NULL::text                      AS proof_status,
            0                            AS proofs_pending,
            0                            AS proofs_pre_verified,
            0                            AS proofs_rejected
       FROM shopify_orders s
       LEFT JOIN LATERAL (
         SELECT co.client_type
           FROM contacts co
          WHERE co.organization_id = s.organization_id
            AND regexp_replace(co.phone, '[^0-9]', '', 'g') = regexp_replace(COALESCE(s.customer_phone, ''), '[^0-9]', '', 'g')
          ORDER BY co.updated_at DESC NULLS LAST
          LIMIT 1
       ) customer_contact ON TRUE
      WHERE s.organization_id = $1
        AND (NOT $5::boolean OR s.collection_phone IS NOT NULL)
        AND ($4::text IS NULL OR s.collection_phone = $4)
        AND s.payment_method IN ('transferencia', 'mixto')
        AND ${transferBalanceSQL('s', 'shopify')} > 0
        AND s.crm_status = 'entregado'
        AND LOWER(COALESCE(s.financial_status, '')) NOT IN ('paid', 'voided', 'refunded')
        AND COALESCE(NULLIF(s.total_price::text, ''), '0')::numeric > 0
        AND ($5::boolean OR $6::boolean OR s.payment_promised_for IS NULL OR s.payment_promised_for <= (NOW() AT TIME ZONE 'America/Santiago')::date)
        AND ($2::date IS NULL OR (COALESCE(s.delivered_at, s.payment_marked_at, s.shopify_created_at, s.synced_at) AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date >= $2::date)
        AND ($3::date IS NULL OR (COALESCE(s.delivered_at, s.payment_marked_at, s.shopify_created_at, s.synced_at) AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date <= $3::date)
        AND NOT EXISTS (
          SELECT 1 FROM reconciled_orders r WHERE r.source = 'shopify' AND r.id = s.shopify_order_id
        )

      ORDER BY payment_marked_at DESC NULLS LAST, created_at DESC`,
    [orgId, range.from, range.to, collectionPhone, collectionOnly, includeFuturePromises]
  );

  return rows.map(r => ({
    ...r,
    total_price: parseFloat(r.total_price) || 0,
    items: (() => {
      if (Array.isArray(r.items)) return r.items;
      try { return JSON.parse(r.items || '[]'); } catch { return []; }
    })(),
    // Horas desde que se marcó la entrega — para ordenar por antigüedad de la deuda
    hours_owed: (r.delivered_at || r.payment_marked_at)
      ? Math.round((Date.now() - new Date(r.delivered_at || r.payment_marked_at).getTime()) / 3600000)
      : null,
  }));
}

/**
 * Busca un pedido puntual con la misma forma que getPendingCharges, para poder
 * cobrarlo desde el hook automático del repartidor.
 */
async function getOrderForCharge(orgId, source, orderId) {
  const all = await getPendingCharges(orgId);
  return all.find(o => o.source === source && String(o.id) === String(orderId)
    && !['pending', 'pre_verified'].includes(o.proof_status)) || null;
}

// Read-only provider reconciliation: never sends a message.
async function reconcileCharges(orgId, selection, io) {
  const wc = await db.getWhatsappConfig(orgId);
  if (!await require('./commercial').permitted(orgId, 'payments')) throw new Error('Módulo de cobranza no habilitado');
  if (wc?.provider !== 'kapso') throw new Error('Esta verificación requiere una conexión Kapso');
  const pending = await getPendingCharges(orgId);
  const { rows: candidates } = await getPool().query(`      WITH attempts AS (
        SELECT 'bot' AS source, id::text AS id, organization_id, customer_phone, charge_requested_at FROM orders WHERE organization_id=$1 AND charge_message_id IS NULL AND charge_requested_at IS NOT NULL
        UNION ALL
        SELECT 'shopify', shopify_order_id, organization_id, customer_phone, charge_requested_at FROM shopify_orders WHERE organization_id=$1 AND charge_message_id IS NULL AND charge_requested_at IS NOT NULL
      ), candidates AS (
        SELECT a.source, a.id, a.organization_id, a.charge_requested_at::text AS attempt_at, m.whatsapp_message_id,
          COUNT(*) OVER (PARTITION BY a.source, a.id, a.organization_id) AS order_matches,
          COUNT(*) OVER (PARTITION BY m.id) AS message_matches
        FROM attempts a JOIN conversations c ON c.organization_id=a.organization_id
          AND regexp_replace(c.phone_number, '[^0-9]', '', 'g')=regexp_replace(a.customer_phone, '[^0-9]', '', 'g')
        JOIN messages m ON m.conversation_id=c.id AND m.agent_type='cobranza' AND m.direction='outbound'
           AND m.whatsapp_message_id IS NOT NULL
          AND m.created_at BETWEEN a.charge_requested_at - INTERVAL '30 seconds' AND a.charge_requested_at
        WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.charge_message_id=m.whatsapp_message_id)
          AND NOT EXISTS (SELECT 1 FROM shopify_orders o WHERE o.charge_message_id=m.whatsapp_message_id)
      ) SELECT * FROM candidates WHERE order_matches=1 AND message_matches=1 AND organization_id=$1`, [orgId]);
  const results = [];
  for (const sel of selection) {
    const order = pending.find(o => o.source === sel.source && String(o.id) === String(sel.id));
    if (!order) { results.push({ ...sel, status: 'unknown' }); continue; }
    const candidate = candidates.find(c => c.source === order.source && String(c.id) === String(order.id));
    const messageId = order.charge_message_id || candidate?.whatsapp_message_id;
    if (!messageId) { results.push({ ...sel, status: 'unknown' }); continue; }
    try {
      const receipt = await kapsoService.getMessageStatus(messageId, wc);
      if (!receipt) { results.push({ ...sel, status: 'unknown' }); continue; }
      const message = await db.updateMessageStatus(messageId, receipt.status, receipt.error, orgId);
      // Link only the attempt we just checked; do not overwrite a concurrent retry.
      if (!order.charge_message_id) {
        const table = order.source === 'bot' ? 'orders' : 'shopify_orders';
        const idCol = order.source === 'bot' ? 'id' : 'shopify_order_id';
        await getPool().query(`UPDATE ${table} SET charge_message_id=$1 WHERE organization_id=$2 AND ${idCol}=$3 AND charge_message_id IS NULL AND charge_requested_at=$4`, [messageId,orgId,order.id,candidate.attempt_at]);
      }
      if (message) io?.to(`org_${orgId}`).emit(`status_update_${orgId}`, { ...receipt, error: message.delivery_error });
      results.push({ ...sel, status: message?.status || receipt.status });
    } catch (err) {
      results.push({ ...sel, status: 'unknown', error: 'No se pudo verificar con Kapso. No se reenvió.' });
      if ([401,403,429].includes(err.response?.status)) break;
    }
  }
  return results;
}

module.exports = {
  registerChargeSent,
  getCustomerReviewableProofs,
  hasUnreviewedReceiptAttachment,
  getCollectionState,
  reconcileCharges,
  submitChargeTemplate,
  fetchTemplateStatus,
  CHARGE_TEMPLATE_NAME,
  CHARGE_TEMPLATE_BODY,
  getChargeSettings,
  saveChargeSettings,
  buildChargeMessage,
  buildVoucherRequestMessage,
  buildGroupedOrder,
  formatDeliveryDate,
  orderReference,
  sendChargeRequest,
  sendChargeGroupRequest,
  getPendingCharges,
  getOrderForCharge,
  normalizeChargeDateRange,
  MIN_HOURS_BETWEEN_CHARGES,
  DEFAULT_TEMPLATE,
};
