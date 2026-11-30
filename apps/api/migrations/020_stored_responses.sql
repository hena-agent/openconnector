CREATE TABLE stored_responses (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  id text NOT NULL,
  input_ciphertext text NOT NULL,
  response_ciphertext text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
  PRIMARY KEY (workspace_id, project_id, id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX stored_responses_expiry ON stored_responses (expires_at);

CREATE TABLE stored_response_items (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  response_id text NOT NULL,
  item_id text NOT NULL,
  ciphertext text NOT NULL,
  PRIMARY KEY (workspace_id, project_id, response_id, item_id),
  FOREIGN KEY (workspace_id, project_id, response_id)
    REFERENCES stored_responses (workspace_id, project_id, id) ON DELETE CASCADE
);

CREATE INDEX stored_response_items_lookup ON stored_response_items (workspace_id, project_id, item_id);

DO $$
BEGIN
  IF current_schema() = 'public' AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connector_runtime') THEN
    GRANT SELECT, INSERT, DELETE ON stored_responses TO connector_runtime;
    GRANT SELECT, INSERT ON stored_response_items TO connector_runtime;
  END IF;
END $$;
