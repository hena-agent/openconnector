ALTER TABLE console_actions DROP CONSTRAINT console_actions_action_check;
ALTER TABLE console_actions ADD CONSTRAINT console_actions_action_check CHECK (action IN (
  'byok_connected','byok_rotated','byok_revoked','company_selected','key_issued','key_revoked','key_renamed',
  'project_budget_changed','workspace_budget_changed','project_created','project_renamed',
  'company_model_saved','default_model_changed','company_connection_created','company_connection_rotated',
  'company_model_deleted','company_connection_shared','company_connection_renamed'
));

DO $$
DECLARE target record;
BEGIN
  FOR target IN SELECT DISTINCT grantee FROM information_schema.column_privileges
    WHERE table_schema = current_schema() AND table_name = 'project_keys'
      AND column_name = 'revoked_at' AND privilege_type = 'UPDATE' AND grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT UPDATE (name) ON %I.project_keys TO %I', current_schema(), target.grantee);
  END LOOP;
END
$$;
