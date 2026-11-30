INSERT INTO provider_types VALUES ('google-vertex'), ('cerebras');
INSERT INTO provider_capabilities VALUES ('google-vertex','chat'), ('cerebras','chat');

ALTER TABLE connections DROP CONSTRAINT connections_check;
ALTER TABLE connections ADD CONSTRAINT connections_auth_mode_check CHECK (
  (auth_mode = 'api-key' AND provider <> 'google-vertex') OR
  (auth_mode = 'workload-identity' AND provider IN ('anthropic', 'google-vertex') AND payer = 'company')
);
