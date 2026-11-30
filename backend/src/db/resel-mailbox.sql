SELECT pg_advisory_xact_lock(hashtext('resel_mailbox_schema'));

CREATE TABLE IF NOT EXISTS resel_mail_messages (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider_id UUID NOT NULL,
  mailbox TEXT NOT NULL,
  sender TEXT NOT NULL,
  reply_to TEXT,
  message_id TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  attachments JSONB NOT NULL DEFAULT '[]',
  received_at TIMESTAMPTZ NOT NULL,
  read_at TIMESTAMPTZ,
  PRIMARY KEY (organization_id, provider_id)
);

CREATE INDEX IF NOT EXISTS resel_mail_messages_inbox_idx
  ON resel_mail_messages (organization_id, mailbox, received_at DESC, provider_id DESC);

CREATE TABLE IF NOT EXISTS resel_mail_replies (
  organization_id INTEGER NOT NULL,
  request_id UUID NOT NULL,
  parent_id UUID NOT NULL,
  provider_id UUID,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  PRIMARY KEY (organization_id, request_id),
  FOREIGN KEY (organization_id, parent_id)
    REFERENCES resel_mail_messages (organization_id, provider_id) ON DELETE CASCADE
);
