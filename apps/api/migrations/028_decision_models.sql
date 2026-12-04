ALTER TABLE provider_capabilities DROP CONSTRAINT provider_capabilities_capability_check,
  ADD CHECK (capability IN ('chat','image','speech','decision'));
INSERT INTO provider_types VALUES ('typesafe');
INSERT INTO provider_capabilities VALUES ('typesafe','decision'), ('openrouter','decision');

ALTER TABLE project_models DROP CONSTRAINT project_model_config,
  ADD CONSTRAINT project_model_config CHECK (
    (capability IN ('chat','decision') AND input_rate IS NOT NULL AND output_rate IS NOT NULL
      AND context_limit IS NOT NULL AND output_limit IS NOT NULL AND unit_rate IS NULL)
    OR (capability='image' AND unit_rate IS NOT NULL)
    OR (capability='speech' AND unit_rate IS NOT NULL
      AND max_text_length IS NOT NULL AND max_units_per_byte IS NOT NULL
      AND voice_id IS NOT NULL AND voice_alias IS NOT NULL)
  ),
  DROP CONSTRAINT openrouter_model_config,
  ADD CONSTRAINT openrouter_model_config CHECK (
    provider <> 'openrouter' OR capability = 'decision' OR (routing_target IS NOT NULL AND byok_connection_id IS NULL
      AND input_rate > 0 AND output_rate > 0
      AND provider_model ~ '^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$'
      AND provider_model NOT LIKE 'openrouter/%')
  ),
  ADD CONSTRAINT decision_model_config CHECK (
    capability <> 'decision' OR (byok_connection_id IS NULL AND routing_target IS NULL
      AND input_rate >= 42000 AND output_rate = 0 AND output_limit = 1 AND cached_input_rate IS NULL
      AND ((provider='typesafe' AND provider_model='jev-1.14.0' AND context_limit=65536)
        OR (provider='openrouter' AND provider_model='typesafe/jev-1.14' AND context_limit=262144)))
  );
