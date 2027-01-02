CREATE UNIQUE INDEX IF NOT EXISTS payment_account_credits_org_proof
    ON payment_account_credits (organization_id, proof_id);
  CREATE TABLE IF NOT EXISTS payment_account_refunds (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    proof_id integer NOT NULL,
    request_id uuid NOT NULL,
    amount integer NOT NULL CHECK (amount > 0),
    method text NOT NULL CHECK (method IN ('transferencia','efectivo','otro')),
    refunded_on date NOT NULL,
    responsible_id integer NOT NULL,
    responsible_name text NOT NULL,
    created_by integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT NOW(),
    reason text NOT NULL,
    receipt_data bytea,
    receipt_type text,
    receipt_hash text,
    FOREIGN KEY (organization_id, proof_id)
      REFERENCES payment_account_credits (organization_id, proof_id),
    UNIQUE (organization_id, proof_id, request_id),
    UNIQUE (organization_id, proof_id, receipt_hash)
  );
  CREATE INDEX IF NOT EXISTS payment_account_refunds_org_method_date
    ON payment_account_refunds (organization_id, method, refunded_on DESC);
