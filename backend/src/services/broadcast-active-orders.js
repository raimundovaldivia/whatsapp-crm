// Keep the campaign audience and the send-time check on the same order definition.
const ACTIVE_ORDER_STATUSES = [
  'nuevo', 'confirmed', 'sent', 'draft', 'pending', 'processing', 'scheduled',
  'por_despachar', 'asignado_ruta', 'en_camino', 'no_entregado', 'payment_received',
];

async function activeOrderPhones(pool, orgId, phone = null) {
  const { rows } = await pool.query(`
    WITH active_orders AS (
      SELECT COALESCE(NULLIF(o.customer_phone, ''), c.phone_number) AS phone
      FROM orders o
      LEFT JOIN conversations c ON c.id = o.conversation_id AND c.organization_id = o.organization_id
      WHERE o.organization_id = $1 AND o.delivered_at IS NULL AND o.status = ANY($2::text[])
      UNION ALL
      SELECT o.customer_phone
      FROM shopify_orders o
      WHERE o.organization_id = $1 AND o.delivered_at IS NULL
        AND COALESCE(o.crm_status, 'nuevo') = ANY($2::text[])
        AND UPPER(COALESCE(o.financial_status, '')) NOT IN ('VOIDED', 'REFUNDED')
        AND NULLIF(o.raw_json->>'cancelledAt', '') IS NULL
        AND NOT (COALESCE(o.crm_status, 'nuevo') = 'nuevo' AND (
          UPPER(COALESCE(o.fulfillment_status, '')) = 'FULFILLED'
          OR (o.shopify_created_at < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '60 days'
            AND o.delivery_date IS NULL AND COALESCE(o.dispatch_count, 0) = 0
            AND o.last_attempt_at IS NULL AND o.last_attempt_status IS NULL
            AND NULLIF(o.delivery_note, '') IS NULL)
        ))
      UNION ALL
      SELECT phone FROM scheduled_orders
      WHERE organization_id = $1 AND status = 'pending'
        AND desired_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santiago')::date
    ), digits AS (
      SELECT regexp_replace(split_part(split_part(phone, '@', 1), ':', 1), '[^0-9]', '', 'g') AS phone
      FROM active_orders
    ), normalized AS (
      SELECT CASE WHEN phone ~ '^9[0-9]{8}$' THEN '56' || phone ELSE phone END AS phone
      FROM digits
    )
    SELECT DISTINCT phone FROM normalized
    WHERE phone ~ '^[0-9]{8,15}$' AND ($3::text IS NULL OR phone = $3)
  `, [orgId, ACTIVE_ORDER_STATUSES, phone]);
  return rows.map(row => row.phone);
}

module.exports = { activeOrderPhones };
