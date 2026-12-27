# Reference Application (`storefront` -> `ledger`)

Standalone zero-dependency Node 22 sample showing how to onboard an external application into the observability platform using OTLP/HTTP JSON logs and traces.

## Integration Steps

1. **Create a project** under **Settings → Project → New project**, or with `POST /api/v1/projects` (`name`, `slug`, `environment`), as a workspace admin. Note its project ID.
2. **Register the services** under that project: `storefront` and `ledger`.
3. **Create an ingestion key** for the project.
4. **Configure the telemetry adapter** with multi-project namespace routing:
   ```bash
   export PROJECT_KEYS='{"reference-app":"<your-ingestion-key>"}'
   ```
5. **Run `ledger` and `storefront`** pointing `OTEL_EXPORTER_OTLP_ENDPOINT` at the telemetry adapter:
   ```bash
   export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4319
   export SERVICE_NAMESPACE=reference-app
   export DEPLOYMENT_ENVIRONMENT=development
   export LEDGER_FAULT_FILE=/tmp/ledger-unavailable
   node src/ledger.mjs
   ```
   In a second terminal:
   ```bash
   export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4319
   export SERVICE_NAMESPACE=reference-app
   export DEPLOYMENT_ENVIRONMENT=development
   export LEDGER_URL=http://127.0.0.1:4301
   node src/storefront.mjs
   ```
6. **Generate deterministic traffic**:
   ```bash
   node workload.mjs --rps 5 --seconds 60 --url http://127.0.0.1:4300 --seed 42
   ```
7. **Trigger and recover a genuine storage failure on `ledger`**:
   - Trigger: `touch /tmp/ledger-unavailable` (or start `ledger` with `LEDGER_DATA_FILE_MODE=missing`). `ledger` fails to open its data file (`ENOENT`), emits error logs and error spans, and `storefront` returns `502`.
   - Recover: `rm /tmp/ledger-unavailable`.

## Tests

```bash
node --test test/*.test.mjs
```
