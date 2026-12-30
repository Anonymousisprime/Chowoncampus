-- AI Pay order allocation and collection evidence foundation.
-- Apply AFTER 20261230_ai_pay_foundation.sql, which creates the request table.
-- This migration is schema-only. It does not import JSON orders, infer payout
-- amounts, confirm collections, or enable transfers. Apply only after staging
-- review and approval by the authorized database owner.

CREATE TABLE IF NOT EXISTS coc_ai_pay_order_allocations (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  merchant_type TEXT NOT NULL CHECK (merchant_type IN ('restaurant', 'business')),
  merchant_id TEXT NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  merchant_payable_minor BIGINT NOT NULL CHECK (merchant_payable_minor > 0),
  calculation_version TEXT NOT NULL,
  calculation_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  allocation_status TEXT NOT NULL DEFAULT 'draft'
    CHECK (allocation_status IN ('draft', 'ready', 'held', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, merchant_type, merchant_id)
);

CREATE INDEX IF NOT EXISTS coc_ai_pay_allocations_order_idx
  ON coc_ai_pay_order_allocations (order_id, created_at);

CREATE INDEX IF NOT EXISTS coc_ai_pay_allocations_merchant_idx
  ON coc_ai_pay_order_allocations (merchant_type, merchant_id, allocation_status);

-- Evidence is append-only at the application layer. "confirmed" must only be
-- written after provider signature/status verification; a receipt upload,
-- screenshot, agent statement, or merchant acknowledgement is not evidence
-- of customer funds being collected by the platform.
CREATE TABLE IF NOT EXISTS coc_ai_pay_collection_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_transaction_id TEXT NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  evidence_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (evidence_status IN ('pending', 'confirmed', 'failed', 'reversed')),
  verification_method TEXT,
  evidence_digest TEXT,
  provider_event_id TEXT,
  verified_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_transaction_id),
  CHECK (
    (evidence_status = 'confirmed' AND verified_at IS NOT NULL
      AND verification_method IS NOT NULL AND evidence_digest IS NOT NULL)
    OR evidence_status <> 'confirmed'
  )
);

CREATE INDEX IF NOT EXISTS coc_ai_pay_collection_order_idx
  ON coc_ai_pay_collection_evidence (order_id, received_at DESC);

CREATE INDEX IF NOT EXISTS coc_ai_pay_collection_status_idx
  ON coc_ai_pay_collection_evidence (evidence_status, received_at DESC);

-- Prevent accidental transfer activation: allocation readiness and collection
-- evidence do not themselves authorize a payout. AI Pay request rows retain
-- live_transfer_enabled = FALSE in the original foundation migration.


-- Collection evidence is immutable once recorded. Corrections must be represented
-- by a new provider event/evidence row, not by rewriting the prior evidence.
CREATE OR REPLACE FUNCTION coc_ai_pay_reject_collection_evidence_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AI Pay collection evidence is append-only';
END;
$$;

DROP TRIGGER IF EXISTS coc_ai_pay_collection_evidence_immutable
  ON coc_ai_pay_collection_evidence;
CREATE TRIGGER coc_ai_pay_collection_evidence_immutable
  BEFORE UPDATE OR DELETE ON coc_ai_pay_collection_evidence
  FOR EACH ROW EXECUTE FUNCTION coc_ai_pay_reject_collection_evidence_mutation();


-- A payout request must reference a real server-created merchant allocation.
-- Apply this after both tables exist; keep allocations immutable once referenced.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'coc_ai_pay_request_allocation_fk'
       AND conrelid = 'coc_ai_pay_requests'::regclass
  ) THEN
    ALTER TABLE coc_ai_pay_requests
      ADD CONSTRAINT coc_ai_pay_request_allocation_fk
      FOREIGN KEY (allocation_id)
      REFERENCES coc_ai_pay_order_allocations(id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
END;
$$;
