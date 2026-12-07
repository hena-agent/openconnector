-- Preserve the existing column-level access policy even when the console
-- connects through a deployment-specific login rather than connector_console.
DO $$
DECLARE
  target record;
  target_schema text := current_schema();
BEGIN
  FOR target IN
    SELECT DISTINCT grantee
    FROM information_schema.column_privileges
    WHERE table_schema = target_schema AND table_name = 'project_keys'
      AND column_name = 'id' AND privilege_type = 'SELECT'
      AND grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT SELECT (name) ON %I.project_keys TO %I', target_schema, target.grantee);
  END LOOP;

  FOR target IN
    SELECT DISTINCT grantee
    FROM information_schema.column_privileges
    WHERE table_schema = target_schema AND table_name = 'project_keys'
      AND column_name = 'key_hash' AND privilege_type = 'INSERT'
      AND grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT INSERT (name) ON %I.project_keys TO %I', target_schema, target.grantee);
  END LOOP;
END
$$;
