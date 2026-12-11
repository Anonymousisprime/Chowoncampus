-- ChowOnCampus relational migration 002
-- Preserve legacy scrypt credentials during staged account migration.
-- Ultimate Admin credentials remain in Render environment variables and are never copied.

BEGIN;

ALTER TABLE coc_students
  ADD COLUMN IF NOT EXISTS password_salt TEXT;

CREATE TABLE IF NOT EXISTS coc_account_credentials (
  id TEXT PRIMARY KEY,
  principal_type TEXT NOT NULL
    CHECK (principal_type IN ('student','merchant','agent','staff')),
  principal_id TEXT NOT NULL,
  username TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  auth_source TEXT NOT NULL DEFAULT 'legacy_scrypt',
  is_disabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  credential_data JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS coc_account_credentials_username_lower_uq
  ON coc_account_credentials (LOWER(username));
CREATE UNIQUE INDEX IF NOT EXISTS coc_account_credentials_principal_uq
  ON coc_account_credentials (principal_type, principal_id);

INSERT INTO coc_schema_migrations (version, description)
VALUES ('002', 'Preserve legacy scrypt salts and hashes in a dedicated credential table; Ultimate Admin remains environment-managed')
ON CONFLICT (version) DO NOTHING;

COMMIT;
