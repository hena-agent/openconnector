ALTER TABLE project_models ADD COLUMN qualified_only boolean NOT NULL DEFAULT false
  CHECK (NOT qualified_only OR capability='chat');

-- Existing routes keep their upstream-model lookup. New qualified routes can
-- share an upstream model ID without changing where older requests go.
DROP INDEX project_metered_model_id;
CREATE UNIQUE INDEX project_metered_model_id ON project_models (project_id,provider_model)
  WHERE provider <> 'openai-chatgpt' AND NOT qualified_only;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='connector_console') THEN
    GRANT INSERT (qualified_only) ON project_models TO connector_console;
  END IF;
END
$$;
