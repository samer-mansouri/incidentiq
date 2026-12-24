"""Tests for reproducible runner execution, JSON+Markdown export, and paid eval plan."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from evaluations.results.exporter import (
    REPO_ROOT,
    validate_evaluation_result,
    validate_evaluation_run,
)
from evaluations.runner.cli import compute_config_hash, run_evaluation


def test_fixture_plumbing_run_and_json_markdown_export(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AI_PROVIDER", "fixture")
    out_file = tmp_path / "fixture-plumbing.json"
    md_file = tmp_path / "fixture-plumbing.md"

    report = run_evaluation(
        dataset_name_or_path="dev",
        provider_mode="fixture",
        mode="plumbing",
        output_path=out_file,
        markdown_output_path=md_file,
        run_id="eval-test-run-001",
    )

    assert out_file.is_file()
    assert md_file.is_file()
    written = json.loads(out_file.read_text(encoding="utf-8"))

    assert written["provider_mode"] == "fixture"
    assert written["is_fixture_plumbing_only"] is True
    assert "NOT model accuracy" in written["plumbing_notice"]

    validate_evaluation_run(written["evaluation_run"])
    validate_evaluation_result(written["evaluation_result"])

    assert written["evaluation_run"]["id"] == "eval-test-run-001"
    assert len(written["evaluation_result"]["scenario_outcomes"]) == 16
    assert written["cost_report"]["cost_status"] == "fixture_zero_cost"
    assert written["cost_report"]["token_usage_status"] == "fixture_zero_tokens"
    assert written["cost_report"]["cost_usd_total"] == 0.0
    assert report["retrieval_comparison"] is not None

    md_text = md_file.read_text(encoding="utf-8")
    assert "Fixture-mode plumbing verification only; NOT model accuracy." in md_text
    assert "## Detection & Timing Metrics" in md_text
    assert "## Root-Cause, Retrieval & Evidence Quality" in md_text
    assert "## Latency, Token Usage & Cost Accounting" in md_text
    assert "## Vector-Only vs Hybrid RRF Retrieval Comparison" in md_text
    assert "## Scenario Outcomes" in md_text


def test_fixture_plumbing_run_held_out(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AI_PROVIDER", "fixture")
    out_file = tmp_path / "heldout-plumbing.json"
    report = run_evaluation(
        dataset_name_or_path="held_out",
        provider_mode="fixture",
        mode="plumbing",
        output_path=out_file,
        run_id="eval-heldout-001",
    )
    assert len(report["evaluation_result"]["scenario_outcomes"]) == 16
    assert report["evaluation_result"]["metrics"]["incident_detection_precision"] == 1.0
    assert report["evaluation_result"]["metrics"]["incident_detection_recall"] == 1.0
    assert report["evaluation_result"]["metrics"]["incident_detection_fpr"] == 0.0


def test_fixture_mode_refuses_openai_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_PROVIDER", "openai")
    with pytest.raises(RuntimeError, match="AI_PROVIDER must be 'fixture'"):
        run_evaluation(dataset_name_or_path="dev", provider_mode="fixture", mode="plumbing")


def test_config_hash_is_deterministic() -> None:
    cfg = {"split": "dev", "seeds": [1001, 1002]}
    h1 = compute_config_hash(cfg, "dev-v2.0.0")
    h2 = compute_config_hash({"seeds": [1001, 1002], "split": "dev"}, "dev-v2.0.0")
    assert h1 == h2
    assert len(h1) == 16


def test_paid_eval_plan_is_valid_and_within_budget() -> None:
    plan_path = REPO_ROOT / "evaluations" / "paid_eval_plan.json"
    assert plan_path.is_file()
    plan = json.loads(plan_path.read_text(encoding="utf-8"))

    assert plan["budget_cap_usd"] == 5.0
    assert plan["models"]["generation_model_id"] == "gpt-4o-mini"
    assert plan["models"]["embedding_model_id"] == "text-embedding-3-small"
    assert set(plan["dataset_coverage"]["scenario_ids"]) == {
        "S00",
        "S01",
        "S02",
        "S03",
        "S04",
        "S05",
        "S09",
        "S10",
    }
    assert plan["dataset_coverage"]["total_scenarios"] == 32
    est = plan["request_and_token_budget"]["estimated_cost_usd"]
    assert est["total_estimated_usd"] < 5.0
    assert est["worst_case_at_max_limits_usd"] < 5.0
    assert len(plan["stopping_conditions"]) >= 4
