const SALES_WINDOW_HOURS = 48;

function normalizedPhone(column) {
  return `NULLIF(regexp_replace(regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g'),
               '^56(9[0-9]{8})$', '\\1'), '')`;
}

async function getBroadcastSales(pool, organizationId, campaignIds) {
  if (!campaignIds.length) return new Map();
  const { rows } = await pool.query(`
    WITH touches AS MATERIALIZED (
      SELECT r.id, r.campaign_id, m.id AS message_id, m.conversation_id,
             COALESCE(m.created_at AT TIME ZONE 'UTC', r.created_at) AS sent_at,
             COALESCE(${normalizedPhone('r.destination_phone')}, ${normalizedPhone('r.original_phone')}) AS phone
      FROM broadcast_campaign_recipients r
      JOIN broadcast_campaigns c ON c.id = r.campaign_id AND c.organization_id = r.organization_id
      LEFT JOIN messages m ON m.whatsapp_message_id = r.whatsapp_message_id
        AND m.direction = 'outbound' AND EXISTS (
          SELECT 1 FROM conversations cv WHERE cv.id = m.conversation_id AND cv.organization_id = r.organization_id
        )
      WHERE r.organization_id = $1 AND r.result_status = 'accepted'
        AND c.test_mode IS NOT TRUE AND m.status IS DISTINCT FROM 'failed'
    ), selected AS MATERIALIZED (
      SELECT * FROM touches WHERE campaign_id = ANY($2::bigint[])
    ), bounds AS (
      SELECT MIN(sent_at) AS start_at, MAX(sent_at) + $3::int * INTERVAL '1 hour' AS end_at FROM selected
    ), candidates AS (
      SELECT o.id
      FROM orders o CROSS JOIN bounds b
      WHERE o.organization_id = $1 AND o.created_at > (b.start_at AT TIME ZONE 'UTC')
        AND o.created_at <= (b.end_at AT TIME ZONE 'UTC')
        AND EXISTS (
          SELECT 1 FROM selected s
          WHERE (s.conversation_id = o.conversation_id OR s.phone = ${normalizedPhone('o.customer_phone')})
            AND (o.created_at AT TIME ZONE 'UTC') > s.sent_at
            AND (o.created_at AT TIME ZONE 'UTC') <= s.sent_at + $3::int * INTERVAL '1 hour'
        )
      UNION
      SELECT a.redeemed_order_id
      FROM selected s
      JOIN campaign_offers a ON a.message_id = s.message_id AND a.organization_id = $1
      WHERE a.status = 'redeemed' AND a.redeemed_order_id IS NOT NULL
    ), attributed AS (
      SELECT o.id, COALESCE(direct.campaign_id, recent.campaign_id) AS campaign_id,
             o.status IN ('payment_received', 'entregado', 'paid') AS completed,
             COALESCE(direct.phone, recent.phone, ${normalizedPhone('o.customer_phone')}, 'chat:' || o.conversation_id) AS buyer,
             direct.campaign_id IS NOT NULL AS direct,
             CASE
               WHEN TRIM(o.total_price) ~ '^[$ ]*[0-9]{1,3}([.][0-9]{3})+ *$'
                 THEN regexp_replace(o.total_price, '[^0-9]', '', 'g')::numeric
               WHEN TRIM(o.total_price) ~ '^[$ ]*[0-9]+([.,][0-9]{1,2})? *$'
                 THEN replace(regexp_replace(o.total_price, '[$ ]', '', 'g'), ',', '.')::numeric
               ELSE 0
             END AS total
      FROM candidates x
      JOIN orders o ON o.id = x.id AND o.organization_id = $1
      LEFT JOIN LATERAL (
        SELECT t.campaign_id, t.phone
        FROM campaign_offers a JOIN touches t ON t.message_id = a.message_id
        WHERE a.organization_id = $1 AND a.redeemed_order_id = o.id AND a.status = 'redeemed'
        ORDER BY a.redeemed_at DESC NULLS LAST, t.sent_at DESC, t.id DESC LIMIT 1
      ) direct ON TRUE
      LEFT JOIN LATERAL (
        SELECT t.campaign_id, t.phone
        FROM touches t
        WHERE direct.campaign_id IS NULL
          AND (t.conversation_id = o.conversation_id OR t.phone = ${normalizedPhone('o.customer_phone')})
          AND t.sent_at < (o.created_at AT TIME ZONE 'UTC')
          AND t.sent_at >= (o.created_at AT TIME ZONE 'UTC') - $3::int * INTERVAL '1 hour'
        ORDER BY t.sent_at DESC, t.id DESC LIMIT 1
      ) recent ON TRUE
      WHERE o.status IN ('nuevo', 'payment_received', 'por_despachar', 'asignado_ruta', 'en_camino', 'no_entregado', 'entregado', 'paid')
    ), audience AS (
      SELECT campaign_id, COUNT(DISTINCT COALESCE(phone, 'chat:' || conversation_id))::int AS contacted
      FROM selected GROUP BY campaign_id
    )
    SELECT a.campaign_id, a.contacted,
           COUNT(x.id) FILTER (WHERE x.direct)::int AS direct_orders,
           COUNT(x.id) FILTER (WHERE x.direct AND x.completed)::int AS completed_direct_orders,
           COUNT(DISTINCT x.buyer) FILTER (WHERE x.direct)::int AS direct_buyers,
           COALESCE(SUM(x.total) FILTER (WHERE x.direct), 0) AS direct_amount,
           COUNT(x.id) FILTER (WHERE NOT x.direct)::int AS later_orders,
           COALESCE(SUM(x.total) FILTER (WHERE NOT x.direct), 0) AS later_amount
    FROM audience a LEFT JOIN attributed x ON x.campaign_id = a.campaign_id
    GROUP BY a.campaign_id, a.contacted
  `, [organizationId, campaignIds, SALES_WINDOW_HOURS]);
  return new Map(rows.map(row => [String(row.campaign_id), row]));
}

module.exports = { getBroadcastSales, SALES_WINDOW_HOURS };
