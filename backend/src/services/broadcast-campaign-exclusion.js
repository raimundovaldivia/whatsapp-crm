const PREVIOUS_CAMPAIGN_REASON = 'Ya recibió la campaña seleccionada';

function campaignExclusionId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const id = Number(value);
  return /^[1-9][0-9]*$/.test(String(value)) && Number.isSafeInteger(id) ? id : null;
}

function normalizeCampaignPhone(phone) {
  const digits = String(phone || '').trim().split('@')[0].split(':')[0].replace(/\D/g, '')
    .replace(/^00(?=[1-9])/, '');
  return /^9\d{8}$/.test(digits) ? '56' + digits : digits;
}

async function previousCampaignRecipients(pool, orgId, campaignId, phones = null) {
  const { rows: [campaign] } = await pool.query(`
    WITH digits AS (
      SELECT regexp_replace(split_part(split_part(trim(COALESCE(NULLIF(r.destination_phone, ''), r.original_phone)), '@', 1), ':', 1),
        '[^0-9]', '', 'g') AS phone
      FROM broadcast_campaign_recipients r
      WHERE r.organization_id = $1 AND r.campaign_id = $2
        AND r.result_status = 'accepted' AND r.provider_status IS DISTINCT FROM 'failed'
        AND NOT EXISTS (
          SELECT 1 FROM messages m WHERE m.whatsapp_message_id = r.whatsapp_message_id AND m.status = 'failed'
        )
    ), normalized AS (
      SELECT CASE WHEN phone ~ '^9[0-9]{8}$' THEN '56' || phone
                  WHEN phone ~ '^00[1-9]' THEN substring(phone FROM 3)
                  ELSE phone END AS phone
      FROM digits
    )
    SELECT ARRAY(
      SELECT DISTINCT phone FROM normalized
      WHERE phone ~ '^[1-9][0-9]{7,14}$'
        AND ($3::text[] IS NULL OR phone = ANY($3::text[]))
      ORDER BY phone
    ) AS phones
    FROM broadcast_campaigns
    WHERE organization_id = $1 AND id = $2 AND NOT test_mode
  `, [orgId, campaignId, phones?.map(normalizeCampaignPhone) ?? null]);
  return campaign ? new Set(campaign.phones) : null;
}

module.exports = { PREVIOUS_CAMPAIGN_REASON, campaignExclusionId, normalizeCampaignPhone, previousCampaignRecipients };
