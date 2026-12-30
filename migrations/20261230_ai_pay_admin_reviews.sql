-- Append-only Ultimate Admin review decisions for AI Pay.
-- Apply only after the AI Pay foundation schema has been reviewed in staging.
-- Review completion is not payout authorization and does not execute transfers.

CREATE TABLE IF NOT EXISTS coc_ai_pay_review_decisions (
  id BIGSERIAL PRIMARY KEY,
  request_id UUID NOT NULL REFERENCES coc_ai_pay_requests(id),
  reviewer_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  reason_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (request_id, reviewer_id),
  CHECK ((decision = 'reject' AND reason_code IS NOT NULL AND length(trim(reason_code)) > 0)
      OR (decision = 'approve' AND reason_code IS NULL))
);

CREATE INDEX IF NOT EXISTS coc_ai_pay_review_timeline
  ON coc_ai_pay_review_decisions (request_id, created_at ASC, id ASC);

CREATE OR REPLACE FUNCTION coc_ai_pay_reject_review_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AI Pay review decisions are append-only';
END;
$$;

DROP TRIGGER IF EXISTS coc_ai_pay_review_immutable ON coc_ai_pay_review_decisions;
CREATE TRIGGER coc_ai_pay_review_immutable
  BEFORE UPDATE OR DELETE ON coc_ai_pay_review_decisions
  FOR EACH ROW EXECUTE FUNCTION coc_ai_pay_reject_review_mutation();
