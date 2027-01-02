const conflict = message => Object.assign(new Error(message), { status: 409 });

// Launch and resume serialize reservations within the same organization. A
// stopped queue releases pending jobs but keeps any provider call in flight reserved.
async function reserveCampaignPhones(client, orgId, campaignId, phones) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`broadcast-queue:${orgId}`]);
  const { rows } = await client.query(`SELECT DISTINCT j.item->>'phone' AS phone
    FROM broadcast_jobs j
    JOIN broadcast_campaigns c ON c.id = j.campaign_id AND c.organization_id = j.organization_id
    WHERE j.organization_id = $1 AND j.campaign_id <> $2
      AND c.server_managed AND NOT c.test_mode
      AND (j.state = 'processing' OR (j.state = 'pending' AND c.status = 'processing'))
      AND j.item->>'phone' = ANY($3::text[])`, [orgId, campaignId, phones]);
  return new Set(rows.map(row => row.phone));
}

// Resume the durable queue; never rebuild recipients from today's audience filters.
// Lock the same campaign row as the worker so simultaneous clicks cannot reset work.
async function resumeCampaign({ pool, orgId, campaignId, excludeOrdersThisWeek = true, leaveUncertain = false, resolveSender }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const campaign = (await client.query(`SELECT * FROM broadcast_campaigns
      WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [campaignId, orgId])).rows[0];
    if (!campaign) throw Object.assign(new Error('Campaña no encontrada'), { status: 404 });
    if (!campaign.server_managed) throw conflict('Esta campaña antigua no conserva una cola de pendientes. Debes preparar un nuevo envío.');
    if (!['kapso', 'meta', 'evolution'].includes(campaign.sending_provider)) throw conflict('Proveedor no compatible con reanudación');
    if (campaign.sending_provider === 'evolution' && campaign.pacing_settings?.generationMode !== 'instruction') {
      throw conflict('Prepara una nueva campaña Evolution con borradores individuales para los destinatarios pendientes.');
    }
    if (!['interrupted', 'processing'].includes(campaign.status)) {
      throw conflict(campaign.status === 'paused_payment'
        ? 'Primero resuelve el problema de pago de Meta y revisa los fallidos.'
        : 'Solo se puede reanudar un envío detenido');
    }
    if (campaign.status === 'processing') {
      await client.query('COMMIT');
      return { campaign, alreadyRunning: true };
    }
    // Only retry the known pre-provider failure. Accepted or uncertain attempts
    // for the same phone must remain untouched.
    if (campaign.sending_provider === 'evolution' && campaign.pacing_settings?.manualReplies === true) {
      const missingColumn = 'column "campaign_manual_hold" does not exist';
      await client.query(`WITH retry AS (
        UPDATE broadcast_jobs j SET state = 'pending', claimed_at = NULL, result = NULL
        WHERE j.campaign_id = $1 AND j.organization_id = $2 AND j.state = 'done'
          AND j.result->>'success' = 'false' AND j.result->>'error' = $3
          AND EXISTS (SELECT 1 FROM broadcast_campaign_recipients r WHERE r.campaign_id = j.campaign_id
            AND r.organization_id = j.organization_id AND r.destination_phone = j.item->>'phone'
            AND r.result_status = 'failed' AND r.error_message = $3)
          AND NOT EXISTS (SELECT 1 FROM broadcast_campaign_recipients r WHERE r.campaign_id = j.campaign_id
            AND r.organization_id = j.organization_id AND r.destination_phone = j.item->>'phone'
            AND (r.whatsapp_message_id IS NOT NULL OR r.result_status IS DISTINCT FROM 'failed'
              OR r.error_message IS DISTINCT FROM $3))
        RETURNING j.item->>'phone' AS phone)
        DELETE FROM broadcast_campaign_recipients r USING retry WHERE r.campaign_id = $1
          AND r.organization_id = $2 AND r.destination_phone = retry.phone
          AND r.result_status = 'failed' AND r.error_message = $3 AND r.whatsapp_message_id IS NULL`,
      [campaignId, orgId, missingColumn]);
    }
    const counts = (await client.query(`SELECT
      COUNT(*) FILTER (WHERE state = 'pending')::int AS pending,
      array_agg(DISTINCT item->>'phone') FILTER (WHERE state = 'pending') AS pending_phones,
      COUNT(*) FILTER (WHERE state = 'processing')::int AS processing,
      COUNT(*) FILTER (WHERE state = 'unknown')::int AS unknown,
      COUNT(*) FILTER (WHERE state = 'pending' AND COALESCE(item->>'templateName', '') = '')::int AS missing_template
      FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2`, [campaignId, orgId])).rows[0];
    if (counts.processing) throw conflict('Espera a que termine el mensaje que estaba en envío');
    if (counts.unknown && !leaveUncertain) throw conflict('Hay envíos por confirmar. Revisa su estado antes de reanudar para evitar duplicados.');
    if (!counts.pending) throw conflict('No quedan destinatarios pendientes para reanudar');
    if (['kapso', 'meta'].includes(campaign.sending_provider) && counts.missing_template) {
      throw conflict('La cola antigua de Kapso no conserva la plantilla y sus variables. Prepara un nuevo envío con los pendientes.');
    }
    await resolveSender(orgId, campaign.sending_provider, campaign.sending_channel_id);
    if (!campaign.test_mode) {
      const busy = await reserveCampaignPhones(client, orgId, campaignId, counts.pending_phones);
      if (busy.size) {
        throw conflict(`${busy.size} destinatarios tienen un envío en curso en otra campaña. Espera a que termine o exclúyelos antes de reanudar.`);
      }
    }
    const updated = (await client.query(`UPDATE broadcast_campaigns
      SET status = 'processing', completed_at = NULL,
          pacing_settings = COALESCE(pacing_settings, '{}'::jsonb) || $3::jsonb
      WHERE id = $1 AND organization_id = $2 RETURNING *`,
    [campaignId, orgId, JSON.stringify({ excludeOrdersThisWeek })])).rows[0];
    // Keep available_at and scheduled_for: resumption must respect existing waits.
    // Failed, accepted, skipped and uncertain jobs are never reset to pending.
    await client.query('COMMIT');
    return { campaign: updated, pending: counts.pending, heldForReview: counts.unknown };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function hasOrderThisWeek(pool, orgId, phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const numbers = [digits];
  if (/^569\d{8}$/.test(digits)) numbers.push(digits.slice(2));
  if (/^9\d{8}$/.test(digits)) numbers.push(`56${digits}`);
  // A placed, unpaid order counts too. Draft carts, cancelled and refunded orders do not.
  // Compute Monday in Chile at execution time, including daylight-saving transitions.
  const { rows } = await pool.query(`WITH week AS (
    SELECT date_trunc('week', NOW() AT TIME ZONE 'America/Santiago') AT TIME ZONE 'America/Santiago' AS starts
  ) SELECT EXISTS (
    SELECT 1 FROM orders o LEFT JOIN conversations c
      ON c.id = o.conversation_id AND c.organization_id = o.organization_id
    CROSS JOIN week w
    WHERE o.organization_id = $1 AND o.created_at >= w.starts AND o.created_at <= NOW()
      AND LOWER(COALESCE(o.status, '')) NOT IN ('draft', 'cancelled', 'canceled', 'refunded', 'voided')
      AND regexp_replace(COALESCE(NULLIF(o.customer_phone, ''), c.phone_number, ''), '[^0-9]', '', 'g') = ANY($2::text[])
    UNION ALL
    SELECT 1 FROM shopify_orders o CROSS JOIN week w
    WHERE o.organization_id = $1 AND o.shopify_created_at >= w.starts AND o.shopify_created_at <= NOW()
      AND LOWER(COALESCE(o.crm_status, '')) NOT IN ('draft', 'cancelled', 'canceled')
      AND LOWER(COALESCE(o.financial_status, '')) NOT IN ('refunded', 'voided')
      AND regexp_replace(COALESCE(o.customer_phone, ''), '[^0-9]', '', 'g') = ANY($2::text[])
  ) AS ordered`, [orgId, numbers]);
  return rows[0]?.ordered === true;
}

module.exports = { resumeCampaign, reserveCampaignPhones, hasOrderThisWeek };
