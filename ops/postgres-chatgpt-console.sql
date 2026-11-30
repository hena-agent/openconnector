-- Apply after migration 016, as the database owner, if using separate roles.
BEGIN;
GRANT SELECT (id, singleton) ON public.chatgpt_oauth_host TO connector_console;
GRANT SELECT (oauth_models), INSERT (oauth_models) ON public.connections TO connector_console;
GRANT SELECT, UPDATE (credential,disabled_at,oauth_registration,oauth_models,oauth_revision)
  ON public.chatgpt_connections TO connector_console;
COMMIT;
