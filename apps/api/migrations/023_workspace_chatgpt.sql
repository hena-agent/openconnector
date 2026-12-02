-- ChatGPT OAuth connections can be shared by every project in a workspace.
-- The composite foreign keys still keep the workspace, connection, and provider in sync.
ALTER TABLE workspace_company_connections
  DROP CONSTRAINT IF EXISTS workspace_company_connections_provider_check;

-- A workspace model may now point at a workspace-level ChatGPT connection.
-- The existing provider rules still forbid default ChatGPT models and BYOK.
ALTER TABLE project_models
  DROP CONSTRAINT IF EXISTS workspace_model_company_only;
ALTER TABLE project_models
  ADD CONSTRAINT workspace_model_company_only CHECK (project_id IS NOT NULL OR byok_connection_id IS NULL);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_console') THEN
    GRANT SELECT (auth_mode), INSERT (auth_mode, oauth_models), UPDATE (auth_mode, oauth_models) ON connections TO connector_console;
    GRANT SELECT, INSERT, UPDATE (name), DELETE ON workspace_company_connections TO connector_console;
    GRANT INSERT (workspace_id) ON console_actions TO connector_console;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_runtime') THEN
    GRANT SELECT ON workspace_company_connections TO connector_runtime;
  END IF;
END
$$;
