ALTER TABLE console_login_requests ADD COLUMN signup_until timestamptz;

CREATE TABLE console_mail_daily (
  day date NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('signup', 'login', 'invitation')),
  sends integer NOT NULL CHECK (sends > 0),
  PRIMARY KEY (day, purpose)
);

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'connector_console') THEN
    GRANT SELECT, INSERT, UPDATE ON console_mail_daily TO connector_console;
  END IF;
END $$;
