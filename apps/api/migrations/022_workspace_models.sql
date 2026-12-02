-- A NULL project denotes a workspace model; existing project routes stay pinned.
ALTER TABLE project_models ALTER COLUMN project_id DROP NOT NULL,
  ADD COLUMN workspace_connection_id uuid GENERATED ALWAYS AS (
    CASE WHEN project_id IS NULL THEN connection_id END
  ) STORED,
  ADD CONSTRAINT workspace_model_company_connection
    FOREIGN KEY (workspace_id,workspace_connection_id,provider)
    REFERENCES workspace_company_connections(workspace_id,connection_id,provider),
  ADD CONSTRAINT workspace_model_company_only CHECK (
    project_id IS NOT NULL OR (byok_connection_id IS NULL AND provider <> 'openai-chatgpt')
  );

CREATE UNIQUE INDEX workspace_model_alias ON project_models(workspace_id,alias) WHERE project_id IS NULL;
CREATE UNIQUE INDEX workspace_default_model ON project_models(workspace_id,capability)
  WHERE project_id IS NULL AND is_default;

CREATE VIEW effective_project_models WITH (security_invoker=true) AS
SELECT p.id AS effective_project_id,m.*,
  m.is_default AND (m.project_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM project_models legacy
    WHERE legacy.project_id=p.id AND legacy.capability=m.capability AND legacy.is_default
  )) AS effective_is_default
FROM projects p JOIN project_models m ON m.workspace_id=p.workspace_id
WHERE m.project_id=p.id OR (m.project_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM project_models legacy
  WHERE legacy.project_id=p.id AND
    array_remove(ARRAY[legacy.alias,legacy.qualified_alias,
      CASE WHEN NOT legacy.qualified_only AND legacy.provider <> 'openai-chatgpt' THEN legacy.provider_model END],NULL)
    && array_remove(ARRAY[m.alias,m.qualified_alias,
      CASE WHEN NOT m.qualified_only AND m.provider <> 'openai-chatgpt' THEN m.provider_model END],NULL)
));

-- Give the established model readers access to the new, metadata-only view.
DO $$
DECLARE reader text;
BEGIN
  FOR reader IN SELECT DISTINCT grantee FROM information_schema.table_privileges
    WHERE table_schema=current_schema() AND table_name='project_models'
      AND privilege_type='SELECT' AND grantee NOT IN (current_user,'PUBLIC')
  LOOP
    EXECUTE format('GRANT SELECT ON effective_project_models TO %I',reader);
  END LOOP;
END
$$;
