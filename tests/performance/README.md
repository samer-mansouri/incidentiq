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

## Reference Measurement (`fixture` mode)

One laptop (11th Gen Intel Core i7-1165G7, 8 threads, 32 GB of memory) that also ran the simulator, the observability services and unrelated containers. The database held 2.6 million spans and 1.3 million log events. Raw data: [`latest-benchmark.json`](latest-benchmark.json).

| Measurement | Samples | p50 | p95 |
|---|---|---|---|
| `GET /health` | 200 | 0.9 ms | 1.3 ms |
| List incidents | 200 | 3.9 ms | 6.7 ms |
| List logs | 200 | 4.5 ms | 6.3 ms |
| Knowledge search | 200 | 3.9 ms | 5.2 ms |
| Topology | 200 | 322 ms | 488 ms |
| Batch of 500 log events until it can be queried | 10 | 725 ms | 951 ms |

- **Ingestion:** 661 events per second with one client, 1,124 with four.
- **Detection:** a window is evaluated about 16 s after it ends (p95 23 s), which includes the grace period of 10 s.
- **Investigation:** the single run started by the benchmark took 1.6 s. Runs of the last 24 hours, of all strategies, took 0.2 s without a paid model (p50, 310 runs) and 6.7 s with `gpt-4.1-mini` (p50, 820 runs; p95 26.8 s).
- **Tools:** each of the 23 tools used had a p95 below 150 ms. The slowest were service dependencies (145 ms) and database metrics (139 ms). The raw data has a maximum of 215 s for service dependencies. It comes from an earlier version, whose query was slow in new projects. After the fix, 652 such calls took 266 ms at most.
- **Storage:** 1.5 GB of spans and 1.1 GB of log events, about 590 and 830 bytes per row with indexes.

An earlier run on a nearly empty database had similar API latencies, with batches of 100 events. The two ingestion figures cannot be compared directly. These numbers describe one computer and say nothing about larger installations.
