#!/usr/bin/env bash
set -euo pipefail

# Runs bounded PostgreSQL fault drills in the simulation schema only (never platform schema):
#   slow-query  - executes pg_sleep(1.5) (emits slow_statement if log_min_duration_statement <= 1000ms)
#   lock        - holds a row lock for 4s while a second session waits on it
#   deadlock    - triggers a real two-session SQLSTATE 40P01 deadlock on two temp simulation.products rows
# Requires DATABASE_URL_SIMULATION (iq_sim role). Usage: pg-contention.sh <slow-query|lock|deadlock>

MODE="${1:-}"
DSN="${DATABASE_URL_SIMULATION:-}"

if [ -z "$DSN" ]; then
  echo "ERROR: DATABASE_URL_SIMULATION must be set in the environment" >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "ERROR: psql is required" >&2
  exit 1
fi

seed_rows() {
  psql "$DSN" -v ON_ERROR_STOP=1 -q <<'SQL'
SET statement_timeout = '5s';
INSERT INTO simulation.products (sku, name, price_cents, stock_qty)
VALUES ('lab-lock-a', 'Lab Lock Item A', 100, 10),
       ('lab-lock-b', 'Lab Lock Item B', 100, 10)
ON CONFLICT (sku) DO NOTHING;
SQL
}

cleanup_rows() {
  psql "$DSN" -v ON_ERROR_STOP=0 -q <<'SQL' >/dev/null 2>&1 || true
SET statement_timeout = '5s';
DELETE FROM simulation.products WHERE sku IN ('lab-lock-a', 'lab-lock-b');
SQL
}

trap cleanup_rows EXIT

case "$MODE" in
  slow-query)
    psql "$DSN" -v ON_ERROR_STOP=1 <<'SQL'
SET statement_timeout = '5s';
SELECT pg_sleep(1.5) AS lab_slow_query;
SQL
    echo "OK: Slow query drill completed."
    ;;
  lock)
    seed_rows
    psql "$DSN" -v ON_ERROR_STOP=1 <<'SQL' &
SET lock_timeout = '6s';
SET statement_timeout = '8s';
BEGIN;
UPDATE simulation.products SET stock_qty = stock_qty WHERE sku = 'lab-lock-a';
SELECT pg_sleep(4);
COMMIT;
SQL
    P1=$!
    sleep 0.5
    psql "$DSN" -v ON_ERROR_STOP=0 <<'SQL'
SET lock_timeout = '6s';
SET statement_timeout = '8s';
UPDATE simulation.products SET stock_qty = stock_qty WHERE sku = 'lab-lock-a';
SQL
    wait "$P1"
    echo "OK: Bounded lock contention drill completed."
    ;;
  deadlock)
    seed_rows
    psql "$DSN" -v ON_ERROR_STOP=0 <<'SQL' &
SET lock_timeout = '6s';
SET statement_timeout = '8s';
BEGIN;
UPDATE simulation.products SET stock_qty = stock_qty WHERE sku = 'lab-lock-a';
SELECT pg_sleep(1.5);
UPDATE simulation.products SET stock_qty = stock_qty WHERE sku = 'lab-lock-b';
COMMIT;
SQL
    P1=$!
    psql "$DSN" -v ON_ERROR_STOP=0 <<'SQL' &
SET lock_timeout = '6s';
SET statement_timeout = '8s';
BEGIN;
UPDATE simulation.products SET stock_qty = stock_qty WHERE sku = 'lab-lock-b';
SELECT pg_sleep(1.5);
UPDATE simulation.products SET stock_qty = stock_qty WHERE sku = 'lab-lock-a';
COMMIT;
SQL
    P2=$!
    wait "$P1" || true
    wait "$P2" || true
    echo "OK: Bounded deadlock drill completed (one session should report SQLSTATE 40P01)."
    ;;
  *)
    echo "Usage: $0 <slow-query|lock|deadlock>" >&2
    exit 1
    ;;
esac
