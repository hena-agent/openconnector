-- The console role may not read the ChatGPT connection tables directly.
-- Expose only the connection IDs and model lists needed by the console.
CREATE OR REPLACE FUNCTION console_chatgpt_workspace_inventory(p_workspace uuid)
RETURNS TABLE(connection_id uuid, oauth_models text[])
LANGUAGE sql SECURITY DEFINER AS $$
  SELECT c.id, c.oauth_models
  FROM workspace_company_connections w
  JOIN chatgpt_connections c ON c.id = w.connection_id
  WHERE w.workspace_id = p_workspace AND w.provider = 'openai-chatgpt' AND c.disabled_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION console_chatgpt_project_inventory(p_project uuid)
RETURNS TABLE(connection_id uuid, oauth_models text[])
LANGUAGE sql SECURITY DEFINER AS $$
  SELECT c.id, c.oauth_models
  FROM projects p
  JOIN chatgpt_connections c ON c.workspace_id = p.workspace_id
  WHERE p.id = p_project AND c.disabled_at IS NULL AND (
    EXISTS (SELECT 1 FROM project_company_connections a
      WHERE a.workspace_id = p.workspace_id AND a.project_id = p.id AND a.connection_id = c.id)
    OR EXISTS (SELECT 1 FROM workspace_company_connections w
      WHERE w.workspace_id = p.workspace_id AND w.connection_id = c.id)
  );
$$;

DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION console_chatgpt_workspace_inventory(uuid) SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION console_chatgpt_project_inventory(uuid) SET search_path = %I, pg_temp', current_schema());
END
$$;

GRANT EXECUTE ON FUNCTION console_chatgpt_workspace_inventory(uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION console_chatgpt_project_inventory(uuid) TO PUBLIC;
