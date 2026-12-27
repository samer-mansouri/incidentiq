#!/usr/bin/env python3
"""Bounded performance and resource benchmark for IncidentIQ.

Measures actual local performance on this host (never fabricates numbers):
1. Host hardware & Docker environment metadata
2. Platform API latency (p50 / p95 / p99) for /health, /incidents, /logs
3. Telemetry ingestion throughput (events/sec) & freshness (time until queryable)
4. Queue lag / outbox depth & fixture investigation end-to-end latency
5. Docker container CPU, RAM, and disk footprint
"""

from __future__ import annotations

import argparse
import json
import math
import os
import platform
import subprocess
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT_DIR / "tests" / "e2e"))

from common import (
    DEMO_PROJECT_ID,
    api_login,
    build_otlp_logs_payload,
    http_json,
    load_env_defaults,
)


def percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    rank = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return sorted_vals[lo]
    frac = rank - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def summarize_latencies(samples_ms: list[float]) -> dict[str, float]:
    ordered = sorted(samples_ms)
    return {
        "count": len(ordered),
        "min_ms": round(ordered[0], 2) if ordered else 0.0,
        "p50_ms": round(percentile(ordered, 50), 2),
        "p95_ms": round(percentile(ordered, 95), 2),
        "p99_ms": round(percentile(ordered, 99), 2),
        "max_ms": round(ordered[-1], 2) if ordered else 0.0,
    }


def collect_hardware_info() -> dict[str, object]:
    cpu_count = os.cpu_count() or 0
    mem_total_mb = None
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                kb = int(line.split()[1])
                mem_total_mb = round(kb / 1024.0, 1)
                break
    except OSError:
        pass

    cpu_model = platform.processor() or "unknown"
    try:
        for line in Path("/proc/cpuinfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("model name"):
                cpu_model = line.split(":", 1)[1].strip()
                break
    except OSError:
        pass

    return {
        "os": platform.platform(),
        "python": platform.python_version(),
        "cpu_model": cpu_model,
        "cpu_cores": cpu_count,
        "mem_total_mb": mem_total_mb,
    }


def collect_docker_stats() -> dict[str, object]:
    stats_out: list[dict[str, str]] = []
    proc = subprocess.run(
        [
            "docker",
            "stats",
            "--no-stream",
            "--format",
            "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}",
        ],
        text=True,
        capture_output=True,
    )
    if proc.returncode == 0:
        for line in proc.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) == 4 and parts[0].startswith(os.environ.get("CONTAINER_PREFIX", "incidentiq") + "-"):
                stats_out.append(
                    {
                        "container": parts[0],
                        "cpu": parts[1],
                        "mem_usage": parts[2],
                        "mem_pct": parts[3],
                    }
                )

    df_proc = subprocess.run(
        ["docker", "system", "df", "--format", "{{.Type}}\t{{.TotalCount}}\t{{.Active}}\t{{.Size}}"],
        text=True,
        capture_output=True,
    )
    disk_usage = []
    if df_proc.returncode == 0:
        for line in df_proc.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) == 4:
                disk_usage.append(
                    {"type": parts[0], "total": parts[1], "active": parts[2], "size": parts[3]}
                )

    return {"containers": stats_out, "disk": disk_usage}


def measure_api_endpoint(method: str, url: str, headers: dict[str, str] | None, n: int) -> dict[str, float]:
    samples: list[float] = []
    for _ in range(n):
        t0 = time.perf_counter()
        st, _ = http_json(method, url, headers=headers, timeout=10.0)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if st >= 400:
            raise RuntimeError(f"Benchmark request failed: {method} {url} -> HTTP {st}")
        samples.append(elapsed_ms)
    return summarize_latencies(samples)


def sql_rows(query: str) -> list[list[str]]:
    """Read-only figures that no API exposes, taken inside the database container."""
    prefix = os.environ.get("CONTAINER_PREFIX", "incidentiq")
    proc = subprocess.run(
        ["docker", "exec", f"{prefix}-postgres", "psql", "-U", "postgres", "-d", "incidentiq", "-At", "-F", "\t", "-c", query],
        text=True, capture_output=True, timeout=60,
    )
    return [line.split("\t") for line in proc.stdout.splitlines()] if proc.returncode == 0 else []


def percentiles_of(query: str) -> dict[str, dict[str, float]]:
    """`query` returns a label and a duration in ms per row; durations come from what the platform recorded itself."""
    groups: dict[str, list[float]] = {}
    for label, value in sql_rows(query):
        groups.setdefault(label, []).append(float(value))
    return {label: summarize_latencies(values) for label, values in sorted(groups.items())}


