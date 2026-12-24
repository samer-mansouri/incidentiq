"""Tests for reproducible runner execution and schema-validated report export."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from evaluations.results.exporter import (
    validate_evaluation_result,
    validate_evaluation_run,
)
from evaluations.runner.cli import compute_config_hash, run_evaluation


def test_fixture_plumbing_run_and_schema_validated_export(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AI_PROVIDER", "fixture")
    out_file = tmp_path / "fixture-plumbing.json"

    report = run_evaluation(
        dataset_name_or_path="dev",
        provider_mode="fixture",
        mode="plumbing",
        output_path=out_file,
        run_id="eval-test-run-001",
    )

    assert out_file.is_file()
    written = json.loads(out_file.read_text(encoding="utf-8"))

    assert written["provider_mode"] == "fixture"
    assert written["is_fixture_plumbing_only"] is True
    assert "NOT model accuracy" in written["plumbing_notice"]

    validate_evaluation_run(written["evaluation_run"])
    validate_evaluation_result(written["evaluation_result"])

    assert written["evaluation_run"]["id"] == "eval-test-run-001"
    assert len(written["evaluation_result"]["scenario_outcomes"]) == 4
    assert written["cost_report"]["cost_status"] == "fixture_zero_cost"
    assert written["cost_report"]["cost_usd_total"] == 0.0
    assert report["retrieval_comparison"] is not None


def test_fixture_mode_refuses_openai_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_PROVIDER", "openai")
    with pytest.raises(RuntimeError, match="AI_PROVIDER must be 'fixture'"):
        run_evaluation(dataset_name_or_path="dev", provider_mode="fixture", mode="plumbing")


def test_config_hash_is_deterministic() -> None:
    cfg = {"split": "dev", "seeds": [1001, 1002]}
    h1 = compute_config_hash(cfg, "dev-v1.0.0")
    h2 = compute_config_hash({"seeds": [1001, 1002], "split": "dev"}, "dev-v1.0.0")
    assert h1 == h2
    assert len(h1) == 16
