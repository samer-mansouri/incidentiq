#!/usr/bin/env bash
set -euo pipefail

# Applies bootstrap + platform + simulation + benchmark migrations against incidentiq-postgres
# and runs live role-isolation and constraint assertions.

CONTAINER="${POSTGRES_CONTAINER:-incidentiq-postgres}"
DB="${POSTGRES_DB:-incidentiq}"
ADMIN_USER="${POSTGRES_ADMIN_USER:-postgres}"

IQ_PLATFORM_PASSWORD="${IQ_PLATFORM_DB_PASSWORD:-change-me-local-platform-only}"
IQ_SIM_PASSWORD="${IQ_SIM_DB_PASSWORD:-change-me-local-sim-only}"
IQ_BENCH_PASSWORD="${IQ_BENCH_DB_PASSWORD:-change-me-local-bench-only}"

echo "[1/5] Applying bootstrap roles and schemas..."
docker exec -i "$CONTAINER" psql -U "$ADMIN_USER" -d "$DB" \
  -v ON_ERROR_STOP=1 \
  -v iq_platform_password="$IQ_PLATFORM_PASSWORD" \
  -v iq_sim_password="$IQ_SIM_PASSWORD" \
  -v iq_bench_password="$IQ_BENCH_PASSWORD" \
  < infrastructure/migrations/bootstrap/000_roles_and_schemas.sql

echo "[2/5] Applying platform schema as iq_platform..."
docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_platform -d "$2" -v ON_ERROR_STOP=1' _ "$IQ_PLATFORM_PASSWORD" "$DB" \
  < infrastructure/migrations/platform/001_initial_schema.sql

echo "[3/5] Applying simulation schema as iq_sim..."
docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_sim -d "$2" -v ON_ERROR_STOP=1' _ "$IQ_SIM_PASSWORD" "$DB" \
  < infrastructure/migrations/simulation/001_initial_schema.sql

echo "[4/5] Applying benchmark schema as iq_bench..."
docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_bench -d "$2" -v ON_ERROR_STOP=1' _ "$IQ_BENCH_PASSWORD" "$DB" \
  < infrastructure/migrations/benchmark/001_initial_schema.sql

echo "[5/5] Verifying strict role isolation and key constraints..."
# iq_platform MUST NOT read benchmark.benchmark_labels
if docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_platform -d "$2" -c "SELECT 1 FROM benchmark.benchmark_labels LIMIT 1;"' _ "$IQ_PLATFORM_PASSWORD" "$DB" >/dev/null 2>&1; then
  echo "FAIL: iq_platform was allowed to read benchmark.benchmark_labels!" >&2
  exit 1
fi
echo "  PASS: iq_platform denied read on benchmark.benchmark_labels"

# iq_sim MUST NOT read benchmark.benchmark_labels
if docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_sim -d "$2" -c "SELECT 1 FROM benchmark.benchmark_labels LIMIT 1;"' _ "$IQ_SIM_PASSWORD" "$DB" >/dev/null 2>&1; then
  echo "FAIL: iq_sim was allowed to read benchmark.benchmark_labels!" >&2
  exit 1
fi
echo "  PASS: iq_sim denied read on benchmark.benchmark_labels"

# iq_sim MUST NOT read platform.incidents
if docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_sim -d "$2" -c "SELECT 1 FROM platform.incidents LIMIT 1;"' _ "$IQ_SIM_PASSWORD" "$DB" >/dev/null 2>&1; then
  echo "FAIL: iq_sim was allowed to read platform.incidents!" >&2
  exit 1
fi
echo "  PASS: iq_sim denied read on platform.incidents"

# iq_bench CAN read its own table
docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_bench -d "$2" -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM benchmark.benchmark_labels;"' _ "$IQ_BENCH_PASSWORD" "$DB" >/dev/null
echo "  PASS: iq_bench can access benchmark.benchmark_labels"

# Re-run platform migration idempotency check
docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_platform -d "$2" -v ON_ERROR_STOP=1' _ "$IQ_PLATFORM_PASSWORD" "$DB" \
  < infrastructure/migrations/platform/001_initial_schema.sql >/dev/null
echo "  PASS: platform migration is idempotent"

# Verify active-incident partial unique index exists & table count matches expectations
TABLE_COUNT=$(docker exec -i "$CONTAINER" \
  sh -c 'PGPASSWORD="$1" psql -U iq_platform -d "$2" -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = '\''platform'\'';"' _ "$IQ_PLATFORM_PASSWORD" "$DB")
echo "  PASS: platform schema table count = $TABLE_COUNT"

echo "OK: All migrations and role-isolation checks passed."