def measure_recorded_work() -> dict[str, object]:
    # A recording holds copies of earlier work, which must not count twice.
    real = "project_id NOT IN (SELECT id FROM platform.projects WHERE settings->>'read_only' = 'true')"
    steps = "SELECT {label}, duration_ms FROM platform.investigation_steps WHERE duration_ms IS NOT NULL AND created_at > now() - interval '24 hours' AND {where} AND " + real
    return {
        "investigation_ms": percentiles_of(
            "SELECT provider_mode, extract(epoch FROM finished_at - started_at) * 1000 FROM platform.investigations "
            "WHERE state = 'SUCCEEDED' AND finished_at > now() - interval '24 hours' AND " + real
        ),
        "investigation_queue_wait_ms": percentiles_of(
            "SELECT 'all', extract(epoch FROM started_at - created_at) * 1000 FROM platform.investigations "
            "WHERE started_at IS NOT NULL AND created_at > now() - interval '24 hours' AND " + real
        ),
        "tool_ms": percentiles_of(steps.format(label="name", where="kind = 'tool'")),
        "stage_ms": percentiles_of(steps.format(label="stage", where="kind = 'stage'")),
        "window_evaluation_delay_ms": percentiles_of(
            "SELECT rule_id, extract(epoch FROM created_at - window_end) * 1000 FROM platform.detector_windows "
            "WHERE created_at > now() - interval '24 hours' AND " + real
        ),
        "storage_bytes": {
            row[0]: {"bytes": int(row[1]), "rows": int(row[2])}
            for row in sql_rows(
                "SELECT relname, pg_total_relation_size(relid), n_live_tup FROM pg_stat_user_tables "
                "WHERE schemaname = 'platform' ORDER BY 2 DESC LIMIT 6"
            )
        },
    }


