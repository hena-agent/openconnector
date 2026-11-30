ALTER TABLE connections ADD COLUMN oauth_revision integer NOT NULL DEFAULT 0;

-- Expose only ChatGPT OAuth records to account management. Ordinary provider
-- and BYOK credentials remain outside the console's read permissions.
CREATE VIEW chatgpt_connections WITH (security_barrier=true) AS
  SELECT id,workspace_id,provider,credential,disabled_at,oauth_registration,oauth_models,oauth_revision
  FROM connections WHERE provider='openai-chatgpt' AND auth_mode='chatgpt-oauth' AND payer='company'
  WITH LOCAL CHECK OPTION;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_console') THEN
    GRANT SELECT, UPDATE (credential,disabled_at,oauth_registration,oauth_models,oauth_revision)
      ON chatgpt_connections TO connector_console;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_runtime') THEN
    GRANT SELECT, UPDATE (credential) ON chatgpt_connections TO connector_runtime;
  END IF;
END
$$;
