-- ChowOnCampus AI Pay schema foundation.
-- Apply only after an authorized adult business representative and the database
-- owner have reviewed the migration. This schema does not execute transfers.

CREATE TABLE IF NOT EXISTS coc_ai_pay_beneficiaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_type TEXT NOT NULL CHECK (merchant_type IN ('restaurant', 'business')),
  merchant_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  bank_code TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  encrypted_account_payload TEXT NOT NULL,
  account_fingerprint TEXT NOT NULL,
  verified_account_name TEXT,
  verification_status TEXT NOT NULL CHECK (verification_status IN ('pending', 'approved', 'rejected', 'suspended')),
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_by TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  rejection_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (merchant_type, merchant_id, version),
  CHECK ((verification_status = 'approved' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL) OR verification_status <> 'approved'),
  CHECK (NOT is_active OR verification_status = 'approved')
);

CREATE UNIQUE INDEX IF NOT EXISTS coc_ai_pay_one_active_beneficiary
  ON coc_ai_pay_beneficiaries (merchant_type, merchant_id)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS coc_ai_pay_beneficiary_review_queue
  ON coc_ai_pay_beneficiaries (verification_status, created_at DESC);

CREATE TABLE IF NOT EXISTS coc_ai_pay_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL,
  allocation_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  merchant_type TEXT NOT NULL CHECK (merchant_type IN ('restaurant', 'business')),
  merchant_id TEXT NOT NULL,
  beneficiary_id UUID NOT NULL REFERENCES coc_ai_pay_beneficiaries(id),
  beneficiary_version INTEGER NOT NULL CHECK (beneficiary_version > 0),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL CHECK (status IN (
    'submitted', 'verifying', 'approved', 'processing',
    'pending_provider_confirmation', 'paid', 'rejected',
    'failed', 'reversed', 'cancelled'
  )),
  idempotency_key TEXT NOT NULL UNIQUE,
  rejection_reason_code TEXT,
  live_transfer_enabled BOOLEAN NOT NULL DEFAULT FALSE CHECK (live_transfer_enabled = FALSE),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, allocation_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS coc_ai_pay_one_open_request_per_allocation
  ON coc_ai_pay_requests (allocation_id)
  WHERE status IN ('submitted', 'verifying', 'approved', 'processing', 'pending_provider_confirmation', 'paid');

CREATE INDEX IF NOT EXISTS coc_ai_pay_agent_history
  ON coc_ai_pay_requests (agent_id, created_at DESC);

CREATE INDEX IF NOT EXISTS coc_ai_pay_admin_queue
  ON coc_ai_pay_requests (status, created_at DESC);

CREATE TABLE IF NOT EXISTS coc_ai_pay_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES coc_ai_pay_requests(id),
  provider_name TEXT NOT NULL,
  provider_transfer_id TEXT,
  provider_reference TEXT,
  status TEXT NOT NULL CHECK (status IN ('not_submitted', 'pending_provider_confirmation', 'paid', 'failed', 'reversed')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  initiated_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  safe_provider_code TEXT,
  webhook_event_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_name, provider_reference),
  UNIQUE (provider_name, webhook_event_id)
);

CREATE TABLE IF NOT EXISTS coc_ai_pay_audit_events (
  id BIGSERIAL PRIMARY KEY,
  request_id UUID REFERENCES coc_ai_pay_requests(id),
  beneficiary_id UUID REFERENCES coc_ai_pay_beneficiaries(id),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('agent', 'admin', 'system', 'provider')),
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  safe_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS coc_ai_pay_audit_request_timeline
  ON coc_ai_pay_audit_events (request_id, created_at, id);

-- Prevent audit history from being rewritten after insertion.
CREATE OR REPLACE FUNCTION coc_ai_pay_reject_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AI Pay audit events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS coc_ai_pay_audit_immutable ON coc_ai_pay_audit_events;
CREATE TRIGGER coc_ai_pay_audit_immutable
  BEFORE UPDATE OR DELETE ON coc_ai_pay_audit_events
  FOR EACH ROW EXECUTE FUNCTION coc_ai_pay_reject_audit_mutation();

-- Deliberately no provider credentials, transfer API, or automatic payout trigger.
