CREATE TABLE IF NOT EXISTS ad_quote_follow_ups (
  quote_message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);

INSERT INTO settings (organization_id, key, value)
SELECT id, 'ad_quote_follow_up_since', NOW()::text
FROM organizations WHERE slug = 'diez-rios-mrs96z69'
ON CONFLICT (organization_id, key) DO NOTHING;
CREATE TABLE IF NOT EXISTS ad_promo_third_follow_ups (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  second_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  due_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'skipped', 'attempted', 'sent')),
  attempted_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  provider_message_id TEXT,
  PRIMARY KEY (organization_id, phone)
);

CREATE INDEX IF NOT EXISTS ad_promo_third_due
  ON ad_promo_third_follow_ups (due_at, second_message_id) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS ad_promo_third_attempted
  ON ad_promo_third_follow_ups (attempted_at) WHERE attempted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS ad_promo_third_source
  ON messages (created_at, id)
  WHERE direction = 'outbound' AND sent_by = 'ai' AND agent_type = 'ad_quote_follow_up';


-- Diez Ríos: include pending ad conversations from December 6 onward.
INSERT INTO settings (organization_id, key, value)
SELECT id, 'ad_promo_third_follow_up_since', '2026-12-06T00:00:00-03:00'
FROM organizations WHERE slug = 'diez-rios-mrs96z69'
ON CONFLICT (organization_id, key) DO NOTHING;

CREATE TABLE IF NOT EXISTS ad_xl_delivery_follow_ups (
  quote_message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_message_id INTEGER UNIQUE REFERENCES messages(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS ad_xl_opening_recent
  ON messages (created_at, id)
  WHERE prompt_version = 'ad_xl_opening:v1' AND direction = 'outbound';

CREATE TABLE IF NOT EXISTS ad_trial_offers (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  conversation_id INTEGER NOT NULL,
  grade TEXT NOT NULL CHECK (grade IN ('M', 'L')),
  unit_price INTEGER NOT NULL CHECK (unit_price > 0),
  pair_price INTEGER NOT NULL CHECK (pair_price > 0 AND pair_price <= unit_price * 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  redeemed_order_id INTEGER,
  redeemed_at TIMESTAMPTZ,
  PRIMARY KEY (organization_id, phone)
);
