"""Strict ground-truth isolation and benchmark DB (iq_bench) access."""

from __future__ import annotations

import copy
import json
import os
import subprocess
from typing import Any, Protocol
from urllib.parse import parse_qs, unquote, urlparse

FORBIDDEN_GROUND_TRUTH_KEYS = frozenset(
    {
        "ground_truth",
        "expected_incident",
        "expected_cause_category",
        "expected_origin_service",
        "expected_abstention",
        "expected_relevant_doc_ids",
        "fault_params",
        "benchmark_labels",
    }
)


class GroundTruthIsolationError(RuntimeError):
    """Raised when ground-truth isolation or iq_bench role constraints are violated."""


class GroundTruthLeakageError(RuntimeError):
    """Raised when private ground-truth fields appear in AI-engine or operational payloads."""


class DbCursor(Protocol):
    def execute(self, query: str, params: tuple[Any, ...] = ()) -> Any: ...
    def fetchall(self) -> list[tuple[Any, ...]]: ...
    def fetchone(self) -> tuple[Any, ...] | None: ...


def validate_benchmark_database_url(database_url: str | None = None) -> str:
    """Validate that DATABASE_URL_BENCHMARK connects strictly as the iq_bench role."""
    url = (database_url if database_url is not None else os.environ.get("DATABASE_URL_BENCHMARK", "")).strip()
    if not url:
        raise GroundTruthIsolationError(
            "DATABASE_URL_BENCHMARK is required for benchmark ground-truth access"
        )

    parsed = urlparse(url)
    if parsed.scheme not in {"postgresql", "postgres"}:
        raise GroundTruthIsolationError(
            f"DATABASE_URL_BENCHMARK must use postgresql scheme, got: {parsed.scheme!r}"
        )
    if parsed.username != "iq_bench":
        raise GroundTruthIsolationError(
            f"DATABASE_URL_BENCHMARK must authenticate as 'iq_bench' role, got: {parsed.username!r}"
        )

    query_params = parse_qs(parsed.query)
    options_vals = query_params.get("options", [])
    if options_vals:
        decoded = " ".join(unquote(v) for v in options_vals)
        if "search_path" in decoded and "benchmark" not in decoded:
            raise GroundTruthIsolationError(
                "DATABASE_URL_BENCHMARK search_path must target 'benchmark' schema"
            )

    return url


def sanitize_scenario_input_for_engine(scenario_payload: dict[str, Any]) -> dict[str, Any]:
    """Return a deep copy of scenario input with all ground-truth fields stripped."""
    if "input" in scenario_payload and isinstance(scenario_payload["input"], dict):
        base: dict[str, Any] = {
            "case_id": scenario_payload.get("case_id"),
            "scenario_id": scenario_payload.get("scenario_id"),
            "seed": scenario_payload.get("seed"),
            "input": copy.deepcopy(scenario_payload["input"]),
        }
    else:
        base = copy.deepcopy(scenario_payload)

    def _strip(obj: Any) -> Any:
        if isinstance(obj, dict):
            return {
                k: _strip(v)
                for k, v in obj.items()
                if k not in FORBIDDEN_GROUND_TRUTH_KEYS
            }
        if isinstance(obj, list):
            return [_strip(item) for item in obj]
        return obj

    cleaned = _strip(base)
    assert_no_ground_truth_leakage(cleaned)
    return cleaned


def assert_no_ground_truth_leakage(payload: Any, *, path: str = "$") -> None:
    """Recursively assert that no private ground-truth keys exist in outbound payloads."""
    if isinstance(payload, dict):
        for key, value in payload.items():
            if key in FORBIDDEN_GROUND_TRUTH_KEYS:
                raise GroundTruthLeakageError(
                    f"Forbidden ground-truth key {key!r} detected at {path}.{key}"
                )
            assert_no_ground_truth_leakage(value, path=f"{path}.{key}")
    elif isinstance(payload, list):
        for idx, item in enumerate(payload):
            assert_no_ground_truth_leakage(item, path=f"{path}[{idx}]")


