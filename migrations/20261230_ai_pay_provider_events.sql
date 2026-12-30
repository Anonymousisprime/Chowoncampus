-- Append-only provider event inbox for AI Pay.
-- This stores normalized evidence metadata, not raw webhook payloads or secrets.
-- Apply only after the base AI Pay migrations have been reviewed and approved.

CREATE TABLE IF NOT EXISTS coc_ai_pay_provider_events (
  id BIGSERIAL PRIMARY KEY,
  provider_name TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  event_status TEXT NOT NULL CHECK (event_status IN ('pending', 'paid', 'failed', 'reversed')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL,
  payload_digest CHAR(64) NOT NULL,
  signature_verified BOOLEAN NOT NULL CHECK (signature_verified = TRUE),
  processed_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_name, provider_event_id)
);

CREATE INDEX IF NOT EXISTS coc_ai_pay_provider_events_unprocessed
  ON coc_ai_pay_provider_events (received_at)
  WHERE processed_at IS NULL;

CREATE OR REPLACE FUNCTION coc_ai_pay_reject_provider_event_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AI Pay provider events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS coc_ai_pay_provider_events_immutable ON coc_ai_pay_provider_events;
CREATE TRIGGER coc_ai_pay_provider_events_immutable
  BEFORE UPDATE OR DELETE ON coc_ai_pay_provider_events
  FOR EACH ROW EXECUTE FUNCTION coc_ai_pay_reject_provider_event_mutation();
