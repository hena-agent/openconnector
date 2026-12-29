-- Keep the runtime off the credentials view. Recheck the project binding
-- and revision under the same row lock used when reading the session.
CREATE FUNCTION refresh_chatgpt_connection(p_project uuid, p_id uuid, p_revision integer, p_credential text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM console_chatgpt_project_connection(p_project,p_id)
                 WHERE disabled_at IS NULL AND oauth_revision=p_revision)
     OR nullif(p_credential,'') IS NULL THEN
    RETURN false;
  END IF;
  UPDATE connections SET credential=p_credential
    WHERE id=p_id AND credential IS NOT NULL AND disabled_at IS NULL AND oauth_revision=p_revision;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION refresh_chatgpt_connection(uuid,uuid,integer,text) FROM PUBLIC;
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION refresh_chatgpt_connection(uuid,uuid,integer,text) SET search_path = %I, pg_temp', current_schema());
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='connector_runtime') THEN
    GRANT EXECUTE ON FUNCTION refresh_chatgpt_connection(uuid,uuid,integer,text) TO connector_runtime;
  END IF;
END
$$;
