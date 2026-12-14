#!/bin/sh
set -eu

case "${BASE_RUNTIME_DB_USER:-}" in
  ""|*[!A-Za-z0-9_]*|[0-9]*)
    echo "BASE_RUNTIME_DB_USER must be a SQL identifier beginning with a letter or underscore." >&2
    exit 1
    ;;
esac

if [ -z "${BASE_RUNTIME_DB_PASSWORD:-}" ]; then
  echo "BASE_RUNTIME_DB_PASSWORD is required." >&2
  exit 1
fi

psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 \
  --set=runtime_role="$BASE_RUNTIME_DB_USER" \
  --set=runtime_password="$BASE_RUNTIME_DB_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'feltus_base_runtime') THEN
    CREATE ROLE feltus_base_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

CREATE ROLE :"runtime_role"
  LOGIN
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOINHERIT
  NOBYPASSRLS
  CONNECTION LIMIT 50
  PASSWORD :'runtime_password';

GRANT feltus_base_runtime TO :"runtime_role";
SQL
