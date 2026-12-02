CREATE TABLE workspace_company_connections (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider <> 'openai-chatgpt'),
  payer text NOT NULL DEFAULT 'company' CHECK (payer='company'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  PRIMARY KEY (workspace_id,connection_id,provider),
  FOREIGN KEY (workspace_id,connection_id,provider,payer) REFERENCES connections(workspace_id,id,provider,payer)
);

ALTER TABLE console_actions ALTER COLUMN project_id DROP NOT NULL,
  ADD COLUMN workspace_id uuid REFERENCES workspaces,
  ADD CONSTRAINT console_actions_scope CHECK ((project_id IS NULL) <> (workspace_id IS NULL));
ALTER TABLE console_actions DROP CONSTRAINT console_actions_action_check;
ALTER TABLE console_actions ADD CONSTRAINT console_actions_action_check CHECK (action IN (
  'byok_connected','byok_rotated','byok_revoked','company_selected','key_issued','key_revoked',
  'project_budget_changed','workspace_budget_changed','project_created','project_renamed',
  'company_model_saved','default_model_changed','company_connection_created','company_connection_rotated',
  'company_model_deleted','company_connection_shared','company_connection_renamed'
));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_console') THEN
    GRANT SELECT, INSERT, UPDATE (name), DELETE ON workspace_company_connections TO connector_console;
    GRANT INSERT (workspace_id) ON console_actions TO connector_console;
    GRANT UPDATE (name) ON project_company_connections TO connector_console;
  END IF;
END
$$;
