INSERT INTO provider_capabilities VALUES ('openai-chatgpt','image');

ALTER TABLE project_models DROP CONSTRAINT project_model_config,
  ADD CONSTRAINT project_model_config CHECK (
    (capability IN ('chat','decision') AND input_rate IS NOT NULL AND output_rate IS NOT NULL
      AND context_limit IS NOT NULL AND output_limit IS NOT NULL AND unit_rate IS NULL)
    OR (capability='image' AND provider <> 'openai-chatgpt' AND unit_rate IS NOT NULL)
    OR (capability='image' AND provider='openai-chatgpt' AND provider_model='gpt-image-2'
      AND alias ~ '^image/[a-z0-9][a-z0-9._-]{0,90}$' AND unit_rate IS NULL)
    OR (capability='speech' AND unit_rate IS NOT NULL
      AND max_text_length IS NOT NULL AND max_units_per_byte IS NOT NULL
      AND voice_id IS NOT NULL AND voice_alias IS NOT NULL)
  );
