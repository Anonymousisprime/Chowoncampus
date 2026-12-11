-- ChowOnCampus multi-merchant parent/child checkout support.
-- Additive only; legacy order storage remains authoritative until release approval.
BEGIN;

ALTER TABLE coc_order_headers
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS payment_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivery_latitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS delivery_longitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS student_gender TEXT,
  ADD COLUMN IF NOT EXISTS delivery_code_hash TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS coc_order_headers_student_idempotency_uq
  ON coc_order_headers (student_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE coc_merchant_orders
  ADD COLUMN IF NOT EXISTS packaging_fee_minor BIGINT NOT NULL DEFAULT 0 CHECK (packaging_fee_minor >= 0),
  ADD COLUMN IF NOT EXISTS delivery_fee_minor BIGINT NOT NULL DEFAULT 0 CHECK (delivery_fee_minor >= 0),
  ADD COLUMN IF NOT EXISTS merchant_payment_status TEXT NOT NULL DEFAULT 'unpaid'
    CHECK (merchant_payment_status IN ('unpaid','paid','refunded','partially_refunded'));

ALTER TABLE coc_payments
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS coc_payments_idempotency_uq
  ON coc_payments (parent_order_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

INSERT INTO coc_schema_migrations (version, description)
VALUES ('003', 'Add parent idempotency and delivery metadata plus merchant-level packaging and delivery fee allocation')
ON CONFLICT (version) DO NOTHING;

COMMIT;
