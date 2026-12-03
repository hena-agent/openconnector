-- Resolve and lock a ChatGPT connection by project or workspace without
-- requiring the runtime or console role to read ownership tables directly.
CREATE OR REPLACE FUNCTION console_chatgpt_project_connection(
  p_project uuid, p_connection uuid
) RETURNS TABLE(credential text, disabled_at timestamptz, oauth_revision integer)
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  RETURN QUERY
  SELECT coalesce(c.credential,c.oauth_registration) AS credential, c.disabled_at, c.oauth_revision
  FROM projects p
  JOIN connections c ON c.workspace_id = p.workspace_id AND c.id = p_connection
  WHERE p.id = p_project AND c.provider = 'openai-chatgpt' AND c.auth_mode = 'chatgpt-oauth' AND c.payer = 'company'
    AND (
      EXISTS (SELECT 1 FROM project_company_connections a
        WHERE a.workspace_id = p.workspace_id AND a.project_id = p.id AND a.connection_id = c.id)
      OR EXISTS (SELECT 1 FROM workspace_company_connections w
        WHERE w.workspace_id = p.workspace_id AND w.connection_id = c.id)
    )
  FOR UPDATE OF c;
END
$$;

CREATE OR REPLACE FUNCTION console_chatgpt_workspace_connection(
  p_workspace uuid, p_connection uuid
) RETURNS TABLE(credential text, disabled_at timestamptz, oauth_revision integer)
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  RETURN QUERY
  SELECT coalesce(c.credential,c.oauth_registration) AS credential, c.disabled_at, c.oauth_revision
  FROM workspace_company_connections w
  JOIN connections c ON c.id = w.connection_id
  WHERE w.workspace_id = p_workspace AND c.id = p_connection
    AND w.provider = 'openai-chatgpt' AND c.provider = 'openai-chatgpt'
    AND c.auth_mode = 'chatgpt-oauth' AND c.payer = 'company'
  FOR UPDATE OF c;
END
$$;

DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION console_chatgpt_project_connection(uuid,uuid) SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION console_chatgpt_workspace_connection(uuid,uuid) SET search_path = %I, pg_temp', current_schema());
END
$$;

GRANT EXECUTE ON FUNCTION console_chatgpt_project_connection(uuid,uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION console_chatgpt_workspace_connection(uuid,uuid) TO PUBLIC;
