const { installmentTotal, transferAmount } = require('../services/order-installments');
const { Pool } = require('pg');
const { saveMissingCustomerLocation } = require('../services/customer-delivery-location');
const { withAttentionState } = require('../services/conversation-attention');
const salesClosing = require('../services/sales-closing');
const { qualifyLead } = require('../services/lead-qualification');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

async function query(sql, params = []) {
  const { rows } = await pool.query(sql, params);
  return rows;
}

async function queryOne(sql, params = []) {
  const { rows } = await pool.query(sql, params);
  return rows[0] || null;
}

function getPool() {
  return pool;
}

// ─── ORGANIZATIONS ────────────────────────────────────────────────

async function createOrganization({ name, slug }) {
  return queryOne(
    `INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING *`,
    [name, slug]
  );
}

async function getOrgById(id) {
  return queryOne('SELECT * FROM organizations WHERE id = $1', [id]);
}

async function markSetupDone(orgId) {
  await pool.query('UPDATE organizations SET setup_done = 1 WHERE id = $1', [orgId]);
}

// ─── USERS / AUTH ─────────────────────────────────────────────────

async function createUser({ organizationId, email, passwordHash, name, role = 'owner' }) {
  return queryOne(
    `INSERT INTO users (organization_id, email, password_hash, name, role)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, organization_id, email, name, role, created_at`,
    [organizationId, email, passwordHash, name, role]
  );
}

async function getUserByEmail(email) {
  return queryOne('SELECT * FROM users WHERE email = $1', [email]);
}

// Todas las cuentas activas con ese correo (una por empresa).
async function getUsersByEmail(email) {
  return query('SELECT * FROM users WHERE email = $1 AND merged_into_user_id IS NULL ORDER BY id', [email]);
}

async function getUserByEmailInOrg(email, organizationId) {
  return queryOne('SELECT * FROM users WHERE email = $1 AND organization_id = $2', [email, organizationId]);
}

async function getUserById(id) {
  return queryOne(
    'SELECT id, organization_id, email, name, role, auth_version FROM users WHERE id = $1 AND merged_into_user_id IS NULL',
    [id]
  );
}

async function listOrgUsers(orgId) {
  return query(
    `SELECT id, email, name, role, whatsapp_phone, wa_notifications, created_at
     FROM users
     WHERE organization_id = $1 AND merged_into_user_id IS NULL
     ORDER BY created_at ASC`,
    [orgId]
  );
}

async function getUserByWhatsappPhone(orgId, phone) {
  const normalized = normalizePhone(phone);
  const result = await query(
    `SELECT id, organization_id, email, name, role, whatsapp_phone, wa_notifications
     FROM users
     WHERE organization_id = $1 AND merged_into_user_id IS NULL
       AND (whatsapp_phone = $2 OR whatsapp_phone = $3)`,
    [orgId, phone, normalized]
  );
  return result[0] || null;
}

async function updateUserWaPhone(userId, orgId, waPhone) {
  return queryOne(
    `UPDATE users SET whatsapp_phone = $1 WHERE id = $2 AND organization_id = $3 AND role <> 'owner'
     RETURNING id, email, name, role, whatsapp_phone, wa_notifications`,
    [waPhone || null, userId, orgId]
  );
}

async function updateUserNotifications(userId, orgId, notifications) {
  return queryOne(
    `UPDATE users SET wa_notifications = $1 WHERE id = $2 AND organization_id = $3
     RETURNING id, email, name, role, whatsapp_phone, wa_notifications`,
    [JSON.stringify(notifications), userId, orgId]
  );
}

async function getAgentsWithNotification(orgId, notifKey) {
  return query(
    `SELECT id, name, email, whatsapp_phone, wa_notifications
     FROM users
     WHERE organization_id = $1
       AND whatsapp_phone IS NOT NULL
       AND whatsapp_phone <> ''
       AND merged_into_user_id IS NULL
       AND (wa_notifications->>'${notifKey}')::boolean = true`,
    [orgId]
  );
}

/**
 * Registra que un miembro del equipo escribió al número (reabre su ventana de
 * 24h). Se llama en el webhook con el teléfono del remitente: si coincide con el
 * whatsapp_phone de algún usuario, actualiza su wa_last_inbound y limpia el aviso
 * de cierre. Para clientes no coincide con nadie y no hace nada.
 */
async function touchUserWaWindow(orgId, phone) {
  if (!phone) return;
  return query(
    `UPDATE users
        SET wa_last_inbound = NOW(), wa_window_warned = NULL,
            wa_window_closed_notified = NULL
      WHERE organization_id = $1
        AND whatsapp_phone IS NOT NULL AND whatsapp_phone <> ''
        AND regexp_replace(whatsapp_phone, '[^0-9]', '', 'g') = regexp_replace($2, '[^0-9]', '', 'g')`,
    [orgId, phone]
  );
}

async function updateUserRole(userId, orgId, role) {
  return queryOne(
    `UPDATE users SET role = $1, auth_version = auth_version + 1
     WHERE id = $2 AND organization_id = $3
     RETURNING id, email, name, role`,
    [role, userId, orgId]
  );
}

async function deleteOrgUser(userId, orgId) {
  const result = await pool.query(
    "DELETE FROM users WHERE id = $1 AND organization_id = $2 AND role <> 'owner'",
    [userId, orgId]
  );
  return result.rowCount > 0;
}

// ─── WHATSAPP CONFIG ──────────────────────────────────────────────

async function upsertWhatsappConfig(orgId, config) {
  await pool.query(
    `INSERT INTO whatsapp_configs (
      organization_id, provider,
      phone_number_id, business_account_id, access_token, webhook_verify_token,
      twilio_account_sid, twilio_auth_token, twilio_phone_number,
      kapso_api_key, webhook_secret, kapso_customer_id,
      evolution_api_url, evolution_api_key, evolution_instance, evolution_webhook_token,
      display_phone_number,
      status
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'connected')
    ON CONFLICT(organization_id) DO UPDATE SET
      provider              = EXCLUDED.provider,
      phone_number_id       = EXCLUDED.phone_number_id,
      business_account_id   = EXCLUDED.business_account_id,
      access_token          = EXCLUDED.access_token,
      webhook_verify_token  = EXCLUDED.webhook_verify_token,
      twilio_account_sid    = EXCLUDED.twilio_account_sid,
      twilio_auth_token     = EXCLUDED.twilio_auth_token,
      twilio_phone_number   = EXCLUDED.twilio_phone_number,
      kapso_api_key         = EXCLUDED.kapso_api_key,
      webhook_secret        = EXCLUDED.webhook_secret,
      kapso_customer_id     = EXCLUDED.kapso_customer_id,
      evolution_api_url       = EXCLUDED.evolution_api_url,
      evolution_api_key       = EXCLUDED.evolution_api_key,
      evolution_instance      = EXCLUDED.evolution_instance,
      evolution_webhook_token = EXCLUDED.evolution_webhook_token,
      display_phone_number     = COALESCE(EXCLUDED.display_phone_number, whatsapp_configs.display_phone_number),
      status                = 'connected'`,
    [
      orgId,
      config.provider            || 'meta',
      config.phoneNumberId       || null,
      config.businessAccountId   || null,
      config.accessToken         || null,
      config.webhookVerifyToken  || null,
      config.twilioAccountSid    || null,
      config.twilioAuthToken     || null,
      config.twilioPhoneNumber   || null,
      config.kapsoApiKey         || null,
      config.webhookSecret       || null,
      config.kapsoCustomerId     || null,
      config.evolutionApiUrl       || null,
      config.evolutionApiKey       || null,
      config.evolutionInstance     || null,
      config.evolutionWebhookToken || null,
      config.displayPhoneNumber     || null,
    ]
  );
}

async function getWhatsappConfig(orgId) {
  return queryOne('SELECT * FROM whatsapp_configs WHERE organization_id = $1', [orgId]);
}

async function getOrgByWebhookToken(token) {
  const wc = await queryOne('SELECT * FROM whatsapp_configs WHERE webhook_verify_token = $1', [token]);
  if (!wc) return null;
  const org = await getOrgById(wc.organization_id);
  return { org, whatsappConfig: wc };
}

async function getOrgByPhoneNumberId(phoneNumberId) {
  const wc = await queryOne('SELECT * FROM whatsapp_configs WHERE phone_number_id = $1', [phoneNumberId]);
  if (!wc) return null;
  const org = await getOrgById(wc.organization_id);
  return { org, whatsappConfig: wc };
}

async function getOrgByTwilioNumber(twilioPhoneNumber) {
  const wc = await queryOne('SELECT * FROM whatsapp_configs WHERE twilio_phone_number = $1', [twilioPhoneNumber]);
  if (!wc) return null;
  const org = await getOrgById(wc.organization_id);
  return { org, whatsappConfig: wc };
}

