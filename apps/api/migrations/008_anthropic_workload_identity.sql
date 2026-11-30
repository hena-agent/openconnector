INSERT INTO provider_types VALUES ('anthropic');
INSERT INTO provider_capabilities VALUES ('anthropic','chat');

ALTER TABLE connections ADD COLUMN auth_mode text NOT NULL DEFAULT 'api-key'
  CHECK (auth_mode = 'api-key' OR (auth_mode = 'workload-identity' AND provider = 'anthropic' AND payer = 'company'));
