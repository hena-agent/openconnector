-- Better Auth uses these model names and camel-cased field names.
CREATE TABLE console_users (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false,
  image text,
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL
);

CREATE TABLE console_sessions (
  id text PRIMARY KEY,
  token text NOT NULL UNIQUE,
  "userId" text NOT NULL REFERENCES console_users ON DELETE CASCADE,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL,
  "ipAddress" text,
  "userAgent" text
);
CREATE INDEX ON console_sessions ("userId");

CREATE TABLE console_accounts (
  id text PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES console_users ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  scope text,
  password text,
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL
);
CREATE INDEX ON console_accounts ("userId");

CREATE TABLE console_verifications (
  id text PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL
);
CREATE INDEX ON console_verifications (identifier);

CREATE TABLE console_workspace_members (
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES console_users ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'viewer')),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX ON console_workspace_members (user_id);

CREATE TABLE console_workspace_invitations (
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email)),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'viewer')),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  PRIMARY KEY (workspace_id, email)
);
CREATE INDEX ON console_workspace_invitations (email);

CREATE TABLE console_login_requests (
  email text PRIMARY KEY,
  sent_at timestamptz NOT NULL
);

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'connector_console') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON console_users, console_sessions, console_accounts, console_verifications,
      console_workspace_members, console_workspace_invitations, console_login_requests TO connector_console;
  END IF;
END $$;
