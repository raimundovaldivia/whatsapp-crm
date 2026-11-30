CREATE TABLE IF NOT EXISTS ad_quote_follow_ups (
  quote_message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);

INSERT INTO settings (organization_id, key, value)
SELECT id, 'ad_quote_follow_up_since', NOW()::text
FROM organizations WHERE slug = 'diez-rios-mrs96z69'
ON CONFLICT (organization_id, key) DO NOTHING;
