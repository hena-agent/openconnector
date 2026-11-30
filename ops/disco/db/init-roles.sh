#!/bin/sh
set -eu

: "${CONNECTOR_RUNTIME_PASSWORD:?Set CONNECTOR_RUNTIME_PASSWORD}"
: "${CONNECTOR_CONSOLE_PASSWORD:?Set CONNECTOR_CONSOLE_PASSWORD}"

psql --no-psqlrc --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv runtime_password CONNECTOR_RUNTIME_PASSWORD
\getenv console_password CONNECTOR_CONSOLE_PASSWORD
CREATE ROLE connector_api_login LOGIN PASSWORD :'runtime_password';
CREATE ROLE connector_admin_login LOGIN PASSWORD :'console_password';
SQL
