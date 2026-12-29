/**
 * settings.js — Ajustes globales del CRM
 *
 * GET  /api/settings                  → Obtener ajustes actuales
 * PUT  /api/settings                  → Actualizar ajustes
 * POST /api/settings/sync-products    → Forzar resync de productos desde Shopify directo
 * GET  /api/settings/products         → Listar productos desde Shopify directo
 */

const express         = require('express');
const router          = express.Router();
const axios           = require('axios');
const db              = require('../db/database');
const shopifyApi      = require('../services/shopify-api');
const orchestrator    = require('../services/agents/orchestrator');
const salesAgent      = require('../services/agents/sales');
const { salesStateContext, enforceSalesState } = require('../services/bot-operating-context');
const ordersAgent     = require('../services/agents/orders');
const kapsoPlatform   = require('../services/kapso-platform');
const collection      = require('../services/payment-collection');
const transferDetails = require('../services/transfer-details');
const evolution       = require('../services/evolution-whatsapp');
const evolutionConnection = require('../services/evolution-connection');
const crypto          = require('node:crypto');
const { requireAuth, requireRole } = require('../middleware/auth');
const dispatchCoverage = require('../services/dispatch-coverage');
const keywordOffers = require('../services/instagram-keyword-offers');
const { loadBotCatalog } = require('../services/bot-catalog');

router.use(requireAuth);
router.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/modules') return next();
  const roles = req.path === '/warehouse' ? ['owner', 'admin', 'supervisor', 'coordinador'] : ['owner', 'admin'];
  return requireRole(...roles)(req, res, next);
});