def measure_ingestion(
    api_url: str, adapter_url: str, auth: dict[str, str], key: str, marker: str, batch: int, rounds: int = 10, clients: int = 4
) -> dict[str, object]:
    def send(tag: str) -> float:
        records = [
            {"message": f"{tag} perf event {i}", "severity_number": 9, "severity_text": "INFO", "attributes": {"perf.seq": i, "perf.marker": tag}}
            for i in range(batch)
        ]
        started = time.perf_counter()
        st, body = http_json(
            "POST", f"{adapter_url}/v1/logs", build_otlp_logs_payload("payment", records), headers={"x-ingestion-key": key}, timeout=15.0
        )
        if st not in (200, 202):
            raise RuntimeError(f"Telemetry ingestion failed: {st} {body}")
        return (time.perf_counter() - started) * 1000.0

    single, freshness = [], []
    for n in range(rounds):
        tag = f"{marker}-s{n}"
        started = time.perf_counter()
        single.append(send(tag))
        while time.perf_counter() - started < 15:
            st, page = http_json("GET", f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/logs?limit=10", headers=auth)
            if st == 200 and isinstance(page, dict) and any(tag in str(x) for x in page.get("items", [])):
                freshness.append((time.perf_counter() - started) * 1000.0)
                break
            time.sleep(0.02)

    started = time.perf_counter()
    with ThreadPoolExecutor(clients) as pool:
        parallel = list(pool.map(lambda n: send(f"{marker}-p{n}"), range(clients * rounds)))
    elapsed = time.perf_counter() - started
    return {
        "batch_events": batch,
        "single_client_batch_ms": summarize_latencies(single),
        "single_client_events_per_sec": round(batch * rounds / (sum(single) / 1000.0), 1),
        "freshness_ms": summarize_latencies(freshness),
        "freshness_missing": rounds - len(freshness),
        "parallel_clients": clients,
        "parallel_batch_ms": summarize_latencies(parallel),
        "parallel_events_per_sec": round(batch * clients * rounds / elapsed, 1),
    }


def run_benchmark(api_requests: int = 30, telemetry_batch_size: int = 100, output_path: Path | None = None) -> int:
    env = load_env_defaults()
    api_url = f"http://127.0.0.1:{env.get('API_PORT', '4000')}"
    adapter_url = f"http://127.0.0.1:{env.get('TELEMETRY_ADAPTER_PORT', '4319')}"

    e2e_email = env.get("E2E_EMAIL", "e2e-lead@incidentiq.local")
    e2e_password = env.get("E2E_PASSWORD", "IncidentIQ-E2E-Local-Only-123!")

    token = api_login(api_url, e2e_email, e2e_password)
    auth_headers = {"authorization": f"Bearer {token}"}

    # 1. API latency (bounded)
    api_latency = {
        "health": measure_api_endpoint("GET", f"{api_url}/health", None, api_requests),
        "list_incidents": measure_api_endpoint(
            "GET", f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/incidents?limit=20", auth_headers, api_requests
        ),
        "list_logs": measure_api_endpoint(
            "GET", f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/logs?limit=20", auth_headers, api_requests
        ),
        "topology": measure_api_endpoint(
            "GET", f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/topology?range=1h", auth_headers, api_requests
        ),
        "knowledge_search": measure_api_endpoint(
            "GET", f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/knowledge/search?q=payment", auth_headers, api_requests
        ),
    }

    # 2. Telemetry ingestion throughput & freshness
    st, key_resp = http_json(
        "POST",
        f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/ingestion-keys",
        {"name": f"perf-temp-{uuid.uuid4().hex[:6]}"},
        headers=auth_headers,
    )
    if st not in (200, 201) or not isinstance(key_resp, dict):
        raise RuntimeError(f"Failed to create temp ingestion key: {st} {key_resp}")
    key_id = key_resp["id"]
    raw_key = key_resp.get("key") or key_resp.get("raw_key") or key_resp.get("plaintext_key")

    try:
        marker = f"perf-probe-{uuid.uuid4().hex[:8]}"
        telemetry_metrics = measure_ingestion(api_url, adapter_url, auth_headers, str(raw_key), marker, telemetry_batch_size)

        # 3. Fixture investigation latency (create an isolated incident and run 1 fixture investigation)
        st, inc_resp = http_json(
            "POST",
            f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/incidents",
            {
                "title": f"Perf Benchmark Incident {marker}",
                "fingerprint": f"perf-{marker}",
                "severity": "medium",
                "origin": "payment",
                "affected_services": ["payment"],
            },
            headers={**auth_headers, "idempotency-key": f"perf-inc-{marker}"},
        )
        if st not in (200, 201) or not isinstance(inc_resp, dict):
            raise RuntimeError(f"Failed to create benchmark incident: {st} {inc_resp}")
        inc_id = inc_resp["id"]

        t_inv_start = time.perf_counter()
        st, inv_resp = http_json(
            "POST",
            f"{api_url}/api/v1/incidents/{inc_id}/investigations",
            {},
            headers={**auth_headers, "idempotency-key": f"perf-inv-{marker}"},
        )
        if st not in (200, 201, 202) or not isinstance(inv_resp, dict):
            raise RuntimeError(f"Failed to trigger benchmark investigation: {st} {inv_resp}")
        inv_id = inv_resp["id"]

        inv_state = None
        inv_latency_ms = None
        for _ in range(60):
            st, detail = http_json("GET", f"{api_url}/api/v1/investigations/{inv_id}", headers=auth_headers)
            if st == 200 and isinstance(detail, dict) and detail.get("state") in ("SUCCEEDED", "FAILED", "CANCELLED"):
                inv_state = detail.get("state")
                inv_latency_ms = (time.perf_counter() - t_inv_start) * 1000.0
                break
            time.sleep(0.5)

        # Clean up benchmark incident state (resolve)
        st, inc_now = http_json("GET", f"{api_url}/api/v1/incidents/{inc_id}", headers=auth_headers)
        if st == 200 and isinstance(inc_now, dict):
            ver = int(inc_now["version"])
            for target_state in ("MITIGATING", "RESOLVED"):
                st_tr, tr = http_json(
                    "PATCH",
                    f"{api_url}/api/v1/incidents/{inc_id}/state",
                    {"state": target_state, "expected_version": ver, "reason": "Perf benchmark cleanup"},
                    headers=auth_headers,
                )
                if st_tr == 200 and isinstance(tr, dict):
                    ver = int(tr["version"])

        report = {
            "measured_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "provider_mode": "fixture",
            "hardware": collect_hardware_info(),
            "api_latency_ms": api_latency,
            "telemetry": telemetry_metrics,
            "investigation_fixture": {
                "investigation_id": inv_id,
                "state": inv_state,
                "end_to_end_ms": round(inv_latency_ms, 2) if inv_latency_ms is not None else None,
            },
            "recorded_last_24h": measure_recorded_work(),
            "docker": collect_docker_stats(),
        }

        if output_path is not None:
            output_path.parent.mkdir(parents=True, exist_ok=True)
            output_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

        print(json.dumps(report, indent=2))
        return 0
    finally:
        http_json(
            "DELETE",
            f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/ingestion-keys/{key_id}",
            headers=auth_headers,
        )


def main() -> int:
    parser = argparse.ArgumentParser(description="IncidentIQ bounded performance benchmark")
    parser.add_argument("--api-requests", type=int, default=30, help="Requests per API endpoint")
    parser.add_argument("--telemetry-batch", type=int, default=100, help="Events in OTLP batch")
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT_DIR / "tests" / "performance" / "latest-benchmark.json",
        help="Output JSON report path",
    )
    args = parser.parse_args()
    return run_benchmark(
        api_requests=args.api_requests,
        telemetry_batch_size=args.telemetry_batch,
        output_path=args.output,
    )


if __name__ == "__main__":
    raise SystemExit(main())
