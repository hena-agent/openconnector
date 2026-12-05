CREATE UNIQUE INDEX console_credential_per_user ON console_accounts ("userId") WHERE "providerId"='credential';

CREATE TABLE console_password_attempts (
  bucket integer PRIMARY KEY CHECK (bucket BETWEEN 0 AND 65535),
  started_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0)
);

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'connector_console') THEN
    GRANT SELECT, INSERT, UPDATE ON console_password_attempts TO connector_console;
  END IF;
END $$;
