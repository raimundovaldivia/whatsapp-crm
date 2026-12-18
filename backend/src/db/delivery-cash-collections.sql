CREATE TABLE IF NOT EXISTS delivery_cash_collections (
  id UUID PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  route_id INTEGER NOT NULL REFERENCES delivery_routes(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('bot', 'shopify')),
  order_id TEXT NOT NULL,
  order_label TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  destination TEXT NOT NULL,
  scheduled_balance INTEGER NOT NULL CHECK (scheduled_balance > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'collected', 'not_collected')),
  collected_amount INTEGER NOT NULL DEFAULT 0 CHECK (collected_amount >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  receiver_id INTEGER,
  receiver_name TEXT
);
CREATE INDEX IF NOT EXISTS delivery_cash_collections_route
  ON delivery_cash_collections (organization_id, route_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_cash_collections_pending_order
  ON delivery_cash_collections (organization_id, source, order_id) WHERE status = 'pending';
