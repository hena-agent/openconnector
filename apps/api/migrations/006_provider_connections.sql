CREATE TABLE provider_types (
  id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{1,63}$')
);
CREATE TABLE provider_capabilities (
  provider text NOT NULL REFERENCES provider_types(id),
  capability text NOT NULL CHECK (capability IN ('chat','image','speech')),
  PRIMARY KEY (provider,capability)
);
INSERT INTO provider_types VALUES ('openai'), ('seedream'), ('elevenlabs');
INSERT INTO provider_capabilities VALUES ('openai','chat'), ('seedream','image'), ('elevenlabs','speech');

ALTER TABLE connections DROP CONSTRAINT connections_provider_check,
  ADD FOREIGN KEY (provider) REFERENCES provider_types(id),
  ADD UNIQUE (workspace_id,id,provider,payer);
ALTER TABLE project_models DROP CONSTRAINT project_model_config,
  ADD FOREIGN KEY (provider,capability) REFERENCES provider_capabilities(provider,capability),
  ADD CONSTRAINT project_model_config CHECK (
    (capability='chat' AND input_rate IS NOT NULL AND output_rate IS NOT NULL
      AND context_limit IS NOT NULL AND output_limit IS NOT NULL AND unit_rate IS NULL)
    OR (capability='image' AND unit_rate IS NOT NULL)
    OR (capability='speech' AND unit_rate IS NOT NULL
      AND max_text_length IS NOT NULL AND max_units_per_byte IS NOT NULL
      AND voice_id IS NOT NULL AND voice_alias IS NOT NULL)
  );

CREATE TABLE project_company_connections (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  provider text NOT NULL,
  payer text NOT NULL DEFAULT 'company' CHECK (payer='company'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  PRIMARY KEY (workspace_id,project_id,connection_id,provider),
  FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id),
  FOREIGN KEY (workspace_id,connection_id,provider,payer) REFERENCES connections(workspace_id,id,provider,payer)
);

-- Preserve existing model and ledger IDs. Legacy connections may be shared.
INSERT INTO project_company_connections (workspace_id,project_id,connection_id,provider,name)
SELECT DISTINCT workspace_id,project_id,connection_id,provider,'Existing · ' || left(connection_id::text,8)
FROM project_models;
ALTER TABLE project_models ADD CONSTRAINT project_model_company_connection
  FOREIGN KEY (workspace_id,project_id,connection_id,provider)
  REFERENCES project_company_connections(workspace_id,project_id,connection_id,provider);

ALTER TABLE console_actions DROP CONSTRAINT console_actions_action_check;
ALTER TABLE console_actions ADD CONSTRAINT console_actions_action_check CHECK (action IN (
  'byok_connected','byok_rotated','byok_revoked','company_selected','key_issued','key_revoked',
  'project_budget_changed','workspace_budget_changed','project_created','project_renamed',
  'company_model_saved','default_model_changed','company_connection_created','company_connection_rotated'
));
