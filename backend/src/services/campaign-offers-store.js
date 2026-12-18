'use strict';

/**
 * Persistencia de ofertas personales (tabla campaign_offers).
 * Las reglas viven en campaign-offers.js; aquí solo se leen y escriben filas.
 * `pool` es cualquier objeto con query(sql, params) → { rows }.
 */

const rules = require('./campaign-offers');
const combos = require('./campaign-combos');

const COLUMNS = 'id, organization_id, conversation_id, product_id, offer_price, scope, status, expires_at, sent_at, created_at, message_id, redeemed_order_id, redeemed_at, superseded_at, expired_at';

/** Oferta más reciente enviada a la conversación (la última es la válida). */
async function latestForConversation(pool, orgId, conversationId) {
  const { rows } = await pool.query(
    `SELECT po.*, pr.title AS product_title FROM campaign_offers po
       LEFT JOIN products pr ON pr.id::text = po.product_id
      WHERE po.organization_id = $1 AND po.conversation_id = $2
        AND po.status IN ('sent', 'redeemed', 'expired', 'superseded')
      ORDER BY COALESCE(po.sent_at, po.created_at) DESC, po.id DESC LIMIT 1`,
    [orgId, conversationId],
  );
  return rows[0] || null;
}

/** Conserva cada descuento y el último precio fijo por producto de la conversación. */
async function activeForConversation(pool, orgId, conversationId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (offer_key, member.product_id) po.*, member.product_id AS eligible_product_id,
            pr.title AS product_title, sent_message.content AS campaign_message_content,
            CASE WHEN po.scope ? 'discount_pct' THEN 'discount:' || po.id
                 WHEN po.scope ? 'combo_groups' THEN 'combo:' || lower(trim(po.scope->>'combo_name'))
                 ELSE 'product' END AS offer_key
       FROM campaign_offers po
       CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN po.scope ? 'combo_groups' THEN '[null]'::jsonb
              ELSE COALESCE(po.scope->'product_ids', jsonb_build_array(po.product_id)) END
       ) member(product_id)
       LEFT JOIN products pr ON pr.id::text = member.product_id AND pr.organization_id = po.organization_id
       LEFT JOIN messages sent_message ON (po.scope ? 'combo_groups' OR po.scope ? 'discount_pct') AND sent_message.id = po.message_id
         AND sent_message.conversation_id = po.conversation_id AND sent_message.direction = 'outbound'
      WHERE po.organization_id = $1 AND po.conversation_id = $2
        AND po.status IN ('sent', 'redeemed', 'expired', 'superseded')
      ORDER BY offer_key, member.product_id, COALESCE(po.sent_at, po.created_at) DESC, po.id DESC`,
    [orgId, conversationId],
  );
  const offers = new Map();
  for (const row of rows) {
    const { eligible_product_id: member, offer_key: _offerKey, ...offer } = row;
    if (!Array.isArray(offer.scope?.product_ids)) {
      offers.set(offer.id, offer);
      continue;
    }
    if (!offers.has(offer.id)) {
      offers.set(offer.id, { ...offer, scope: { ...offer.scope, product_ids: [] }, product_titles: {} });
    }
    const grouped = offers.get(offer.id);
    grouped.scope.product_ids.push(member);
    grouped.product_titles[member] = offer.product_title;
  }
  return [...offers.values()];
}

/** Crea la oferta como borrador, antes del envío. Los campos ya fueron validados. */
async function createDraft(pool, orgId, conversationId, fields) {
  const expires = rules.offerExpiryDate(fields.expires_at);
  if (!expires) throw new Error('Vencimiento de oferta inválido');
  const { rows } = await pool.query(
    `INSERT INTO campaign_offers (organization_id, conversation_id, product_id, offer_price, scope, expires_at, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'draft', NOW()) RETURNING ${COLUMNS}`,
    [orgId, conversationId, rules.isOrderDiscount(fields) ? '' : String(fields.product_id),
      rules.isDiscountOffer(fields) ? 0 : Number(fields.offer_price),
      JSON.stringify(fields.scope), expires.toISOString()],
  );
  return rows[0];
}

/** Activa la oferta enviada. Solo los precios fijos y combos conservan su regla de reemplazo. */
async function markSent(pool, orgId, offerId, messageId, now = new Date()) {
  const { rows: [current] } = await pool.query(
    `SELECT ${COLUMNS} FROM campaign_offers WHERE organization_id = $1 AND id = $2`, [orgId, offerId]);
  if (!current) throw new Error('Oferta no encontrada');
  if (!rules.isDiscountOffer(current)) {
    await pool.query(
      `UPDATE campaign_offers SET status = 'superseded', superseded_at = $3::timestamptz
        WHERE organization_id = $1 AND conversation_id = $2 AND status = 'sent' AND id <> $4
          AND NOT COALESCE(scope ? 'discount_pct', false)
          AND CASE WHEN $6::text IS NOT NULL THEN scope ? 'combo_groups' AND lower(trim(scope->>'combo_name')) = lower(trim($6))
                   ELSE product_id = $5 AND scope->'product_ids' IS NULL AND scope->'combo_groups' IS NULL END`,
      [orgId, current.conversation_id, now.toISOString(), offerId, current.product_id,
        combos.groupsOf(current) ? current.scope.combo_name : null],
    );
  }
  const { rows } = await pool.query(
    `UPDATE campaign_offers SET status = 'sent', sent_at = $3::timestamptz, message_id = $4::integer
      WHERE organization_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
    [orgId, offerId, now.toISOString(), messageId],
  );
  return rows[0];
}

