-- Apply after migration 021 and ops/postgres-console-setup.sql, as the database owner.
BEGIN;
GRANT SELECT, INSERT (workspace_id,project_id,connection_id,provider,name), UPDATE (name)
  ON public.project_company_connections TO connector_console;
GRANT SELECT, INSERT, UPDATE (name), DELETE ON public.workspace_company_connections TO connector_console;
GRANT INSERT (workspace_id) ON public.console_actions TO connector_console;
GRANT INSERT (routing_target), UPDATE (routing_target) ON public.project_models TO connector_console;
COMMIT;
