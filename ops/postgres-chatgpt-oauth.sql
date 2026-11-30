-- Optional, only when using the separate runtime role and ChatGPT OAuth.
BEGIN;
GRANT SELECT ON public.project_company_connections TO connector_runtime;
GRANT SELECT, UPDATE (credential) ON public.chatgpt_connections TO connector_runtime;
GRANT UPDATE (credential) ON public.connections TO connector_runtime;
CREATE POLICY connector_runtime_refresh_chatgpt ON public.connections FOR UPDATE TO connector_runtime
  USING (provider='openai-chatgpt' AND auth_mode='chatgpt-oauth' AND payer='company' AND disabled_at IS NULL)
  WITH CHECK (provider='openai-chatgpt' AND auth_mode='chatgpt-oauth' AND payer='company' AND disabled_at IS NULL AND credential IS NOT NULL);
COMMIT;