async function createWhatsappChannel(orgId, channel) {
  return getPool().connect().then(async client => {
    try {
      await client.query('BEGIN');
      const reserved = await client.query('SELECT assigned_user_id FROM whatsapp_channels WHERE organization_id=$1 AND provider=$2 AND evolution_instance=$3', [orgId, 'evolution', channel.evolutionInstance]);
      if (reserved.rows[0]?.assigned_user_id) throw Object.assign(new Error('Esta instancia pertenece a un despachador. Gestiona su conexión desde Equipo.'), { status: 409 });

      const existingDefault = await client.query(
        'SELECT 1 FROM whatsapp_channels WHERE organization_id = $1 AND is_default = TRUE LIMIT 1',
        [orgId]
      );
      const makeDefault = channel.isDefault === true || existingDefault.rowCount === 0;
      if (makeDefault) {
        await client.query('UPDATE whatsapp_channels SET is_default = FALSE, updated_at = NOW() WHERE organization_id = $1', [orgId]);
      }
      const { rows: [saved] } = await client.query(
        `INSERT INTO whatsapp_channels (
           organization_id, provider, name, phone_number, evolution_api_url,
           evolution_api_key, evolution_instance, webhook_token, status, is_default
         ) VALUES ($1, 'evolution', $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (organization_id, provider, evolution_instance) DO UPDATE SET
           name = EXCLUDED.name,
           phone_number = COALESCE(EXCLUDED.phone_number, whatsapp_channels.phone_number),
           evolution_api_url = EXCLUDED.evolution_api_url,
           evolution_api_key = EXCLUDED.evolution_api_key,
           webhook_token = EXCLUDED.webhook_token,
           status = EXCLUDED.status,
           is_default = CASE WHEN EXCLUDED.is_default THEN TRUE ELSE whatsapp_channels.is_default END,
           updated_at = NOW()
         WHERE whatsapp_channels.assigned_user_id IS NULL
         RETURNING *`,
        [orgId, channel.name, channel.phoneNumber || null, channel.evolutionApiUrl,
          channel.evolutionApiKey, channel.evolutionInstance, channel.webhookToken,
          channel.status || 'pending', makeDefault]
      );
      await client.query('COMMIT');
      return saved;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  });
}

async function listWhatsappChannels(orgId) {
  return query(
    `SELECT id, organization_id, provider, name, phone_number, evolution_api_url,
            evolution_instance, status, is_default, created_at, updated_at
       FROM whatsapp_channels WHERE organization_id = $1 AND assigned_user_id IS NULL
      ORDER BY is_default DESC, id ASC`,
    [orgId]
  );
}

async function getWhatsappChannel(orgId, channelId) {
  return queryOne('SELECT * FROM whatsapp_channels WHERE id = $1 AND organization_id = $2', [channelId, orgId]);
}

async function getDefaultWhatsappChannel(orgId) {
  return queryOne(
    'SELECT * FROM whatsapp_channels WHERE organization_id = $1 AND assigned_user_id IS NULL ORDER BY is_default DESC, id ASC LIMIT 1',
    [orgId]
  );
}

async function getEvolutionWhatsappChannel(orgId, phone = null) {
  return queryOne(
    `SELECT * FROM whatsapp_channels
      WHERE organization_id = $1 AND provider = 'evolution' AND assigned_user_id IS NULL
        AND evolution_api_url IS NOT NULL
        AND (evolution_api_key IS NOT NULL OR $2::boolean)
        AND evolution_instance IS NOT NULL
        AND ($3::text IS NULL OR regexp_replace(phone_number, '[^0-9]', '', 'g') = $3)
      ORDER BY (status = 'connected') DESC, is_default DESC, id ASC
      LIMIT 1`,
    [orgId, Boolean(process.env.EVOLUTION_API_KEY), phone]
  );
}

async function setDefaultWhatsappChannel(orgId, channelId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT id FROM whatsapp_channels WHERE id = $1 AND organization_id = $2 AND assigned_user_id IS NULL FOR UPDATE', [channelId, orgId]);
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query('UPDATE whatsapp_channels SET is_default = FALSE, updated_at = NOW() WHERE organization_id = $1', [orgId]);
    const { rows: [updated] } = await client.query('UPDATE whatsapp_channels SET is_default = TRUE, updated_at = NOW() WHERE id = $1 RETURNING *', [channelId]);
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function updateWhatsappChannelStatus(orgId, channelId, status, phoneNumber = null) {
  return queryOne(
    `UPDATE whatsapp_channels SET status = $1,
       phone_number = COALESCE($2, phone_number), updated_at = NOW()
     WHERE id = $3 AND organization_id = $4 RETURNING *`,
    [status, phoneNumber, channelId, orgId]
  );
}

// ─── DATA SOURCES ─────────────────────────────────────────────────

async function createDataSource({ organizationId, type, name, config }) {
  return queryOne(
    `INSERT INTO data_sources (organization_id, type, name, config)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [organizationId, type, name, JSON.stringify(config)]
  );
}

async function getDataSources(orgId) {
  return query('SELECT * FROM data_sources WHERE organization_id = $1', [orgId]);
}

async function getDataSource(id, orgId) {
  const ds = await queryOne(
    'SELECT * FROM data_sources WHERE id = $1 AND organization_id = $2',
    [id, orgId]
  );
  if (ds) ds.config = JSON.parse(ds.config || '{}');
  return ds;
}

async function updateDataSourceStatus(id, status) {
  await pool.query(
    'UPDATE data_sources SET status = $1, last_sync_at = CURRENT_TIMESTAMP WHERE id = $2',
    [status, id]
  );
}

async function getPrimaryDataSource(orgId) {
  const ds = await queryOne(
    "SELECT * FROM data_sources WHERE organization_id = $1 AND status = 'connected' LIMIT 1",
    [orgId]
  );
  if (ds) ds.config = JSON.parse(ds.config || '{}');
  return ds;
}

// ─── AGENTS ───────────────────────────────────────────────────────

async function createAgent({ organizationId, dataSourceId, name, type, systemPrompt = null, config = {} }) {
  return queryOne(
    `INSERT INTO agents (organization_id, data_source_id, name, type, system_prompt, config)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [organizationId, dataSourceId, name, type, systemPrompt, JSON.stringify(config)]
  );
}

async function getAgents(orgId) {
  return query('SELECT * FROM agents WHERE organization_id = $1 ORDER BY type', [orgId]);
}

async function createDefaultAgents(orgId, dataSourceId) {
  const rows = await query('SELECT COUNT(*) as n FROM agents WHERE organization_id = $1', [orgId]);
  if (parseInt(rows[0].n) > 0) return;

  const agents = [
    { type: 'orchestrator', name: 'Orquestador' },
    { type: 'sales',        name: 'Agente de Ventas' },
    { type: 'orders',       name: 'Agente de Órdenes' },
  ];
  for (const a of agents) {
    await createAgent({ organizationId: orgId, dataSourceId, name: a.name, type: a.type });
  }
}

// ─── PHONE NORMALIZATION ──────────────────────────────────────────
// Regla: siempre almacenar con código de país.
// - Saca "+" → "56961899016"
// - Si son 9 dígitos empezando en 9 (móvil chileno) → agrega "56"
// - Ej: "+56961899016" → "56961899016"
//       "961899016"    → "56961899016"
//       "56961899016"  → "56961899016" (sin cambio)
function normalizePhone(phoneNumber) {
  if (!phoneNumber) return '';
  let phone = String(phoneNumber).trim().split('@')[0].split(':')[0].replace(/\D/g, '');
  // Móvil chileno sin código de país: 9 dígitos empezando en 9
  if (/^9\d{8}$/.test(phone)) phone = '56' + phone;
  return phone;
}

// Partículas que van en minúscula en nombres hispanohablantes
const NAME_LOWERCASE_PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e', 'van', 'von', 'di', 'da', 'do']);

/**
 * Normaliza un nombre a Title Case inteligente.
 * - "JUAN PÉREZ" → "Juan Pérez"
 * - "juan de la vega" → "Juan de la Vega"
 * - "  maría   josé  " → "María José"
 * - null/'' → null
 */
function normalizeName(name) {
  if (!name) return null;
  const clean = String(name).trim().replace(/\s+/g, ' ');
  if (!clean) return null;
  // Si tiene mezcla de mayúsculas y minúsculas ya, no tocar (ej: "iPhone")
  // Solo normalizar si está todo en mayúsculas o todo en minúsculas
  const upper = clean === clean.toUpperCase();
  const lower = clean === clean.toLowerCase();
  if (!upper && !lower) return clean; // ya está formateado
  return clean
    .toLowerCase()
    .split(' ')
    .map((word, i) => {
      if (i > 0 && NAME_LOWERCASE_PARTICLES.has(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

// ─── CONVERSATIONS ────────────────────────────────────────────────

// One customer identity per organization and normalized phone, across channels.
// CRM names take precedence over provider profile aliases.
function identityPhoneSql(column) {
  const digits = `REGEXP_REPLACE(${column}, '[^0-9]', '', 'g')`;
  return `(CASE WHEN ${digits} ~ '^9[0-9]{8}$' THEN '56' || ${digits} ELSE ${digits} END)`;
}
// A linked Evolution channel without a recorded number must not inherit the official number.
const whatsappChannelPhoneSql = `CASE WHEN wc.provider = 'evolution' THEN wc.phone_number
  ELSE COALESCE(wc.phone_number, cfg.display_phone_number, cfg.twilio_phone_number) END`;

function usableNameSql(column) {
  return `NULLIF(BTRIM(${column}), '') IS NOT NULL AND LOWER(BTRIM(${column})) <> 'cliente' AND ${column} !~ '^[+0-9 ()-]+$'`;
}
function customerIdentityJoin() {
  return `LEFT JOIN LATERAL (
    SELECT contact.name, contact.client_type,
      (SELECT note_contact.notes FROM contacts note_contact
        WHERE note_contact.organization_id = c.organization_id
          AND ${identityPhoneSql('note_contact.phone')} = ${identityPhoneSql('c.phone_number')}
          AND NULLIF(BTRIM(note_contact.notes), '') IS NOT NULL
        ORDER BY (note_contact.phone = ${identityPhoneSql('c.phone_number')}) DESC, note_contact.id DESC
        LIMIT 1) AS notes
    FROM contacts contact
    WHERE contact.organization_id = c.organization_id
      AND ${identityPhoneSql('contact.phone')} = ${identityPhoneSql('c.phone_number')}
    ORDER BY (${usableNameSql('contact.name')}) DESC NULLS LAST,
      (contact.phone = ${identityPhoneSql('c.phone_number')}) DESC, contact.id DESC
    LIMIT 1
  ) co ON TRUE`;
}
const customerNameSql = `CASE WHEN ${usableNameSql('co.name')} THEN co.name ELSE c.contact_name END`;

async function savedCustomerName(orgId, phone) {
  const customer = await queryOne(
    `SELECT name FROM contacts WHERE organization_id = $1
      AND ${identityPhoneSql('phone')} = $2 AND ${usableNameSql('name')}
      ORDER BY (phone = $2) DESC, id DESC LIMIT 1`, [orgId, phone]
  );
  return customer?.name || null;
}

async function upsertConversation(orgId, phoneNumber, contactName = null, whatsappChannelId = null) {
  // Normalizar: siempre con código de país, sin "+"
  const phone = normalizePhone(phoneNumber);

  const existing = await queryOne(
    'SELECT * FROM conversations WHERE organization_id = $1 AND phone_number = $2 AND whatsapp_channel_id IS NOT DISTINCT FROM $3',
    [orgId, phone, whatsappChannelId]
  );

  const isGenericName = n => !n || !n.trim() || n.trim().toLowerCase() === 'cliente' || /^[+0-9 ()-]+$/.test(n);
  const customerName = await savedCustomerName(orgId, phone);
  const resolvedName = customerName || (isGenericName(contactName) ? null : normalizeName(contactName));

  if (existing) {
    const existingIsGeneric = isGenericName(existing.contact_name);
    if (resolvedName && (existingIsGeneric || resolvedName !== existing.contact_name)) {
      await pool.query(
        'UPDATE conversations SET contact_name = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND organization_id = $3',
        [resolvedName, existing.id, orgId]
      );
    }
  } else {
    await queryOne(
      `INSERT INTO conversations (organization_id, phone_number, contact_name, whatsapp_channel_id) VALUES ($1, $2, $3, $4) RETURNING *`,
      [orgId, phone, resolvedName || phone, whatsappChannelId]
    );
  }

  // Siempre sincronizar el contacto (contacts es la fuente de verdad del phone)
  try {
    await pool.query(
      `INSERT INTO contacts (organization_id, phone, name, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (organization_id, phone) DO UPDATE SET
         name       = CASE WHEN ${usableNameSql('contacts.name')} THEN contacts.name ELSE $3 END,
         updated_at = NOW()`,
      [orgId, phone, resolvedName]
    );
  } catch (_) {}

  return queryOne(
    'SELECT * FROM conversations WHERE organization_id = $1 AND phone_number = $2 AND whatsapp_channel_id IS NOT DISTINCT FROM $3',
    [orgId, phone, whatsappChannelId]
  );
}

async function upsertSocialConversation(orgId, channel, externalUserId, contactName = null) {
  if (!['facebook', 'instagram'].includes(channel)) throw new Error('Canal social inválido');
  const externalId = String(externalUserId || '').trim();
  if (!externalId || externalId.length > 255) throw new Error('Identificador social inválido');
  const displayName = normalizeName(contactName) || (channel === 'instagram' ? 'Cliente de Instagram' : 'Cliente de Facebook');
  const conversation = await queryOne(
    `INSERT INTO conversations
       (organization_id, phone_number, contact_name, source_channel, external_user_id)
     VALUES ($1, NULL, $2, $3, $4)
     ON CONFLICT (organization_id, source_channel, external_user_id)
       WHERE source_channel IN ('facebook','instagram') AND external_user_id IS NOT NULL
     DO UPDATE SET
       contact_name = CASE
         WHEN EXCLUDED.contact_name IS NOT NULL
          AND EXCLUDED.contact_name NOT IN ('Cliente de Instagram','Cliente de Facebook')
         THEN EXCLUDED.contact_name ELSE conversations.contact_name END,
       updated_at = NOW()
     RETURNING *`,
    [orgId, displayName, channel, externalId]
  );
  return conversation;
}

async function getAllConversations(orgId, { unreadOnly = false, conversationIds = null } = {}) {
  const where = unreadOnly
    ? "c.organization_id = $1 AND c.unread_count > 0 AND c.source_channel = 'whatsapp'"
    : "c.organization_id = $1 AND c.source_channel = 'whatsapp'";
  // Resolve the saved customer name consistently without merging channel conversations.
  const conversations = await query(
    `SELECT * FROM (
       SELECT DISTINCT ON (c.id)
         c.*,
         ${customerNameSql} AS contact_name,
         co.notes AS contact_notes,
         CASE WHEN last_msg.hidden_from_chat_at IS NOT NULL THEN 'Mensaje eliminado' ELSE c.last_message END AS last_message,
         last_msg.direction AS last_message_direction,
         last_msg.sent_by AS last_message_sent_by,
         last_msg.created_at AS last_message_created_at,
         CASE
           WHEN EXISTS (
             SELECT 1 FROM contacts co_type
              WHERE co_type.organization_id = c.organization_id
                AND co_type.client_type = 'empresa'
                AND co_type.phone = ANY(ARRAY[
                  c.phone_number,
                  CASE WHEN c.phone_number ~ '^9[0-9]{8}$' THEN '56' || c.phone_number END,
                  CASE WHEN c.phone_number ~ '^569[0-9]{8}$' THEN SUBSTRING(c.phone_number FROM 3) END,
                  CASE WHEN c.phone_number LIKE '+%' THEN SUBSTRING(c.phone_number FROM 2) END,
                  '+' || c.phone_number
                ])
           ) THEN 'empresa'
           ELSE COALESCE(co.client_type, 'personal')
         END AS client_type,
         COALESCE(wc.name,
           CASE WHEN cfg.provider = 'kapso' THEN 'WhatsApp Oficial (Kapso)' ELSE 'WhatsApp Oficial' END
         ) AS whatsapp_channel_name,
         ${whatsappChannelPhoneSql} AS whatsapp_channel_phone,
         COALESCE(wc.provider, cfg.provider, 'meta') AS whatsapp_provider
       FROM conversations c
       LEFT JOIN whatsapp_channels wc ON wc.id = c.whatsapp_channel_id
       LEFT JOIN whatsapp_configs cfg ON cfg.organization_id = c.organization_id
       LEFT JOIN LATERAL (
         SELECT m.direction, m.sent_by, m.created_at, m.hidden_from_chat_at
           FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC NULLS LAST, m.id DESC
          LIMIT 1
       ) last_msg ON TRUE
       ${customerIdentityJoin()}
       WHERE ${where}
         ${conversationIds ? 'AND c.id = ANY($2::int[])' : ''}
         AND NOT (
           COALESCE(wc.provider, cfg.provider, '') = 'evolution'
           AND NOT EXISTS (SELECT 1 FROM messages ghost_message WHERE ghost_message.conversation_id = c.id)
           AND (
             c.contact_name ~* '@(s\\.whatsapp\\.net|lid)$'
             OR ${identityPhoneSql('c.phone_number')} = ${identityPhoneSql('wc.phone_number')}
           )
         )
       ORDER BY c.id, c.last_message_at DESC
     ) sub
     ORDER BY is_pinned DESC, pinned_at DESC NULLS LAST, last_message_at DESC`,
    conversationIds ? [orgId, conversationIds] : [orgId]
  );
  const now = Date.now();
  return conversations.map(conversation => withAttentionState(conversation, now));
}

async function getInboxPage(orgId, { limit, before = null }) {
  const phone = identityPhoneSql('c.phone_number');
  // Rank customer keys before resolving names, notes and message previews.
  const groups = await query(
    `WITH eligible AS MATERIALIZED (
       SELECT c.id,
         CASE WHEN BTRIM(c.phone_number) ~ '^[+]?[0-9][0-9 ().-]*$' AND ${phone} ~ '^[1-9][0-9]{7,14}$'
              THEN 'phone:' || ${phone} ELSE 'conversation:' || c.id END AS customer_key,
         COALESCE(c.is_pinned, FALSE)::int AS pinned,
         COALESCE((EXTRACT(EPOCH FROM c.pinned_at) * 1000000)::bigint, 0) AS pin_time,
         COALESCE((EXTRACT(EPOCH FROM c.last_message_at) * 1000000)::bigint, 0) AS activity
       FROM conversations c
       WHERE c.organization_id = $1 AND c.source_channel = 'whatsapp'
         AND (NULLIF(BTRIM(c.last_message), '') IS NOT NULL
              OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id))
     ), ranked AS (
       SELECT DISTINCT ON (customer_key) customer_key, pinned, pin_time, activity
       FROM eligible
       ORDER BY customer_key, pinned DESC, pin_time DESC, activity DESC
     ), page AS (
       SELECT * FROM ranked
       WHERE $3::int IS NULL OR (pinned, pin_time, activity, customer_key) < ($3, $4::bigint, $5::bigint, $6::text)
       ORDER BY pinned DESC, pin_time DESC, activity DESC, customer_key DESC
       LIMIT $2
     )
     SELECT page.*, ARRAY_AGG(eligible.id) AS ids
     FROM page JOIN eligible USING (customer_key)
     GROUP BY page.customer_key, page.pinned, page.pin_time, page.activity
     ORDER BY page.pinned DESC, page.pin_time DESC, page.activity DESC, page.customer_key DESC`,
    [orgId, limit + 1, ...(before || [null, null, null, null])]
  );

  const hasMore = groups.length > limit;
  const selected = groups.slice(0, limit);
  const last = selected.at(-1);
  const data = last ? await getAllConversations(orgId, { conversationIds: selected.flatMap(row => row.ids) }) : [];
  return {
    data,
    nextCursor: hasMore ? [last.pinned, last.pin_time, last.activity, last.customer_key].join('|') : null,
  };
}

async function getConversationById(id, orgId = null) {
  const select = `SELECT c.*, ${customerNameSql} AS contact_name, co.notes AS contact_notes,
      CASE WHEN last_msg.hidden_from_chat_at IS NOT NULL THEN 'Mensaje eliminado' ELSE c.last_message END AS last_message,
      last_msg.direction AS last_message_direction,
      last_msg.sent_by AS last_message_sent_by,
      last_msg.created_at AS last_message_created_at,
      COALESCE(wc.name, CASE WHEN cfg.provider = 'kapso' THEN 'WhatsApp Oficial (Kapso)' ELSE 'WhatsApp Oficial' END) AS whatsapp_channel_name,
      ${whatsappChannelPhoneSql} AS whatsapp_channel_phone,
      COALESCE(wc.provider, cfg.provider, 'meta') AS whatsapp_provider
    FROM conversations c
    LEFT JOIN whatsapp_channels wc ON wc.id = c.whatsapp_channel_id
    LEFT JOIN whatsapp_configs cfg ON cfg.organization_id = c.organization_id
    LEFT JOIN LATERAL (
      SELECT m.direction, m.sent_by, m.created_at, m.hidden_from_chat_at
        FROM messages m
       WHERE m.conversation_id = c.id
       ORDER BY m.created_at DESC NULLS LAST, m.id DESC
       LIMIT 1
    ) last_msg ON TRUE
    ${customerIdentityJoin()}`;
  if (orgId) {
    return withAttentionState(await queryOne(`${select} WHERE c.id = $1 AND c.organization_id = $2`, [id, orgId]));
  }
  return withAttentionState(await queryOne(`${select} WHERE c.id = $1`, [id]));
}

async function setConversationPinned(id, orgId, pinned) {
  const updated = await queryOne(
    `UPDATE conversations
        SET is_pinned = $3,
            pinned_at = CASE WHEN $3 THEN NOW() ELSE NULL END,
            updated_at = NOW()
      WHERE id = $1 AND organization_id = $2
      RETURNING id`,
    [id, orgId, !!pinned]
  );
  return updated ? getConversationById(id, orgId) : null;
}

async function setCustomerNote(orgId, phone, note) {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) return null;
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;

  await pool.query(
    `INSERT INTO contacts (organization_id, phone, notes, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (organization_id, phone) DO UPDATE SET
       notes = EXCLUDED.notes,
       updated_at = NOW()`,
    [orgId, normalizedPhone, cleanNote]
  );
  await pool.query(
    `UPDATE contacts SET notes = $3, updated_at = NOW()
      WHERE organization_id = $1
        AND ${identityPhoneSql('phone')} = $2`,
    [orgId, normalizedPhone, cleanNote]
  );
  return cleanNote;
}

async function updateConversationLastMessage(id, message, incrementUnread = false) {
  if (incrementUnread) {
    await pool.query(
      `UPDATE conversations SET last_message = $1, last_message_at = CURRENT_TIMESTAMP, unread_count = unread_count + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [message, id]
    );
  } else {
    await pool.query(
      `UPDATE conversations SET last_message = $1, last_message_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [message, id]
    );
  }
}

async function updateLastInbound(id) {
  // Resetear follow_up_sent_at cuando el cliente escribe — el timer empieza desde cero.
  // Esto evita que el bot siga siguiendo indefinidamente después de que el cliente responde.
  await pool.query(
    'UPDATE conversations SET last_inbound_at = CURRENT_TIMESTAMP, follow_up_sent_at = NULL WHERE id = $1',
    [id]
  );
}

async function updateFollowUpSent(id) {
  await pool.query(
    `UPDATE conversations
        SET follow_up_sent_at = CURRENT_TIMESTAMP,
            follow_up_count = COALESCE(follow_up_count, 0) + 1,
            follow_up_stage = pipeline_state
      WHERE id = $1`,
    [id]
  );
}

function hasOpenFulfillmentOrderSql(conversation) {
  const phone = identityPhoneSql(`${conversation}.phone_number`);
  const statuses = "'draft','nuevo','sent','payment_received','por_despachar','asignado_ruta','en_camino'";
  return `(
    EXISTS (
      SELECT 1 FROM orders o
      LEFT JOIN conversations order_chat
        ON order_chat.id = o.conversation_id AND order_chat.organization_id = o.organization_id
      WHERE o.organization_id = ${conversation}.organization_id
        AND o.status IN (${statuses})
        AND (
          o.conversation_id = ${conversation}.id
          OR (NULLIF(${phone}, '') IS NOT NULL AND (
            ${identityPhoneSql('o.customer_phone')} = ${phone}
            OR ${identityPhoneSql('order_chat.phone_number')} = ${phone}
          ))
        )
    )
    OR EXISTS (
      SELECT 1 FROM shopify_orders o
      WHERE o.organization_id = ${conversation}.organization_id
        AND NULLIF(${phone}, '') IS NOT NULL
        AND ${identityPhoneSql('o.customer_phone')} = ${phone}
        AND COALESCE(o.crm_status, 'nuevo') IN (${statuses})
        AND o.delivered_at IS NULL
        AND UPPER(COALESCE(o.fulfillment_status, '')) <> 'FULFILLED'
        AND UPPER(COALESCE(o.financial_status, '')) NOT IN ('VOIDED', 'REFUNDED')
        AND COALESCE(o.raw_json->>'cancelled_at', '') = ''
    )
  )`;
}

async function hasOpenFulfillmentOrder(orgId, conversationId) {
  const row = await queryOne(
    `SELECT ${hasOpenFulfillmentOrderSql('c')} AS has_open_order
       FROM conversations c WHERE c.organization_id = $1 AND c.id = $2`,
    [orgId, conversationId]
  );
  return row?.has_open_order === true;
}

/**
 * Busca conversaciones abandonadas dentro de la ventana de 24h.
 * Criterios: cliente escribió hace 2-22h, bot estaba activo, sin follow-up reciente.
 */
function isAdQuoteFollowUpConversation(alias) {
  return `EXISTS (
    SELECT 1 FROM settings afs
    JOIN whatsapp_attributions af ON af.organization_id = afs.organization_id
    WHERE afs.organization_id = ${alias}.organization_id
      AND afs.key = 'ad_quote_follow_up_since'
      AND af.conversation_id = ${alias}.id AND af.provider = 'evolution'
      AND af.message_id IS NOT NULL AND af.source_type IS DISTINCT FROM 'manual_recovery'
      AND (af.ad_id IS NOT NULL OR af.ctwa_clid IS NOT NULL)
      AND af.last_seen_at >= GREATEST(afs.value::timestamptz, NOW() - INTERVAL '24 hours')
  )`;
}

async function getStalledConversations({ organizationId = null, minIdleHours = 4, maxIdleHours = 20 } = {}) {
  const minIdle = Math.max(1, Math.min(22, Number.parseInt(minIdleHours, 10) || 4));
  const maxIdle = Math.max(minIdle + 1, Math.min(23, Number.parseInt(maxIdleHours, 10) || 20));
  const { rows } = await pool.query(`
    SELECT
      c.id, c.organization_id, c.phone_number, c.contact_name,
      c.pipeline_state, c.order_draft, c.last_inbound_at,
      c.follow_up_sent_at, c.agent_mode, c.whatsapp_channel_id,
      o.name AS org_name
    FROM conversations c
    JOIN organizations o ON o.id = c.organization_id
    WHERE
      ($1::int IS NULL OR c.organization_id = $1)
      AND c.source_channel = 'whatsapp'
       AND NOT ${isAdQuoteFollowUpConversation('c')}
      AND c.agent_mode = 'ai'
      AND c.pipeline_state IN ('interested', 'collecting_order')
      AND c.last_inbound_at IS NOT NULL
      AND c.last_inbound_at < NOW() - ($2::int * INTERVAL '1 hour')
      AND c.last_inbound_at > NOW() - ($3::int * INTERVAL '1 hour')
      AND (c.follow_up_sent_at IS NULL OR c.follow_up_sent_at < NOW() - INTERVAL '16 hours')
      AND COALESCE(c.follow_up_count, 0) < 2
      AND (c.follow_up_stage IS NULL OR c.follow_up_stage IS DISTINCT FROM c.pipeline_state)
      AND NOT EXISTS (
        SELECT 1 FROM contacts ct
        WHERE ct.organization_id = c.organization_id
          AND ${identityPhoneSql('ct.phone')} = ${identityPhoneSql('c.phone_number')}
          AND ct.opt_out = TRUE
      )
      AND EXISTS (
        SELECT 1 FROM messages lm
        WHERE lm.id = (
          SELECT lm2.id FROM messages lm2
          WHERE lm2.conversation_id = c.id
          ORDER BY lm2.created_at DESC NULLS LAST, lm2.id DESC LIMIT 1
        )
          AND lm.direction = 'outbound' AND lm.sent_by = 'ai'
      )
      AND NOT ${hasOpenFulfillmentOrderSql('c')}
      -- Mantener la exclusión de pedidos recientes en el mismo chat (no cancelado) en las últimas 48h
      AND NOT EXISTS (
        SELECT 1 FROM orders o2
        WHERE o2.conversation_id = c.id
          AND o2.status NOT IN ('cancelled')
          AND o2.created_at > NOW() - INTERVAL '48 hours'
      )
      -- No mandar follow-up si ya hay un comprobante de pago reciente
      AND NOT EXISTS (
        SELECT 1 FROM payment_proofs pp
        WHERE pp.conversation_id = c.id
          AND pp.created_at > NOW() - INTERVAL '48 hours'
      )
  `, [organizationId, minIdle, maxIdle]);
  return rows;
}

async function getPersonalOfferCandidates({ organizationId = null, minIdleHours = 18, maxIdleHours = 23, limit = 100 } = {}) {
  const minIdle = Math.max(1, Math.min(22, Number.parseInt(minIdleHours, 10) || 18));
  const maxIdle = Math.max(minIdle + 1, Math.min(23, Number.parseInt(maxIdleHours, 10) || 23));
  const safeLimit = Math.max(1, Math.min(500, Number.parseInt(limit, 10) || 100));
  const { rows } = await pool.query(`
    SELECT c.id, c.organization_id, c.phone_number, ${customerNameSql} AS contact_name,
           c.pipeline_state, c.last_inbound_at, c.last_message_at,
           CASE WHEN c.qualified_at IS NOT NULL THEN c.lead_temperature ELSE qa.proposed_temperature END AS qualification_temperature,
           CASE WHEN c.qualified_at IS NOT NULL THEN c.lead_signals ELSE qa.proposed_signals END AS qualification_signals,
           CASE WHEN c.limbo_reason_code = 'price' THEN 'manual' ELSE 'observed' END AS price_reason_source,
           CASE WHEN c.limbo_reason_code = 'price' OR COALESCE(NULLIF(c.order_draft, ''), '{}')::jsonb #>> '{purchase_feedback,reason}' = 'price' THEN 1.0 ELSE 0.94 END AS price_reason_confidence,
           COALESCE(NULLIF(cost_setting.value, '')::numeric, 150) AS unit_cost,
           COALESCE(NULLIF(margin_setting.value, '')::numeric, 35) AS min_margin_pct,
           catalog.min_tray_price, catalog.eligible_products
      FROM conversations c
      ${customerIdentityJoin()}
      LEFT JOIN settings enabled_setting
        ON enabled_setting.organization_id = c.organization_id AND enabled_setting.key = 'personal_offers_enabled'
      LEFT JOIN settings payment_setting
        ON payment_setting.organization_id = c.organization_id AND payment_setting.key = 'payment_mode'
      LEFT JOIN settings cost_setting
        ON cost_setting.organization_id = c.organization_id AND cost_setting.key = 'personal_offer_unit_cost'
       AND cost_setting.value ~ '^[0-9]+([.][0-9]+)?$'
      LEFT JOIN settings margin_setting
        ON margin_setting.organization_id = c.organization_id AND margin_setting.key = 'personal_offer_min_margin_pct'
       AND margin_setting.value ~ '^[0-9]+([.][0-9]+)?$'
      LEFT JOIN LATERAL (
        SELECT a.proposed_temperature, a.proposed_signals
          FROM lead_qualification_audits a
          JOIN lead_qualification_runs r ON r.run_id = a.run_id
           AND r.organization_id = a.organization_id AND r.status = 'completed'
         WHERE a.organization_id = c.organization_id AND a.conversation_id = c.id
         ORDER BY r.completed_at DESC NULLS LAST, a.id DESC
         LIMIT 1
      ) qa ON TRUE
      LEFT JOIN LATERAL (
        SELECT MIN(p.price)::numeric AS min_tray_price,
               jsonb_agg(jsonb_build_object('title', p.title, 'price', p.price) ORDER BY p.price, p.title) AS eligible_products
          FROM products p
         WHERE p.organization_id = c.organization_id AND p.active = TRUE
           AND COALESCE(p.is_business, FALSE) = FALSE
           AND p.price > 0
           AND p.title ~* 'huevos?'
           AND p.title ~* 'bandeja'
           AND p.title ~* '(^|[^[:alnum:]])(xl|l)([^[:alnum:]]|$)'
      ) catalog ON TRUE
     WHERE ($1::int IS NULL OR c.organization_id = $1)
       AND LOWER(COALESCE(enabled_setting.value, 'false')) = 'true'
       AND LOWER(COALESCE(payment_setting.value, 'cod')) = 'cod'
       AND c.source_channel = 'whatsapp'
       AND NOT ${isAdQuoteFollowUpConversation('c')}
       AND c.agent_mode = 'ai'
       AND c.phone_number IS NOT NULL
       AND COALESCE(co.client_type, 'personal') <> 'empresa'
       AND c.last_inbound_at IS NOT NULL
       AND c.last_inbound_at < NOW() - ($2::int * INTERVAL '1 hour')
       AND c.last_inbound_at > NOW() - ($3::int * INTERVAL '1 hour')
       AND c.last_message_at < NOW() - INTERVAL '2 hours'
       AND COALESCE(CASE WHEN c.qualified_at IS NOT NULL THEN c.lead_temperature ELSE qa.proposed_temperature END, '') = 'exploring'
       AND (
         c.limbo_reason_code = 'price'
         OR COALESCE(NULLIF(c.order_draft, ''), '{}')::jsonb #>> '{purchase_feedback,reason}' = 'price'
         OR COALESCE(CASE WHEN c.qualified_at IS NOT NULL THEN c.lead_signals ELSE qa.proposed_signals END, '{}'::jsonb)->>'priceObjection' = 'true'
       )
       AND catalog.min_tray_price IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM contacts ct
          WHERE ct.organization_id = c.organization_id
            AND ${identityPhoneSql('ct.phone')} = ${identityPhoneSql('c.phone_number')}
            AND ct.opt_out = TRUE
       )
       AND EXISTS (
         SELECT 1 FROM messages lm
          WHERE lm.id = (SELECT lm2.id FROM messages lm2 WHERE lm2.conversation_id = c.id ORDER BY lm2.created_at DESC NULLS LAST, lm2.id DESC LIMIT 1)
            AND lm.direction = 'outbound'
       )
       AND NOT EXISTS (
         SELECT 1 FROM orders ord
          WHERE ord.organization_id = c.organization_id AND ord.conversation_id = c.id
            AND ord.status <> 'cancelled' AND ord.created_at > NOW() - INTERVAL '30 days'
       )
       AND NOT EXISTS (
         SELECT 1 FROM payment_proofs pp
          WHERE pp.organization_id = c.organization_id AND pp.conversation_id = c.id
            AND pp.created_at > NOW() - INTERVAL '30 days'
       )
       AND NOT EXISTS (
         SELECT 1 FROM personal_offers po
          WHERE po.organization_id = c.organization_id AND po.conversation_id = c.id
            AND po.created_at > NOW() - INTERVAL '30 days'
       )
       AND (
         SELECT COUNT(*) FROM personal_offers daily
          WHERE daily.organization_id = c.organization_id
            AND daily.status IN ('reserved','sent','redeemed')
            AND (daily.created_at AT TIME ZONE 'America/Santiago')::date = (NOW() AT TIME ZONE 'America/Santiago')::date
       ) < COALESCE((SELECT CASE WHEN s.value ~ '^[0-9]+$' THEN s.value::int END FROM settings s WHERE s.organization_id = c.organization_id AND s.key = 'personal_offer_daily_limit'), 20)
     ORDER BY c.last_inbound_at ASC
     LIMIT $4
  `, [organizationId, minIdle, maxIdle, safeLimit]);
  return rows;
}

async function claimPersonalOffer({ organizationId, conversationId, inboundAnchor, discountAmount, discountTiers, minTrays = 1, unitCost = 150, minMarginPct = 35, expiresAt, priceReasonSource = 'observed', priceReasonConfidence = 0.94 }) {
  return queryOne(`
    INSERT INTO personal_offers
      (organization_id, conversation_id, inbound_anchor, discount_amount, discount_tiers, min_trays, unit_cost, min_margin_pct, expires_at, price_reason_source, price_reason_confidence)
    SELECT c.organization_id, c.id, c.last_inbound_at, $4, $5::jsonb, $6, $7, $8, $9, $10, $11
      FROM conversations c
     WHERE c.organization_id = $1 AND c.id = $2
       AND c.last_inbound_at = $3::timestamptz
       AND c.last_inbound_at > NOW() - INTERVAL '23 hours 30 minutes'
       AND c.source_channel = 'whatsapp' AND c.agent_mode = 'ai'
       AND EXISTS (SELECT 1 FROM settings s WHERE s.organization_id = c.organization_id AND s.key = 'personal_offers_enabled' AND LOWER(s.value) = 'true')
       AND COALESCE((SELECT LOWER(s.value) FROM settings s WHERE s.organization_id = c.organization_id AND s.key = 'payment_mode'), 'cod') = 'cod'
       AND (
         c.limbo_reason_code = 'price'
         OR COALESCE(NULLIF(c.order_draft, ''), '{}')::jsonb #>> '{purchase_feedback,reason}' = 'price'
         OR c.lead_signals->>'priceObjection' = 'true'
         OR EXISTS (
           SELECT 1 FROM lead_qualification_audits a
           JOIN lead_qualification_runs r ON r.run_id = a.run_id AND r.organization_id = a.organization_id AND r.status = 'completed'
           WHERE a.organization_id = c.organization_id AND a.conversation_id = c.id
             AND a.proposed_signals->>'priceObjection' = 'true'
         )
       )
       AND NOT EXISTS (SELECT 1 FROM contacts ct WHERE ct.organization_id = c.organization_id
         AND ${identityPhoneSql('ct.phone')} = ${identityPhoneSql('c.phone_number')} AND ct.opt_out = TRUE)
       AND NOT EXISTS (SELECT 1 FROM orders ord WHERE ord.organization_id = c.organization_id
         AND ord.conversation_id = c.id AND ord.status <> 'cancelled' AND ord.created_at > NOW() - INTERVAL '30 days')
       AND NOT EXISTS (SELECT 1 FROM payment_proofs pp WHERE pp.organization_id = c.organization_id
         AND pp.conversation_id = c.id AND pp.created_at > NOW() - INTERVAL '30 days')
       AND (SELECT COUNT(*) FROM personal_offers daily
             WHERE daily.organization_id = c.organization_id
               AND daily.status IN ('reserved','sent','redeemed')
               AND (daily.created_at AT TIME ZONE 'America/Santiago')::date = (NOW() AT TIME ZONE 'America/Santiago')::date)
           < COALESCE((SELECT CASE WHEN s.value ~ '^[0-9]+$' THEN s.value::int END FROM settings s WHERE s.organization_id = c.organization_id AND s.key = 'personal_offer_daily_limit'), 20)
    ON CONFLICT (organization_id, conversation_id, inbound_anchor) DO NOTHING
    RETURNING *
  `, [organizationId, conversationId, inboundAnchor, discountAmount, JSON.stringify(discountTiers || []), minTrays, unitCost, minMarginPct, expiresAt, priceReasonSource, priceReasonConfidence]);
}

async function markPersonalOfferSent(organizationId, offerId, messageId) {
  return queryOne(`UPDATE personal_offers SET status = 'sent', message_id = $3, sent_at = NOW(), error = NULL
    WHERE id = $1 AND organization_id = $2 AND status = 'reserved' RETURNING *`, [offerId, organizationId, messageId || null]);
}

async function markPersonalOfferFailed(organizationId, offerId, error) {
  return queryOne(`UPDATE personal_offers SET status = 'failed', failed_at = NOW(), error = $3
    WHERE id = $1 AND organization_id = $2 AND status = 'reserved' RETURNING *`, [offerId, organizationId, String(error || 'Error de envío').slice(0, 1000)]);
}

async function getActivePersonalOffer(organizationId, conversationId) {
  return queryOne(`SELECT * FROM personal_offers
    WHERE organization_id = $1 AND conversation_id = $2 AND status = 'sent' AND expires_at > NOW()
    ORDER BY sent_at DESC NULLS LAST, id DESC LIMIT 1`, [organizationId, conversationId]);
}

/**
 * Registra el inicio real del cierre y crea una reserva hasta las 13:00 si el
 * pedido comenzó antes de las 12:50 de un día de reparto (lunes a sábado).
 */
async function beginSalesClosing(organizationId, conversationId) {
  return queryOne(`
    UPDATE conversations
       SET sales_started_at = COALESCE(sales_started_at, NOW()),
           same_day_hold_until = COALESCE(
             same_day_hold_until,
             CASE
               WHEN EXTRACT(ISODOW FROM NOW() AT TIME ZONE 'America/Santiago') BETWEEN 1 AND 6
                AND (NOW() AT TIME ZONE 'America/Santiago')::time < TIME '12:50'
               THEN (((NOW() AT TIME ZONE 'America/Santiago')::date + TIME '13:00') AT TIME ZONE 'America/Santiago')
               ELSE NULL
             END
           ),
           updated_at = NOW()
     WHERE id = $1 AND organization_id = $2
     RETURNING sales_started_at, same_day_hold_until,
               hot_follow_up_sent_at, hot_follow_up_count, hot_follow_up_stage
  `, [conversationId, organizationId]);
}

async function clearSameDayHold(organizationId, conversationId) {
  return queryOne(`
    UPDATE conversations
       SET sales_started_at = NULL,
           same_day_hold_until = NULL,
           updated_at = NOW()
     WHERE id = $1 AND organization_id = $2
     RETURNING sales_started_at, same_day_hold_until
  `, [conversationId, organizationId]);
}

async function getHotClosingCandidates(now = new Date()) {
  const { rows } = await pool.query(`
    SELECT c.id, c.organization_id, c.phone_number, c.contact_name,
           c.pipeline_state, c.order_draft, c.agent_mode,
           c.sales_started_at, c.same_day_hold_until,
           c.hot_follow_up_sent_at, c.hot_follow_up_count, c.hot_follow_up_stage,
           c.last_inbound_at, c.last_message_at, c.whatsapp_channel_id, delivery.value AS delivery_info
      FROM conversations c
      LEFT JOIN settings delivery ON delivery.organization_id = c.organization_id AND delivery.key = 'delivery_info'
     WHERE c.agent_mode = 'ai'
       AND c.source_channel = 'whatsapp'
       AND NOT ${isAdQuoteFollowUpConversation('c')}
       AND NOT ${hasOpenFulfillmentOrderSql('c')}
       AND c.pipeline_state IN ('interested','collecting_order')
       AND COALESCE(c.hot_lead_excluded, FALSE) = FALSE
       AND COALESCE(c.hot_follow_up_count, 0) < $2
       AND c.last_inbound_at IS NOT NULL
       AND c.last_inbound_at > $1::timestamptz - INTERVAL '23 hours'
       AND c.last_message_at > $1::timestamptz - INTERVAL '23 hours'
       AND c.last_message_at <= $1::timestamptz - CASE
             WHEN c.pipeline_state = 'collecting_order' THEN INTERVAL '5 minutes'
             ELSE INTERVAL '15 minutes'
           END
       AND EXISTS (
         SELECT 1 FROM messages lm
          WHERE lm.id = (
            SELECT lm2.id FROM messages lm2
             WHERE lm2.conversation_id = c.id
             ORDER BY lm2.created_at DESC NULLS LAST, lm2.id DESC LIMIT 1
          )
            AND lm.direction = 'outbound' AND lm.sent_by = 'ai'
       )
       AND NOT EXISTS (
         SELECT 1 FROM contacts ct
          WHERE ct.organization_id = c.organization_id
            AND ${identityPhoneSql('ct.phone')} = ${identityPhoneSql('c.phone_number')}
            AND ct.opt_out = TRUE
       )
       AND NOT EXISTS (
         SELECT 1 FROM orders o
          WHERE o.organization_id = c.organization_id
            AND o.conversation_id = c.id
            AND COALESCE(o.status, '') <> 'cancelled'
            AND o.created_at > $1::timestamptz - INTERVAL '48 hours'
       )
       AND NOT EXISTS (
         SELECT 1 FROM payment_proofs pp
          WHERE pp.organization_id = c.organization_id
            AND pp.conversation_id = c.id
            AND pp.created_at > $1::timestamptz - INTERVAL '48 hours'
       )
     ORDER BY (c.pipeline_state = 'collecting_order') DESC,
              c.same_day_hold_until ASC NULLS LAST,
              c.last_message_at ASC
     LIMIT 100
  `, [now, salesClosing.MAX_HOT_FOLLOW_UPS]);
  return rows;
}

async function claimHotClosingFollowUp(organizationId, conversationId, stage, whatsappChannelId) {
  return queryOne(`
    UPDATE conversations
       SET hot_follow_up_sent_at = NOW(),
           hot_follow_up_count = COALESCE(hot_follow_up_count, 0) + 1,
           hot_follow_up_stage = $3,
           updated_at = NOW()
     WHERE id = $1 AND organization_id = $2
       AND agent_mode = 'ai'
       AND source_channel = 'whatsapp'
       AND whatsapp_channel_id IS NOT DISTINCT FROM $5
       AND NOT ${isAdQuoteFollowUpConversation('conversations')}
       AND NOT ${hasOpenFulfillmentOrderSql('conversations')}
       AND pipeline_state IN ('interested','collecting_order')
       AND COALESCE(hot_lead_excluded, FALSE) = FALSE
       AND COALESCE(hot_follow_up_count, 0) < $4
       AND (hot_follow_up_stage IS NULL OR hot_follow_up_stage IS DISTINCT FROM $3)
       AND last_message_at <= NOW() - CASE
             WHEN pipeline_state = 'collecting_order' THEN INTERVAL '5 minutes'
             ELSE INTERVAL '15 minutes'
           END
       AND EXISTS (
         SELECT 1 FROM messages lm
          WHERE lm.id = (
            SELECT lm2.id FROM messages lm2
             WHERE lm2.conversation_id = conversations.id
             ORDER BY lm2.created_at DESC NULLS LAST, lm2.id DESC LIMIT 1
          )
            AND lm.direction = 'outbound' AND lm.sent_by = 'ai'
       )
       AND NOT EXISTS (
         SELECT 1 FROM contacts ct
          WHERE ct.organization_id = conversations.organization_id
            AND ${identityPhoneSql('ct.phone')} = ${identityPhoneSql('conversations.phone_number')}
            AND ct.opt_out = TRUE
       )
       AND NOT EXISTS (
         SELECT 1 FROM orders o
          WHERE o.organization_id = conversations.organization_id
            AND o.conversation_id = conversations.id
            AND COALESCE(o.status, '') <> 'cancelled'
            AND o.created_at > NOW() - INTERVAL '48 hours'
       )
       AND NOT EXISTS (
         SELECT 1 FROM payment_proofs pp
          WHERE pp.organization_id = conversations.organization_id
            AND pp.conversation_id = conversations.id
            AND pp.created_at > NOW() - INTERVAL '48 hours'
       )
     RETURNING *
  `, [conversationId, organizationId, stage, salesClosing.MAX_HOT_FOLLOW_UPS, whatsappChannelId ?? null]);
}

async function markConversationAsRead(id) {
  await pool.query('UPDATE conversations SET unread_count = 0 WHERE id = $1', [id]);
}

async function setAgentMode(id, mode, { holdForCampaign = false, releaseHold = false } = {}) {
  const result = await pool.query(
    `UPDATE conversations
        SET agent_mode = $1,
            campaign_manual_hold = CASE WHEN $3 THEN TRUE WHEN $4 THEN FALSE ELSE campaign_manual_hold END,
            agent_mode_changed_at = CURRENT_TIMESTAMP,
            human_pending_notified_at = CASE WHEN $1 IN ('ai','human') THEN NULL ELSE human_pending_notified_at END,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND (NOT campaign_manual_hold OR $1 = 'human' OR $4)`,
    [mode, id, holdForCampaign, releaseHold]
  );
  return result.rowCount > 0;
}

async function clearStaleCampaignHold(id, orgId) {
  await pool.query(
    `UPDATE conversations SET campaign_manual_hold = FALSE
      WHERE id = $1 AND organization_id = $2
        AND agent_mode = 'ai' AND campaign_manual_hold = TRUE`,
    [id, orgId]
  );
}

async function claimHumanPendingNotification(conversationId, cooldownMinutes = 5) {
  const row = await queryOne(
    `UPDATE conversations
        SET human_pending_notified_at = NOW()
      WHERE id = $1
        AND agent_mode = 'human'
        AND (
          human_pending_notified_at IS NULL
          OR human_pending_notified_at < NOW() - ($2::int || ' minutes')::interval
        )
      RETURNING id`,
    [conversationId, cooldownMinutes]
  );
  return !!row;
}

async function calculateLeadQualification(conversationId, orgId = null) {
  const scoped = orgId === null || orgId === undefined
    ? await queryOne(
      `SELECT c.*,
          EXISTS (
            SELECT 1 FROM orders o
             WHERE o.conversation_id = c.id
               AND o.organization_id = c.organization_id
               AND o.status <> 'cancelled'
               AND o.created_at > NOW() - INTERVAL '7 days'
               AND o.created_at >= COALESCE(c.last_inbound_at, c.last_message_at, c.created_at) - INTERVAL '24 hours'
          ) AS has_order
         FROM conversations c
        WHERE c.id = $1`,
      [conversationId]
    )
    : await queryOne(
      `SELECT c.*,
          EXISTS (
            SELECT 1 FROM orders o
             WHERE o.conversation_id = c.id
               AND o.organization_id = c.organization_id
               AND o.status <> 'cancelled'
               AND o.created_at > NOW() - INTERVAL '7 days'
               AND o.created_at >= COALESCE(c.last_inbound_at, c.last_message_at, c.created_at) - INTERVAL '24 hours'
          ) AS has_order
         FROM conversations c
        WHERE c.id = $1 AND c.organization_id = $2`,
      [conversationId, orgId]
    );
  if (!scoped) return null;

  const messages = await query(
    `SELECT recent.direction, recent.content
       FROM (
         SELECT m.direction, m.content, m.created_at
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
          WHERE m.conversation_id = $1 AND c.organization_id = $2
          ORDER BY m.created_at DESC
          LIMIT 30
       ) recent
      ORDER BY recent.created_at ASC`,
    [scoped.id, scoped.organization_id]
  );
  const qualification = qualifyLead({
    messages,
    pipelineState: scoped.pipeline_state,
    orderDraft: scoped.order_draft,
    hasOrder: Boolean(scoped.has_order),
  });
  return { conversation: scoped, qualification };
}

async function applyLeadQualification(conversationId, orgId, qualification) {
  return queryOne(
    `UPDATE conversations
        SET lead_temperature = $1,
            lead_score = $2,
            qualification_reasons = $3,
            lead_signals = $4,
            qualified_at = NOW()
      WHERE id = $5 AND organization_id = $6
      RETURNING id, organization_id, lead_temperature, lead_score,
                qualification_reasons, lead_signals, qualified_at`,
    [
      qualification.temperature,
      qualification.score,
      JSON.stringify(qualification.reasons),
      JSON.stringify({ ...qualification.signals, veryHotGate: qualification.veryHotGate }),
      conversationId,
      orgId,
    ]
  );
}

async function refreshLeadQualification(conversationId, orgId = null, { skipUnqualified = false } = {}) {
  const calculated = await calculateLeadQualification(conversationId, orgId);
  if (!calculated) return null;
  if (skipUnqualified && calculated.conversation.lead_temperature === null) return null;
  return applyLeadQualification(
    calculated.conversation.id,
    calculated.conversation.organization_id,
    calculated.qualification
  );
}

async function updatePipelineState(id, state, orderDraft = null, { onlyIfAiForOrg = null } = {}) {
  const lifecycleSql = `,
    sales_started_at = CASE
      WHEN $1 IN ('exploring','future_interest','opted_out','done','confirmed','awaiting_payment','scheduled') THEN NULL
      ELSE sales_started_at END,
    same_day_hold_until = CASE
      WHEN $1 IN ('exploring','future_interest','opted_out','done','confirmed','awaiting_payment','scheduled') THEN NULL
      ELSE same_day_hold_until END,
    hot_follow_up_count = CASE
      WHEN $1 = 'interested' AND pipeline_state NOT IN ('interested','collecting_order') THEN 0
      WHEN $1 IN ('exploring','future_interest','opted_out','done','confirmed','awaiting_payment','scheduled') THEN 0
      ELSE hot_follow_up_count END,
    hot_follow_up_sent_at = CASE
      WHEN $1 = 'interested' AND pipeline_state NOT IN ('interested','collecting_order') THEN NULL
      WHEN $1 IN ('exploring','future_interest','opted_out','done','confirmed','awaiting_payment','scheduled') THEN NULL
      ELSE hot_follow_up_sent_at END,
    hot_follow_up_stage = CASE
      WHEN $1 = 'interested' AND pipeline_state NOT IN ('interested','collecting_order') THEN NULL
      WHEN $1 IN ('exploring','future_interest','opted_out','done','confirmed','awaiting_payment','scheduled') THEN NULL
      ELSE hot_follow_up_stage END,
    follow_up_count = CASE
      WHEN $1 = 'interested' AND pipeline_state NOT IN ('interested','collecting_order') THEN 0
      WHEN $1 IN ('exploring','future_interest','opted_out','done','confirmed','awaiting_payment','scheduled') THEN 0
      ELSE follow_up_count END,
    follow_up_stage = CASE
      WHEN $1 = 'interested' AND pipeline_state NOT IN ('interested','collecting_order') THEN NULL
      WHEN $1 IN ('exploring','future_interest','opted_out','done','confirmed','awaiting_payment','scheduled') THEN NULL
      ELSE follow_up_stage END`;
  const updated = await pool.query(
    `UPDATE conversations SET pipeline_state = $1, order_draft = COALESCE($2, order_draft),
       updated_at = CURRENT_TIMESTAMP ${lifecycleSql} WHERE id = $3
       AND ($4::int IS NULL OR (organization_id = $4 AND agent_mode = 'ai' AND NOT campaign_manual_hold))`,
    [state, orderDraft === null ? null : JSON.stringify(orderDraft), id, onlyIfAiForOrg]
  );
  if (!updated.rowCount) return;
  await refreshLeadQualification(id, null, { skipUnqualified: true });
}

async function getOrderDraft(id) {
  const conv = await queryOne('SELECT order_draft FROM conversations WHERE id = $1', [id]);
  try { return JSON.parse(conv?.order_draft || '{}'); } catch { return {}; }
}

/**
 * Intenta cambiar pipeline_state de 'collecting_order' → 'done' de forma atómica.
 * Retorna true si lo logró (este proceso crea el pedido), false si ya lo hizo otro.
 * Previene pedidos duplicados cuando dos mensajes llegan casi simultáneamente.
 */
// The instant the provider accepts a queued review can be later than its
// insertion into messages. A newer inbound or outbound ends this window.
const dueOrderReview = `
  m.conversation_id = c.id
  AND m.prompt_version = $REVIEW_VERSION
  AND m.direction = 'outbound' AND m.sent_by = 'ai'
  AND m.whatsapp_message_id IS NOT NULL
  AND m.status IN ('sent', 'delivered', 'read')
  AND COALESCE(m.outbound_queue->>'state', 'sent') = 'sent'
  AND m.created_at >= NOW() - INTERVAL '24 hours'
  AND COALESCE((m.outbound_queue->>'sentAt')::timestamptz, m.created_at::timestamptz)
       <= NOW() - INTERVAL '5 minutes'
  AND NOT EXISTS (
    SELECT 1 FROM messages newer
    WHERE newer.conversation_id = c.id
      AND (newer.created_at, newer.id) > (m.created_at, m.id)
  )`;

async function getDueOrderReviews(version) {
  return query(`SELECT m.id AS review_message_id, c.id, c.organization_id, c.phone_number,
    c.whatsapp_channel_id, c.order_draft
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.pipeline_state = 'collecting_order' AND c.agent_mode = 'ai'
      AND NOT c.campaign_manual_hold AND COALESCE(c.source_channel, 'whatsapp') = 'whatsapp'
      AND ${dueOrderReview.replace('$REVIEW_VERSION', '$1')}
    ORDER BY m.created_at, m.id LIMIT 25`, [version]);
}

async function claimOrderCreation(conversationId, { orgId = null, additionalOrderId = null, autoConfirmReview = null } = {}) {
  // Recheck persisted orders at the atomic claim, even when a stale cart or an
  // AI classification sends delivery coordination back into order collection.
  // An explicitly requested additional purchase may coexist with ONE known
  // active order; a newer order created by another turn still blocks it.
  const params = [conversationId, orgId, additionalOrderId];
  const reviewGuard = autoConfirmReview ? `
    AND c.agent_mode = 'ai' AND NOT c.campaign_manual_hold AND c.order_draft = $5
    AND EXISTS (
      SELECT 1 FROM messages m WHERE m.id = $4 AND ${dueOrderReview.replace('$REVIEW_VERSION', '$6')}
    )` : '';
  if (autoConfirmReview) params.push(autoConfirmReview.messageId, autoConfirmReview.draft, autoConfirmReview.version);
  const { rowCount } = await pool.query(
    `UPDATE conversations c
     SET pipeline_state = 'done', updated_at = NOW()
     WHERE c.id = $1 AND ($2::integer IS NULL OR c.organization_id = $2)
       AND c.pipeline_state = 'collecting_order'
       ${reviewGuard}
       AND NOT EXISTS (
         SELECT 1 FROM orders o
          WHERE o.organization_id = c.organization_id
            AND o.conversation_id = c.id
            AND ($3::bigint IS NULL OR o.id <> $3)
            AND o.status NOT IN ('cancelled', 'canceled')
            AND (o.created_at > NOW() - INTERVAL '10 minutes'
              OR (o.status IN ('draft','nuevo','sent','payment_received','por_despachar','asignado_ruta','en_camino','no_entregado')
                AND (COALESCE(o.updated_at, o.created_at) > NOW() - INTERVAL '7 days'
                  OR o.delivery_date >= (NOW() AT TIME ZONE 'America/Santiago')::date)))
       )`,
    params
  );
  return rowCount > 0; // true = ganamos el lock, false = ya lo creó otro proceso
}

// ─── SCHEDULED ORDERS ─────────────────────────────────────────────

async function createScheduledOrder({ orgId, conversationId, phone, customerName, productNotes, desiredDate, templateName }) {
  // Cancelar cualquier pedido agendado pendiente anterior de esta conversación
  // antes de crear uno nuevo (evita que el cron dispare el viejo y el nuevo)
  await pool.query(
    `UPDATE scheduled_orders SET status = 'cancelled'
     WHERE conversation_id = $1 AND organization_id = $2 AND status = 'pending'`,
    [conversationId, orgId]
  );
  const { rows: [row] } = await pool.query(
    `INSERT INTO scheduled_orders
       (organization_id, conversation_id, phone, customer_name, product_notes, desired_date, template_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [orgId, conversationId, phone, customerName || null, productNotes || null, desiredDate, templateName || null]
  );
  return row;
}

/**
 * Trae los pedidos agendados pendientes cuya fecha ya llegó (desired_date <= HOY).
 * @param {number|null} orgId - si null, trae de todas las orgs
 */
async function getPendingScheduledOrders(orgId = null) {
  // Excluir pedidos creados en los últimos 60 minutos: la conversación puede
  // seguir activa y el bot ya respondió en ella — no enviar template encima.
  const { rows } = await pool.query(
    `SELECT so.*, o.name AS org_name
     FROM scheduled_orders so
     JOIN organizations o ON o.id = so.organization_id
     WHERE so.status = 'pending'
       AND so.desired_date <= CURRENT_DATE
       AND so.created_at < NOW() - INTERVAL '60 minutes'
       ${orgId ? 'AND so.organization_id = $1' : ''}
     ORDER BY so.desired_date ASC`,
    orgId ? [orgId] : []
  );
  return rows;
}

async function markScheduledOrderSent(id, orgId) {
  if (!orgId) throw new Error('organization_id requerido para actualizar un pedido agendado');
  await pool.query(
    `UPDATE scheduled_orders SET status = 'sent', sent_at = NOW()
     WHERE id = $1 AND organization_id = $2`,
    [id, orgId]
  );
}

async function cancelScheduledOrder(id, orgId) {
  if (!orgId) throw new Error('organization_id requerido para cancelar un pedido agendado');
  await pool.query(
    `UPDATE scheduled_orders SET status = 'cancelled'
     WHERE id = $1 AND organization_id = $2`,
    [id, orgId]
  );
}

// ─── MESSAGES ─────────────────────────────────────────────────────

async function saveMessage({ conversationId, whatsappMessageId, direction, content, type = 'text', status = null, sentBy = 'ai', agentType = null, mediaId = null, aiProvider = null, aiModel = null, promptVersion = null, replyQuote = null, botExecution = null }) {
  status = status || (direction === 'outbound' && (type === 'template' || content?.startsWith('[Template:')) ? 'pending' : 'sent');
  const insert = `INSERT INTO messages (conversation_id, whatsapp_message_id, direction, content, type, status, sent_by, agent_type, media_id, ai_provider, ai_model, prompt_version, reply_quote)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (whatsapp_message_id) DO UPDATE SET
         sent_by = EXCLUDED.sent_by, agent_type = EXCLUDED.agent_type,
         ai_provider = EXCLUDED.ai_provider, ai_model = EXCLUDED.ai_model,
         prompt_version = EXCLUDED.prompt_version
       WHERE messages.conversation_id = EXCLUDED.conversation_id
         AND messages.direction = 'outbound' AND EXCLUDED.direction = 'outbound'
         AND messages.sent_by = 'human' AND EXCLUDED.sent_by = 'ai'
       RETURNING *`;
  const values = [conversationId, whatsappMessageId || null, direction, content, type, status, sentBy, agentType, mediaId || null, aiProvider, aiModel, promptVersion, replyQuote];
  try {
    if (botExecution && direction === 'inbound') {
      return await queryOne(`WITH saved AS (${insert}), execution AS (
        INSERT INTO bot_message_executions (message_id, organization_id, provider, events)
        SELECT saved.id, c.organization_id, $15,
          jsonb_build_array(jsonb_build_object('stage', 'received', 'at', clock_timestamp()))
        FROM saved JOIN conversations c ON c.id = saved.conversation_id
        WHERE c.organization_id = $14
      ) SELECT * FROM saved`, [...values, botExecution.organizationId, botExecution.provider]);
    }
    return await queryOne(insert, values);
  } catch (err) {
    if (botExecution && err.code === '42P01' && /bot_message_executions/.test(err.message || '')) {
      console.warn('[BotExecution] Registro no disponible durante la actualización de la base');
      return saveMessage({ conversationId, whatsappMessageId, direction, content, type, status, sentBy, agentType, mediaId, aiProvider, aiModel, promptVersion, replyQuote });
    }
    if (err.code === '23505') return null; // fallback por si acaso
    // Compatibilidad durante despliegues graduales: si una instancia empieza
    // a atender antes de que setup.js agregue la trazabilidad, no se pierde el
    // mensaje. La siguiente inicialización crea las columnas nuevas.
    if (!replyQuote && err.code === '42703' && /ai_provider|ai_model|prompt_version|reply_quote/.test(err.message || '')) {
      try {
        return await queryOne(
          `INSERT INTO messages (conversation_id, whatsapp_message_id, direction, content, type, status, sent_by, agent_type, media_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (whatsapp_message_id) DO UPDATE SET
             sent_by = EXCLUDED.sent_by, agent_type = EXCLUDED.agent_type
           WHERE messages.conversation_id = EXCLUDED.conversation_id
             AND messages.direction = 'outbound' AND EXCLUDED.direction = 'outbound'
             AND messages.sent_by = 'human' AND EXCLUDED.sent_by = 'ai'
           RETURNING *`,
          [conversationId, whatsappMessageId || null, direction, content, type, status, sentBy, agentType, mediaId || null]
        );
      } catch (legacyErr) {
        if (legacyErr.code === '23505') return null;
        throw legacyErr;
      }
    }
    throw err;
  }
}

async function setEvolutionMessageReaction(orgId, channelId, whatsappMessageId, reaction) {
  // Keep removals with their timestamp so an older webhook cannot restore an emoji.
  return queryOne(
    `UPDATE messages m
        SET reactions = jsonb_set(m.reactions, ARRAY[$4::text], $5::jsonb)
       FROM conversations c
      WHERE c.id = m.conversation_id AND c.organization_id = $1
        AND c.whatsapp_channel_id = $2 AND m.whatsapp_message_id = $3
        AND COALESCE((m.reactions -> $4::text ->> 'timestamp')::bigint, -1) <= $6::bigint
        AND (m.reactions -> $4::text) IS DISTINCT FROM $5::jsonb
      RETURNING m.id AS "messageId", m.conversation_id AS "conversationId", m.reactions`,
    [orgId, channelId, whatsappMessageId, reaction.actor, JSON.stringify({
      emoji: reaction.emoji,
      timestamp: reaction.timestamp,
    }), reaction.timestamp]
  );
}

async function getMessageByWhatsappId(orgId, whatsappMessageId) {
  if (!orgId || !whatsappMessageId) return null;
  return queryOne(
    `SELECT m.* FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE c.organization_id = $1 AND m.whatsapp_message_id = $2
      LIMIT 1`,
    [orgId, whatsappMessageId]
  );
}

async function saveWhatsappAttribution({ organizationId, conversationId, messageId = null, whatsappMessageId, provider, attribution, receivedAt = null }) {
  if (!organizationId || !conversationId || !whatsappMessageId || !provider || !attribution) return null;
  const saved = await queryOne(
    `INSERT INTO whatsapp_attributions (
       organization_id, conversation_id, message_id, whatsapp_message_id, provider,
       source_type, source_id, source_url, ctwa_clid, headline, body, media_type, media_url,
       campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name, raw_json,
       first_seen_at, last_seen_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$21)
     ON CONFLICT (organization_id, provider, whatsapp_message_id) DO UPDATE SET
       conversation_id = EXCLUDED.conversation_id,
       message_id = COALESCE(EXCLUDED.message_id, whatsapp_attributions.message_id),
       source_type = COALESCE(EXCLUDED.source_type, whatsapp_attributions.source_type),
       source_id = COALESCE(EXCLUDED.source_id, whatsapp_attributions.source_id),
       source_url = COALESCE(EXCLUDED.source_url, whatsapp_attributions.source_url),
       ctwa_clid = COALESCE(EXCLUDED.ctwa_clid, whatsapp_attributions.ctwa_clid),
       headline = COALESCE(EXCLUDED.headline, whatsapp_attributions.headline),
       body = COALESCE(EXCLUDED.body, whatsapp_attributions.body),
       media_type = COALESCE(EXCLUDED.media_type, whatsapp_attributions.media_type),
       media_url = COALESCE(EXCLUDED.media_url, whatsapp_attributions.media_url),
       campaign_id = COALESCE(EXCLUDED.campaign_id, whatsapp_attributions.campaign_id),
       campaign_name = COALESCE(EXCLUDED.campaign_name, whatsapp_attributions.campaign_name),
       adset_id = COALESCE(EXCLUDED.adset_id, whatsapp_attributions.adset_id),
       adset_name = COALESCE(EXCLUDED.adset_name, whatsapp_attributions.adset_name),
       ad_id = COALESCE(EXCLUDED.ad_id, whatsapp_attributions.ad_id),
       ad_name = COALESCE(EXCLUDED.ad_name, whatsapp_attributions.ad_name),
       raw_json = EXCLUDED.raw_json,
       first_seen_at = LEAST(whatsapp_attributions.first_seen_at, EXCLUDED.first_seen_at),
       last_seen_at = GREATEST(whatsapp_attributions.last_seen_at, EXCLUDED.last_seen_at)
     RETURNING *`,
    [organizationId, conversationId, messageId, whatsappMessageId, provider,
      attribution.sourceType, attribution.sourceId, attribution.sourceUrl, attribution.ctwaClid,
      attribution.headline, attribution.body, attribution.mediaType, attribution.mediaUrl,
      attribution.campaignId, attribution.campaignName, attribution.adsetId, attribution.adsetName,
      attribution.adId, attribution.adName, JSON.stringify(attribution.raw || attribution), receivedAt || new Date()]
  );
  await pool.query(
    `UPDATE conversations SET
       attribution_source_type = $3, attribution_source_id = $4,
       attribution_source_url = $5, attribution_headline = $6,
       attribution_campaign_id = $7, attribution_campaign_name = $8,
       attribution_ad_id = $9, attribution_ad_name = $10,
       attribution_first_seen_at = COALESCE(attribution_first_seen_at, $11),
       updated_at = NOW()
     WHERE id = $1 AND organization_id = $2`,
    [conversationId, organizationId, attribution.sourceType, attribution.sourceId,
      attribution.sourceUrl, attribution.headline, attribution.campaignId,
      attribution.campaignName, attribution.adId, attribution.adName, receivedAt || new Date()]
  );
  return saved;
}

async function getLatestWhatsappAttribution(orgId, conversationId) {
  return queryOne(
    `SELECT * FROM whatsapp_attributions
      WHERE organization_id = $1 AND conversation_id = $2
      ORDER BY last_seen_at DESC, id DESC LIMIT 1`,
    [orgId, conversationId]
  );
}

async function recoverWhatsappAttributionsFromOrders(orgId, userId, {
  from,
  to,
  provider,
  campaignName,
  firstPurchaseOnly = false,
} = {}) {
  const orderPhone = `RIGHT(regexp_replace(COALESCE(NULLIF(o.customer_phone, ''), c.phone_number, ''), '[^0-9]', '', 'g'), 9)`;
  const priorOrderPhone = `RIGHT(regexp_replace(COALESCE(NULLIF(previous.customer_phone, ''), previous_conversation.phone_number, ''), '[^0-9]', '', 'g'), 9)`;
  const attributedPhone = `RIGHT(regexp_replace(COALESCE(attributed_conversation.phone_number, ''), '[^0-9]', '', 'g'), 9)`;
  const shopifyPhone = `RIGHT(regexp_replace(COALESCE(shopify.customer_phone, ''), '[^0-9]', '', 'g'), 9)`;
  const firstPurchaseClause = firstPurchaseOnly ? `
      AND NOT EXISTS (
        SELECT 1
          FROM orders previous
          JOIN conversations previous_conversation
            ON previous_conversation.id = previous.conversation_id
           AND previous_conversation.organization_id = previous.organization_id
         WHERE previous.organization_id = o.organization_id
           AND COALESCE(previous.status, '') <> 'cancelled'
           AND (previous.created_at < o.created_at OR (previous.created_at = o.created_at AND previous.id < o.id))
           AND ${priorOrderPhone} = ${orderPhone}
      )
      AND NOT EXISTS (
        SELECT 1
          FROM shopify_orders shopify
         WHERE shopify.organization_id = o.organization_id
           AND COALESCE(shopify.financial_status, '') NOT IN ('voided', 'refunded')
           AND shopify.shopify_created_at < o.created_at
           AND ${shopifyPhone} = ${orderPhone}
      )` : '';
  const campaignKey = `recovery:${provider}:${from}:${to}`;
  const rows = await query(
    `WITH candidates AS (
       SELECT o.id AS order_id, o.conversation_id, o.created_at, o.total_price,
              c.contact_name, c.phone_number
         FROM orders o
         JOIN conversations c
           ON c.id = o.conversation_id AND c.organization_id = o.organization_id
         JOIN whatsapp_channels channel
           ON channel.id = c.whatsapp_channel_id AND channel.organization_id = o.organization_id
        WHERE o.organization_id = $1
          AND channel.provider = $4
          AND COALESCE(o.status, '') <> 'cancelled'
          AND (o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date >= $2::date
          AND (o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date <= $3::date
          AND LENGTH(${orderPhone}) >= 8
          AND NOT EXISTS (
            SELECT 1
              FROM whatsapp_attributions existing
              JOIN conversations attributed_conversation
                ON attributed_conversation.id = existing.conversation_id
               AND attributed_conversation.organization_id = existing.organization_id
             WHERE existing.organization_id = o.organization_id
               AND existing.first_seen_at <= (o.created_at AT TIME ZONE 'UTC')
               AND ${attributedPhone} = ${orderPhone}
          )
          ${firstPurchaseClause}
     ), inserted AS (
       INSERT INTO whatsapp_attributions (
         organization_id, conversation_id, whatsapp_message_id, provider,
         source_type, source_id, campaign_name, raw_json, first_seen_at, last_seen_at
       )
       SELECT $1, candidate.conversation_id, 'manual-recovery-order-' || candidate.order_id,
              $4, 'manual_recovery', $5, $6,
              jsonb_build_object(
                'reason', 'provider_outage_manual_order',
                'order_id', candidate.order_id,
                'from', $2::text,
                'to', $3::text,
                'first_purchase_only', $7::boolean,
                'created_by', $8::integer
              ),
              (candidate.created_at AT TIME ZONE 'UTC') - INTERVAL '1 second',
              (candidate.created_at AT TIME ZONE 'UTC') - INTERVAL '1 second'
         FROM candidates candidate
       ON CONFLICT (organization_id, provider, whatsapp_message_id) DO NOTHING
       RETURNING whatsapp_message_id
     )
     SELECT candidate.*
       FROM candidates candidate
       JOIN inserted ON inserted.whatsapp_message_id = 'manual-recovery-order-' || candidate.order_id
      ORDER BY candidate.created_at ASC, candidate.order_id ASC`,
    [orgId, from, to, provider, campaignKey, campaignName, Boolean(firstPurchaseOnly), userId]
  );
  const revenue = rows.reduce((sum, row) => {
    const raw = String(row.total_price || '');
    const numeric = /^\D*\d{1,3}([.]\d{3})+\D*$/.test(raw)
      ? Number(raw.replace(/[^0-9-]/g, ''))
      : Number(raw.replace(/[^0-9.-]/g, ''));
    return sum + (Number.isFinite(numeric) ? numeric : 0);
  }, 0);
  return { recovered: rows.length, revenue, records: rows };
}

async function getWhatsappAttributionReport(orgId, { from = null, to = null, provider = null } = {}) {
  const params = [orgId];
  const where = ['wa.organization_id = $1'];
  if (from) { params.push(from); where.push(`wa.first_seen_at >= $${params.length}::date`); }
  if (to) { params.push(to); where.push(`wa.first_seen_at < ($${params.length}::date + INTERVAL '1 day')`); }
  if (provider) { params.push(provider); where.push(`wa.provider = $${params.length}`); }
  const filtered = `
    SELECT wa.*, c.contact_name, c.phone_number,
           COALESCE(wa.campaign_id, wa.source_id, wa.source_url, wa.headline, 'whatsapp') AS campaign_key,
           CASE WHEN wa.source_type = 'manual_recovery' THEN 'recuperada'
                WHEN wa.campaign_id IS NOT NULL OR wa.ad_id IS NOT NULL OR wa.ctwa_clid IS NOT NULL
                THEN 'exacta' ELSE 'parcial' END AS precision
      FROM whatsapp_attributions wa
      JOIN conversations c ON c.id = wa.conversation_id
     WHERE ${where.join(' AND ')}`;
  const orderAmount = `CASE
    WHEN TRIM(o.total_price) ~ '^[^0-9]*[0-9]{1,3}([.][0-9]{3})+[^0-9]*$'
      THEN COALESCE(NULLIF(regexp_replace(o.total_price, '[^0-9-]', '', 'g'), '')::numeric, 0)
    ELSE COALESCE(NULLIF(regexp_replace(o.total_price, '[^0-9.-]', '', 'g'), '')::numeric, 0)
  END`;
  const summary = await query(
    `WITH filtered AS (${filtered}),
     campaigns AS (
       SELECT provider, campaign_key,
              MAX(COALESCE(campaign_name, ad_name, headline, 'Campaña de WhatsApp')) AS campaign_name,
              MAX(adset_name) AS adset_name, MAX(ad_name) AS ad_name,
              MAX(source_url) AS source_url,
              CASE WHEN BOOL_OR(precision = 'exacta') THEN 'exacta'
                   WHEN BOOL_OR(precision = 'recuperada') THEN 'recuperada'
                   ELSE 'parcial' END AS precision,
              COUNT(DISTINCT conversation_id)::int AS contacts,
              MIN(first_seen_at) AS first_seen_at, MAX(last_seen_at) AS last_seen_at
         FROM filtered GROUP BY provider, campaign_key
     ), order_matches AS (
       SELECT DISTINCT ON (o.id) f.provider, f.campaign_key, o.id,
              ${orderAmount} AS amount
         FROM filtered f JOIN orders o ON o.conversation_id = f.conversation_id
          AND o.created_at >= f.first_seen_at AND COALESCE(o.status, '') <> 'cancelled'
        ORDER BY o.id, f.first_seen_at DESC
     )
     SELECT c.*, COUNT(om.id)::int AS orders,
            COALESCE(SUM(om.amount), 0)::numeric AS revenue,
            ROUND(CASE WHEN c.contacts > 0 THEN COUNT(om.id)::numeric * 100 / c.contacts ELSE 0 END, 1) AS conversion_rate
       FROM campaigns c LEFT JOIN order_matches om
         ON om.provider = c.provider AND om.campaign_key = c.campaign_key
      GROUP BY c.provider, c.campaign_key, c.campaign_name, c.adset_name, c.ad_name,
               c.source_url, c.precision, c.contacts, c.first_seen_at, c.last_seen_at
      ORDER BY c.last_seen_at DESC`, params);
  const records = await query(
    `WITH filtered AS (${filtered}), latest AS (
       SELECT DISTINCT ON (conversation_id, campaign_key)
              * FROM filtered ORDER BY conversation_id, campaign_key, first_seen_at DESC
     ), order_matches AS (
       SELECT DISTINCT ON (o.id) f.conversation_id, f.campaign_key, o.id,
              ${orderAmount} AS amount
         FROM filtered f JOIN orders o ON o.conversation_id = f.conversation_id
          AND o.created_at >= f.first_seen_at AND COALESCE(o.status, '') <> 'cancelled'
        ORDER BY o.id, f.first_seen_at DESC
     )
     SELECT l.id, l.conversation_id, l.contact_name, l.phone_number, l.provider,
            l.source_type, l.source_id, l.source_url, l.headline, l.body,
            l.campaign_id, l.campaign_name, l.adset_name, l.ad_id, l.ad_name,
            l.precision, l.first_seen_at, l.last_seen_at,
            COUNT(DISTINCT o.id)::int AS orders,
            COALESCE(SUM(o.amount), 0)::numeric AS revenue
       FROM latest l LEFT JOIN order_matches o ON o.conversation_id = l.conversation_id
        AND o.campaign_key = l.campaign_key
      GROUP BY l.id, l.conversation_id, l.contact_name, l.phone_number, l.provider,
               l.source_type, l.source_id, l.source_url, l.headline, l.body,
               l.campaign_id, l.campaign_name, l.adset_name, l.ad_id, l.ad_name,
               l.precision, l.first_seen_at, l.last_seen_at
      ORDER BY l.first_seen_at DESC`, params);
  const totals = await queryOne(
    `WITH filtered AS (${filtered}), order_matches AS (
       SELECT DISTINCT ON (o.id) o.id,
              ${orderAmount} AS amount
         FROM filtered f JOIN orders o ON o.conversation_id = f.conversation_id
          AND o.created_at >= f.first_seen_at AND COALESCE(o.status, '') <> 'cancelled'
        ORDER BY o.id, f.first_seen_at DESC
     )
     SELECT (SELECT COUNT(DISTINCT conversation_id) FROM filtered)::int AS contacts,
            COUNT(order_matches.id)::int AS orders,
            COALESCE(SUM(order_matches.amount), 0)::numeric AS revenue
       FROM order_matches`, params);
  totals.conversionRate = totals.contacts ? Math.round(Number(totals.orders) * 1000 / Number(totals.contacts)) / 10 : 0;
  return { summary, records, totals };
}

async function getWhatsappBuyerReport(orgId, { from = null, to = null, provider = null } = {}) {
  const params = [orgId];
  const attributionWhere = ['wa.organization_id = $1'];
  if (provider) {
    params.push(provider);
    attributionWhere.push(`wa.provider = $${params.length}`);
  }
  const orderWhere = ["COALESCE(o.status, '') <> 'cancelled'"];
  const localOrderDate = `(o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santiago')::date`;
  if (from) {
    params.push(from);
    orderWhere.push(`${localOrderDate} >= $${params.length}::date`);
  }
  if (to) {
    params.push(to);
    orderWhere.push(`${localOrderDate} <= $${params.length}::date`);
  }
  const orderAmount = `CASE
    WHEN TRIM(o.total_price) ~ '^[^0-9]*[0-9]{1,3}([.][0-9]{3})+[^0-9]*$'
      THEN COALESCE(NULLIF(regexp_replace(o.total_price, '[^0-9-]', '', 'g'), '')::numeric, 0)
    ELSE COALESCE(NULLIF(regexp_replace(o.total_price, '[^0-9.-]', '', 'g'), '')::numeric, 0)
  END`;
  const matched = `
    SELECT DISTINCT ON (o.id)
           wa.id AS attribution_id, wa.conversation_id, wa.provider, wa.source_type,
           wa.source_id, wa.source_url, wa.ctwa_clid, wa.headline, wa.body,
           wa.campaign_id, wa.campaign_name, wa.adset_name, wa.ad_id, wa.ad_name,
           wa.first_seen_at, wa.last_seen_at,
           c.contact_name, c.phone_number,
           COALESCE(wa.campaign_id, wa.source_id, wa.source_url, wa.headline, 'whatsapp') AS campaign_key,
           CASE WHEN wa.source_type = 'manual_recovery' THEN 'recuperada'
                WHEN wa.campaign_id IS NOT NULL OR wa.ad_id IS NOT NULL OR wa.ctwa_clid IS NOT NULL
                THEN 'exacta' ELSE 'parcial' END AS precision,
           o.id AS order_id, o.created_at AS order_created_at, o.status AS order_status,
           o.items AS order_items, ${orderAmount} AS amount
      FROM whatsapp_attributions wa
      JOIN conversations c ON c.id = wa.conversation_id AND c.organization_id = wa.organization_id
      JOIN orders o ON o.organization_id = wa.organization_id
                   AND o.conversation_id = wa.conversation_id
                   AND (o.created_at AT TIME ZONE 'UTC') >= wa.first_seen_at
     WHERE ${attributionWhere.join(' AND ')} AND ${orderWhere.join(' AND ')}
     ORDER BY o.id, wa.first_seen_at DESC, wa.id DESC`;

  const summary = await query(
    `WITH matched AS (${matched})
     SELECT provider, campaign_key,
            MAX(COALESCE(campaign_name, ad_name, headline, 'Campaña de WhatsApp')) AS campaign_name,
            MAX(adset_name) AS adset_name, MAX(ad_name) AS ad_name, MAX(source_url) AS source_url,
            CASE WHEN BOOL_OR(precision = 'exacta') THEN 'exacta'
                 WHEN BOOL_OR(precision = 'recuperada') THEN 'recuperada'
                 ELSE 'parcial' END AS precision,
            COUNT(DISTINCT conversation_id)::int AS contacts,
            COUNT(DISTINCT order_id)::int AS orders,
            COALESCE(SUM(amount), 0)::numeric AS revenue,
            MIN(first_seen_at) AS first_seen_at, MAX(order_created_at) AS last_order_at,
            ROUND(CASE WHEN COUNT(DISTINCT conversation_id) > 0
              THEN COUNT(DISTINCT order_id)::numeric / COUNT(DISTINCT conversation_id) ELSE 0 END, 1) AS orders_per_buyer
       FROM matched
      GROUP BY provider, campaign_key
      ORDER BY last_order_at DESC`, params);

  const records = await query(
    `WITH matched AS (${matched})
     SELECT MIN(attribution_id) AS id, conversation_id, provider, campaign_key,
            MAX(contact_name) AS contact_name, MAX(phone_number) AS phone_number,
            MAX(source_type) AS source_type, MAX(source_id) AS source_id,
            MAX(source_url) AS source_url, MAX(headline) AS headline, MAX(body) AS body,
            MAX(campaign_id) AS campaign_id,
            MAX(COALESCE(campaign_name, ad_name, headline, 'Campaña de WhatsApp')) AS campaign_name,
            MAX(adset_name) AS adset_name, MAX(ad_id) AS ad_id, MAX(ad_name) AS ad_name,
            CASE WHEN BOOL_OR(precision = 'exacta') THEN 'exacta'
                 WHEN BOOL_OR(precision = 'recuperada') THEN 'recuperada'
                 ELSE 'parcial' END AS precision,
            MIN(first_seen_at) AS first_seen_at, MAX(last_seen_at) AS last_seen_at,
            COUNT(DISTINCT order_id)::int AS orders,
            COALESCE(SUM(amount), 0)::numeric AS revenue,
            MAX(order_created_at) AS last_order_at,
            (ARRAY_AGG(order_status ORDER BY order_created_at DESC, order_id DESC))[1] AS last_order_status,
            (ARRAY_AGG(order_items ORDER BY order_created_at DESC, order_id DESC))[1] AS latest_order_items
       FROM matched
      GROUP BY conversation_id, provider, campaign_key
      ORDER BY last_order_at DESC`, params);

  const totals = await queryOne(
    `WITH matched AS (${matched})
     SELECT COUNT(DISTINCT conversation_id)::int AS contacts,
            COUNT(DISTINCT order_id)::int AS orders,
            COALESCE(SUM(amount), 0)::numeric AS revenue
       FROM matched`, params);
  totals.buyers = totals.contacts;
  totals.ordersPerBuyer = totals.contacts
    ? Math.round(Number(totals.orders) * 10 / Number(totals.contacts)) / 10
    : 0;
  return { summary, records, totals, basis: 'purchase' };
}

async function getLeadJourneyRows(orgId, { from = null, to = null, provider = null } = {}) {
  const params = [orgId];
  const where = ['wa.organization_id = $1'];
  if (from) { params.push(from); where.push(`wa.first_seen_at >= $${params.length}::date`); }
  if (to) { params.push(to); where.push(`wa.first_seen_at < ($${params.length}::date + INTERVAL '1 day')`); }
  if (provider) { params.push(provider); where.push(`wa.provider = $${params.length}`); }
  return query(
    `WITH attributed AS (
       SELECT DISTINCT ON (wa.conversation_id)
              wa.conversation_id, wa.provider, wa.source_url, wa.headline,
              wa.campaign_id, wa.campaign_name, wa.adset_name, wa.ad_id, wa.ad_name,
              wa.first_seen_at
         FROM whatsapp_attributions wa
        WHERE ${where.join(' AND ')}
        ORDER BY wa.conversation_id, wa.first_seen_at ASC, wa.id ASC
     )
     SELECT c.id AS conversation_id, c.contact_name, c.phone_number, c.pipeline_state,
            c.order_draft, c.limbo_reason_code, c.limbo_reason_note,
            a.provider, a.source_url, a.headline, a.campaign_id,
            a.campaign_name, a.adset_name, a.ad_id, a.ad_name, a.first_seen_at,
            first_inbound.created_at AS first_inbound_at,
            first_response.created_at AS first_response_at,
            next_inbound.created_at AS first_customer_reply_at,
            ROUND(EXTRACT(EPOCH FROM ((first_response.created_at AT TIME ZONE 'UTC') - (first_inbound.created_at AT TIME ZONE 'UTC'))) / 60.0, 1) AS first_response_minutes,
            ROUND(EXTRACT(EPOCH FROM ((next_inbound.created_at AT TIME ZONE 'UTC') - (first_response.created_at AT TIME ZONE 'UTC'))) / 60.0, 1) AS customer_reply_minutes,
            ROUND(EXTRACT(EPOCH FROM (NOW() - (last_message.created_at AT TIME ZONE 'UTC'))) / 3600.0, 1) AS silent_hours,
            COALESCE(message_stats.messages_count, 0)::int AS messages_count,
            COALESCE(message_stats.inbound_count, 0)::int AS inbound_count,
            COALESCE(message_stats.outbound_count, 0)::int AS outbound_count,
            COALESCE(message_stats.has_outbound_url, FALSE) AS has_outbound_url,
            COALESCE(NULLIF(c.order_draft, '{}'), '') <> '' AS has_product_draft,
            COALESCE(order_stats.orders_count, 0)::int AS orders_count,
            order_stats.first_order_at,
            COALESCE(link_stats.tracked_links, 0)::int AS tracked_links,
            COALESCE(link_stats.tracked_clicks, 0)::int AS tracked_clicks,
            link_stats.first_clicked_at,
            recent_inbound.recent_inbound_text,
            last_message.direction AS last_message_direction,
            last_message.created_at AS last_message_at
       FROM attributed a
       JOIN conversations c ON c.id = a.conversation_id AND c.organization_id = $1
       LEFT JOIN LATERAL (
         SELECT m.created_at FROM messages m
          WHERE m.conversation_id = c.id AND m.direction = 'inbound'
            AND (m.created_at AT TIME ZONE 'UTC') >= a.first_seen_at
          ORDER BY m.created_at ASC, m.id ASC LIMIT 1
       ) first_inbound ON TRUE
       LEFT JOIN LATERAL (
         SELECT m.created_at FROM messages m
          WHERE m.conversation_id = c.id AND m.direction = 'outbound'
            AND first_inbound.created_at IS NOT NULL AND m.created_at >= first_inbound.created_at
          ORDER BY m.created_at ASC, m.id ASC LIMIT 1
       ) first_response ON TRUE
       LEFT JOIN LATERAL (
         SELECT m.created_at FROM messages m
          WHERE m.conversation_id = c.id AND m.direction = 'inbound'
            AND first_response.created_at IS NOT NULL AND m.created_at > first_response.created_at
          ORDER BY m.created_at ASC, m.id ASC LIMIT 1
       ) next_inbound ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS messages_count,
                COUNT(*) FILTER (WHERE m.direction = 'inbound')::int AS inbound_count,
                COUNT(*) FILTER (WHERE m.direction = 'outbound')::int AS outbound_count,
                BOOL_OR(m.direction = 'outbound' AND m.content ~* 'https?://') AS has_outbound_url
           FROM messages m WHERE m.conversation_id = c.id
            AND (m.created_at AT TIME ZONE 'UTC') >= a.first_seen_at
       ) message_stats ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS orders_count, MIN(o.created_at) AS first_order_at
           FROM orders o WHERE o.organization_id = $1 AND o.conversation_id = c.id
            AND COALESCE(o.status, '') <> 'cancelled'
            AND (o.created_at AT TIME ZONE 'UTC') >= a.first_seen_at
       ) order_stats ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS tracked_links,
                COALESCE(SUM(t.click_count), 0)::int AS tracked_clicks,
                MIN(t.first_clicked_at) AS first_clicked_at
           FROM conversation_tracking_links t
          WHERE t.organization_id = $1 AND t.conversation_id = c.id
            AND t.message_id IS NOT NULL
            AND t.created_at >= a.first_seen_at
       ) link_stats ON TRUE
       LEFT JOIN LATERAL (
         SELECT STRING_AGG(recent.content, E'\n' ORDER BY recent.created_at) AS recent_inbound_text
           FROM (
             SELECT m.content, m.created_at FROM messages m
              WHERE m.conversation_id = c.id AND m.direction = 'inbound'
                AND (m.created_at AT TIME ZONE 'UTC') >= a.first_seen_at
              ORDER BY m.created_at DESC, m.id DESC LIMIT 8
           ) recent
       ) recent_inbound ON TRUE
       LEFT JOIN LATERAL (
         SELECT m.direction, m.created_at FROM messages m
          WHERE m.conversation_id = c.id
            AND (m.created_at AT TIME ZONE 'UTC') >= a.first_seen_at
          ORDER BY m.created_at DESC, m.id DESC LIMIT 1
       ) last_message ON TRUE
      ORDER BY a.first_seen_at DESC`,
    params
  );
}

async function createConversationTrackingLink({ organizationId, conversationId, token, destinationUrl, linkKind, createdBy }) {
  return queryOne(
    `INSERT INTO conversation_tracking_links
       (organization_id, conversation_id, token, destination_url, link_kind, created_by)
     SELECT $1, c.id, $3, $4, $5, $6
       FROM conversations c
      WHERE c.id = $2 AND c.organization_id = $1
     RETURNING *`,
    [organizationId, conversationId, token, destinationUrl, linkKind, createdBy || null]
  );
}

async function setConversationLimboReason(organizationId, conversationId, reasonCode, note = null) {
  return queryOne(
    `UPDATE conversations SET limbo_reason_code = $3, limbo_reason_note = $4,
       limbo_reason_updated_at = NOW(), updated_at = NOW()
      WHERE id = $2 AND organization_id = $1
      RETURNING id, limbo_reason_code, limbo_reason_note, limbo_reason_updated_at`,
    [organizationId, conversationId, reasonCode, note]
  );
}

async function getConversationTrackingLinkByToken(token) {
  return queryOne(
    `SELECT id, destination_url FROM conversation_tracking_links WHERE token = $1`,
    [token]
  );
}

async function attachConversationTrackingLinksToMessage(organizationId, conversationId, messageId, tokens) {
  if (!tokens?.length || !messageId) return [];
  return query(
    `UPDATE conversation_tracking_links
        SET message_id = $3
      WHERE organization_id = $1 AND conversation_id = $2
        AND token = ANY($4::text[]) AND message_id IS NULL
      RETURNING id, token`,
    [organizationId, conversationId, messageId, tokens]
  );
}

async function recordConversationTrackingClick(id) {
  return queryOne(
    `UPDATE conversation_tracking_links
        SET click_count = click_count + 1,
            first_clicked_at = COALESCE(first_clicked_at, NOW()),
            last_clicked_at = NOW()
      WHERE id = $1
      RETURNING id, click_count, first_clicked_at, last_clicked_at`,
    [id]
  );
}

async function saveAdAttribution({ organizationId, conversationId, messageId, referral }) {
  if (!organizationId || !conversationId || !messageId || !referral) return null;
  return queryOne(
    `INSERT INTO ad_conversation_attributions
       (organization_id, conversation_id, message_id, provider, source_type, source_id,
        ctwa_clid, source_url, headline, body, raw_payload, attributed_at)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,m.created_at AT TIME ZONE 'UTC'
       FROM messages m
       JOIN conversations c ON c.id=m.conversation_id
      WHERE m.id=$3 AND c.id=$2 AND c.organization_id=$1
     ON CONFLICT (message_id) DO NOTHING
     RETURNING *`,
    [organizationId, conversationId, messageId, referral.provider || 'meta', referral.sourceType || null,
      referral.sourceId || null, referral.ctwaClid || null, referral.sourceUrl || null,
      referral.headline || null, referral.body || null, JSON.stringify(referral.raw || {})]
  );
}

async function saveMessageMediaBlob(orgId, messageId, data, contentType) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  if (!orgId || !messageId || !buffer.length || buffer.length > 16 * 1024 * 1024) return null;
  return queryOne(
    `INSERT INTO message_media_blobs (message_id, organization_id, content_type, data)
     SELECT m.id, c.organization_id, $3, $4
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = $2 AND c.organization_id = $1
     ON CONFLICT (message_id) DO UPDATE SET
       content_type = EXCLUDED.content_type,
       data = EXCLUDED.data
     RETURNING message_id, organization_id, content_type`,
    [orgId, messageId, String(contentType || 'application/octet-stream'), buffer]
  );
}

async function getMessageMediaBlob(orgId, messageId) {
  return queryOne(
    `SELECT content_type, data
       FROM message_media_blobs
      WHERE organization_id = $1 AND message_id = $2`,
    [orgId, messageId]
  );
}

async function getMessagesByConversation(conversationId, limit = 80) {
  // Traer los N más recientes (DESC) y luego invertir para mostrar en orden cronológico (ASC)
  const rows = await query(
    `SELECT m.*,
            c.whatsapp_channel_id,
            COALESCE(wc.name, CASE WHEN cfg.provider = 'kapso' THEN 'WhatsApp Oficial (Kapso)' ELSE 'WhatsApp Oficial' END) AS whatsapp_channel_name,
            COALESCE(wc.phone_number, cfg.display_phone_number, cfg.twilio_phone_number) AS business_phone_number,
            COALESCE(wc.provider, cfg.provider, 'meta') AS whatsapp_provider
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN whatsapp_channels wc ON wc.id = c.whatsapp_channel_id
       LEFT JOIN whatsapp_configs cfg ON cfg.organization_id = c.organization_id
      WHERE m.conversation_id = $1
      ORDER BY m.created_at DESC LIMIT $2`,
    [conversationId, limit]
  );
  return rows.reverse();
}

async function getMessagesByCustomerPhone(orgId, phoneNumber, limit = 80, excludePersonal = false) {
  const normalized = normalizePhone(phoneNumber);
  if (!normalized) return [];
  const rows = await query(
    `SELECT recent.* FROM (
       SELECT m.*,
              EXISTS (SELECT 1 FROM broadcast_campaign_recipients bcr
                WHERE bcr.organization_id = c.organization_id
                  AND bcr.whatsapp_message_id = m.whatsapp_message_id
                  AND bcr.result_status IN ('accepted', 'unknown')
                  AND COALESCE(bcr.template_name, '') !~* '^(cobro|cobranza|pedido_salio|pedido_en_camino|payment|delivery)') AS is_marketing,
              c.whatsapp_channel_id,
              wc.name AS whatsapp_channel_name,
              wc.phone_number AS whatsapp_channel_phone,
              CASE WHEN c.whatsapp_channel_id IS NULL THEN COALESCE(cfg.provider, 'meta') ELSE wc.provider END AS whatsapp_provider,
              CASE WHEN c.whatsapp_channel_id IS NULL THEN cfg.display_phone_number ELSE wc.phone_number END AS business_phone_number
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN whatsapp_channels wc ON wc.id = c.whatsapp_channel_id
         LEFT JOIN whatsapp_configs cfg ON cfg.organization_id = c.organization_id
        WHERE c.organization_id = $1
          AND (NOT $4::boolean OR wc.assigned_user_id IS NULL)
          AND regexp_replace(COALESCE(c.phone_number, ''), '[^0-9]', '', 'g') = $2
        ORDER BY m.created_at DESC
        LIMIT $3
     ) recent
     ORDER BY recent.created_at ASC`,
    [orgId, normalized, limit, excludePersonal]
  );
  return rows;
}


async function getLastMessages(conversationId, limit = 10, { includeQueued = false, excludeStickers = false } = {}) {
  const rows = await query(
    `SELECT * FROM messages m WHERE conversation_id = $1
      AND (COALESCE(to_jsonb(m)->'outbound_queue'->>'state','sent')='sent'
        OR ($3 AND to_jsonb(m)->'outbound_queue'->>'state' IN ('queued', 'processing')))
      AND (NOT $4 OR m.type IS DISTINCT FROM 'sticker')
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [conversationId, limit, includeQueued, excludeStickers]
  );
  return rows.reverse();
}

async function updateMessageStatus(whatsappMessageId, status, error = null, orgId) {
  if (!orgId || !['sent', 'delivered', 'read', 'failed'].includes(status)) return null;
  const raw = Array.isArray(error) ? error[0] : error;
  const detail = raw ? {
    code: raw.code ?? null,
    message: String(raw.error_data?.details || raw.message || raw.title || (typeof raw === 'string' ? raw : 'Error del proveedor')).slice(0, 1000),
  } : null;
  return queryOne(
    `UPDATE messages m SET status = $1, delivery_error = $3::jsonb
       FROM conversations c
      WHERE m.whatsapp_message_id = $2 AND c.id = m.conversation_id AND c.organization_id = $4
        AND (m.status = $1 OR m.status = 'pending'
          OR (m.status = 'sent' AND $1 IN ('delivered','read','failed'))
          OR (m.status = 'delivered' AND $1 = 'read'))
      RETURNING m.*`,
    [status, whatsappMessageId, status === 'failed' ? JSON.stringify(detail) : null, orgId]
  );
}

/**
 * Devuelve cuántos minutos hace que un humano envió el último mensaje en esta conversación.
 * Si nunca hubo respuesta humana, devuelve Infinity.
 */
async function minutesSinceLastHumanReply(conversationId) {
  const row = await queryOne(
    `SELECT created_at FROM messages
     WHERE conversation_id = $1 AND direction = 'outbound' AND sent_by = 'human'
     ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );
  if (!row?.created_at) return Infinity;
  return (Date.now() - new Date(row.created_at).getTime()) / 1000 / 60;
}

// ─── PRODUCTS CACHE ───────────────────────────────────────────────

async function cacheProducts(orgId, dataSourceId, products) {
  for (const p of products) {
    await pool.query(
      `INSERT INTO products_cache (organization_id, data_source_id, external_id, title, description, price, compare_at_price, sku, inventory_quantity, image_url, tags, product_type, handle, raw_json, cached_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, CURRENT_TIMESTAMP)
       ON CONFLICT(organization_id, data_source_id, external_id) DO UPDATE SET
         title = EXCLUDED.title, description = EXCLUDED.description, price = EXCLUDED.price,
         compare_at_price = EXCLUDED.compare_at_price, sku = EXCLUDED.sku,
         inventory_quantity = EXCLUDED.inventory_quantity, image_url = EXCLUDED.image_url,
         tags = EXCLUDED.tags, product_type = EXCLUDED.product_type,
         handle = EXCLUDED.handle, raw_json = EXCLUDED.raw_json, cached_at = CURRENT_TIMESTAMP`,
      [
        orgId, dataSourceId,
        p.externalId, p.title, p.description, p.price, p.compareAtPrice,
        p.sku, p.inventoryQuantity, p.imageUrl, p.tags, p.productType, p.handle, p.rawJson,
      ]
    );
  }
}

async function getCachedProducts(orgId) {
  const rows = await query('SELECT * FROM products_cache WHERE organization_id = $1 ORDER BY title ASC', [orgId]);
  const weight = await getSetting(orgId, 'goat_cheese_weight');
  return weight ? rows.map(row => require('../services/catalog-facts').applyCheeseWeight(row, weight)) : rows;
}

async function getProductsCacheAge(orgId) {
  const row = await queryOne('SELECT MIN(cached_at) as oldest FROM products_cache WHERE organization_id = $1', [orgId]);
  if (!row?.oldest) return Infinity;
  return (Date.now() - new Date(row.oldest).getTime()) / 1000 / 60;
}

// ─── ORDERS ───────────────────────────────────────────────────────

async function getCollectionState(orgId, phone, client = pool) {
  return require('../services/payment-collection').getCollectionState(orgId, phone, client, normalizePhone);
}

async function lockCollectionCustomer(client, orgId, phone) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`collection:${orgId}:${normalizePhone(phone)}`]);
}

async function createOrder({ conversationId, organizationId, items, customerName, customerPhone, shippingAddress, totalPrice, status = 'draft', note = null, deliveryDate = null, personalOfferId = null, personalOfferDiscountAmount = null, personalOfferTrays = null, adTrialOfferPhone = null, creationGuard = null, manualDeliveryPoint = null, billingSnapshot = null }) {
  const insert = async (sql, params) => creationGuard
    ? require('../services/order-creation-policy').persistBotOrder(pool, {
        orgId: organizationId, conversationId, additionalOrderId: creationGuard.additionalOrderId || null,
        afterInsert: async (client, order) => {
          if (adTrialOfferPhone) {
            if (normalizePhone(customerPhone) !== adTrialOfferPhone) {
              throw Object.assign(new Error('El teléfono no coincide con la oferta de prueba.'), { code: 'AD_TRIAL_UNAVAILABLE' });
            }
            await require('../services/ad-trial-offer').redeem(client, organizationId, adTrialOfferPhone, order.id);
          }
          await require('../services/campaign-offers-store').redeemGroups(client, organizationId, conversationId, order.id, items);
        },
      }, sql, params)
    : queryOne(sql, params);
  const order = await insert(
    `INSERT INTO orders (conversation_id, organization_id, items, customer_name, customer_phone, shipping_address, total_price, status, notes, delivery_note, delivery_date, manual_delivery_point${billingSnapshot ? ', billing_snapshot' : ''})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10::date, NULLIF($11::jsonb, 'null'::jsonb)${billingSnapshot ? ', $12::jsonb' : ''}) RETURNING *`,
    [conversationId, organizationId, JSON.stringify(items), customerName, customerPhone, JSON.stringify(shippingAddress), totalPrice, status, note || null, deliveryDate, manualDeliveryPoint,
      ...(billingSnapshot ? [billingSnapshot] : [])]
  );
  // Un pedido ya persistido es la fuente de verdad. Cerrar cualquier toma de
  // pedido anterior evita que el bot retome un carrito obsoleto después de
  // que el equipo creó o corrigió la orden manualmente desde el chat.
  if (conversationId) {
    await pool.query(
      `UPDATE conversations
          SET pipeline_state = 'done', order_draft = '{}', updated_at = NOW()
        WHERE id = $1 AND organization_id = $2`,
      [conversationId, organizationId]
    );
    await refreshLeadQualification(conversationId, organizationId, { skipUnqualified: true });
  }
  if (personalOfferId) {
    await pool.query(
      `UPDATE personal_offers
          SET status = 'redeemed', redeemed_order_id = $1, redeemed_at = NOW(),
              redeemed_discount_amount = $5, redeemed_trays = $6
        WHERE id = $2 AND organization_id = $3 AND conversation_id = $4
          AND status = 'sent' AND expires_at > NOW()`,
      [order.id, personalOfferId, organizationId, conversationId, personalOfferDiscountAmount, personalOfferTrays]
    );
  }
  // Actualizar last_order_at en contacts para que el broadcast lo excluya correctamente
  if (customerPhone) {
    const normPhone = normalizePhone(customerPhone);
    pool.query(
      `UPDATE contacts SET last_order_at = NOW(), updated_at = NOW()
       WHERE organization_id = $1 AND phone = $2`,
      [organizationId, normPhone]
    ).catch(() => {});
  }
  // Invalidar caché de reenganche — el cliente ya tiene un pedido activo
  const today = new Date().toISOString().slice(0, 10);
  pool.query(
    `UPDATE reengagement_daily_cache SET candidates = NULL WHERE organization_id = $1 AND cache_date = $2`,
    [organizationId, today]
  ).catch(() => {});
  return order;
}

async function createStoreOrder({ conversationId, organizationId, items, customerName, customerPhone, shippingAddress, expectedTotal, manualDeliveryPoint = null }) {
  const requested = new Map();
  for (const item of items || []) {
    const productId = Number(item?.productId);
    const quantity = Number(item?.quantity);
    if (!Number.isSafeInteger(productId) || productId < 1 || !Number.isSafeInteger(quantity) || quantity < 1) {
      throw Object.assign(new Error('Producto o cantidad inválida'), { status: 400 });
    }
    const accumulated = (requested.get(productId) || 0) + quantity;
    if (accumulated > 1000) throw Object.assign(new Error('Cantidad inválida'), { status: 400 });
    requested.set(productId, accumulated);
  }
  if (!requested.size) throw Object.assign(new Error('Agrega al menos un producto'), { status: 400 });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`store:${organizationId}:${String(customerPhone).replace(/\D/g, '').slice(-9)}`]);
    const xlPricing = require('../services/xl-welcome-pricing');
    const xlContext = await xlPricing.context(client, organizationId, customerPhone);
    const ids = [...requested.keys()];
    const { rows: products } = await client.query(
      `SELECT id, title, price, stock, active, is_business, sku
         FROM products
        WHERE organization_id = $1 AND id = ANY($2::int[])
        FOR UPDATE`,
      [organizationId, ids]
    );
    const productMap = new Map(products.map(product => [Number(product.id), product]));
    const resolvedItems = [];
    let total = 0;

    for (const [productId, quantity] of requested) {
      const product = productMap.get(productId);
      if (!product || product.active === false || product.is_business === true) {
        throw Object.assign(new Error(`Producto ${productId} no disponible`), { status: 400 });
      }
      const price = Number(product.price);
      const stock = Number(product.stock);
      if (!Number.isFinite(price) || price < 0) throw Object.assign(new Error('Precio inválido'), { status: 400 });
      if (Number.isFinite(stock) && stock >= 0 && stock < quantity) {
        throw Object.assign(new Error(`Stock insuficiente para ${product.title}. Disponible: ${stock}`), {
          status: 409,
          code: 'INSUFFICIENT_STOCK',
        });
      }
      resolvedItems.push({ id: product.id, title: product.title, quantity, price });
      total += price * quantity;
    }

    const quantityPricing = require('../services/quantity-pricing');
    const { rows: quantitySettings } = await client.query('SELECT value FROM settings WHERE organization_id = $1 AND key = $2', [organizationId, quantityPricing.SETTING]);
    const quantityProducts = quantityPricing.decorate(products, quantityPricing.parseConfig(quantitySettings[0]?.value));
    const adjusted = quantityPricing.storePrices(resolvedItems, quantityProducts, xlContext);
    resolvedItems.splice(0, resolvedItems.length, ...adjusted);
    total = Math.round(resolvedItems.reduce((sum, item) => sum + item.price * item.quantity, 0));
    const { rows: shippingSettings } = await client.query('SELECT value FROM settings WHERE organization_id = $1 AND key = $2', [organizationId, 'store_shipping_rule']);
    const shippingRule = quantityPricing.shippingForStore(quantityPricing.parseShipping(shippingSettings[0]?.value), xlContext.enabled);
    const shipping = quantityPricing.withShipping({ items: resolvedItems, total }, shippingRule);
    total = shipping.total;
    if (shipping.deliveryFee != null) shippingAddress = {...shippingAddress, delivery_fee: shipping.deliveryFee, products_total: shipping.productsTotal};
    if (expectedTotal != null && Number(expectedTotal) !== total) {
      throw Object.assign(new Error('El precio cambió. Revisa el total actualizado antes de confirmar.'), { status: 409, code: 'PRICE_CHANGED' });
    }
    for (const [productId, quantity] of requested) {
      await client.query(
        `UPDATE products
            SET stock = CASE WHEN stock >= 0 THEN stock - $1 ELSE stock END,
                updated_at = NOW()
          WHERE id = $2 AND organization_id = $3`,
        [quantity, productId, organizationId]
      );
    }

    const { rows: [order] } = await client.query(
      `INSERT INTO orders (conversation_id, organization_id, items, customer_name, customer_phone, shipping_address, total_price, status, manual_delivery_point)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', NULLIF($8::jsonb, 'null'::jsonb)) RETURNING *`,
      [conversationId, organizationId, JSON.stringify(resolvedItems), customerName, customerPhone,
        JSON.stringify(shippingAddress), total.toFixed(0), manualDeliveryPoint]
    );
    await client.query('COMMIT');

    if (customerPhone) {
      const normPhone = normalizePhone(customerPhone);
      pool.query(
        `UPDATE contacts SET last_order_at = NOW(), updated_at = NOW()
          WHERE organization_id = $1 AND phone = $2`,
        [organizationId, normPhone]
      ).catch(() => {});
    }
    const today = new Date().toISOString().slice(0, 10);
    pool.query(
      `UPDATE reengagement_daily_cache SET candidates = NULL WHERE organization_id = $1 AND cache_date = $2`,
      [organizationId, today]
    ).catch(() => {});

    return { order, resolvedItems, total, deliveryFee: shipping.deliveryFee, productsTotal: shipping.productsTotal };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function updateOrder(id, updates, orgId = null) {
  if (updates && updates.status === 'cancelled') {
    try {
      await require('../services/campaign-offers-store').releaseOnCancel(getPool(), orgId, id);
    } catch (error) {
      console.warn('[DB] no se pudo liberar la oferta personal:', error.message);
    }
  }
  const keys = Object.keys(updates);
  const values = Object.values(updates);
  const assignments = keys.map((k, i) => `${k} = $${i + 1}`);
  if (keys.includes('shipping_address')) {
    const addressParam = keys.indexOf('shipping_address') + 1;
    assignments.push(`manual_delivery_point = CASE WHEN shipping_address IS NOT DISTINCT FROM $${addressParam} THEN manual_delivery_point END`);
  }
  const setClause = assignments.join(', ');
  values.push(id);
  let where = `id = $${values.length}`;
  if (orgId !== null && orgId !== undefined) {
    values.push(orgId);
    where += ` AND organization_id = $${values.length}`;
  }
  const sql = `UPDATE orders SET ${setClause} WHERE ${where} RETURNING *`;
  if (updates.status !== 'entregado' || orgId == null) return queryOne(sql, values);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [order] } = await client.query(sql, values);
    await saveMissingCustomerLocation(client, orgId, 'bot', order);
    await client.query('COMMIT');
    return order || null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getOrdersByOrg(orgId) {
  return query('SELECT * FROM orders WHERE organization_id = $1 ORDER BY created_at DESC', [orgId]);
}

async function getLatestPendingOrderByConversation(conversationId) {
  return queryOne(
    `SELECT * FROM orders WHERE conversation_id = $1 AND status IN ('sent','draft','payment_received')
     ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );
}

/**
 * Pedidos de la conversación a los que puede corresponder un comprobante de
 * pago, en orden de prioridad:
 *   1. Entregados por transferencia SIN comprobante válido (se les mandó el
 *      cobro; es lo más probable cuando llega una captura).
 *   2. Pedidos en curso todavía no pagados (flujo pre-entrega).
 * Devuelve hasta 5 para que quien llama elija por monto.
 */
async function getOrdersAwaitingPayment(conversationId, { acrossChannels = false } = {}) {
  return query(
    `SELECT o.*,
            CASE WHEN o.payment_method = 'mixto' THEN o.payment_transfer_amount ELSE o.total_price::numeric END AS payment_due_amount,
            (o.status IN ('entregado', 'paid') OR o.delivered_at IS NOT NULL) AS is_delivered,
            (SELECT COUNT(*) FROM payment_proofs pp WHERE pp.order_id = o.id AND pp.status = 'pending')::int AS proofs_pending
       FROM conversations anchor
       JOIN orders o ON o.organization_id = anchor.organization_id
       LEFT JOIN conversations order_chat ON order_chat.id = o.conversation_id
        AND order_chat.organization_id = o.organization_id
      WHERE anchor.id = $1
        AND (o.conversation_id = anchor.id OR ($2::boolean
          AND LENGTH(anchor.phone_number) >= 8
          AND regexp_replace(COALESCE(NULLIF(o.customer_phone, ''), order_chat.phone_number, ''), '[^0-9]', '', 'g')
            = anchor.phone_number))
        AND (NOT $2::boolean OR (
          o.status <> 'paid'
          AND COALESCE(o.payment_method, 'transferencia') IN ('transferencia', 'mixto')
          AND COALESCE(o.delivered_at, o.updated_at, o.created_at) > NOW() - INTERVAL '60 days'
          AND NOT EXISTS (SELECT 1 FROM payment_proofs pp
                           WHERE pp.organization_id = o.organization_id AND pp.order_id = o.id
                             AND pp.status IN ('verified','pre_verified')
                             AND pp.verification_method IS DISTINCT FROM 'chat_installment')
        ))
        AND (
          ((o.status IN ('entregado', 'paid') OR o.delivered_at IS NOT NULL) AND o.payment_method IN ('transferencia', 'mixto')
             AND NOT EXISTS (SELECT 1 FROM payment_proofs pp
                              WHERE pp.order_id = o.id AND pp.status IN ('verified','pre_verified')
                             AND pp.verification_method IS DISTINCT FROM 'chat_installment')
             AND COALESCE(o.payment_marked_at, o.updated_at, o.created_at) > NOW() - INTERVAL '60 days')
          OR o.status IN ('sent','draft','payment_received','nuevo','por_despachar','en_camino')
          OR ($2::boolean AND o.status = 'asignado_ruta')
        )
      ORDER BY (o.status IN ('entregado', 'paid') OR o.delivered_at IS NOT NULL) DESC, o.created_at DESC
      LIMIT CASE WHEN $2::boolean THEN NULL ELSE 5 END`,
    [conversationId, acrossChannels]
  );
}

/**
 * Busca el pedido activo más reciente de una conversación para inyectar
 * contexto al bot. Incluye todos los estados no terminales.
 */
/**
 * Último pedido ENTREGADO (o pagado) de la conversación en los últimos N días.
 * Lo usa el bot para resolver reclamos de entrega incompleta ("pedí 3, llegó 1").
 */
async function getRecentDeliveredOrder(conversationId, days = 7) {
  return queryOne(
    `SELECT o.*
       FROM conversations anchor
       JOIN orders o
         ON o.organization_id = anchor.organization_id
        AND (
          o.conversation_id = anchor.id
          OR (
            LENGTH(regexp_replace(COALESCE(anchor.phone_number, ''), '\\D', '', 'g')) >= 9
            AND LENGTH(regexp_replace(COALESCE(o.customer_phone, ''), '\\D', '', 'g')) >= 9
            AND RIGHT(regexp_replace(anchor.phone_number, '\\D', '', 'g'), 9)
                = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 9)
          )
        )
      WHERE anchor.id = $1
        AND o.status IN ('entregado', 'paid')
        AND COALESCE(o.updated_at, o.created_at) > NOW() - ($2 || ' days')::interval
      ORDER BY (o.conversation_id = anchor.id) DESC,
               COALESCE(o.updated_at, o.created_at) DESC
      LIMIT 1`,
    [conversationId, String(days)]
  );
}

async function getActiveOrderForBot(conversationId) {
  // Un pedido que lleva más de 7 días sin moverse ya no es "activo" para el
  // bot: casi siempre se entregó y nadie lo cerró en el CRM. Contarlo como
  // activo hace que el bot diga "en preparación" de algo que el cliente
  // recibió hace dos semanas. Excepción: pedidos con fecha de entrega
  // programada que aún no llega (reprogramados).
  return queryOne(
    `SELECT * FROM orders
     WHERE conversation_id = $1
       AND status IN ('draft','nuevo','sent','payment_received','por_despachar','asignado_ruta','en_camino','no_entregado')
       AND (COALESCE(updated_at, created_at) > NOW() - INTERVAL '7 days'
            OR (delivery_date IS NOT NULL AND delivery_date >= CURRENT_DATE))
     ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );
}
// Nota: 'draft' incluido — los pedidos COD que crea el bot nacen como 'draft'
// y nadie los mueve a 'nuevo' hasta que el CRM lo hace. Sin 'draft' el bot
// "olvidaba" el pedido en el siguiente mensaje del cliente.

// ─── PRODUCTS PROPIOS ─────────────────────────────────────────────

async function getProducts(orgId, onlyActive = false) {
  const cond = onlyActive ? 'AND active = TRUE' : '';
  return query(
    `SELECT * FROM products WHERE organization_id = $1 ${cond} ORDER BY position ASC, id ASC`,
    [orgId]
  );
}

async function getProductById(orgId, id) {
  return queryOne('SELECT * FROM products WHERE organization_id = $1 AND id = $2', [orgId, id]);
}

async function createProduct(orgId, { title, description, price, comparePrice, sku, stock, imageUrl, active, position, category, isBusiness, bulkPrice, bulkMinQty }) {
  return queryOne(
    `INSERT INTO products (organization_id, title, description, price, compare_price, sku, stock, image_url, active, position, category, is_business, bulk_price, bulk_min_qty)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
    [orgId, title, description || null, price, comparePrice || null, sku || null,
     stock ?? -1, imageUrl || null, active !== false, position || 0, category || null, isBusiness === true,
     bulkPrice || null, bulkMinQty || null]
  );
}

async function updateProduct(orgId, id, updates) {
  const allowed = { title:1, description:1, price:1, compare_price:1, sku:1, stock:1, image_url:1, active:1, position:1, category:1, is_business:1, bulk_price:1, bulk_min_qty:1, unit_cost:1, min_margin_pct:1, updated_at:1 };
  const keys   = Object.keys(updates).filter(k => allowed[k]);
  if (!keys.length) return getProductById(orgId, id);
  const values = keys.map(k => updates[k]);
  const set    = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  values.push(id, orgId);
  return queryOne(
    `UPDATE products SET ${set}, updated_at = NOW() WHERE id = $${values.length - 1} AND organization_id = $${values.length} RETURNING *`,
    values
  );
}

async function deleteProduct(orgId, id) {
  return queryOne('DELETE FROM products WHERE id = $1 AND organization_id = $2 RETURNING id', [id, orgId]);
}

// ─── PAYMENT PROOFS ────────────────────────────────────────────────

async function savePaymentProof({ orgId, conversationId, orderId, mediaId, customerPhone, customerName, orderSummary,
                                   extractedAmount, extractedDate, extractedBank, extractedReference, aiConfidence, amountMatches, status }) {
  const { withProofTransaction, findTransferProof } = require('../services/chat-payment-proofs');
  return withProofTransaction(pool, orgId, async client => {
    const duplicate = await findTransferProof(client, orgId, {
      customerPhone, amount: extractedAmount, reference: extractedReference, date: extractedDate,
    }, true);
    if (duplicate) return null;
    const { rows: [proof] } = await client.query(
      `INSERT INTO payment_proofs
       (organization_id, conversation_id, order_id, media_id, customer_phone, customer_name, order_summary,
        extracted_amount, extracted_date, extracted_bank, extracted_reference, ai_confidence, amount_matches, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14, 'pending')) RETURNING *`,
      [orgId, conversationId, orderId || null, mediaId, customerPhone || null, customerName || null, orderSummary || null,
       extractedAmount || null, extractedDate || null, extractedBank || null, extractedReference || null,
       aiConfidence || null, amountMatches ?? null, status || null]
    );
    return proof;
  });
}

async function getPaymentProofs(orgId, statusFilter = null) {
  const cond = statusFilter ? 'AND pp.status = $2' : '';
  const args = statusFilter ? [orgId, statusFilter] : [orgId];
  return query(
    `SELECT pp.*, c.phone_number, c.contact_name,
            o.id AS linked_order_id,
            o.items AS linked_order_items,
            o.total_price AS linked_order_total,
            o.status AS linked_order_status,
            o.delivery_date AS linked_order_delivery_date,
            o.created_at AS linked_order_created_at,
            bm.date AS bank_movement_date,
            bm.amount AS bank_movement_amount,
            bm.payer AS bank_movement_payer,
            bm.doc_number AS bank_movement_reference,
            bm.match_method AS bank_match_method
     FROM payment_proofs pp
     LEFT JOIN conversations c ON pp.conversation_id = c.id
     LEFT JOIN orders o
       ON o.id = pp.order_id
      AND o.organization_id = pp.organization_id
     LEFT JOIN bank_movements bm
       ON bm.id = pp.bank_movement_id
      AND bm.organization_id = pp.organization_id
     WHERE pp.organization_id = $1 ${cond}
     ORDER BY pp.created_at DESC`,
    args
  );
}

async function updatePaymentProof(id, { status, notes }, orgId) {
  if (!orgId) throw new Error('Organización requerida');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [current] } = await client.query(
      "SELECT verification_method FROM payment_proofs WHERE id=$1 AND organization_id=$2 FOR UPDATE", [id, orgId]
    );
    if (current?.verification_method?.startsWith('chat_')) {
      throw Object.assign(new Error('Revisa este comprobante desde el chat de Pagos.'), { status: 409 });
    }
    const { rows: [proof] } = await client.query(
      `UPDATE payment_proofs
          SET status = $1, notes = $2,
              verification_method = CASE WHEN $1 = 'verified' AND bank_movement_id IS NULL THEN 'manual' ELSE verification_method END
        WHERE id = $3 AND organization_id = $4 RETURNING *`,
      [status, notes || null, id, orgId]);
    if (proof && status === 'verified' && proof.order_id) {
      const { rows: [order] } = await client.query(
        'SELECT * FROM orders WHERE id=$1 AND organization_id=$2 FOR UPDATE', [proof.order_id, orgId]
      );
      if (!order) throw new Error('Pedido del comprobante no encontrado');
      const installments = await installmentTotal(client, orgId, 'bot', proof.order_id);
      if (installments && order.status !== 'paid' && Number(proof.extracted_amount) !== transferAmount(order) - installments) {
        throw Object.assign(new Error('El comprobante debe cubrir el saldo pendiente. Registra los pagos parciales desde Pagos.'), { status: 409 });
      }
      const result = await client.query("UPDATE orders SET status = 'paid', payment_method = COALESCE(payment_method, 'transferencia'), payment_marked_at = COALESCE(payment_marked_at, NOW()), updated_at = NOW() WHERE id = $1 AND organization_id = $2 RETURNING id", [proof.order_id, orgId]);
      if (!result.rowCount) throw new Error('Pedido del comprobante no encontrado');
    }
    await client.query('COMMIT');
    return proof || null;
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}

// ─── ESCALATION FEEDBACK ──────────────────────────────────────

async function saveEscalationFeedback(orgId, conversationId, messageContent, escalationReason, feedback) {
  return queryOne(
    `INSERT INTO escalation_feedback (organization_id, conversation_id, message_content, escalation_reason, feedback)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [orgId, conversationId, messageContent, escalationReason || '', feedback]
  );
}

async function getEscalationNegativeExamples(orgId, limit = 8) {
  return query(
    `SELECT message_content, escalation_reason, created_at
     FROM escalation_feedback
     WHERE organization_id = $1 AND feedback = 'unnecessary'
     ORDER BY created_at DESC LIMIT $2`,
    [orgId, limit]
  );
}

async function setLastEscalation(conversationId, triggerMessage, reason) {
  await pool.query(
    `UPDATE conversations
     SET last_escalation_trigger = $1, last_escalation_reason = $2, last_escalation_at = CURRENT_TIMESTAMP,
         escalation_reminder_at = NULL
     WHERE id = $3`,
    [triggerMessage, reason, conversationId]
  );
}

async function clearLastEscalation(conversationId) {
  await pool.query(
    `UPDATE conversations
     SET last_escalation_trigger = NULL, last_escalation_reason = NULL, last_escalation_at = NULL,
         escalation_reminder_at = NULL
     WHERE id = $1`,
    [conversationId]
  );
}

// ─── CONTACTS ─────────────────────────────────────────────────────

/**
 * Obtiene el perfil de un contacto por teléfono.
 * Devuelve null si no existe.
 */
async function getContact(orgId, phone) {
  return queryOne(
    'SELECT * FROM contacts WHERE organization_id = $1 AND phone = $2',
    [orgId, phone]
  );
}

/**
 * Crea o actualiza el perfil de un contacto.
 * Solo actualiza los campos que vienen con valor (no pisa datos existentes con null).
 *
 * @param {number} orgId
 * @param {object} data - { phone, name?, email?, address?, city?, region?, notes?, shopifyId?, source? }
 */
async function upsertContact(orgId, { phone, name, email, address, city, region, notes, shopifyId, source, address2, addressDescription } = {}) {
  if (!phone) return null;
  phone = normalizePhone(phone); // siempre normalizar antes de guardar
  if (!phone) return null;
  await pool.query(
    `INSERT INTO contacts (organization_id, phone, name, email, address, city, region, notes, shopify_id, source, address1, address2, address_description, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $5, $11, $12, NOW())
     ON CONFLICT (organization_id, phone) DO UPDATE SET
       name       = COALESCE(EXCLUDED.name,       contacts.name),
       email      = COALESCE(EXCLUDED.email,      contacts.email),
       address    = COALESCE(EXCLUDED.address,    contacts.address),
       address1   = COALESCE(EXCLUDED.address1, contacts.address1),
       address2   = COALESCE(EXCLUDED.address2, contacts.address2),
       address_description = COALESCE(EXCLUDED.address_description, contacts.address_description),
       manual_delivery_point = CASE
         WHEN COALESCE(EXCLUDED.address1, contacts.address1) IS NOT DISTINCT FROM contacts.address1
          AND COALESCE(EXCLUDED.city, contacts.city) IS NOT DISTINCT FROM contacts.city
         THEN contacts.manual_delivery_point END,
       city       = COALESCE(EXCLUDED.city,       contacts.city),
       region     = COALESCE(EXCLUDED.region,     contacts.region),
       notes      = COALESCE(EXCLUDED.notes,      contacts.notes),
       shopify_id = COALESCE(EXCLUDED.shopify_id, contacts.shopify_id),
       source     = COALESCE(contacts.source, EXCLUDED.source),
       updated_at = NOW()`,
    [orgId, phone, normalizeName(name), email || null, address || null, city || null, region || null, notes || null, shopifyId || null,
      ['facebook', 'instagram', 'whatsapp'].includes(source) ? source : 'whatsapp', address2 ?? null, addressDescription ?? null]
  );
  return getContact(orgId, phone);
}

/**
 * Upsert completo de un cliente de Shopify en la tabla contacts.
 * Guarda todos los campos ricos para servir la lista de clientes desde DB local.
 *
 * @param {number} orgId
 * @param {object} c - objeto de cliente de shopifyApi.getAllCustomers
 */
async function upsertShopifyCustomerProfile(orgId, c) {
  const rawPhone = c.phone || null;
  const phone    = rawPhone ? normalizePhone(rawPhone) : null;
  const shopifyId = c.id ? String(c.id) : null;

  // Necesitamos al menos teléfono (es el ID canónico) para hacer upsert seguro
  if (!phone) return;

  const addr = c.address || {};
  const lastOrderData = c.lastOrder ? {
    name:       c.lastOrder.name,
    items:      (c.lastOrder.items || []).map(i => i.title || i.name || i),
    totalPrice: parseFloat(c.lastOrder.totalPrice || 0),
    createdAt:  c.lastOrder.createdAt,
  } : null;

  await pool.query(
    `INSERT INTO contacts
       (organization_id, phone, name, email,
        address1, address2, city, province, zip, country,
        total_spent, orders_count, tags, shopify_id,
        shopify_created_at, last_order_data, currency, shopify_note,
        contact_type, shopify_synced_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16::jsonb,$17,$18,'customer',NOW(),NOW(),NOW())
     ON CONFLICT (organization_id, phone) DO UPDATE SET
       name               = COALESCE(EXCLUDED.name,          contacts.name),
       email              = COALESCE(EXCLUDED.email,         contacts.email),
       address1           = COALESCE(contacts.address, EXCLUDED.address1, contacts.address1),
       address2           = CASE WHEN contacts.address IS NOT NULL THEN contacts.address2 ELSE COALESCE(EXCLUDED.address2, contacts.address2) END,
       city               = CASE WHEN contacts.address IS NOT NULL THEN contacts.city ELSE COALESCE(EXCLUDED.city, contacts.city) END,
       province           = EXCLUDED.province,
       zip                = EXCLUDED.zip,
       country            = EXCLUDED.country,
       total_spent        = EXCLUDED.total_spent,
       orders_count       = EXCLUDED.orders_count,
       tags               = EXCLUDED.tags,
       shopify_id         = COALESCE(EXCLUDED.shopify_id,    contacts.shopify_id),
       shopify_created_at = COALESCE(EXCLUDED.shopify_created_at, contacts.shopify_created_at),
       last_order_data    = EXCLUDED.last_order_data,
       currency           = EXCLUDED.currency,
       shopify_note       = EXCLUDED.shopify_note,
       contact_type       = 'customer',
       shopify_synced_at  = NOW(),
       updated_at         = NOW()`,
    [
      orgId, phone,
      normalizeName(c.name),
      c.email || null,
      addr.address1 || null,
      addr.address2 || null,
      addr.city || null,
      addr.province || null,
      addr.zip || null,
      addr.country || null,
      parseFloat(c.totalSpent || 0),
      parseInt(c.ordersCount || 0),
      JSON.stringify(c.tags || []),
      shopifyId,
      c.createdAt || null,
      lastOrderData ? JSON.stringify(lastOrderData) : null,
      c.currency || 'CLP',
      c.note || null,
    ]
  );
}

/**
 * Actualiza el tipo de cliente (personal / empresa).
 */
async function updateContactClientType(orgId, phone, clientType) {
  if (!['personal', 'empresa'].includes(clientType)) throw new Error('clientType inválido');
  phone = normalizePhone(phone);
  if (!phone) throw new Error('Teléfono inválido');
  const localPhone = /^569\d{8}$/.test(phone) ? phone.slice(2) : null;
  const variants = [...new Set([phone, `+${phone}`, localPhone].filter(Boolean))];

  // Los contactos históricos pueden existir como 9XXXXXXXX, 569XXXXXXXX o
  // +569XXXXXXXX. Mantenerlos sincronizados evita que la bandeja lea una fila
  // antigua con un tipo diferente.
  await pool.query(
    `UPDATE contacts
        SET client_type = $3, updated_at = NOW()
      WHERE organization_id = $1
        AND phone = ANY($2::text[])`,
    [orgId, variants, clientType]
  );
  await pool.query(
    `INSERT INTO contacts (organization_id, phone, client_type, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (organization_id, phone) DO UPDATE
       SET client_type = EXCLUDED.client_type, updated_at = NOW()`,
    [orgId, phone, clientType]
  );
  return getContact(orgId, phone);
}

/**
 * Marca o desmarca opt-out de un contacto.
 * @param {number} orgId
 * @param {string} phone - teléfono normalizado
 * @param {boolean} value - true = no quiere mensajes, false = sí quiere
 */
async function setContactOptOut(orgId, phone, value) {
  phone = normalizePhone(phone);
  if (!phone) return null;
  if (value) {
    return queryOne(
      `INSERT INTO contacts (organization_id, phone, opt_out, updated_at)
       VALUES ($1, $2, TRUE, NOW())
       ON CONFLICT (organization_id, phone) DO UPDATE SET opt_out = TRUE, updated_at = NOW()
       RETURNING *`,
      [orgId, phone],
    );
  }
  await pool.query(
    `UPDATE contacts SET opt_out = $3, updated_at = NOW()
     WHERE organization_id = $1 AND phone = $2`,
    [orgId, phone, !!value]
  );
  return getContact(orgId, phone);
}

/**
 * Registra o actualiza un contacto como lead al recibir un mensaje.
 * No sobreescribe datos existentes ni baja de 'customer' a 'lead'.
 */
async function touchLead(orgId, phone, name = null) {
  if (!phone) return;
  phone = normalizePhone(phone);
  const savedName = await savedCustomerName(orgId, phone);
  await pool.query(
    `INSERT INTO contacts (organization_id, phone, name, contact_type, source, last_seen_at, updated_at)
     VALUES ($1, $2, $3, 'lead', 'whatsapp', NOW(), NOW())
     ON CONFLICT (organization_id, phone) DO UPDATE SET
       name         = CASE WHEN ${usableNameSql('contacts.name')} THEN contacts.name ELSE EXCLUDED.name END,
       contact_type = COALESCE(contacts.contact_type, 'lead'),
       source       = COALESCE(contacts.source, 'whatsapp'),
       last_seen_at = NOW(),
       updated_at   = NOW()`,
    [orgId, phone, savedName || normalizeName(name)]
  );
}

/**
 * Promueve un contacto de lead a customer al confirmar un pedido.
 */
async function promoteToCustomer(orgId, phone) {
  if (!phone) return;
  await pool.query(
    `UPDATE contacts SET contact_type = 'customer', updated_at = NOW()
     WHERE organization_id = $1 AND phone = $2`,
    [orgId, phone]
  );
}

/**
 * Lista contactos con filtros opcionales.
 */
async function getContacts(orgId, { type = null, search = null, limit = 100, offset = 0 } = {}) {
  const conditions = ['organization_id = $1'];
  const params = [orgId];
  let i = 2;
  if (type) { conditions.push(`contact_type = $${i++}`); params.push(type); }
  if (search) {
    conditions.push(`(name ILIKE $${i} OR phone ILIKE $${i})`);
    params.push(`%${search}%`);
    i++;
  }
  params.push(limit, offset);
  return query(
    `SELECT * FROM contacts WHERE ${conditions.join(' AND ')}
     ORDER BY last_seen_at DESC NULLS LAST, updated_at DESC
     LIMIT $${i} OFFSET $${i + 1}`,
    params
  );
}

async function countContacts(orgId, type = null) {
  const cond = type ? 'AND contact_type = $2' : '';
  const args = type ? [orgId, type] : [orgId];
  const row  = await queryOne(`SELECT COUNT(*) as n FROM contacts WHERE organization_id = $1 ${cond}`, args);
  return parseInt(row?.n || 0);
}

// ─── SETTINGS ─────────────────────────────────────────────────────

async function getSetting(orgId, key) {
  const row = await queryOne(
    'SELECT value FROM settings WHERE organization_id = $1 AND key = $2',
    [orgId, key]
  );
  return row?.value || null;
}

async function setSetting(orgId, key, value) {
  await pool.query(
    `INSERT INTO settings (organization_id, key, value) VALUES ($1, $2, $3)
     ON CONFLICT(organization_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [orgId, key, value]
  );
}

// ─── RE-ENGANCHE: calibración, caché y predicciones ──────────────────

async function saveCalibration(orgId, result) {
  await pool.query(
    `INSERT INTO org_reengagement_calibration
       (organization_id, calibration_factor, bucket_factors, accuracy_rate, mean_error_days,
        total_predictions, customers_analyzed, bucket_stats, top_customers, insight, calibrated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT(organization_id) DO UPDATE SET
       calibration_factor  = EXCLUDED.calibration_factor,
       bucket_factors      = EXCLUDED.bucket_factors,
       accuracy_rate       = EXCLUDED.accuracy_rate,
       mean_error_days     = EXCLUDED.mean_error_days,
       total_predictions   = EXCLUDED.total_predictions,
       customers_analyzed  = EXCLUDED.customers_analyzed,
       bucket_stats        = EXCLUDED.bucket_stats,
       top_customers       = EXCLUDED.top_customers,
       insight             = EXCLUDED.insight,
       calibrated_at       = EXCLUDED.calibrated_at`,
    [
      orgId,
      result.calibrationFactor,
      JSON.stringify(result.bucketFactors),
      result.accuracyRate,
      result.meanErrorDays,
      result.totalPredictions,
      result.customersAnalyzed,
      JSON.stringify(result.bucketStats),
      JSON.stringify(result.topCustomers),
      result.insight,
      result.calibratedAt,
    ]
  );
}

async function getCalibration(orgId) {
  const row = await queryOne(
    `SELECT * FROM org_reengagement_calibration WHERE organization_id = $1`,
    [orgId]
  );
  if (!row) return null;
  return {
    calibrationFactor:  parseFloat(row.calibration_factor),
    bucketFactors:      row.bucket_factors,
    accuracyRate:       parseFloat(row.accuracy_rate),
    meanErrorDays:      parseFloat(row.mean_error_days),
    totalPredictions:   row.total_predictions,
    customersAnalyzed:  row.customers_analyzed,
    bucketStats:        row.bucket_stats,
    topCustomers:       row.top_customers,
    insight:            row.insight,
    calibratedAt:       row.calibrated_at,
  };
}

async function getDailyCache(orgId, date) {
  const row = await queryOne(
    `SELECT * FROM reengagement_daily_cache WHERE organization_id=$1 AND cache_date=$2`,
    [orgId, date]
  );
  return row ? row.candidates : null;
}

async function saveDailyCache(orgId, date, candidates) {
  await pool.query(
    `INSERT INTO reengagement_daily_cache (organization_id, cache_date, candidates, total_candidates)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT(organization_id, cache_date) DO UPDATE SET
       candidates=$3, total_candidates=$4`,
    [orgId, date, JSON.stringify(candidates), candidates.length]
  );
}

async function savePredictions(orgId, candidates, today) {
  for (const c of candidates) {
    const predictedBuyDate = c.predictedDays != null
      ? new Date(Date.now() + c.predictedDays * 86400000).toISOString().slice(0, 10)
      : null;
    await pool.query(
      `INSERT INTO reengagement_predictions
         (organization_id, customer_phone, customer_name, prediction_date,
          confidence_raw, confidence_calibrated, predicted_days, predicted_buy_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(organization_id, customer_phone, prediction_date) DO NOTHING`,
      [orgId, c.phone, c.name, today,
       c.confidenceRaw ?? c.confidence,
       c.confidence,
       c.predictedDays,
       predictedBuyDate]
    );
  }
}

async function markMessageSent(orgId, phone, today, templateName) {
  await pool.query(
    `UPDATE reengagement_predictions
     SET message_sent=TRUE, message_sent_at=NOW(), template_name=$4
     WHERE organization_id=$1 AND customer_phone=$2 AND prediction_date=$3`,
    [orgId, phone, today, templateName || null]
  );
}

async function getPendingOutcomeCheck(orgId, beforeDate) {
  return query(
    `SELECT * FROM reengagement_predictions
     WHERE organization_id=$1 AND outcome_checked=FALSE AND prediction_date < $2
     ORDER BY prediction_date ASC LIMIT 200`,
    [orgId, beforeDate]
  );
}

async function saveOutcome(orgId, phone, predictionDate, bought, daysToActualBuy) {
  const isMiss = !bought; // si no compró = miss (independiente de si se mandó msg)
  await pool.query(
    `UPDATE reengagement_predictions
     SET outcome_checked=TRUE, outcome_date=CURRENT_DATE,
         actually_bought=$4, days_to_actual_buy=$5, miss_flag=$6
     WHERE organization_id=$1 AND customer_phone=$2 AND prediction_date=$3`,
    [orgId, phone, predictionDate, bought, daysToActualBuy, isMiss]
  );
}

async function getAccuracyStats(orgId) {
  return queryOne(
    `SELECT
       COUNT(*) FILTER (WHERE outcome_checked)                          AS total_checked,
       COUNT(*) FILTER (WHERE outcome_checked AND actually_bought)      AS total_bought,
       COUNT(*) FILTER (WHERE miss_flag AND confidence_calibrated >= 80) AS high_conf_misses,
       COUNT(*) FILTER (WHERE miss_flag AND NOT message_sent AND confidence_calibrated >= 80) AS missed_no_msg,
       AVG(days_to_actual_buy) FILTER (WHERE actually_bought)          AS avg_days_to_buy
     FROM reengagement_predictions
     WHERE organization_id=$1 AND prediction_date >= CURRENT_DATE - INTERVAL '60 days'`,
    [orgId]
  );
}

async function bulkDeleteBotOrders(orgId, ids) {
  if (!ids?.length) return 0;
  const { rowCount } = await pool.query(
    'DELETE FROM orders WHERE organization_id = $1 AND id = ANY($2::int[])',
    [orgId, ids]
  );
  return rowCount;
}

async function bulkDeleteShopifyOrders(orgId, shopifyOrderIds) {
  if (!shopifyOrderIds?.length) return 0;
  const { rowCount } = await pool.query(
    'DELETE FROM shopify_orders WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[])',
    [orgId, shopifyOrderIds]
  );
  return rowCount;
}

async function bulkUpdateBotOrderStatus(orgId, ids, status) {
  if (!ids?.length) return 0;
  if (status === 'entregado') return bulkCompleteDeliveries(orgId, 'bot', ids);
  const { rowCount } = await pool.query(
    `UPDATE orders SET status = $1
     WHERE organization_id = $2 AND id = ANY($3::int[])
       AND NOT ($1 IN ('paid', 'payment_received') AND payment_method IS NOT DISTINCT FROM 'efectivo'
         AND payment_record_source IS NOT DISTINCT FROM 'collection_cash_reset')`,
    [status, orgId, ids]
  );
  return rowCount;
}

async function bulkUpdateShopifyOrderStatus(orgId, shopifyOrderIds, crmStatus) {
  if (!shopifyOrderIds?.length) return 0;
  if (crmStatus === 'entregado') return bulkCompleteDeliveries(orgId, 'shopify', shopifyOrderIds);
  const { rowCount } = await pool.query(
    `UPDATE shopify_orders SET crm_status = $1
     WHERE organization_id = $2 AND shopify_order_id = ANY($3::text[])`,
    [crmStatus, orgId, shopifyOrderIds]
  );
  return rowCount;
}

async function bulkCompleteDeliveries(orgId, source, ids) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const isBot = source === 'bot';
    const sql = isBot
      ? `UPDATE orders SET status = 'entregado', delivered_at = COALESCE(delivered_at, NOW())
           WHERE organization_id = $1 AND id = ANY($2::int[]) RETURNING *`
      : `UPDATE shopify_orders SET crm_status = 'entregado', delivered_at = COALESCE(delivered_at, NOW())
           WHERE organization_id = $1 AND shopify_order_id = ANY($2::text[]) RETURNING *`;
    const { rows, rowCount } = await client.query(sql, [orgId, ids]);
    for (const order of rows) await saveMissingCustomerLocation(client, orgId, source, order);
    await client.query('COMMIT');
    return rowCount;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// ─── SHOPIFY ORDERS CACHE ─────────────────────────────────────────────

/**
 * Upsert bulk de órdenes Shopify en nuestra DB.
 * orders: array de objetos ya normalizados con campos del schema.
 */
async function upsertShopifyOrders(orgId, orders) {
  if (!orders?.length) return;
  for (const o of orders) {
    // Saltar órdenes canceladas — no deben afectar historial ni métricas
    if (o.cancelledAt || o.financialStatus === 'VOIDED' ||
        (typeof o.financialStatus === 'string' && o.financialStatus.toLowerCase() === 'voided')) {
      continue;
    }
    // getAllOrders devuelve formato GraphQL camelCase:
    // o.createdAt, o.totalPrice (number), o.financialStatus, o.fulfillmentStatus
    // o.customer.name (ya formateado), o.customer.phone/email
    // o.items (ya mapeados): [{ title, quantity, price }]
    const customerName  = normalizeName(o.customer?.name || null);
    const customerEmail = o.customer?.email || null;
    const customerPhone = normalizePhone(
      o.customer?.phone
      || o.shippingAddress?.phone
      || o.billingAddress?.phone
      || null
    ) || null;
    const shippingCity  = o.shippingAddress?.city || o.billingAddress?.city || null;
    const items         = (o.items || []).map(li => ({
      name:     li.title || li.name,
      quantity: li.quantity,
      price:    li.price,
      sku:      li.sku || null,
      variantId: li.variantId || null,
      variantTitle: li.variantTitle || null,
      productId: li.productId || null,
      productTitle: li.productTitle || null,
    }));
    const createdAt     = o.createdAt || null;

    await pool.query(
      `INSERT INTO shopify_orders
         (organization_id, shopify_order_id, shopify_name, financial_status, fulfillment_status,
          total_price, customer_name, customer_email, customer_phone, shipping_city,
          items, raw_json, shopify_created_at, synced_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
       ON CONFLICT (organization_id, shopify_order_id) DO UPDATE SET
         shopify_name        = EXCLUDED.shopify_name,
         -- La importación refresca el espejo de Shopify, pero nunca debe
         -- deshacer estados de pago o entrega ya confirmados dentro del CRM.
         financial_status    = CASE
           WHEN shopify_orders.payment_marked_at IS NOT NULL
             OR shopify_orders.payment_record_source IS NOT NULL
           THEN shopify_orders.financial_status
           ELSE EXCLUDED.financial_status
         END,
         fulfillment_status  = CASE
           WHEN shopify_orders.delivered_at IS NOT NULL
           THEN shopify_orders.fulfillment_status
           ELSE EXCLUDED.fulfillment_status
         END,
         total_price         = CASE
           WHEN shopify_orders.delivery_modified IS TRUE THEN shopify_orders.total_price
           ELSE EXCLUDED.total_price
         END,
         customer_name       = EXCLUDED.customer_name,
         customer_email      = EXCLUDED.customer_email,
         customer_phone      = EXCLUDED.customer_phone,
         shipping_city       = EXCLUDED.shipping_city,
         items               = CASE
           WHEN shopify_orders.delivery_modified IS TRUE THEN shopify_orders.items
           ELSE EXCLUDED.items
         END,
         raw_json            = EXCLUDED.raw_json,
         shopify_created_at  = EXCLUDED.shopify_created_at,
         synced_at           = NOW()`,
      [
        orgId,
        String(o.id),
        o.name || null,
        o.financialStatus || null,
        o.fulfillmentStatus || null,
        o.totalPrice || null,
        customerName,
        customerEmail,
        customerPhone,
        shippingCity,
        JSON.stringify(items),
        JSON.stringify(o),
        createdAt,
      ]
    );

    // Sincronizar cliente en la tabla contacts (usando phone normalizado)
    const contactPhone = normalizePhone(customerPhone);
    const shippingAddress1 = o.shippingAddress?.address1 || o.billingAddress?.address1 || null;
    if (contactPhone) {
      await pool.query(
        `INSERT INTO contacts
           (organization_id, phone, name, email, city, address1, contact_type, shopify_id,
            total_orders, last_order_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'customer',$7,1,$8,NOW(),NOW())
         ON CONFLICT (organization_id, phone) DO UPDATE SET
           name          = COALESCE(EXCLUDED.name,     contacts.name),
           email         = COALESCE(EXCLUDED.email,    contacts.email),
           city          = COALESCE(EXCLUDED.city,     contacts.city),
           address1      = COALESCE(EXCLUDED.address1, contacts.address1),
           contact_type  = 'customer',
           shopify_id    = COALESCE(EXCLUDED.shopify_id, contacts.shopify_id),
           total_orders  = (
             SELECT COUNT(*) FROM shopify_orders
             WHERE organization_id = $1
               AND customer_phone = ANY(ARRAY[
                     $2,
                     CASE WHEN $2 ~ '^569' THEN SUBSTRING($2 FROM 3) END,
                     CASE WHEN $2 ~ '^9'   THEN '56' || $2 END,
                     '+' || $2
                   ])
           ),
           last_order_at = GREATEST(contacts.last_order_at, EXCLUDED.last_order_at),
           updated_at    = NOW()`,
        [
          orgId,
          contactPhone,
          customerName,
          customerEmail,
          shippingCity,
          shippingAddress1,
          o.customer?.id ? String(o.customer.id) : null,
          createdAt,
        ]
      );
    }
  }
}

async function getShopifyOrders(orgId) {
  return query(
    'SELECT * FROM shopify_orders WHERE organization_id = $1 ORDER BY shopify_created_at DESC NULLS LAST',
    [orgId]
  );
}

async function getShopifyOrdersSyncedAt(orgId) {
  const row = await queryOne(
    'SELECT MAX(synced_at) as last_sync FROM shopify_orders WHERE organization_id = $1',
    [orgId]
  );
  return row?.last_sync || null;
}

// ─── ADMIN RELAY (respuestas del admin vía WhatsApp personal) ────────────────

async function createAdminPendingReply(orgId, conversationId, customerPhone, context) {
  const updated = await pool.query(
    `UPDATE admin_pending_replies
        SET customer_phone = $3, context = $4, created_at = NOW()
      WHERE org_id = $1 AND conversation_id = $2 AND status = 'pending'`,
    [orgId, conversationId, customerPhone, context || null]
  );
  if (updated.rowCount > 0) return;
  await pool.query(
    `INSERT INTO admin_pending_replies (org_id, conversation_id, customer_phone, context)
     VALUES ($1, $2, $3, $4)`,
    [orgId, conversationId, customerPhone, context || null]
  );
}

async function getLatestPendingAdminReply(orgId) {
  return queryOne(
    `SELECT * FROM admin_pending_replies
     WHERE org_id = $1 AND status = 'pending'
     ORDER BY created_at DESC LIMIT 1`,
    [orgId]
  );
}

async function markAdminReplyHandled(id) {
  await pool.query(
    `UPDATE admin_pending_replies SET status = 'replied' WHERE id = $1`,
    [id]
  );
}

module.exports = {
  getPool,
  normalizePhone, normalizeName,
  // Orgs
  createOrganization, getOrgById, markSetupDone,
  // Users
  createUser, getUserByEmail, getUsersByEmail, getUserByEmailInOrg, getUserById,
  // WhatsApp
  upsertWhatsappConfig, getWhatsappConfig, getOrgByWebhookToken, getOrgByPhoneNumberId, getOrgByTwilioNumber,
  createWhatsappChannel, listWhatsappChannels, getWhatsappChannel, getDefaultWhatsappChannel, getEvolutionWhatsappChannel,
  setDefaultWhatsappChannel, updateWhatsappChannelStatus,
  // Data sources
  createDataSource, getDataSources, getDataSource, updateDataSourceStatus, getPrimaryDataSource,
  // Agents
  createAgent, getAgents, createDefaultAgents,
  // Conversations
  identityPhoneSql, whatsappChannelPhoneSql,
  upsertConversation, upsertSocialConversation, getAllConversations, getInboxPage, getConversationById, setConversationPinned, setCustomerNote,
  updateConversationLastMessage, markConversationAsRead, setAgentMode, clearStaleCampaignHold, claimHumanPendingNotification,
  updatePipelineState, calculateLeadQualification, applyLeadQualification, refreshLeadQualification, getOrderDraft, getDueOrderReviews, claimOrderCreation,
  // Scheduled orders
  createScheduledOrder, getPendingScheduledOrders, markScheduledOrderSent, cancelScheduledOrder,
  updateLastInbound, updateFollowUpSent, getStalledConversations, hasOpenFulfillmentOrder,
  getPersonalOfferCandidates, claimPersonalOffer, markPersonalOfferSent, markPersonalOfferFailed, getActivePersonalOffer,
  beginSalesClosing, clearSameDayHold, getHotClosingCandidates, claimHotClosingFollowUp,
  // Messages
  saveMessage, getMessageByWhatsappId, setEvolutionMessageReaction, saveAdAttribution, saveMessageMediaBlob, getMessageMediaBlob,
  getMessagesByConversation, getMessagesByCustomerPhone, getLastMessages, updateMessageStatus, minutesSinceLastHumanReply,
  saveWhatsappAttribution, getLatestWhatsappAttribution, recoverWhatsappAttributionsFromOrders, getWhatsappAttributionReport, getWhatsappBuyerReport,
  getLeadJourneyRows, setConversationLimboReason, createConversationTrackingLink, getConversationTrackingLinkByToken, attachConversationTrackingLinksToMessage, recordConversationTrackingClick,
  // Products
  cacheProducts, getCachedProducts, getProductsCacheAge,
  // Products propios
  getProducts, getProductById, createProduct, updateProduct, deleteProduct,
  // Orders
  createOrder, createStoreOrder, updateOrder, getOrdersByOrg, getLatestPendingOrderByConversation, getOrdersAwaitingPayment, getActiveOrderForBot, getRecentDeliveredOrder,
  getCollectionState, lockCollectionCustomer,
  // Payment proofs
  savePaymentProof, getPaymentProofs, updatePaymentProof,
  // Contacts
  getContact, upsertContact, upsertShopifyCustomerProfile, updateContactClientType, setContactOptOut, touchLead, promoteToCustomer, getContacts, countContacts,
  // Settings
  getSetting, setSetting,
  // Escalation feedback
  saveEscalationFeedback, getEscalationNegativeExamples, setLastEscalation, clearLastEscalation,
  // Re-enganche: calibración, caché y predicciones
  saveCalibration, getCalibration,
  getDailyCache, saveDailyCache,
  savePredictions, markMessageSent,
  getPendingOutcomeCheck, saveOutcome, getAccuracyStats,
  // Bulk updates
  bulkUpdateBotOrderStatus, bulkUpdateShopifyOrderStatus,
  bulkDeleteBotOrders, bulkDeleteShopifyOrders,
  // Shopify orders cache
  upsertShopifyOrders, getShopifyOrders, getShopifyOrdersSyncedAt,
  // Admin relay
  createAdminPendingReply, getLatestPendingAdminReply, markAdminReplyHandled,
  // User management (RBAC)
  listOrgUsers, updateUserRole, deleteOrgUser,
  // Agentes WA
  getUserByWhatsappPhone, updateUserWaPhone, updateUserNotifications, getAgentsWithNotification, touchUserWaWindow,
};
