const { randomUUID } = require('node:crypto');

// Reserve by destination across every Evolution sender, before contacting the provider.
async function reserveEvolutionRecipient(pool, orgId, phone, offers) {
  const token = randomUUID();
  const { rows } = await pool.query(`
    WITH day AS (
      SELECT DATE_TRUNC('day', NOW() AT TIME ZONE 'America/Santiago') AS starts_at
    )
    INSERT INTO broadcast_evolution_claims (organization_id, destination_phone, token, blocked_until)
    SELECT $1, $2, $3, (day.starts_at + INTERVAL '2 days') AT TIME ZONE 'America/Santiago'
    FROM day
    WHERE NOT EXISTS (
      SELECT 1 FROM broadcast_campaign_recipients r
      JOIN broadcast_campaigns c ON c.id = r.campaign_id AND c.organization_id = r.organization_id
      WHERE r.organization_id = $1 AND r.destination_phone = $2 AND c.sending_provider = 'evolution'
        AND r.result_status IN ('accepted', 'unknown')
        AND r.created_at >= ((day.starts_at - INTERVAL '1 day') AT TIME ZONE 'America/Santiago')
    ) AND NOT EXISTS (
      SELECT 1 FROM campaign_offers previous
      JOIN conversations c ON c.id = previous.conversation_id AND c.organization_id = previous.organization_id
      CROSS JOIN jsonb_to_recordset($4::jsonb) AS offer(product_id text, offer_price integer, scope jsonb)
      WHERE c.organization_id = $1 AND c.phone_number = $2
        AND previous.sent_at IS NOT NULL AND previous.expires_at > NOW()
        AND previous.offer_price = offer.offer_price
        AND CASE WHEN jsonb_typeof(offer.scope->'product_ids') = 'array' THEN
          (previous.scope->'product_ids') @> (offer.scope->'product_ids')
          AND (previous.scope->'product_ids') <@ (offer.scope->'product_ids')
          AND (previous.scope->>'cap_units') IS NOT DISTINCT FROM (offer.scope->>'cap_units')
          AND COALESCE(previous.scope->>'min_units', '1') = COALESCE(offer.scope->>'min_units', '1')
          AND (previous.scope->'shipping') IS NOT DISTINCT FROM (offer.scope->'shipping')
        ELSE previous.product_id = offer.product_id AND previous.scope = offer.scope END
    )
    ON CONFLICT (organization_id, destination_phone) DO UPDATE
      SET token = EXCLUDED.token, blocked_until = EXCLUDED.blocked_until
      WHERE broadcast_evolution_claims.blocked_until <= NOW()
    RETURNING token`, [orgId, phone, token, JSON.stringify(offers)]);
  return rows[0]?.token || null;
}

async function releaseEvolutionRecipient(pool, orgId, phone, token) {
  await pool.query(`DELETE FROM broadcast_evolution_claims
    WHERE organization_id = $1 AND destination_phone = $2 AND token = $3`, [orgId, phone, token]);
}

module.exports = { reserveEvolutionRecipient, releaseEvolutionRecipient };
