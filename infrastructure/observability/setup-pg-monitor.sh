#!/usr/bin/env bash
set -euo pipefail

# Idempotently creates the dedicated PostgreSQL monitoring login with pg_monitor.
# Requires POSTGRES_ADMIN_DSN (or PGHOST/PGPORT/PGUSER/PGDATABASE/PGPASSWORD) and IQ_MONITOR_PASSWORD.
# Optional: IQ_MONITOR_USER (default: iq_monitor). Never prints or logs credentials.

MONITOR_USER="${IQ_MONITOR_USER:-iq_monitor}"
MONITOR_PASSWORD="${IQ_MONITOR_PASSWORD:-}"
ADMIN_DSN="${POSTGRES_ADMIN_DSN:-}"

if [[ ! "$MONITOR_USER" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo "ERROR: IQ_MONITOR_USER must be a valid PostgreSQL identifier" >&2
  exit 1
fi

if [ -z "$MONITOR_PASSWORD" ]; then
  echo "ERROR: IQ_MONITOR_PASSWORD must be set in the environment" >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "ERROR: psql is required" >&2
  exit 1
fi

PSQL_ARGS=( -v ON_ERROR_STOP=1 -v "monitor_user=${MONITOR_USER}" -v "monitor_password=${MONITOR_PASSWORD}" )
if [ -n "$ADMIN_DSN" ]; then
  PSQL_ARGS+=( "$ADMIN_DSN" )
fi

psql "${PSQL_ARGS[@]}" <<'SQL'
SELECT format(
  'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 3',
  :'monitor_user',
  :'monitor_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'monitor_user')
\gexec

SELECT format('ALTER ROLE %I WITH PASSWORD %L CONNECTION LIMIT 3', :'monitor_user', :'monitor_password')
\gexec

SELECT format('GRANT pg_monitor TO %I', :'monitor_user')
\gexec

SELECT format('GRANT pg_read_all_stats TO %I', :'monitor_user')
\gexec
SQL

echo "OK: Monitoring role '${MONITOR_USER}' is configured with pg_monitor and pg_read_all_stats."
echo "Set POSTGRES_EXPORTER_DSN in your shell (do not commit) before starting the observability profile."
