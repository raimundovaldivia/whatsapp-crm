const PAYMENT_HISTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS order_payment_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source text NOT NULL CHECK (source IN ('bot', 'shopify')),
    order_id text NOT NULL,
    order_label text NOT NULL,
    customer_name text,
    customer_phone text,
    action text NOT NULL CHECK (action IN ('marked', 'verified', 'reset')),
    method text,
    amount numeric NOT NULL,
    actor_id integer,
    proof_id integer,
    recorded_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_order_payment_history_month
    ON order_payment_history (organization_id, recorded_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_order_payment_history_order
    ON order_payment_history (organization_id, source, order_id);
`;

async function recordPaymentHistory(client, { orgId, source, order, action, amount, actorId, proofId, previousMark }) {
  const isBot = source === 'bot';
  await client.query(
    `INSERT INTO order_payment_history (
       organization_id, source, order_id, order_label, customer_name, customer_phone,
       action, method, amount, actor_id, proof_id, recorded_at
     )
     SELECT $1, $2, $3, $4, COALESCE(NULLIF($5, ''), c.contact_name),
            COALESCE(NULLIF($6, ''), c.phone_number), $7, $8, $9, $10, $11,
            COALESCE($12::timestamp AT TIME ZONE 'UTC', now())
       FROM (VALUES (1)) AS snapshot(n)
       LEFT JOIN conversations c ON c.organization_id=$1 AND c.id=$13
      WHERE $12::timestamp IS NULL OR NOT EXISTS (
        SELECT 1 FROM order_payment_history h
         WHERE h.organization_id=$1 AND h.source=$2 AND h.order_id=$3
           AND h.action IN ('marked', 'verified')
      )`,
    [orgId, source, String(isBot ? order.id : order.shopify_order_id),
      isBot ? `#DR-${order.id}` : order.shopify_name || `#${order.shopify_order_id}`,
      order.customer_name, order.customer_phone, action, action === 'verified' ? 'transferencia' : order.payment_method,
      amount, actorId, proofId, previousMark, isBot ? order.conversation_id : null]
  );
}

async function getPaymentHistory(pool, orgId, month) {
  const { rows } = await pool.query(
    `WITH period AS (
       SELECT $2::date::timestamp AT TIME ZONE 'America/Santiago' AS starts_at,
              ($2::date + interval '1 month') AT TIME ZONE 'America/Santiago' AS ends_at
     ), saved AS (
       SELECT h.id::text AS event_id, h.source, h.order_id, h.order_label, h.customer_name, h.customer_phone,
              h.action, h.method, h.amount, h.actor_id, h.proof_id, h.recorded_at, false AS legacy
         FROM order_payment_history h, period p
        WHERE h.organization_id=$1 AND h.recorded_at >= p.starts_at AND h.recorded_at < p.ends_at
     ), previous_marks AS (
       SELECT 'bot' AS source, o.id::text AS order_id, '#DR-' || o.id AS order_label,
              COALESCE(NULLIF(o.customer_name, ''), c.contact_name) AS customer_name,
              COALESCE(NULLIF(o.customer_phone, ''), c.phone_number) AS customer_phone,
              o.payment_method AS method, o.total_price::numeric AS total, o.payment_transfer_amount AS transfer_amount,
              o.payment_marked_by AS actor_id, o.payment_marked_at AT TIME ZONE 'UTC' AS recorded_at, proof.id AS proof_id
         FROM orders o
         LEFT JOIN conversations c ON c.organization_id=o.organization_id AND c.id=o.conversation_id
         LEFT JOIN LATERAL (
           SELECT id FROM payment_proofs
            WHERE organization_id=o.organization_id AND order_id=o.id AND status='verified'
              AND verification_method='chat_payment'
            ORDER BY id DESC LIMIT 1
         ) proof ON o.payment_record_source IS DISTINCT FROM 'manual_history'
        WHERE o.organization_id=$1 AND o.status='paid' AND o.payment_marked_by IS NOT NULL
          AND (o.payment_record_source='manual_history' OR proof.id IS NOT NULL)
       UNION ALL
       SELECT 'shopify', s.shopify_order_id, COALESCE(NULLIF(s.shopify_name, ''), '#' || s.shopify_order_id),
              s.customer_name, s.customer_phone, s.payment_method, s.total_price::numeric, s.payment_transfer_amount,
              s.payment_marked_by, s.payment_marked_at AT TIME ZONE 'UTC', NULL::integer
         FROM shopify_orders s
        WHERE s.organization_id=$1 AND lower(s.financial_status)='paid' AND s.payment_marked_by IS NOT NULL
          AND s.payment_record_source='manual_history'
     ), events AS (
       SELECT * FROM saved
       UNION ALL
       SELECT 'previous:' || m.source || ':' || m.order_id, m.source, m.order_id, m.order_label, m.customer_name,
              m.customer_phone, CASE WHEN m.proof_id IS NULL THEN 'marked' ELSE 'verified' END,
              CASE WHEN m.proof_id IS NULL THEN m.method ELSE 'transferencia' END,
              GREATEST(0, CASE WHEN m.proof_id IS NOT NULL AND m.method='mixto'
                               THEN COALESCE(m.transfer_amount, 0) ELSE m.total END - COALESCE((
                SELECT SUM(i.amount) FROM order_installments i
                 WHERE i.organization_id=$1 AND i.source=m.source AND i.order_id=m.order_id
              ), 0)), m.actor_id, m.proof_id, m.recorded_at, true
         FROM previous_marks m, period p
        WHERE m.recorded_at >= p.starts_at AND m.recorded_at < p.ends_at
          AND NOT EXISTS (
            SELECT 1 FROM order_payment_history h
             WHERE h.organization_id=$1 AND h.source=m.source AND h.order_id=m.order_id
               AND h.action IN ('marked', 'verified')
          )
     )
     SELECT e.*, NULLIF(trim(u.name), '') AS actor_name
       FROM events e
       LEFT JOIN users u ON u.organization_id=$1 AND u.id=e.actor_id
      ORDER BY e.recorded_at DESC, CASE WHEN e.legacy THEN 0 ELSE e.event_id::bigint END DESC, e.event_id`,
    [orgId, `${month}-01`]
  );
  return rows;
}

module.exports = { PAYMENT_HISTORY_SCHEMA, recordPaymentHistory, getPaymentHistory };
