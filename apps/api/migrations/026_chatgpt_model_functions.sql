-- Validate a selected ChatGPT model without exposing the connection tables.
CREATE OR REPLACE FUNCTION console_chatgpt_workspace_model(
  p_workspace uuid, p_connection uuid, p_model text
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER AS $$
  SELECT EXISTS (
    SELECT 1 FROM workspace_company_connections w
    JOIN chatgpt_connections c ON c.id = w.connection_id
    WHERE w.workspace_id = p_workspace AND w.connection_id = p_connection
      AND w.provider = 'openai-chatgpt' AND c.disabled_at IS NULL AND p_model = ANY(c.oauth_models)
  );
$$;

CREATE OR REPLACE FUNCTION console_chatgpt_project_model(
  p_project uuid, p_connection uuid, p_model text
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER AS $$
  SELECT EXISTS (
    SELECT 1 FROM projects p
    JOIN chatgpt_connections c ON c.workspace_id = p.workspace_id
    WHERE p.id = p_project AND c.id = p_connection AND c.disabled_at IS NULL AND p_model = ANY(c.oauth_models)
      AND (
        EXISTS (SELECT 1 FROM project_company_connections a
          WHERE a.workspace_id = p.workspace_id AND a.project_id = p.id AND a.connection_id = c.id)
        OR EXISTS (SELECT 1 FROM workspace_company_connections w
          WHERE w.workspace_id = p.workspace_id AND w.connection_id = c.id)
      )
  );
$$;

DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION console_chatgpt_workspace_model(uuid,uuid,text) SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION console_chatgpt_project_model(uuid,uuid,text) SET search_path = %I, pg_temp', current_schema());
END
$$;

GRANT EXECUTE ON FUNCTION console_chatgpt_workspace_model(uuid,uuid,text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION console_chatgpt_project_model(uuid,uuid,text) TO PUBLIC;
