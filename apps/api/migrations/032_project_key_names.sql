ALTER TABLE project_keys
  ADD COLUMN name text CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 80);

-- Existing installations may use the restricted console role.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connector_console') THEN
    GRANT SELECT (name), INSERT (name) ON project_keys TO connector_console;
  END IF;
END
$$;
