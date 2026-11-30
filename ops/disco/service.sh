#!/bin/sh
set -eu

case "$1:${OPENCONNECTOR_SERVICE:-api}" in
  start:api)
    unset MIGRATION_DATABASE_URL
    export HOST=0.0.0.0 PORT=3000 CONNECTOR_LLM_ONLY=1
    exec node apps/api/dist/src/server.js
    ;;
  start:admin)
    export ADMIN_BIND=0.0.0.0 ADMIN_PORT=3000
    exec node apps/console/launch.mjs start
    ;;
  migrate:api)
    exec node apps/api/deploy-migrate.mjs
    ;;
  migrate:admin)
    ;;
  *)
    echo "Unknown Disco command or OPENCONNECTOR_SERVICE (expected api or admin)." >&2
    exit 1
    ;;
esac
