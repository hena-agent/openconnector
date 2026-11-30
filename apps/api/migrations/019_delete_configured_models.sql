ALTER TABLE console_actions DROP CONSTRAINT console_actions_action_check;
ALTER TABLE console_actions ADD CONSTRAINT console_actions_action_check CHECK (action IN (
  'byok_connected','byok_rotated','byok_revoked','company_selected','key_issued','key_revoked',
  'project_budget_changed','workspace_budget_changed','project_created','project_renamed',
  'company_model_saved','default_model_changed','company_connection_created','company_connection_rotated',
  'company_model_deleted'
));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_console') THEN
    GRANT DELETE ON project_models TO connector_console;
  END IF;
END
$$;
