ALTER TABLE projects ADD COLUMN name text CHECK (char_length(name) BETWEEN 1 AND 80);

ALTER TABLE console_actions DROP CONSTRAINT console_actions_action_check;
ALTER TABLE console_actions ADD CONSTRAINT console_actions_action_check CHECK (action IN (
  'byok_connected', 'byok_rotated', 'byok_revoked', 'company_selected', 'key_issued', 'key_revoked',
  'project_budget_changed', 'workspace_budget_changed', 'project_created', 'project_renamed',
  'company_model_saved', 'default_model_changed'
));

ALTER TABLE connections DROP CONSTRAINT connection_credential_policy;
ALTER TABLE connections ADD CONSTRAINT connection_credential_policy CHECK (
  (payer='company' AND owner_project_id IS NULL
    AND ((disabled_at IS NULL AND credential IS NOT NULL) OR (disabled_at IS NOT NULL AND credential IS NULL)))
  OR (payer='byok' AND owner_project_id IS NOT NULL AND daily_request_limit IS NOT NULL
    AND daily_unit_limit IS NOT NULL
    AND ((disabled_at IS NULL AND credential IS NOT NULL
          AND length(credential) BETWEEN 150 AND 811
          AND credential ~ '^cfw:v1:[A-Za-z0-9_-]{80}[.][A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]{22}[.][A-Za-z0-9_-]+$')
      OR (disabled_at IS NOT NULL AND credential IS NULL)))
);

CREATE TABLE worker_heartbeats (
  id uuid PRIMARY KEY,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX worker_heartbeats_seen ON worker_heartbeats (seen_at);
