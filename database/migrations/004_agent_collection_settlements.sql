-- Agent-specific collection account and merchant settlement ledger.
-- Additive migration; apply to development only until release approval.
BEGIN;

CREATE TABLE IF NOT EXISTS coc_agent_payout_accounts (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES coc_delivery_agents(id) ON DELETE RESTRICT,
  bank_name TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_number_ciphertext TEXT NOT NULL,
  account_number_last4 CHAR(4) NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending','verified','rejected','revoked')),
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((verification_status = 'verified' AND verified_at IS NOT NULL AND verified_by IS NOT NULL)
      OR verification_status <> 'verified')
);
CREATE UNIQUE INDEX IF NOT EXISTS coc_agent_one_active_verified_account_uq
  ON coc_agent_payout_accounts(agent_id)
  WHERE is_active = TRUE AND verification_status = 'verified';

CREATE TABLE IF NOT EXISTS coc_agent_payout_account_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payout_account_id TEXT NOT NULL REFERENCES coc_agent_payout_accounts(id) ON DELETE RESTRICT,
  agent_id TEXT NOT NULL REFERENCES coc_delivery_agents(id) ON DELETE RESTRICT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('agent','admin','system')),
  actor_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('submitted','verified','rejected','revoked','activated','deactivated')),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_data JSONB NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE coc_delivery_assignments
  ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;

ALTER TABLE coc_payments
  ADD COLUMN IF NOT EXISTS collecting_agent_id TEXT REFERENCES coc_delivery_agents(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS collection_account_id TEXT REFERENCES coc_agent_payout_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS collection_account_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS coc_merchant_settlements (
  id TEXT PRIMARY KEY,
  parent_order_id TEXT NOT NULL REFERENCES coc_order_headers(id) ON DELETE RESTRICT,
  merchant_order_id TEXT NOT NULL REFERENCES coc_merchant_orders(id) ON DELETE RESTRICT,
  merchant_id TEXT NOT NULL REFERENCES coc_merchants(id) ON DELETE RESTRICT,
  agent_id TEXT NOT NULL REFERENCES coc_delivery_agents(id) ON DELETE RESTRICT,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  settlement_status TEXT NOT NULL DEFAULT 'awaiting_agent_payment'
    CHECK (settlement_status IN ('awaiting_agent_payment','evidence_submitted','confirmed','disputed','refunded')),
  transfer_reference TEXT,
  evidence_storage_key TEXT,
  submitted_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  confirmed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settlement_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (merchant_order_id)
);
CREATE INDEX IF NOT EXISTS coc_merchant_settlements_agent_status_idx
  ON coc_merchant_settlements(agent_id, settlement_status, created_at DESC);

INSERT INTO coc_schema_migrations(version, description)
VALUES ('004', 'Agent-specific verified collection accounts and auditable per-merchant settlement ledger')
ON CONFLICT (version) DO NOTHING;
COMMIT;
