# Operational Troubleshooting Runbook

This runbook covers common operational issues when running IncidentIQ locally with Docker Compose (`COMPOSE_PROJECT_NAME=incidentiq`).

## 1. Container Health & Startup Checks

Check all container states and healthchecks:

```bash
make ps
make logs
```

Verify individual service health endpoints:

```bash
curl -fsS http://127.0.0.1:4000/health   # Platform API
curl -fsS http://127.0.0.1:5000/health   # AI Engine
curl -fsS http://127.0.0.1:4319/health   # Telemetry Adapter
curl -fsS http://127.0.0.1:4200/health   # Simulation Controller
curl -fsS http://127.0.0.1:4100/health   # Simulation Gateway
```

## 2. PostgreSQL Connection or Migration Errors

**Symptoms:** `api` or `worker` fails healthcheck with `ECONNREFUSED` or missing relation errors.

**Resolution:**
1. Confirm `incidentiq-postgres` is healthy: `docker compose -p incidentiq ps postgres`.
2. Run migration verification and idempotent seed:
   ```bash
   make test-migrations
   make seed
   ```
3. Verify schema role isolation:
   `iq_platform` owns `platform.*`, `iq_sim` owns `simulation.*`, and `iq_bench` owns `benchmark.*`. Never grant cross-schema read access to `iq_platform` for `benchmark.*`.

## 3. Telemetry Not Appearing in Platform Logs

**Symptoms:** Checkouts run against `sim-gateway`, but `GET /api/v1/projects/:id/logs` shows no recent events.

**Resolution:**
1. Ensure the `telemetry` profile is active so `otel-collector` is running:
   ```bash
   docker compose -p incidentiq -f compose.yaml --profile telemetry up -d
   ```
2. Verify `telemetry-adapter` has a valid `INGESTION_KEY` in `.env` matching an active (non-revoked) key in `platform.ingestion_keys`.
3. Check `telemetry-adapter` and `worker` logs for HTTP `401` or `413` responses:
   ```bash
   docker compose -p incidentiq logs --tail=100 telemetry-adapter worker
   ```

## 4. Detector Not Creating Incidents

**Symptoms:** Fault is injected, checkouts fail with `502`, but no incident appears.

**Resolution:**
- The detector evaluates 30-second tumbling windows (`WINDOW_DURATION_MS=30000`) plus a 10-second late-event grace period (`LATE_EVENT_GRACE_MS=10000`). Wait up to ~45 seconds after sustained failures.
- Verify volume meets rule thresholds (`DEPENDENCY_FAILURE_THRESHOLD=5` or `MIN_REQUEST_VOLUME=20` with `error_ratio >= 0.10` across 2 consecutive windows).
- Inspect `platform.detector_windows` and `platform.alerts` in Postgres to confirm window evaluation ran.

## 5. Investigation Stuck or Failing

**Symptoms:** Investigation stays in `QUEUED`/`RUNNING` or transitions to `FAILED`.

**Resolution:**
1. Check `ai-engine` and `worker` logs:
   ```bash
   docker compose -p incidentiq logs --tail=100 ai-engine worker
   ```
2. Verify `AI_PROVIDER` in `.env` is `fixture` (for offline/CI runs) or `openai` with a valid `OPENAI_API_KEY`.
3. Verify `INTERNAL_SERVICE_JWT_SECRET` matches across `api`, `worker`, and `ai-engine`.
4. If Qdrant reports a vector dimension mismatch, ensure `AI_EMBEDDING_DIM` matches the active collection (`64` for `fixture`, `1536` for `text-embedding-3-small`) or reindex the knowledge source.

## 6. Stuck Simulation Fault

**Symptoms:** `sim-gateway` continues returning `502` after a test or demo.

**Resolution:**
- Faults have a bounded watchdog TTL (`5..300` seconds). Wait for automatic expiration, or clear the fault explicitly:
  ```bash
  curl -X DELETE http://127.0.0.1:4103/internal/fault
  ```
- Restart simulation services if needed:
  ```bash
  docker compose -p incidentiq restart sim-payment sim-controller
  ```
