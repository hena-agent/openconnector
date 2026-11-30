-- Apply after migration 008, as the database owner. Credential reads are not granted.
BEGIN;
GRANT SELECT (auth_mode), INSERT (auth_mode) ON public.connections TO connector_console;
COMMIT;
