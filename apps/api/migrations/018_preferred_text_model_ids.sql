ALTER TABLE project_models ADD COLUMN qualified_alias text
  CHECK (qualified_alias IS NULL OR (capability='chat' AND NOT qualified_only AND alias<>qualified_alias));

CREATE UNIQUE INDEX project_qualified_alias ON project_models (project_id,qualified_alias)
  WHERE qualified_alias IS NOT NULL;

WITH candidates AS (
  SELECT id,project_id,alias,
    (CASE provider WHEN 'openai-chatgpt' THEN 'openai' WHEN 'gemini' THEN 'google' ELSE provider END)
      || '/' || provider_model AS model_id
  FROM project_models
  WHERE capability='chat' AND NOT qualified_only
), unique_candidates AS (
  SELECT *,count(*) OVER (PARTITION BY project_id,model_id) AS matches
  FROM candidates
)
UPDATE project_models AS model SET qualified_alias=candidate.model_id
FROM unique_candidates AS candidate
WHERE model.id=candidate.id AND candidate.matches=1 AND candidate.alias<>candidate.model_id
  AND char_length(candidate.model_id)<=264
  AND NOT EXISTS (
    SELECT 1 FROM project_models AS other WHERE other.project_id=candidate.project_id AND other.id<>candidate.id
      AND (other.alias=candidate.model_id OR
        (other.provider<>'openai-chatgpt' AND NOT other.qualified_only AND other.provider_model=candidate.model_id))
  );
