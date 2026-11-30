-- Apply after migration 005 and ops/postgres-roles.sql, as the database owner.
BEGIN;
GRANT INSERT (id, monthly_budget_microusd) ON public.workspaces TO connector_console;
GRANT INSERT (id, workspace_id, monthly_budget_microusd, name), UPDATE (name) ON public.projects TO connector_console;
GRANT INSERT (id,workspace_id,project_id,connection_id,alias,provider_model,price_version,is_default,
  capability,provider,input_rate,output_rate,cached_input_rate,context_limit,output_limit,unit_rate,
  voice_id,voice_alias,max_text_length,max_units_per_byte,qualified_only),
  UPDATE (connection_id,alias,provider_model,price_version,is_default,input_rate,output_rate,cached_input_rate,
  context_limit,output_limit,unit_rate,voice_id,voice_alias,max_text_length,max_units_per_byte)
  ON public.project_models TO connector_console;
GRANT DELETE ON public.project_models TO connector_console;
GRANT SELECT ON public.worker_heartbeats TO connector_console;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.worker_heartbeats TO connector_runtime;

-- Column grants still exclude credential reads for the console.
CREATE POLICY connector_console_company_metadata ON public.connections FOR SELECT TO connector_console USING (payer='company');
CREATE POLICY connector_console_company_insert ON public.connections FOR INSERT TO connector_console WITH CHECK (payer='company');
CREATE POLICY connector_console_company_retire ON public.connections FOR UPDATE TO connector_console USING (payer='company')
  WITH CHECK (payer='company' AND disabled_at IS NOT NULL AND credential IS NULL);
COMMIT;
