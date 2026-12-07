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


-- Diez Ríos: recover the unfinished ad conversations from the week of Nov 30.
INSERT INTO settings (organization_id, key, value)
SELECT id, 'ad_promo_third_follow_up_since', '2026-11-30T00:00:00-03:00'
FROM organizations WHERE slug = 'diez-rios-mrs96z69'
ON CONFLICT (organization_id, key) DO NOTHING;

INSERT INTO settings (organization_id, key, value)
SELECT id, 'ad_promo_third_follow_up_go_live',
       (((now() AT TIME ZONE 'America/Santiago')::date
          + CASE WHEN (now() AT TIME ZONE 'America/Santiago')::time >= time '08:00' THEN 1 ELSE 0 END)
          + time '08:00') AT TIME ZONE 'America/Santiago'
FROM organizations WHERE slug = 'diez-rios-mrs96z69'
ON CONFLICT (organization_id, key) DO NOTHING;
