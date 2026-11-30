INSERT INTO provider_types VALUES ('openai-chatgpt');
INSERT INTO provider_capabilities VALUES ('openai-chatgpt','chat');

ALTER TABLE connections DROP CONSTRAINT connections_auth_mode_check;
ALTER TABLE connections ADD CONSTRAINT connections_auth_mode_check CHECK (
  (auth_mode = 'api-key' AND provider NOT IN ('google-vertex','openai-chatgpt')) OR
  (auth_mode = 'workload-identity' AND provider IN ('anthropic','google-vertex') AND payer = 'company') OR
  (auth_mode = 'chatgpt-oauth' AND provider = 'openai-chatgpt' AND payer = 'company')
);
ALTER TABLE connections ADD COLUMN oauth_registration text CHECK (
  oauth_registration IS NULL OR (provider='openai-chatgpt' AND disabled_at IS NOT NULL AND credential IS NULL)
);

ALTER TABLE project_models ADD CONSTRAINT chatgpt_explicit_model CHECK (
  provider <> 'openai-chatgpt' OR (NOT is_default AND byok_connection_id IS NULL)
);
ALTER TABLE project_models DROP CONSTRAINT project_models_project_id_provider_model_key;
CREATE UNIQUE INDEX project_metered_model_id ON project_models (project_id,provider_model) WHERE provider <> 'openai-chatgpt';

ALTER TABLE requests ALTER COLUMN reserved_microusd DROP NOT NULL;
ALTER TABLE requests ADD CONSTRAINT subscription_reservation CHECK (
  (reserved_microusd IS NULL) = (provider = 'openai-chatgpt')
);

CREATE TABLE chatgpt_oauth_host (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  id uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO chatgpt_oauth_host DEFAULT VALUES;
