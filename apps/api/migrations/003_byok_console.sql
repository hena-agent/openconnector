-- The preceding stages did not provision BYOK. Abort rather than silently accepting any
-- manually inserted BYOK rows without ownership, quota, or KMS metadata.
ALTER TABLE connections
  ADD COLUMN owner_project_id uuid,
  ADD COLUMN disabled_at timestamptz,
  ADD COLUMN daily_request_limit integer CHECK (daily_request_limit BETWEEN 1 AND 10000),
  ADD COLUMN daily_unit_limit bigint CHECK (daily_unit_limit BETWEEN 1 AND 1000000000),
  ADD FOREIGN KEY (workspace_id, owner_project_id) REFERENCES projects (workspace_id, id),
  ADD UNIQUE (workspace_id, owner_project_id, id, provider),
  ALTER COLUMN credential DROP NOT NULL,
  ADD CONSTRAINT connection_credential_policy CHECK (
    (payer='company' AND owner_project_id IS NULL AND disabled_at IS NULL AND credential IS NOT NULL)
    OR (payer='byok' AND owner_project_id IS NOT NULL AND daily_request_limit IS NOT NULL
      AND daily_unit_limit IS NOT NULL
      AND ((disabled_at IS NULL AND credential IS NOT NULL AND credential LIKE 'kms:v1:%')
        OR (disabled_at IS NOT NULL AND credential IS NULL)))
  );
CREATE UNIQUE INDEX one_live_byok_per_project_provider ON connections (owner_project_id, provider)
  WHERE payer='byok' AND disabled_at IS NULL;

ALTER TABLE project_models
  ADD COLUMN byok_connection_id uuid,
  ADD FOREIGN KEY (workspace_id, project_id, byok_connection_id, provider)
    REFERENCES connections (workspace_id, owner_project_id, id, provider);

ALTER TABLE requests
  ADD COLUMN quota_day date,
  ADD COLUMN reserved_units bigint CHECK (reserved_units >= 0),
  ADD CONSTRAINT byok_request_quota_required CHECK (
    payer <> 'byok' OR (quota_day IS NOT NULL AND reserved_units IS NOT NULL));
CREATE INDEX byok_daily_quota ON requests (project_id, provider, quota_day) WHERE payer='byok';

ALTER TABLE project_keys ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE console_actions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects,
  action text NOT NULL CHECK (action IN ('byok_connected', 'byok_rotated', 'byok_revoked',
    'company_selected', 'key_issued', 'key_revoked', 'project_budget_changed', 'workspace_budget_changed')),
  target_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
