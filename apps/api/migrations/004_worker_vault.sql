ALTER TABLE connections DROP CONSTRAINT connection_credential_policy;

-- Legacy credentials cannot be opened by the new vault. Keep their route pinned
-- and fail closed, so previously-BYOK calls never turn into company spend.
WITH legacy AS (
  UPDATE connections SET disabled_at=clock_timestamp(), credential=NULL
  WHERE payer='byok' AND credential LIKE 'kms:v1:%'
  RETURNING id, owner_project_id
)
INSERT INTO console_actions (project_id,action,target_id)
SELECT owner_project_id,'byok_revoked',id FROM legacy;

ALTER TABLE connections ADD CONSTRAINT connection_credential_policy CHECK (
  (payer='company' AND owner_project_id IS NULL AND disabled_at IS NULL AND credential IS NOT NULL)
  OR (payer='byok' AND owner_project_id IS NOT NULL AND daily_request_limit IS NOT NULL
    AND daily_unit_limit IS NOT NULL
    AND ((disabled_at IS NULL AND credential IS NOT NULL
          AND length(credential) BETWEEN 150 AND 811
          AND credential ~ '^cfw:v1:[A-Za-z0-9_-]{80}[.][A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]{22}[.][A-Za-z0-9_-]+$')
      OR (disabled_at IS NOT NULL AND credential IS NULL)))
);
