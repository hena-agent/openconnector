INSERT INTO provider_types VALUES ('openrouter');
INSERT INTO provider_capabilities VALUES ('openrouter','chat');

ALTER TABLE project_models ADD COLUMN routing_target text;
ALTER TABLE project_models ADD CONSTRAINT project_model_routing_target CHECK (
  routing_target IS NULL OR (capability='chat' AND routing_target ~ '^[a-z0-9][a-z0-9-]{0,63}(/[a-z0-9][a-z0-9-]{0,63}){0,2}$')
);
ALTER TABLE project_models ADD CONSTRAINT openrouter_model_config CHECK (
  provider <> 'openrouter' OR (routing_target IS NOT NULL AND byok_connection_id IS NULL
    AND input_rate > 0 AND output_rate > 0
    AND provider_model ~ '^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$'
    AND provider_model NOT LIKE 'openrouter/%')
);
ALTER TABLE requests ADD COLUMN routing_target text;
