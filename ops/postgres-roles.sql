-- Optional hardening for a dedicated database. Run once as the owner after migrations.
-- Grant these NOLOGIN roles to separate service logins; do not reuse an owner login.
BEGIN;
CREATE ROLE connector_runtime NOLOGIN;
CREATE ROLE connector_console NOLOGIN;

GRANT USAGE ON SCHEMA public TO connector_runtime, connector_console;
GRANT SELECT ON public.workspaces, public.projects, public.project_models, public.project_keys,
  public.connections, public.media_jobs, public.requests TO connector_runtime;
GRANT SELECT ON public.effective_project_models TO connector_runtime, connector_console;
GRANT INSERT, UPDATE ON public.media_jobs, public.requests TO connector_runtime;
GRANT SELECT, INSERT, DELETE ON public.stored_responses TO connector_runtime;
GRANT SELECT, INSERT ON public.stored_response_items TO connector_runtime;

GRANT SELECT ON public.workspaces, public.projects, public.project_models, public.requests, public.console_actions
  TO connector_console;
GRANT UPDATE (monthly_budget_microusd) ON public.workspaces, public.projects TO connector_console;
GRANT SELECT (id, project_id, created_at, revoked_at, name), INSERT (id, project_id, key_hash, name),
  UPDATE (revoked_at, name) ON public.project_keys TO connector_console;
GRANT UPDATE (byok_connection_id) ON public.project_models TO connector_console;
GRANT SELECT (id, workspace_id, owner_project_id, provider, payer, daily_request_limit, daily_unit_limit, disabled_at),
  INSERT (id, workspace_id, owner_project_id, provider, payer, daily_request_limit, daily_unit_limit, credential),
  UPDATE (disabled_at, credential) ON public.connections TO connector_console;
GRANT SELECT (api_key_verified_at), INSERT (api_key_verified_at) ON public.connections TO connector_console;
GRANT INSERT (project_id, action, target_id) ON public.console_actions TO connector_console;
GRANT USAGE ON SEQUENCE public.console_actions_id_seq TO connector_console;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.console_users, public.console_sessions, public.console_accounts, public.console_verifications,
  public.console_workspace_members, public.console_workspace_invitations, public.console_login_requests TO connector_console;
GRANT SELECT, INSERT, UPDATE ON public.console_mail_daily, public.console_password_attempts TO connector_console;

-- The console can provision or erase BYOK records without reading credentials.
-- The runtime can read current ciphertext but cannot mutate connection routing.
ALTER TABLE public.connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY connector_runtime_read ON public.connections FOR SELECT TO connector_runtime USING (true);
CREATE POLICY connector_console_read ON public.connections FOR SELECT TO connector_console USING (payer = 'byok');
CREATE POLICY connector_console_insert ON public.connections FOR INSERT TO connector_console WITH CHECK (payer = 'byok');
CREATE POLICY connector_console_disable ON public.connections FOR UPDATE TO connector_console USING (payer = 'byok')
  WITH CHECK (payer = 'byok' AND disabled_at IS NOT NULL AND credential IS NULL);
COMMIT;