class BenchmarkGroundTruthReader:
    """Reads private benchmark labels strictly via DATABASE_URL_BENCHMARK (iq_bench)."""

    def __init__(self, database_url: str | None = None, *, connector: Any = None) -> None:
        self.database_url = validate_benchmark_database_url(database_url)
        self._connector = connector

    def _connect(self) -> Any:
        if self._connector is not None:
            return self._connector(self.database_url)
        try:
            import psycopg  # type: ignore[import-not-found]

            return psycopg.connect(self.database_url)
        except ImportError:
            try:
                import psycopg2  # type: ignore[import-not-found]

                return psycopg2.connect(self.database_url)
            except ImportError:
                return None

    def fetch_labels_for_run(self, run_id: str) -> list[dict[str, Any]]:
        """Fetch benchmark_labels rows for a scenario run via iq_bench."""
        sql = (
            "SELECT id::text, run_id::text, scenario_id, expected_incident, "
            "expected_cause_category, expected_origin_service, fault_params::text, "
            "fault_started_at::text, fault_cleared_at::text "
            "FROM benchmark.benchmark_labels WHERE run_id = %s ORDER BY created_at ASC"
        )
        conn = self._connect()
        if conn is not None:
            with conn:
                with conn.cursor() as cur:
                    cur.execute("SET search_path TO benchmark")
                    cur.execute(sql, (run_id,))
                    rows = cur.fetchall()
            return [
                {
                    "id": row[0],
                    "run_id": row[1],
                    "scenario_id": row[2],
                    "expected_incident": bool(row[3]),
                    "expected_cause_category": row[4],
                    "expected_origin_service": row[5],
                    "fault_params": json.loads(row[6]) if isinstance(row[6], str) else (row[6] or {}),
                    "fault_started_at": row[7],
                    "fault_cleared_at": row[8],
                }
                for row in rows
            ]

        # Fallback to psql CLI if no Python Postgres driver is installed.
        escaped_run_id = run_id.replace("'", "''")
        psql_query = (
            "SELECT json_agg(t) FROM ("
            "SELECT id::text, run_id::text, scenario_id, expected_incident, "
            "expected_cause_category, expected_origin_service, fault_params, "
            "fault_started_at, fault_cleared_at "
            f"FROM benchmark.benchmark_labels WHERE run_id = '{escaped_run_id}' ORDER BY created_at ASC"
            ") t;"
        )
        proc = subprocess.run(
            ["psql", self.database_url, "-t", "-A", "-c", psql_query],
            check=True,
            capture_output=True,
            text=True,
        )
        raw = proc.stdout.strip()
        if not raw or raw == "":
            return []
        parsed = json.loads(raw)
        return parsed or []

    def persist_evaluation_run(
        self,
        *,
        run_id: str,
        dataset_version: str,
        config_hash: str,
        provider_mode: str,
        config: dict[str, Any],
        results: dict[str, Any],
        started_at: str,
        finished_at: str | None,
    ) -> None:
        """Persist an evaluation run record into benchmark.evaluation_runs via iq_bench."""
        conn = self._connect()
        if conn is None:
            raise GroundTruthIsolationError(
                "psycopg or psycopg2 is required to persist evaluation_runs via Python"
            )
        sql = (
            "INSERT INTO benchmark.evaluation_runs "
            "(id, dataset_version, config_hash, provider_mode, config, results, started_at, finished_at) "
            "VALUES (%s, %s, %s, %s, %s::jsonb, %s::jsonb, %s, %s) "
            "ON CONFLICT (id) DO UPDATE SET results = EXCLUDED.results, finished_at = EXCLUDED.finished_at"
        )
        with conn:
            with conn.cursor() as cur:
                cur.execute("SET search_path TO benchmark")
                cur.execute(
                    sql,
                    (
                        run_id,
                        dataset_version,
                        config_hash,
                        provider_mode,
                        json.dumps(config),
                        json.dumps(results),
                        started_at,
                        finished_at,
                    ),
                )
