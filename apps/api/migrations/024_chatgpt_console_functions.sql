-- The console role may be allowed to read company connections but not insert them
-- directly. Keep the write path explicit and auditable through security-definer
-- functions owned by the migration role.
CREATE OR REPLACE FUNCTION console_create_chatgpt_connection(
  p_id uuid, p_workspace uuid, p_project uuid, p_name text, p_credential text, p_models text[]
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_id uuid := p_id;
BEGIN
  INSERT INTO connections (id,workspace_id,provider,payer,credential,auth_mode,oauth_models)
  VALUES (v_id,p_workspace,'openai-chatgpt','company',p_credential,'chatgpt-oauth',p_models);
  IF p_project IS NULL THEN
    INSERT INTO workspace_company_connections (workspace_id,connection_id,provider,name)
    VALUES (p_workspace,v_id,'openai-chatgpt',p_name);
    INSERT INTO console_actions (workspace_id,action,target_id)
    VALUES (p_workspace,'company_connection_created',v_id);
  ELSE
    INSERT INTO project_company_connections (workspace_id,project_id,connection_id,provider,name)
    VALUES (p_workspace,p_project,v_id,'openai-chatgpt',p_name);
    INSERT INTO console_actions (project_id,action,target_id)
    VALUES (p_project,'company_connection_created',v_id);
  END IF;
  RETURN v_id;
END
$$;

CREATE OR REPLACE FUNCTION console_update_chatgpt_connection(
  p_id uuid, p_credential text, p_models text[], p_project uuid, p_workspace uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  UPDATE connections SET credential=p_credential,disabled_at=NULL,oauth_registration=NULL,
    oauth_models=p_models,oauth_revision=oauth_revision+1
  WHERE id=p_id AND provider='openai-chatgpt' AND auth_mode='chatgpt-oauth' AND payer='company';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ChatGPT connection not found';
  END IF;
  IF p_project IS NULL THEN
    INSERT INTO console_actions (workspace_id,action,target_id)
    VALUES (p_workspace,'company_connection_rotated',p_id);
  ELSE
    INSERT INTO console_actions (project_id,action,target_id)
    VALUES (p_project,'company_connection_rotated',p_id);
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION console_disable_chatgpt_connection(
  p_id uuid, p_registration text
) RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE connections SET disabled_at=clock_timestamp(),credential=NULL,
    oauth_registration=p_registration,oauth_models=NULL,oauth_revision=oauth_revision+1
  WHERE id=p_id AND provider='openai-chatgpt' AND auth_mode='chatgpt-oauth' AND payer='company';
$$;

DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION console_create_chatgpt_connection(uuid,uuid,uuid,text,text,text[]) SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION console_update_chatgpt_connection(uuid,text,text[],uuid,uuid) SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION console_disable_chatgpt_connection(uuid,text) SET search_path = %I, pg_temp', current_schema());
END
$$;

GRANT EXECUTE ON FUNCTION console_create_chatgpt_connection(uuid,uuid,uuid,text,text,text[]) TO PUBLIC;
GRANT EXECUTE ON FUNCTION console_update_chatgpt_connection(uuid,text,text[],uuid,uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION console_disable_chatgpt_connection(uuid,text) TO PUBLIC;