/** Canje al crear un pedido. Lanza error si la oferta no es usable para un pedido nuevo. */
async function redeem(pool, orgId, offerId, orderId, now = new Date()) {
  const { rows: [offer] } = await pool.query(
    `SELECT ${COLUMNS} FROM campaign_offers WHERE organization_id = $1 AND id = $2`, [orgId, offerId]);
  if (!offer) throw new Error('Oferta no encontrada');
  const next = rules.redeem(offer, orderId, now);
  const { rows } = await pool.query(
    `UPDATE campaign_offers SET status = 'redeemed', redeemed_order_id = $3, redeemed_at = $4
      WHERE organization_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
    [orgId, offerId, orderId, next.redeemed_at],
  );
  return rows[0];
}

// A message can carry several offers with different prices and one combined allowance.
async function campaignLimitIssue(client, orgId, conversationId, offers, items, editingOrderId = null) {
  const appliedIds = new Set(items.filter(item => item.campaign_group_id != null)
    .map(item => String(item.campaign_group_id)));
  const limited = offers.filter(offer => offer.scope?.shipping?.max_units != null && appliedIds.has(String(offer.id)));
  const messages = new Set(limited.map(offer => offer.message_id));
  for (const messageId of messages) {
    if (messageId == null) return 'No pude verificar el máximo de esta promoción. El equipo revisará tu pedido.';
    const limit = Math.min(...limited.filter(offer => offer.message_id === messageId).map(offer => offer.scope.shipping.max_units));
    const { rows: siblings } = await client.query(`SELECT id, product_id, scope FROM campaign_offers
      WHERE organization_id = $1 AND conversation_id = $2 AND message_id = $3 AND scope->'shipping' ? 'max_units'`,
    [orgId, conversationId, messageId]);
    const productIds = new Set(siblings.flatMap(offer => offer.scope.shipping.tray_product_ids ?? rules.offerProductIds(offer)));
    const requested = items.reduce((sum, item) => sum + (!item.free_gift && productIds.has(String(item.product_id))
      ? Number(item.quantity) : 0), 0);
    const { rows: [usage] } = await client.query(`SELECT COALESCE(SUM((line.value->>'quantity')::integer), 0)::int AS units
      FROM campaign_offers a
      JOIN orders o ON o.id = a.redeemed_order_id AND o.organization_id = a.organization_id
      CROSS JOIN LATERAL jsonb_array_elements(o.items::jsonb) AS line(value)
      WHERE a.organization_id = $1 AND a.conversation_id = $2 AND a.message_id = $3
        AND (line.value->>'campaign_group_id') = a.id::text AND (line.value->>'quantity') ~ '^[0-9]{1,6}$'
        AND o.id IS DISTINCT FROM $4::bigint AND line.value->>'product_id' = ANY($5::text[])
        AND LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'canceled', 'refunded', 'voided', 'anulado', 'cancelado')`,
    [orgId, conversationId, messageId, editingOrderId, [...productIds]]);
    const remaining = Math.max(0, limit - usage.units);
    if (requested > remaining) {
      if (!remaining) return `Ya usaste las ${limit} bandejas que permite esta promoción por cliente.`;
      return `Esta promoción permite hasta ${limit} bandejas por cliente en total, sumando calibres y colores. ${remaining === limit
        ? '¿Cuáles prefieres llevar dentro de ese máximo?'
        : `Te quedan ${remaining} ${remaining === 1 ? 'bandeja' : 'bandejas'} con la promoción. ¿Qué te gustaría llevar?`}`;
    }
  }
  return null;
}

/** Canjea cada oferta por colores una vez dentro de la transacción del pedido. */
async function redeemGroups(client, orgId, conversationId, orderId, items) {
  const groupedItems = items.filter(item => item.campaign_group_id != null);
  if (!groupedItems.length) return;
  const offers = await activeForConversation(client, orgId, conversationId);
  if (offers.some(offer => offer.scope?.shipping?.max_units != null)) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`campaign-tray-limit:${orgId}:${conversationId}`]);
    const issue = await campaignLimitIssue(client, orgId, conversationId, offers, items, orderId);
    if (issue) throw Object.assign(new Error(issue), { code: 'CAMPAIGN_TRAY_LIMIT', status: 409 });
  }
  const ids = [...new Set(groupedItems.map(item => String(item.campaign_group_id)))].sort();
  for (const id of ids) {
    const offer = offers.find(candidate => String(candidate.id) === id);
    const lines = groupedItems.filter(item => String(item.campaign_group_id) === id);
    const units = lines.reduce((sum, item) => sum + Number(item.quantity), 0);
    const members = offer && rules.offerProductIds(offer);
    const combo = combos.groupsOf(offer);
    let matches;
    if (rules.isDiscountOffer(offer)) {
      const subtotal = lines.reduce((sum, item) => sum + Number(item.campaign_discount_base_price) * Number(item.quantity), 0);
      const charged = lines.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0);
      matches = rules.availableSentOffers(offers).some(candidate => candidate.id === offer.id)
        && lines.every(item => Number(item.campaign_discount_base_price) > 0
        && (rules.isOrderDiscount(offer) || members.includes(String(item.product_id))))
        && charged === Math.round(subtotal) - Math.round(subtotal * offer.scope.discount_pct / 100);
    } else if (combo) {
      matches = combos.matchesRedemption(offer, lines);
    } else if (offer) {
      matches = units >= (offer.scope.min_units ?? 1) && (offer.scope.cap_units == null || units <= offer.scope.cap_units)
        && lines.every(item => members.includes(String(item.product_id)) && Number(item.price) === Number(offer.offer_price));
    }
    if (!offer || offer.status !== 'sent' || !rules.usesGroupPricing(offer) || !matches) {
      throw new Error('La oferta de campaña cambió. Hay que cotizar el pedido nuevamente.');
    }
    const updated = await client.query(
      `UPDATE campaign_offers SET status = 'redeemed', redeemed_order_id = $4, redeemed_at = NOW()
        WHERE organization_id = $1 AND conversation_id = $2 AND id = $3
          AND status = 'sent' AND expires_at > clock_timestamp() RETURNING id`,
      [orgId, conversationId, id, orderId],
    );
    if (!updated.rows.length) throw new Error('La oferta de campaña venció o ya fue utilizada.');
  }
}

/** Cancelación del pedido canjeado: vuelve a sent si la oferta sigue vigente. */
async function releaseOnCancel(pool, orgId, orderId, now = new Date()) {
  const { rows } = await pool.query(
    `UPDATE campaign_offers
        SET status = CASE WHEN expires_at > $3::timestamptz THEN 'sent' ELSE 'expired' END,
            expired_at = CASE WHEN expires_at > $3::timestamptz THEN expired_at ELSE $3::timestamptz END,
            redeemed_order_id = NULL, redeemed_at = NULL
      WHERE redeemed_order_id = $1 AND ($2::integer IS NULL OR organization_id = $2)
        AND status = 'redeemed' RETURNING ${COLUMNS}`,
    [orderId, orgId, now.toISOString()],
  );
  return rows[0] || null;
}

/** Marca como `expired` las ofertas enviadas cuya vigencia ya pasó. */
async function expireDue(pool, orgId, now = new Date()) {
  const { rows } = await pool.query(
    `UPDATE campaign_offers SET status = 'expired', expired_at = $2::timestamptz
      WHERE organization_id = $1 AND status = 'sent' AND expires_at <= $2::timestamptz
      RETURNING ${COLUMNS}`,
    [orgId, now.toISOString()],
  );
  return rows;
}

module.exports = { activeForConversation, latestForConversation, createDraft, markSent, redeem, redeemGroups, campaignLimitIssue, releaseOnCancel, expireDue };

