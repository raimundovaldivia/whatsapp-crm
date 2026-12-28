DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'delivery_cash_collections'::regclass AND conname = 'delivery_cash_collections_status_v2'
  ) THEN
    ALTER TABLE delivery_cash_collections DROP CONSTRAINT IF EXISTS delivery_cash_collections_status_check;
    ALTER TABLE delivery_cash_collections ADD CONSTRAINT delivery_cash_collections_status_v2
      CHECK (status IN ('pending', 'collected', 'not_collected', 'paid_by_transfer'));
  END IF;
END $$;

-- A final cash installment can mark a transfer order paid too. Preserve that
-- visit's actual cash outcome and only close automatically for transfers.
CREATE OR REPLACE FUNCTION cash_collection_settled_by_transfer(
  org integer, order_source text, order_key text, payment_method text,
  record_source text
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT payment_method IN ('transferencia', 'mixto')
    AND (record_source IS DISTINCT FROM 'installments' OR (
      SELECT i.method FROM order_installments i
      WHERE i.organization_id = org AND i.source = order_source AND i.order_id = order_key
      ORDER BY i.id DESC LIMIT 1
    ) = 'transferencia');
$$;

CREATE OR REPLACE FUNCTION close_cash_collection_after_transfer()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  order_source text;
  order_key text;
  paid boolean;
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    order_source := 'bot';
    order_key := NEW.id::text;
    paid := NEW.status IN ('paid', 'payment_received');
  ELSE
    order_source := 'shopify';
    order_key := NEW.shopify_order_id::text;
    paid := LOWER(NEW.financial_status) IN ('paid', 'payment_received');
  END IF;
  IF paid AND cash_collection_settled_by_transfer(
    NEW.organization_id, order_source, order_key, NEW.payment_method, NEW.payment_record_source
  ) THEN
    UPDATE delivery_cash_collections c
    SET status = 'paid_by_transfer', resolved_at = NOW()
    WHERE c.organization_id = NEW.organization_id AND c.source = order_source
      AND c.order_id = order_key AND c.status = 'pending';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER close_cash_collection_after_transfer
  AFTER UPDATE OF status, payment_method, payment_record_source ON orders
  FOR EACH ROW EXECUTE FUNCTION close_cash_collection_after_transfer();
CREATE OR REPLACE TRIGGER close_cash_collection_after_transfer
  AFTER UPDATE OF financial_status, payment_method, payment_record_source ON shopify_orders
  FOR EACH ROW EXECUTE FUNCTION close_cash_collection_after_transfer();

-- Reconcile visits left open by payments confirmed before this migration.
UPDATE delivery_cash_collections c
SET status = 'paid_by_transfer', resolved_at = GREATEST(c.created_at, COALESCE(o.payment_marked_at, NOW()))
FROM orders o
WHERE c.status = 'pending' AND c.source = 'bot' AND o.organization_id = c.organization_id
  AND o.id::text = c.order_id AND o.status IN ('paid', 'payment_received')
  AND cash_collection_settled_by_transfer(c.organization_id, c.source, c.order_id, o.payment_method, o.payment_record_source);

UPDATE delivery_cash_collections c
SET status = 'paid_by_transfer', resolved_at = GREATEST(c.created_at, COALESCE(o.payment_marked_at, NOW()))
FROM shopify_orders o
WHERE c.status = 'pending' AND c.source = 'shopify' AND o.organization_id = c.organization_id
  AND o.shopify_order_id::text = c.order_id AND LOWER(o.financial_status) IN ('paid', 'payment_received')
  AND cash_collection_settled_by_transfer(c.organization_id, c.source, c.order_id, o.payment_method, o.payment_record_source);

-- Route finalization takes its own lock, outside the payment transaction.
-- The cash collection and payment transitions never lock a route in reverse order.
CREATE OR REPLACE FUNCTION finish_transfer_cash_routes(org integer)
RETURNS void LANGUAGE sql AS $$
  WITH finished AS (
    SELECT r.id, (
      SELECT MAX(c.resolved_at) FROM delivery_cash_collections c
      WHERE c.organization_id = r.organization_id AND c.route_id = r.id AND c.status = 'paid_by_transfer'
    ) AS paid_at
    FROM delivery_routes r
    WHERE (org IS NULL OR r.organization_id = org) AND r.status IN ('sent', 'in_progress')
      AND r.orders = '[]'::jsonb
      AND EXISTS (
        SELECT 1 FROM delivery_cash_collections c
        WHERE c.organization_id = r.organization_id AND c.route_id = r.id AND c.status = 'paid_by_transfer'
      )
      AND NOT EXISTS (
        SELECT 1 FROM delivery_cash_collections c
        WHERE c.organization_id = r.organization_id AND c.route_id = r.id AND c.status = 'pending'
      )
    FOR UPDATE OF r SKIP LOCKED
  )
  UPDATE delivery_routes r SET status = 'completed', completed_at = finished.paid_at
  FROM finished WHERE r.id = finished.id;
$$;
SELECT finish_transfer_cash_routes(NULL);

CREATE OR REPLACE FUNCTION cash_collection_transfer_under_review(org integer, order_source text, order_key text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN order_source = 'bot' THEN EXISTS (
    SELECT 1 FROM payment_proofs p
    WHERE p.organization_id = org AND p.order_id = order_key::integer
      AND p.status IN ('pending', 'pre_verified')
  ) ELSE FALSE END;
$$;