router.get('/instagram-keywords', async (req, res) => {
  try {
    const [raw, org, products] = await Promise.all([
      db.getSetting(req.orgId, keywordOffers.SETTING), db.getOrgById(req.orgId), loadBotCatalog(db, req.orgId),
    ]);
    res.json({ rules: keywordOffers.configuredRules(raw, org.slug === keywordOffers.DIEZ_RIOS, products),
      products: keywordOffers.catalogOptions(products), version: raw });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/instagram-keywords', async (req, res) => {
  try {
    const { rules, version } = req.body;
    if (version !== null && typeof version !== 'string') return res.status(400).json({ error: 'Falta la versión de las ofertas.' });
    const products = await loadBotCatalog(db, req.orgId);
    let validated;
    try { validated = keywordOffers.validateRules(rules, keywordOffers.catalogOptions(products)); }
    catch (err) { return res.status(400).json({ error: err.message }); }
    const next = JSON.stringify(validated);
    const args = [req.orgId, keywordOffers.SETTING, next];
    const result = version === null
      ? await db.getPool().query('INSERT INTO settings (organization_id, key, value) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', args)
      : await db.getPool().query('UPDATE settings SET value=$3 WHERE organization_id=$1 AND key=$2 AND value=$4', [...args, version]);
    if (!result.rowCount) return res.status(409).json({ error: 'Otra persona cambió estas ofertas. Recarga para ver la versión actual.' });
    res.json({ rules: validated, version: next });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/**
 * GET /api/settings
 */
router.get('/', async (req, res) => {
  try {
    const botRulesRaw = await db.getSetting(req.orgId, 'bot_improvement_rules');
    let bot_improvement_rules = [];
    try { if (botRulesRaw) bot_improvement_rules = JSON.parse(botRulesRaw); } catch {}

    const settings = {
      ai_enabled_global:      (await db.getSetting(req.orgId, 'ai_enabled_global')) !== 'false',
      bot_sales_enabled:      (await db.getSetting(req.orgId, 'bot_sales_enabled')) !== 'false',
      ai_system_prompt_extra: (await db.getSetting(req.orgId, 'ai_system_prompt_extra')) || '',
      payment_mode:           (await db.getSetting(req.orgId, 'payment_mode')) || 'cod',
      payment_info:           await transferDetails.getTransferDetails(req.orgId),
      admin_alert_phone:           (await db.getSetting(req.orgId, 'admin_alert_phone')) || '',
      scheduled_dispatch_template: (await db.getSetting(req.orgId, 'scheduled_dispatch_template')) || '',
      driver_sell_enabled:         (await db.getSetting(req.orgId, 'driver_sell_enabled')) === 'true',
      bot_improvement_rules,
    };
    res.json({ success: true, data: settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/settings
 */
router.put('/', async (req, res) => {
  try {
    const { ai_enabled_global, ai_system_prompt_extra, payment_mode, payment_info, admin_alert_phone, bot_improvement_rules, scheduled_dispatch_template, driver_sell_enabled } = req.body;
    for (const field of ['ai_enabled_global', 'bot_sales_enabled', 'driver_sell_enabled']) {
      if (req.body[field] !== undefined && typeof req.body[field] !== 'boolean') return res.status(400).json({ error: `${field} debe ser verdadero o falso` });
    }
    if (payment_mode !== undefined && !['cod', 'link'].includes(payment_mode)) return res.status(400).json({ error: 'Modo de pago inválido' });
    if (req.body.bot_sales_enabled !== undefined) await db.setSetting(req.orgId, 'bot_sales_enabled', String(req.body.bot_sales_enabled));
    if (ai_enabled_global !== undefined)
      await db.setSetting(req.orgId, 'ai_enabled_global', ai_enabled_global ? 'true' : 'false');
    if (ai_system_prompt_extra !== undefined)
      await db.setSetting(req.orgId, 'ai_system_prompt_extra', ai_system_prompt_extra);
    if (payment_mode !== undefined)
      await db.setSetting(req.orgId, 'payment_mode', payment_mode);
    if (payment_info !== undefined)
      await transferDetails.saveTransferDetails(req.orgId, payment_info);
    if (admin_alert_phone !== undefined)
      await db.setSetting(req.orgId, 'admin_alert_phone', admin_alert_phone.replace(/\D/g, ''));
    if (bot_improvement_rules !== undefined)
      await db.setSetting(req.orgId, 'bot_improvement_rules', JSON.stringify(bot_improvement_rules));
    if (scheduled_dispatch_template !== undefined)
      await db.setSetting(req.orgId, 'scheduled_dispatch_template', scheduled_dispatch_template.trim());
    if (driver_sell_enabled !== undefined)
      await db.setSetting(req.orgId, 'driver_sell_enabled', driver_sell_enabled ? 'true' : 'false');

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Módulos del ecommerce (feature flags activables) ────────────────────────
// Mapa central { moduleKey: bool } que decide qué secciones/funciones están
// activas para esta organización. Se lee en el arranque del panel.
const commercial = require('../services/commercial');
const { DEFAULT_FLAGS: MODULE_DEFAULTS, FLAG_SOLUTION } = require('../services/solution-catalog');
const getModules = commercial.effectiveFlags;

router.get('/modules', async (req, res) => {
  try {
    res.json({ success: true, modules: await getModules(req.orgId), defaults: MODULE_DEFAULTS });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/modules', async (req, res) => {
  try {
    const incoming = req.body?.modules || {};
    for (const [key,value] of Object.entries(incoming)) {
      if (!Object.hasOwn(MODULE_DEFAULTS,key) || typeof value !== 'boolean') return res.status(400).json({ error: 'Preferencia inválida' });
      if (value && FLAG_SOLUTION[key] && !await commercial.permitted(req.orgId,FLAG_SOLUTION[key])) return res.status(403).json({ error: 'Solicita este módulo desde Mis soluciones antes de activarlo' });
    }
    const current = await getModules(req.orgId);
    const next = { ...current };
    for (const [k, v] of Object.entries(incoming)) {
      if (k in MODULE_DEFAULTS) next[k] = !!v;   // solo claves conocidas
    }
    await db.setSetting(req.orgId, 'modules', JSON.stringify(next));
    // Al ACTIVAR el modulo de cobranza: preparamos y enviamos a aprobacion el
    // template de cobro automaticamente (Kapso). Asi el usuario no crea templates a mano.
    let cobranzaTemplate = null;
    if (next.cobranza && !current.cobranza) {
      cobranzaTemplate = { provisioning: true };
      collection.submitChargeTemplate(req.orgId)
        .then(r => console.log('[Modulos] template de cobranza:', JSON.stringify(r)))
        .catch(e => console.warn('[Modulos] template de cobranza fallo:', e.message));
    }
    res.json({ success: true, modules: await getModules(req.orgId), cobranzaTemplate });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/settings/test-bot
 * Simula una conversación con el bot SIN guardar nada en DB.
 * El cliente pasa el historial completo en cada request (stateless).
 *
 * Body: { message, history: [{role, content}], orderDraft: {}, pipelineState: 'exploring' }
 * Response: { response, agentType, newState, orderDraft }
 */
router.post('/test-bot', require('../middleware/commercial-access').requireSolution('sales_ai'), async (req, res) => {
  try {
    const { message, history = [], orderDraft = {}, pipelineState = 'exploring' } = req.body;
    if (!message?.trim()) return res.status(400).json({ error: 'Mensaje vacío' });

    // ── Cargar catálogo y configuración ──────────────────────────
    const ds = await db.getPrimaryDataSource(req.orgId);
    const products = await require('../services/bot-catalog').loadBotCatalog(db, req.orgId);
    const productosTexto = shopifyApi.formatProductsForAI(products, ds?.config?.storeUrl);
    const pricing = require('../services/order-pricing');
    const checkout = require('../services/order-checkout');
    const quantityPricing = require('../services/quantity-pricing');
    const xlPricing = require('../services/xl-welcome-pricing');
    const holiday = require('../services/holiday-whatsapp-offer');
    const org = await db.getOrgById(req.orgId);
    const enabled = org?.slug === xlPricing.STORE_SLUG && (await db.getSetting(req.orgId, 'promotions_enabled')) !== 'false';
    const customerPricing = xlPricing.forStore({ enabled });
    const holidayRules = holiday.discountsFor({ isDiezRios: enabled, conversation: {}, products });
    const campaignDiscounts = holidayRules.map(({ scope }) => ({
      id: scope.holiday_format, pct: scope.discount_pct, productIds: scope.product_ids,
    }));
    const holidayPricing = { customerPricing, campaignDiscounts };
    const holidayTrays = holiday.priceOptions(products, holidayPricing);
    const holidayBoxes = holiday.priceOptions(products, holidayPricing, quantityPricing.isHolidayBox);
    const holidayPrompt = holidayRules.length ? [
      'Promoción de fiestas vigente hasta el 1 de enero inclusive. Los precios a continuación ya incluyen el descuento.',
      '20% en bandejas XL, L y M y 10% en cajas elegibles. Usa el precio correspondiente al formato solicitado.',
      ...[...holidayTrays, ...holidayBoxes].map(({ title, price }) => `${title}: ${pricing.fmt(price)}`),
    ].join('\n') : '';

    const storeContext = await db.getSetting(req.orgId, 'store_context') || '';
    const extraPrompt  = await db.getSetting(req.orgId, 'ai_system_prompt_extra') || '';
    const deliveryRaw  = await db.getSetting(req.orgId, 'delivery_info');
    let deliverySection = '';
    if (deliveryRaw) {
      try {
        const d = JSON.parse(deliveryRaw);
        const lines = [];
        if (d.schedule)       lines.push(`📅 Horarios: ${d.schedule}`);
        if (d.zone)           lines.push(`📍 Zona: ${d.zone}`);
        if (d.minimum)        lines.push(`💰 Mínimo: ${d.minimum}`);
        if (d.paymentMethods) lines.push(`💳 Pago: ${d.paymentMethods}`);
        if (lines.length) deliverySection = `## Entrega\n${lines.join('\n')}`;
      } catch {}
    }
    const paymentMode = (await db.getSetting(req.orgId, 'payment_mode')) || 'cod';
    const paymentInfo = await transferDetails.getTransferDetails(req.orgId);
    const botRules = (await db.getSetting(req.orgId, 'bot_improvement_rules')) || '';
    const currentSalesState = await salesStateContext(db, req.orgId);
    const storeCustomPrompt = [deliverySection, storeContext, extraPrompt, paymentInfo, botRules,
      paymentMode === 'cod' ? 'Pago al recibir. No generar enlaces de pago.' : 'Pago mediante enlace.', currentSalesState, holidayPrompt].filter(Boolean).join('\n\n---\n\n');

    // Convertir historial al formato interno del pipeline
    const convHistory = history.map(m => ({
      direction: m.role === 'user' ? 'inbound' : 'outbound',
      content:   m.content,
    }));
    const lastMessage = convHistory.at(-1);
    if (lastMessage?.direction !== 'inbound' || lastMessage.content !== message) convHistory.push({ direction: 'inbound', content: message });

    let response, agentType, newState = pipelineState, newOrderDraft = { ...orderDraft };

    // ── Agente de órdenes (recopilando datos) ─────────────────────
    if (pipelineState === 'collecting_order') {
      newOrderDraft = await ordersAgent.extractOrderData(convHistory, orderDraft);
      const priced = quantityPricing.withShipping(pricing.priceItems(newOrderDraft.items || [], products, holidayPricing), await quantityPricing.loadShipping(db, req.orgId));
      const issue = checkout.catalogIssue(priced, products);
      const salesEnabled = (await db.getSetting(req.orgId, 'bot_sales_enabled')) !== 'false';
      const ready = ordersAgent.hasRequiredData(newOrderDraft);
      const confirmed = ordersAgent.isOrderConfirmed('', message, newOrderDraft)
        && checkout.matchesReview(orderDraft, newOrderDraft, priced, convHistory);
      if (!salesEnabled || issue) {
        delete newOrderDraft._reviewed_order;
        response = !salesEnabled ? 'Las ventas están pendientes de habilitación por la tienda. El bot todavía no puede crear ni confirmar pedidos.' : issue;
        newState = 'collecting_order';
      } else if (confirmed && ready) {
        const payMsg = paymentMode === 'cod'
          ? 'confirmaría el pedido con despacho por pagar (sin link de pago).'
          : 'generaría el link de pago de Shopify y lo enviaría al cliente.';
        response = `✅ Modo prueba — pedido no guardado ni enviado por WhatsApp.\n\nEl cierre superó la validación del carrito y la confirmación. En producción, el bot ${payMsg}\n\n${pricing.summaryBlock(priced)}\n👤 ${newOrderDraft.customer_name}\n📍 ${newOrderDraft.address}, ${newOrderDraft.city}`;
        newState = 'test_complete';
      } else if (ready) {
        newOrderDraft._reviewed_order = checkout.signature(newOrderDraft, priced);
        response = checkout.reviewReply(newOrderDraft, priced);
        newState = 'collecting_order';
      } else {
        const agentResponse = await ordersAgent.generateOrderResponse(convHistory, message, newOrderDraft, productosTexto, pricing.pricingContext(priced), storeCustomPrompt);
        response = agentResponse.includes('ORDEN_CONFIRMADA') || ordersAgent.claimsRegistered(agentResponse)
          ? `Para continuar necesito: ${ordersAgent.missingFields(newOrderDraft).join(', ')}.`
          : agentResponse;
        newState = 'collecting_order';
      }
      agentType = 'orders';

    // ── Agente de ventas + orquestador ───────────────────────────
    } else {
      const { intent } = await orchestrator.classifyIntent(message, convHistory, pipelineState);
      const boxQuote = holidayBoxes.length && !require('../services/promotion-context').isFuturePromotionQuestion(message)
        ? require('../services/egg-box-price-menu').boxPriceReply(message, products, holidayPricing, {}, holidayTrays, new Set(['boxes']))
        : null;
      const salesResponse = boxQuote || await salesAgent.generateSalesResponse(convHistory, message, productosTexto, storeCustomPrompt);
      response  = salesResponse;
      agentType = 'sales';
      newState  = intent === 'wants_to_order' || salesAgent.isReadyToOrder(salesResponse) ? 'collecting_order' : pipelineState;
    }

    response = await enforceSalesState(db, req.orgId, response);
    res.json({ response, agentType, newState, orderDraft: newOrderDraft });
  } catch (err) {
    console.error('[TestBot]', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/settings/sync-products
 * Descarga el catálogo completo desde Shopify y lo devuelve (no cachea en DB).
 */
router.post('/sync-products', async (req, res) => {
  try {
    const ds = await db.getPrimaryDataSource(req.orgId);
    const { shop, token } = shopifyApi.credentialsFrom(ds);

    const products = await shopifyApi.getAllProducts(shop, token);
    res.json({ success: true, message: `${products.length} productos sincronizados`, data: { count: products.length } });
  } catch (err) {
    console.error('[Settings] Error sincronizando productos:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/settings/products
 * Devuelve el catálogo de productos directo desde Shopify.
 */
router.get('/products', async (req, res) => {
  try {
    const ds = await db.getPrimaryDataSource(req.orgId);
    const { shop, token } = shopifyApi.credentialsFrom(ds);

    const result = await shopifyApi.getProducts(shop, token, { limit: 250 });
    res.json({
      success: true,
      data:    result.products || [],
      total:   result.total   || 0,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/settings/whatsapp
 * Devuelve la config actual de WhatsApp (tokens enmascarados para seguridad)
 */
router.get('/whatsapp', async (req, res) => {
  try {
    const wc = await db.getWhatsappConfig(req.orgId);
    if (!wc) return res.json({ success: true, data: null });

    const mask = (v) => v ? v.slice(0, 6) + '••••••' + v.slice(-4) : null;

    res.json({
      success: true,
      data: {
        provider:           wc.provider || 'meta',
        // Meta
        phoneNumberId:      wc.phone_number_id       || '',
        businessAccountId:  wc.business_account_id   || '',
        accessToken:        mask(wc.access_token),
        webhookVerifyToken: mask(wc.webhook_verify_token),
        webhookBaseUrl:     (process.env.CRM_PUBLIC_URL || process.env.PUBLIC_URL || process.env.BACKEND_URL || '').replace(/\/$/, ''),
        // Twilio
        twilioAccountSid:   mask(wc.twilio_account_sid),
        twilioAuthToken:    mask(wc.twilio_auth_token),
        twilioPhoneNumber:  wc.twilio_phone_number    || '',
        // Kapso
        kapsoApiKey:        mask(wc.kapso_api_key),
        webhookSecret:      mask(wc.webhook_secret),
        displayPhoneNumber:  wc.display_phone_number || '',
        // Estado
        status:             wc.status || 'pending',
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/** Guarda solo el teléfono visible del número oficial, sin tocar credenciales. */
router.patch('/whatsapp/display-phone', async (req, res) => {
  try {
    const phone = String(req.body?.displayPhoneNumber || '').replace(/[^0-9]/g, '');
    if (phone && (phone.length < 8 || phone.length > 15)) {
      return res.status(400).json({ success: false, error: 'Ingresa un número válido con código de país' });
    }
    const result = await db.getPool().query(
      `UPDATE whatsapp_configs SET display_phone_number = $1
        WHERE organization_id = $2 RETURNING display_phone_number`,
      [phone || null, req.orgId]
    );
    if (!result.rowCount) return res.status(404).json({ success: false, error: 'WhatsApp oficial no está configurado' });
    res.json({ success: true, data: { displayPhoneNumber: result.rows[0].display_phone_number } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/** Todos los números disponibles: oficial (Kapso/Meta/Twilio) + Evolution. */
router.get('/whatsapp/channels', async (req, res) => {
  try {
    const [evolutionChannels, official] = await Promise.all([
      evolutionConnection.refreshedChannels(req.orgId),
      db.getWhatsappConfig(req.orgId),
    ]);
    const channels = [];
    if (official?.status === 'connected') {
      channels.push({
        id: 'official',
        provider: official.provider || 'meta',
        name: official.provider === 'kapso' ? 'WhatsApp Oficial (Kapso)' : 'WhatsApp Oficial',
        phone_number: official.display_phone_number || official.twilio_phone_number || null,
        phone_number_id: official.phone_number_id || null,
        status: official.status,
        is_default: evolutionChannels.length === 0,
      });
    }
    channels.push(...evolutionChannels);
    res.json({ success: true, data: channels });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const validEvolutionPhone = number => /^[1-9]\d{7,14}$/.test(number);
const evolutionPairingCode = data => {
  const code = data?.pairingCode ?? data?.qrcode?.pairingCode;
  return typeof code === 'string' && /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/i.test(code) ? code : null;
};

router.post('/whatsapp/channels', async (req, res) => {
  try {
    const {
      name, phoneNumber, evolutionApiUrl, evolutionApiKey,
      evolutionInstance, isDefault = false, pairingMethod,
    } = req.body;
    const phone = phoneNumber ? db.normalizePhone(phoneNumber) : '';
    const byCode = pairingMethod === 'code';
    if (byCode && !validEvolutionPhone(phone)) {
      return res.status(400).json({ success: false, error: 'Ingresa un número con código de país para vincular por código.' });
    }
    const pairingOptions = byCode ? { number: phone } : undefined;
    const channelApiKey = typeof evolutionApiKey === 'string' ? evolutionApiKey.trim() : '';
    if (!name?.trim() || !evolutionApiUrl?.trim() || !evolutionInstance?.trim()) {
      return res.status(400).json({ success: false, error: 'Nombre, URL e instancia son obligatorios' });
    }
    if (!channelApiKey && !process.env.EVOLUTION_API_KEY) {
      return res.status(400).json({ success: false, error: 'Falta la API Key de Evolution en el servidor' });
    }
    let parsedUrl;
    try { parsedUrl = new URL(evolutionApiUrl); } catch { return res.status(400).json({ success: false, error: 'La URL de Evolution no es válida' }); }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return res.status(400).json({ success: false, error: 'Evolution debe usar una URL HTTP o HTTPS' });
    }

    const webhookToken = crypto.randomBytes(24).toString('hex');
    const config = {
      provider: 'evolution',
      evolution_api_url: parsedUrl.toString().replace(/\/$/, ''),
      evolution_api_key: channelApiKey || null,
      evolution_instance: evolutionInstance.trim(),
    };
    let connection = null;
    let qr = null;
    try {
      connection = await evolution.getConnectionState(config);
    } catch (stateError) {
      if (stateError.response?.status === 404) {
        const created = await evolution.createInstance(config, pairingOptions);
        qr = created?.qrcode || created;
      } else {
        throw stateError;
      }
    }

    const state = evolution.normalizeConnectionState(connection);
    const channel = await db.createWhatsappChannel(req.orgId, {
      name: name.trim(),
      phoneNumber: phoneNumber ? phone : null,
      evolutionApiUrl: config.evolution_api_url,
      evolutionApiKey: config.evolution_api_key,
      evolutionInstance: config.evolution_instance,
      webhookToken,
      status: state,
      isDefault,
    });

    const publicUrl = process.env.CRM_PUBLIC_URL || process.env.PUBLIC_URL || process.env.BACKEND_URL;
    let webhookWarning = null;
    if (publicUrl) {
      const webhookUrl = `${publicUrl.replace(/\/$/, '')}/evolution-webhook/${req.orgId}/${channel.id}/${webhookToken}`;
      try { await evolution.configureWebhook(config, webhookUrl); }
      catch (err) { webhookWarning = `Canal guardado, pero no se pudo registrar el webhook: ${err.response?.data?.message || err.message}`; }
    } else {
      webhookWarning = 'Canal guardado, pero falta CRM_PUBLIC_URL para registrar el webhook.';
    }

    if (!qr && state !== 'connected') {
      try { qr = await evolution.getConnectQr(config, pairingOptions); } catch { /* se puede solicitar luego */ }
    }
    const { evolution_api_key, webhook_token, ...publicChannel } = channel;
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: { channel: publicChannel, qr: byCode ? null : qr,
      pairingCode: byCode ? evolutionPairingCode(qr) : null, state }, warning: webhookWarning });
  } catch (err) {
    const detail = err.response?.data?.response?.message || err.response?.data?.message || err.message;
    res.status(502).json({ success: false, error: detail });
  }
});

router.get('/whatsapp/channels/:id/qr', async (req, res) => {
  try {
    const { channel, state, warning } = await evolutionConnection.refreshChannel(req.orgId, Number(req.params.id), { force: true });
    const qr = state === 'connected' ? null : await evolution.getConnectQr(channel);
    res.json({ success: true, data: { state, qr }, warning });
  } catch (err) {
    res.status(err.status || 502).json({ success: false, error: 'No se pudo comprobar o vincular el canal Evolution. Reintenta.' });
  }
});

router.post('/whatsapp/channels/:id/pairing-code', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { channel, state, warning } = await evolutionConnection.refreshChannel(req.orgId, Number(req.params.id), { force: true });
    if (state === 'connected') return res.json({ success: true, data: { state }, warning });
    const number = db.normalizePhone(channel.phone_number || req.body?.phoneNumber);
    if (!validEvolutionPhone(number)) {
      return res.status(400).json({ success: false, error: 'Ingresa un número con código de país para vincular por código.' });
    }
    const result = await evolution.getConnectQr(channel, { number });
    if (evolution.normalizeConnectionState(result) === 'connected') {
      return res.json({ success: true, data: { state: 'connected' } });
    }
    const pairingCode = evolutionPairingCode(result);
    if (!pairingCode) {
      const error = state === 'connecting'
        ? 'Evolution tiene un intento de vinculación en curso. Si abriste un QR, espera a que expire y vuelve a pedir el código.'
        : 'Evolution aún no devolvió un código. Espera unos segundos y vuelve a intentarlo.';
      return res.status(409).json({ success: false, error });
    }
    res.json({ success: true, data: { state, pairingCode } });
  } catch (err) {
    res.status(err.status || 502).json({ success: false, error: 'No se pudo generar el código de Evolution. Reintenta.' });
  }
});

/** Consulta liviana para que la pantalla detecte el QR completado sin pedir otro QR. */
router.get('/whatsapp/channels/:id/status', async (req, res) => {
  try {
    const { channel, state, warning, checkedAt } = await evolutionConnection.refreshChannel(req.orgId, Number(req.params.id));
    const { evolution_api_key, webhook_token, ...publicChannel } = channel;
    res.json({ success: true, data: { channel: publicChannel, state, checkedAt }, warning });
  } catch (err) {
    res.status(err.status || 502).json({ success: false, error: err.message });
  }
});

router.patch('/whatsapp/channels/:id/default', async (req, res) => {
  try {
    const channel = await db.setDefaultWhatsappChannel(req.orgId, Number(req.params.id));
    if (!channel) return res.status(404).json({ success: false, error: 'Canal no encontrado' });
    if (channel.assigned_user_id) return res.status(409).json({ success: false, error: 'Gestiona este WhatsApp desde Equipo' });
    res.json({ success: true, data: channel });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/settings/whatsapp/debug
 * Diagnóstico: qué hay guardado en DB y qué env vars están presentes.
 * No devuelve secretos completos, solo indica si están presentes (true/false).
 */
router.get('/whatsapp/debug', requireAuth, async (req, res) => {
  const wc = await db.getWhatsappConfig(req.orgId);
  res.json({
    db: {
      provider:         wc?.provider          || null,
      phone_number_id:  wc?.phone_number_id   || null,
      kapso_api_key:    wc?.kapso_api_key     ? `${wc.kapso_api_key.slice(0, 8)}...` : null,
      kapso_customer_id: wc?.kapso_customer_id || null,
      webhook_secret:   wc?.webhook_secret    ? '(configurado)' : null,
      status:           wc?.status            || null,
    },
    env: {
      KAPSO_API_KEY:   process.env.KAPSO_API_KEY  ? `${process.env.KAPSO_API_KEY.slice(0, 8)}...` : null,
      PUBLIC_URL:      process.env.PUBLIC_URL     || null,
      FRONTEND_URL:    process.env.FRONTEND_URL   || null,
    },
    effective: {
      apiKeySource: wc?.kapso_api_key ? 'db (org)' : process.env.KAPSO_API_KEY ? 'env (platform)' : 'NINGUNA ❌',
      webhookUrl:   `${process.env.PUBLIC_URL || process.env.BACKEND_URL || '???'}/kapso-webhook`,
      canSend:      !!(wc?.phone_number_id && (wc?.kapso_api_key || process.env.KAPSO_API_KEY)),
    },
  });
});

/**
 * GET /api/settings/whatsapp/test
 * Verifica que la config guardada es válida haciendo una llamada real a la API
 */
router.get('/whatsapp/test', async (req, res) => {
  try {
    const wc = await db.getWhatsappConfig(req.orgId);
    if (!wc) return res.json({ success: false, error: 'No hay configuración de WhatsApp guardada' });

    if (wc.provider === 'twilio') {
      const axios = require('axios');
      const sid   = wc.twilio_account_sid;
      const token = wc.twilio_auth_token;
      if (!sid || !token) return res.json({ success: false, error: 'Faltan credenciales de Twilio en la DB' });
      await axios.get(`https://api.twilio.com/2010-04-01/Accounts/${sid}.json`, {
        auth: { username: sid, password: token }, timeout: 8000,
      });
      res.json({ success: true, message: `Twilio OK · Cuenta ${sid.slice(0,10)}...` });

    } else if (wc.provider === 'kapso') {
      const axios   = require('axios');
      const apiKey  = wc.kapso_api_key || process.env.KAPSO_API_KEY;
      const phoneId = wc.phone_number_id;
      if (!phoneId) return res.json({ success: false, error: 'Falta Phone Number ID. Reconecta WhatsApp con Kapso.' });
      if (!apiKey)  return res.json({ success: false, error: 'No hay Kapso API Key. Agrega KAPSO_API_KEY en Railway o reconecta.' });

      // Verificar API key consultando el perfil del número vía Kapso
      try {
        const r = await axios.get(
          `https://api.kapso.ai/meta/whatsapp/v24.0/${phoneId}/whatsapp_business_profile`,
          { headers: { 'X-API-Key': apiKey }, timeout: 8000 }
        );
        const profile = r.data?.data?.[0] || {};
        const display = profile?.about || phoneId;
        res.json({ success: true, message: `Kapso ✅ conectado · Phone ID: ${phoneId}` });
      } catch (kapsoErr) {
        const status  = kapsoErr.response?.status;
        const detail  = kapsoErr.response?.data?.error?.message || kapsoErr.message;
        // 401 = API key inválida, otros = puede ser config de Meta pero key OK
        if (status === 401) {
          return res.json({ success: false, error: `API Key inválida: ${detail}` });
        }
        // Si la key es válida pero el número tiene restricciones, igual está conectado
        res.json({ success: true, message: `Kapso conectado · Phone ID: ${phoneId} (status ${status || 'OK'})` });
      }
      return;

    } else {
      const axios = require('axios');
      const phoneId = wc.phone_number_id;
      const token   = wc.access_token;
      if (!phoneId || !token) return res.json({ success: false, error: 'Faltan Phone Number ID o Access Token en la DB' });
      const r = await axios.get(`${require('../services/meta-platform').GRAPH_URL}/${phoneId}`, {
        headers: { Authorization: `Bearer ${token}` }, timeout: 8000,
      });
      const name = r.data?.verified_name || r.data?.display_phone_number || phoneId;
      res.json({ success: true, message: `Meta WhatsApp OK · ${name}` });
    }
  } catch (err) {
    const detail = err.response?.data?.error?.message || err.response?.data?.message || err.message;
    res.json({ success: false, error: detail });
  }
});

/**
 * PUT /api/settings/whatsapp
 * Actualiza la config de WhatsApp/Twilio
 */
router.put('/whatsapp', async (req, res) => {
  try {
    const { provider = 'meta' } = req.body;
    if (!['meta', 'kapso', 'twilio'].includes(provider)) return res.status(400).json({ success: false, error: 'Proveedor inválido' });

    if (provider === 'twilio') {
      const { twilioAccountSid, twilioAuthToken, twilioPhoneNumber } = req.body;
      if (!twilioAccountSid || !twilioAuthToken || !twilioPhoneNumber) {
        return res.status(400).json({ success: false, error: 'Twilio requiere Account SID, Auth Token y número de teléfono' });
      }
      await db.upsertWhatsappConfig(req.orgId, {
        provider: 'twilio',
        twilioAccountSid, twilioAuthToken, twilioPhoneNumber,
        status: 'connected',
      });
    } else if (provider === 'kapso') {
      const { kapsoApiKey, phoneNumberId, webhookSecret, businessAccountId, displayPhoneNumber } = req.body;
      if (!kapsoApiKey || !phoneNumberId) {
        return res.status(400).json({ success: false, error: 'Kapso requiere API Key y Phone Number ID' });
      }
      await db.upsertWhatsappConfig(req.orgId, {
        provider: 'kapso',
        phoneNumberId, kapsoApiKey,
        businessAccountId: businessAccountId || null,  // WABA ID para templates
        webhookSecret: webhookSecret || null,
        displayPhoneNumber: displayPhoneNumber || null,
        status: 'connected',
      });
    } else {
      const { phoneNumberId, businessAccountId, accessToken, webhookVerifyToken } = req.body;
      if (!phoneNumberId || !accessToken || !webhookVerifyToken) {
        return res.status(400).json({ success: false, error: 'Meta requiere Phone Number ID, Access Token y Webhook Verify Token' });
      }
      await require('../services/meta-whatsapp-connection').activate(req.orgId, {
        phoneNumberId, businessAccountId, accessToken, webhookVerifyToken,
      });
    }

    res.json({ success: true, message: `WhatsApp (${provider}) actualizado correctamente` });
  } catch (err) {
    res.status(err.status || 502).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/settings/kapso/reregister-webhook
 * Re-registra el webhook de Kapso apuntando al backend actual (PUBLIC_URL).
 * Útil cuando el webhook no se registró durante el setup o apuntaba a una URL antigua.
 */
router.post('/kapso/reregister-webhook', async (req, res) => {
  try {
    const wc = await db.getWhatsappConfig(req.orgId);
    if (!wc || wc.provider !== 'kapso') {
      return res.status(400).json({ success: false, error: 'WhatsApp no está configurado con Kapso' });
    }

    const phoneNumberId = wc.phone_number_id;
    if (!phoneNumberId) {
      return res.status(400).json({ success: false, error: 'No hay phone_number_id guardado. Reconecta WhatsApp desde el asistente.' });
    }

    if (!process.env.KAPSO_API_KEY) {
      return res.status(400).json({ success: false, error: 'KAPSO_API_KEY no configurada en las variables de entorno de Railway.' });
    }

    const backendUrl = process.env.PUBLIC_URL || process.env.BACKEND_URL;
    if (!backendUrl) {
      return res.status(400).json({
        success: false,
        error: 'PUBLIC_URL no configurada en Railway. Agrégala en Variables → PUBLIC_URL = https://whatsapp-crm-api-production-f804.up.railway.app',
      });
    }

    const webhookUrl = `${backendUrl}/kapso-webhook`;
    const result = await kapsoPlatform.registerNumberWebhook(phoneNumberId, webhookUrl);

    // Guardar el nuevo secret en DB
    if (result.generatedSecret) {
      await db.upsertWhatsappConfig(req.orgId, {
        provider:           'kapso',
        phoneNumberId,
        businessAccountId:  wc.business_account_id || null,
        kapsoCustomerId:    wc.kapso_customer_id    || null,
        kapsoApiKey:        wc.kapso_api_key        || null,
        webhookSecret:      result.generatedSecret,
      });
    }

    console.log(`[Settings] ✅ Webhook re-registrado → ${webhookUrl} (phone_number_id: ${phoneNumberId})`);

    res.json({
      success: true,
      message: `✅ Webhook registrado correctamente`,
      data: { webhookUrl, phoneNumberId, webhookId: result.id },
    });
  } catch (err) {
    const detail = err.response?.data?.error || err.response?.data?.message || err.message;
    console.error('[Settings] Error re-registrando webhook:', detail);
    res.status(500).json({ success: false, error: detail });
  }
});

/* ─── Store Context ─────────────────────────────────────────────────────── */

router.get('/store-context', async (req, res) => {
  try {
    const orgId = req.orgId;
    const savedContext = await db.getSetting(orgId, 'store_context');
    if (savedContext) {
      return res.json({ success: true, context: savedContext, fromDb: true });
    }
    const ds = await db.getPrimaryDataSource(orgId);
    if (!ds) return res.json({ success: true, context: '', fromDb: false });
    const { shop, token } = shopifyApi.credentialsFrom(ds);
    const org = await db.getOrgById(orgId);
    const orgName = org?.name || shop.replace('.myshopify.com', '').replace(/-/g, ' ');
    const context = await shopifyApi.buildFullStoreContext(shop, token, orgName);
    if (context) await db.setSetting(orgId, 'store_context', context);
    return res.json({ success: true, context: context || '', fromDb: false });
  } catch (err) {
    console.error('[settings/store-context]', err.message);
    res.json({ success: false, context: '' });
  }
});

router.post('/store-context', async (req, res) => {
  try {
    const { context } = req.body;
    if (typeof context !== 'string') return res.status(400).json({ success: false, error: 'context requerido' });
    await db.setSetting(req.orgId, 'store_context', context.trim());
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/store-context/sync', async (req, res) => {
  try {
    const orgId = req.orgId;
    const ds = await db.getPrimaryDataSource(orgId);
    if (!ds) return res.status(400).json({ success: false, error: 'Shopify no conectado' });
    const { shop, token } = shopifyApi.credentialsFrom(ds);
    const org = await db.getOrgById(orgId);
    const orgName = org?.name || shop.replace('.myshopify.com', '').replace(/-/g, ' ');
    const context = await shopifyApi.buildFullStoreContext(shop, token, orgName);
    await db.setSetting(orgId, 'store_context', context);
    res.json({ success: true, context });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─── Delivery Info ──────────────────────────────────────────────────────── */

router.get('/delivery-info', async (req, res) => {
  try {
    const raw = await db.getSetting(req.orgId, 'delivery_info');
    const info = raw ? JSON.parse(raw) : {};
    res.json({ success: true, info });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/delivery-info', async (req, res) => {
  try {
    // Son condiciones comerciales del bot. No concede acceso a rutas ni a
    // conductores del módulo logístico.
    if (!await commercial.permitted(req.orgId, 'sales_ai') && !await commercial.permitted(req.orgId, 'delivery')) {
      return res.status(403).json({ error: 'Necesitas Ventas con IA o Reparto para configurar las condiciones de entrega' });
    }
    const { schedule = '', zone = '', minimum = '', paymentMethods = '', cutoffTime } = req.body;
    if ([schedule, zone, minimum, paymentMethods].some(value => typeof value !== 'string' || value.length > 2000)) {
      return res.status(400).json({ error: 'Las condiciones de entrega deben ser textos de hasta 2000 caracteres' });
    }
    if (cutoffTime != null && (typeof cutoffTime !== 'string' || (cutoffTime !== '' && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(cutoffTime)))) return res.status(400).json({ error: 'Hora límite inválida' });
    const previousRaw = await db.getSetting(req.orgId, 'delivery_info');
    const previous = previousRaw ? JSON.parse(previousRaw) : {};
    await db.setSetting(req.orgId, 'delivery_info', JSON.stringify({ schedule, zone, minimum, paymentMethods, cutoffTime: cutoffTime ?? previous.cutoffTime ?? '' }));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─── Cobranza por transferencia ──────────────────────────────────────────── */

router.get('/bot-readiness', async (req, res) => {
  try {
    const products = await require('../services/bot-catalog').loadBotCatalog(db, req.orgId);
    const raw = await db.getSetting(req.orgId, 'delivery_info');
    const delivery = raw ? JSON.parse(raw) : {};
    const warnings = [];
    if (!products.length) warnings.push('No hay productos activos en el catálogo del bot.');
    if (products.some(p => !(Number(p.priceMin) > 0))) warnings.push('Hay productos sin un precio válido.');
    if (products.some(p => p.inventoryQuantity == null || Number(p.inventoryQuantity) === -1)) warnings.push('Hay productos con stock sin límite. Revisa si corresponde o carga las cantidades disponibles.');
    if (products.length && products.every(p => p.inventoryQuantity != null && Number(p.inventoryQuantity) === 0)) warnings.push('No hay stock disponible.');
    if (!delivery.zone?.trim()) warnings.push('Faltan zonas y condiciones de costo del reparto.');
    if (!delivery.schedule?.trim()) warnings.push('Faltan días, horario y hora límite para pedir.');
    if (!delivery.cutoffTime) warnings.push('La hora límite de cierre automático todavía usa el valor general de 13:00.');
    if (!delivery.paymentMethods?.trim()) warnings.push('Faltan los medios de pago aceptados.');
    res.json({ success: true, activeProducts: products.length, warnings });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ─── Bodega / punto de partida de los repartos ───────────────────────────── */

router.get('/warehouse', async (req, res) => {
  try {
    const address = await db.getSetting(req.orgId, 'warehouse_address') || '';
    const lat     = parseFloat(await db.getSetting(req.orgId, 'warehouse_lat')) || null;
    const lng     = parseFloat(await db.getSetting(req.orgId, 'warehouse_lng')) || null;
    const radiusRaw = await db.getSetting(req.orgId, 'delivery_coverage_radius_km');
    const coveragePoints = dispatchCoverage.parsePoints(
      await db.getSetting(req.orgId, 'delivery_coverage_points')
    );
    const config = dispatchCoverage.coverageConfig({
      warehouse: { address, lat, lng },
      radiusKm: radiusRaw,
      points: coveragePoints,
    });
    res.json({
      success: true,
      warehouse: {
        address, lat, lng, geocoded: lat != null && lng != null,
        coverageRadiusKm: config.radiusKm,
        coverageEnabled: config.enabled,
        coveragePoints,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/warehouse', require('../middleware/commercial-access').requireSolution('delivery'), async (req, res) => {
  try {
    const address = (req.body?.address || '').trim();
    const radiusInput = req.body?.coverageRadiusKm;
    const radius = radiusInput === '' || radiusInput == null ? null : Number(radiusInput);
    if (radius !== null && (!Number.isFinite(radius) || radius < 1 || radius > 1000)) {
      return res.status(400).json({ success: false, error: 'El radio de cobertura debe estar entre 1 y 1000 km' });
    }
    const rawPoints = req.body?.coveragePoints == null ? [] : req.body.coveragePoints;
    if (!Array.isArray(rawPoints) || rawPoints.length > 20) {
      return res.status(400).json({ success: false, error: 'Puedes configurar hasta 20 puntos adicionales' });
    }
    const requestedPoints = rawPoints.map((point, index) => ({
      name: String(point?.name || `Punto ${index + 2}`).trim().slice(0, 80),
      address: String(point?.address || '').trim().slice(0, 300),
    })).filter(point => point.address);
    if (!address) {
      // Vaciar la bodega
      await db.setSetting(req.orgId, 'warehouse_address', '');
      await db.setSetting(req.orgId, 'warehouse_lat', '');
      await db.setSetting(req.orgId, 'warehouse_lng', '');
      await db.setSetting(req.orgId, 'delivery_coverage_radius_km', '');
      await db.setSetting(req.orgId, 'delivery_coverage_points', '[]');
      return res.json({ success: true, warehouse: { address: '', lat: null, lng: null, geocoded: false, coverageRadiusKm: null, coverageEnabled: false, coveragePoints: [] } });
    }

    await db.setSetting(req.orgId, 'warehouse_address', address);

    // Geocodificar la dirección de la bodega (una sola llamada, al guardar)
    let lat = null, lng = null;
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    const geocodingWarnings = new Set();
    const geocodingMessages = {
      REQUEST_DENIED: 'Google Maps rechazó el acceso para ubicar direcciones. Revisa la clave, las APIs habilitadas y la facturación de mapas.',
      OVER_QUERY_LIMIT: 'Google Maps alcanzó su límite de consultas. Revisa la cuota de mapas.',
      OVER_DAILY_LIMIT: 'Google Maps alcanzó su límite diario o requiere revisar su facturación.',
      ZERO_RESULTS: 'Google Maps no encontró la dirección. Agrega calle, número y comuna.',
    };
    async function geocodeAddress(value) {
      if (!apiKey) return { lat: null, lng: null };
      try {
        const { data } = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
          params: { address: value, key: apiKey, region: 'cl', language: 'es' },
          timeout: 8000,
        });
        const loc = data?.results?.[0]?.geometry?.location;
        if (loc && data.status === 'OK') return { lat: loc.lat, lng: loc.lng };
        geocodingWarnings.add(geocodingMessages[data?.status] || 'Google Maps no pudo resolver la ubicación. Revisa la dirección o inténtalo nuevamente.');
      } catch (e) {
        console.warn('[Settings/warehouse] geocode falló:', e.message);
        geocodingWarnings.add('No se pudo conectar con Google Maps. Inténtalo nuevamente.');
      }
      return { lat: null, lng: null };
    }
    ({ lat, lng } = await geocodeAddress(address));
    const coveragePoints = await Promise.all(requestedPoints.map(async point => {
      const coordinates = await geocodeAddress(point.address);
      return { ...point, ...coordinates, geocoded: dispatchCoverage.validPoint(coordinates) };
    }));
    await db.setSetting(req.orgId, 'warehouse_lat', lat != null ? String(lat) : '');
    await db.setSetting(req.orgId, 'warehouse_lng', lng != null ? String(lng) : '');
    await db.setSetting(req.orgId, 'delivery_coverage_radius_km', radius != null ? String(radius) : '');
    await db.setSetting(req.orgId, 'delivery_coverage_points', JSON.stringify(coveragePoints));

    const config = dispatchCoverage.coverageConfig({
      warehouse: { address, lat, lng }, radiusKm: radius, points: coveragePoints,
    });
    const unlocatedCount = coveragePoints.filter(point => !point.geocoded).length;
    const warningParts = [];
    if (lat == null) warningParts.push(apiKey ? 'No se pudo ubicar la bodega — revísala.' : 'Falta GOOGLE_MAPS_API_KEY: se guardó la dirección pero sin coordenadas.');
    if (unlocatedCount) warningParts.push(`${unlocatedCount} punto${unlocatedCount === 1 ? '' : 's'} adicional${unlocatedCount === 1 ? '' : 'es'} no se pudo ubicar.`);
    warningParts.push(...geocodingWarnings);

    res.json({
      success: true,
      warehouse: {
        address, lat, lng, geocoded: lat != null,
        coverageRadiusKm: config.radiusKm,
        coverageEnabled: config.enabled,
        coveragePoints,
      },
      warning: warningParts.join(' ') || null,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/transfer-details', async (req, res) => {
  try {
    res.json({ details: await transferDetails.getTransferDetails(req.orgId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/transfer-details', async (req, res) => {
  const { details } = req.body || {};
  if (typeof details !== 'string' || details.length > transferDetails.MAX_LENGTH) {
    return res.status(400).json({ error: `Ingresa un texto de hasta ${transferDetails.MAX_LENGTH} caracteres.` });
  }
  try {
    res.json({ details: await transferDetails.saveTransferDetails(req.orgId, details) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/charge-settings', async (req, res) => {
  try {
    const settings = await collection.getChargeSettings(req.orgId);
    res.json({ success: true, settings, defaultTemplate: collection.DEFAULT_TEMPLATE });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/charge-settings', require('../middleware/commercial-access').requireSolution('payments'), async (req, res) => {
  try {
    const { template, bankDetails, autoSendOnTransfer, waTemplate } = req.body;
    if (template !== undefined && typeof template !== 'string') {
      return res.status(400).json({ success: false, error: 'template debe ser texto' });
    }
    if (waTemplate !== undefined && waTemplate !== null && !/^[a-z0-9_]*$/.test(String(waTemplate).trim())) {
      return res.status(400).json({ success: false, error: 'El nombre del template de Meta solo admite minúsculas, números y guion bajo' });
    }
    if (waTemplate && String(waTemplate).trim() !== collection.CHARGE_TEMPLATE_NAME) {
      return res.status(400).json({ success: false, error: `Ese template no identifica pedido, fecha y monto. Usa ${collection.CHARGE_TEMPLATE_NAME}.` });
    }
    let settings = await collection.saveChargeSettings(req.orgId, {
      template,
      bankDetails,
      autoSendOnTransfer: autoSendOnTransfer === undefined ? undefined : !!autoSendOnTransfer,
      waTemplate: waTemplate === undefined ? undefined : String(waTemplate || '').trim(),
    });

    // Al ACTIVAR el envío automático, mandar el template a aprobación de Meta
    // de inmediato si todavía no existe. Así el cobro fuera de 24 h queda
    // operativo apenas Meta apruebe, sin pasos extra.
    let templateSubmission = null;
    if (autoSendOnTransfer === true && !settings.waTemplate) {
      templateSubmission = await collection.submitChargeTemplate(req.orgId).catch(e => ({ ok: false, error: e.message }));
      settings = await collection.getChargeSettings(req.orgId);
    }
    res.json({ success: true, settings, templateSubmission });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Crear/enviar a aprobación el template de cobranza (botón en la pestaña Cobranza)
router.post('/charge-settings/template', require('../middleware/commercial-access').requireSolution('payments'), async (req, res) => {
  try {
    const r = await collection.submitChargeTemplate(req.orgId, { resubmit: !!req.body?.resubmit });
    if (!r.ok) return res.status(400).json({ success: false, error: r.error });
    const settings = await collection.getChargeSettings(req.orgId);
    res.json({ success: true, ...r, settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.response?.data ? JSON.stringify(err.response.data) : err.message });
  }
});

// Consultar en Meta el estado del template de cobranza
router.get('/charge-settings/template-status', async (req, res) => {
  try {
    const r = await collection.fetchTemplateStatus(req.orgId);
    if (!r.ok) return res.status(400).json({ success: false, error: r.error });
    res.json({ success: true, ...r });
  } catch (err) {
    res.status(500).json({ success: false, error: err.response?.data ? JSON.stringify(err.response.data) : err.message });
  }
});

module.exports = router;
