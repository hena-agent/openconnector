ALTER TABLE connections ADD COLUMN api_key_verified_at timestamptz
  CHECK (api_key_verified_at IS NULL OR (auth_mode='api-key' AND payer='company'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_console') THEN
    GRANT SELECT (api_key_verified_at), INSERT (api_key_verified_at) ON connections TO connector_console;
  END IF;
END
$$;
