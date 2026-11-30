CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  monthly_budget_microusd bigint NOT NULL CHECK (monthly_budget_microusd >= 0)
);

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces,
  monthly_budget_microusd bigint NOT NULL CHECK (monthly_budget_microusd >= 0),
  UNIQUE (workspace_id, id)
);

CREATE TABLE project_keys (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects,
  key_hash text UNIQUE NOT NULL,
  revoked_at timestamptz,
  UNIQUE (project_id, id)
);

CREATE TABLE connections (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces,
  provider text NOT NULL CHECK (provider = 'openai'),
  payer text NOT NULL CHECK (payer IN ('company', 'byok')),
  credential text NOT NULL,
  UNIQUE (workspace_id, id)
);

CREATE TABLE project_models (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  alias text NOT NULL,
  provider_model text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  price_version text NOT NULL,
  input_rate bigint NOT NULL CHECK (input_rate >= 0),
  output_rate bigint NOT NULL CHECK (output_rate >= 0),
  cached_input_rate bigint CHECK (cached_input_rate BETWEEN 0 AND input_rate),
  context_limit integer NOT NULL CHECK (context_limit > 0),
  output_limit integer NOT NULL CHECK (output_limit BETWEEN 1 AND context_limit),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects (workspace_id, id),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES connections (workspace_id, id),
  UNIQUE (project_id, alias),
  UNIQUE (project_id, provider_model)
);

CREATE UNIQUE INDEX one_default_chat_model ON project_models (project_id) WHERE is_default;

CREATE TABLE requests (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  project_key_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  payer text NOT NULL CHECK (payer IN ('company', 'byok')),
  provider text NOT NULL,
  provider_model text NOT NULL,
  reported_model text,
  upstream_request_id text,
  price_version text NOT NULL,
  input_rate bigint NOT NULL,
  output_rate bigint NOT NULL,
  cached_input_rate bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  budget_month date NOT NULL,
  finished_at timestamptz,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'settled', 'unconfirmed', 'not_sent')),
  reserved_microusd bigint NOT NULL CHECK (reserved_microusd >= 0),
  calculated_microusd bigint CHECK (calculated_microusd >= 0),
  confirmed_microusd bigint CHECK (confirmed_microusd >= 0),
  usage jsonb,
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects (workspace_id, id),
  FOREIGN KEY (project_id, project_key_id) REFERENCES project_keys (project_id, id),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES connections (workspace_id, id)
);

CREATE INDEX company_requests_by_month ON requests (workspace_id, budget_month, project_id)
  WHERE payer = 'company';
CREATE INDEX project_requests_recent ON requests (project_id, created_at DESC, id DESC);
