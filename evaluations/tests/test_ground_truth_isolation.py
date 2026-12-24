"""Tests for strict ground-truth isolation and iq_bench DB enforcement."""

from __future__ import annotations

import pytest

from evaluations.runner.ground_truth import (
    BenchmarkGroundTruthReader,
    GroundTruthIsolationError,
    GroundTruthLeakageError,
    assert_no_ground_truth_leakage,
    sanitize_scenario_input_for_engine,
    validate_benchmark_database_url,
)


def test_validate_benchmark_database_url_enforces_iq_bench() -> None:
    valid = "postgresql://iq_bench:secret@127.0.0.1:5432/incidentiq?options=-csearch_path%3Dbenchmark"
    assert validate_benchmark_database_url(valid) == valid

    with pytest.raises(GroundTruthIsolationError, match="DATABASE_URL_BENCHMARK is required"):
        validate_benchmark_database_url("")

    with pytest.raises(GroundTruthIsolationError, match="iq_bench"):
        validate_benchmark_database_url("postgresql://iq_platform:secret@127.0.0.1:5432/incidentiq")

    with pytest.raises(GroundTruthIsolationError, match="iq_bench"):
        validate_benchmark_database_url("postgresql://iq_sim:secret@127.0.0.1:5432/incidentiq")

    with pytest.raises(GroundTruthIsolationError, match="search_path"):
        validate_benchmark_database_url(
            "postgresql://iq_bench:secret@127.0.0.1:5432/incidentiq?options=-csearch_path%3Dplatform"
        )


def test_sanitize_strips_ground_truth_and_detector_catches_leaks() -> None:
    raw = {
        "case_id": "dev-s01",
        "scenario_id": "S01",
        "seed": 1002,
        "input": {
            "query": "checkout 503",
            "expected_origin_service": "payment",  # accidental leak
        },
        "ground_truth": {
            "expected_incident": True,
            "expected_cause_category": "dependency_outage",
        },
    }

    cleaned = sanitize_scenario_input_for_engine(raw)
    assert "ground_truth" not in cleaned
    assert "expected_origin_service" not in cleaned["input"]
    assert cleaned["input"]["query"] == "checkout 503"

    with pytest.raises(GroundTruthLeakageError, match="expected_incident"):
        assert_no_ground_truth_leakage({"nested": [{"expected_incident": True}]})


class _FakeCursor:
    def __init__(self) -> None:
        self.queries: list[str] = []

    def __enter__(self) -> "_FakeCursor":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def execute(self, query: str, params: tuple[object, ...] = ()) -> None:
        self.queries.append(query)

    def fetchall(self) -> list[tuple[object, ...]]:
        return [
            (
                "lbl-1",
                "run-1",
                "S01",
                True,
                "dependency_outage",
                "payment",
                '{"status_code": 503}',
                "2026-12-24T14:00:00Z",
                None,
            )
        ]


class _FakeConn:
    def __init__(self) -> None:
        self.cursor_obj = _FakeCursor()

    def __enter__(self) -> "_FakeConn":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def cursor(self) -> _FakeCursor:
        return self.cursor_obj


def test_benchmark_ground_truth_reader_uses_benchmark_search_path() -> None:
    fake_conn = _FakeConn()
    reader = BenchmarkGroundTruthReader(
        database_url="postgresql://iq_bench:pass@127.0.0.1:5432/incidentiq?options=-csearch_path%3Dbenchmark",
        connector=lambda _url: fake_conn,
    )
    labels = reader.fetch_labels_for_run("run-1")
    assert len(labels) == 1
    assert labels[0]["scenario_id"] == "S01"
    assert labels[0]["expected_incident"] is True
    assert fake_conn.cursor_obj.queries[0] == "SET search_path TO benchmark"
