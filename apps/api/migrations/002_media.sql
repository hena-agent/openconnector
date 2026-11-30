ALTER TABLE connections DROP CONSTRAINT connections_provider_check;
ALTER TABLE connections ADD CONSTRAINT connections_provider_check CHECK (provider IN ('openai', 'seedream', 'elevenlabs'));
ALTER TABLE connections ADD UNIQUE (workspace_id, id, provider);

ALTER TABLE project_models
  ADD COLUMN capability text NOT NULL DEFAULT 'chat',
  ADD COLUMN provider text NOT NULL DEFAULT 'openai',
  ADD COLUMN unit_rate bigint CHECK (unit_rate >= 0),
  ADD COLUMN max_text_length integer CHECK (max_text_length BETWEEN 1 AND 5000),
  ADD COLUMN max_units_per_byte integer CHECK (max_units_per_byte BETWEEN 1 AND 10),
  ADD COLUMN voice_id text,
  ADD COLUMN voice_alias text,
  ALTER COLUMN input_rate DROP NOT NULL,
  ALTER COLUMN output_rate DROP NOT NULL,
  ALTER COLUMN context_limit DROP NOT NULL,
  ALTER COLUMN output_limit DROP NOT NULL,
  ADD FOREIGN KEY (workspace_id, connection_id, provider) REFERENCES connections (workspace_id, id, provider),
  ADD CONSTRAINT project_model_config CHECK (
    (capability = 'chat' AND provider = 'openai' AND input_rate IS NOT NULL AND output_rate IS NOT NULL
      AND context_limit IS NOT NULL AND output_limit IS NOT NULL AND unit_rate IS NULL)
    OR (capability = 'image' AND provider = 'seedream' AND unit_rate IS NOT NULL)
    OR (capability = 'speech' AND provider = 'elevenlabs' AND unit_rate IS NOT NULL
      AND max_text_length IS NOT NULL AND max_units_per_byte IS NOT NULL
      AND voice_id IS NOT NULL AND voice_alias IS NOT NULL)
  );

DROP INDEX one_default_chat_model;
CREATE UNIQUE INDEX one_default_model_per_capability ON project_models (project_id, capability) WHERE is_default;

ALTER TABLE requests
  ADD COLUMN capability text NOT NULL DEFAULT 'chat',
  ADD COLUMN unit_rate bigint CHECK (unit_rate >= 0),
  ADD COLUMN price_unit text CHECK (price_unit IN ('image', 'tts_character_cost')),
  ALTER COLUMN input_rate DROP NOT NULL,
  ALTER COLUMN output_rate DROP NOT NULL,
  ADD FOREIGN KEY (workspace_id, connection_id, provider) REFERENCES connections (workspace_id, id, provider),
  ADD UNIQUE (workspace_id, project_id, id);

CREATE TABLE media_jobs (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  capability text NOT NULL CHECK (capability IN ('image', 'speech')),
  idempotency_key text NOT NULL,
  input_fingerprint text NOT NULL,
  encrypted_input text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  queue_deadline timestamptz NOT NULL,
  lease_until timestamptz,
  finished_at timestamptz,
  error_code text,
  content_type text,
  byte_length integer CHECK (byte_length > 0),
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (workspace_id, project_id, id) REFERENCES requests (workspace_id, project_id, id)
);

CREATE INDEX next_media_job ON media_jobs (created_at, id) WHERE status = 'queued';
CREATE INDEX queued_media_deadline ON media_jobs (queue_deadline) WHERE status = 'queued';
CREATE INDEX running_media_deadline ON media_jobs (lease_until) WHERE status = 'running';
