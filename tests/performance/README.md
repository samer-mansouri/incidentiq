# IncidentIQ Performance & Resource Benchmark

Bounded local benchmark script (`benchmark.py`) measuring actual runtime metrics in deterministic `fixture` mode:

- **API Latency (`p50`, `p95`, `p99`)**: `/health`, `GET /api/v1/projects/:id/incidents`, `GET /api/v1/projects/:id/logs`
- **Telemetry Ingestion**: Batch HTTP ingestion throughput (events/sec) and end-to-end query freshness
- **AI Investigation**: Fixture-mode investigation end-to-end latency (`POST /investigations` -> `SUCCEEDED`)
- **Docker Footprint**: Container CPU, memory usage, and Docker disk usage

## Usage

```bash
make test-perf
```

Or with custom bounded parameters:

```bash
python3 tests/performance/benchmark.py --api-requests 30 --telemetry-batch 100
```

## Reference Local Measurement (`fixture` mode)

Measured on `Linux-6.8.0-163-generic-x86_64` (`11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz`, 8 cores, 31,820.8 MB RAM):

- `/health` (n=20): p50 `0.87 ms`, p95 `1.02 ms`, p99 `1.27 ms`
- `GET /incidents` (n=20): p50 `3.03 ms`, p95 `3.79 ms`, p99 `4.55 ms`
- `GET /logs` (n=20): p50 `4.74 ms`, p95 `5.64 ms`, p99 `6.09 ms`
- Telemetry batch (50 OTLP events): `45.02 ms` HTTP ingest (`1,110.68 events/sec`), `49.49 ms` query freshness
- Fixture investigation end-to-end: `522.45 ms` (`SUCCEEDED`)
