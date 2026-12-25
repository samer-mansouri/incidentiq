"""Regression tests for persisted evaluation recovery, live scorer mapping, and unknown-vs-zero semantics."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from evaluations.results.exporter import render_markdown_report
from evaluations.runner.client import run_live_scenario
from evaluations.runner.recover import (
    extract_investigation_id_from_note,
    recover_and_score_report,
)
from evaluations.datasets import load_dataset
from evaluations.scorers.metrics import ScenarioObservation, normalize_cause_category, score_root_cause


def test_cause_category_alias_normalization_requires_matching_service() -> None:
    assert normalize_cause_category("payment_dependency_unavailability") == "dependency_outage"
    assert normalize_cause_category("dependency_unavailable") == "dependency_outage"

    obs_match = ScenarioObservation(
        case_id="c1",
        scenario_id="S01",
        seed=1011,
        expected_incident=True,
        detected_incident=True,
        expected_cause_category="dependency_outage",
        expected_origin_service="payment",
        investigation_response={
            "status": "review_required",
            "hypotheses": [
                {
                    "rank": 1,
                    "cause_category": "payment_dependency_unavailability",
                    "affected_service": "payment",
                    "supporting_evidence": ["E1"],
                }
            ],
            "evidence_registry": [{"local_id": "E1", "excerpt": "502 from payment"}],
        },
    )
    obs_wrong_svc = ScenarioObservation(
        case_id="c2",
        scenario_id="S03",
        seed=1031,
        expected_incident=True,
        detected_incident=True,
        expected_cause_category="database_error",
        expected_origin_service="inventory",
        investigation_response={
            "status": "review_required",
            "hypotheses": [
                {
                    "rank": 1,
                    "cause_category": "database_connectivity_failure",
                    "affected_service": "payment",  # wrong service
                    "supporting_evidence": ["E1"],
                }
            ],
            "evidence_registry": [{"local_id": "E1", "excerpt": "db timeout"}],
        },
    )

    res = score_root_cause([obs_match, obs_wrong_svc])
    assert res["evaluated_count"] == 2
    assert res["top1_hits"] == 1
    assert res["top1_accuracy"] == 0.5


def test_recover_and_score_report_distinguishes_unknown_from_zero(tmp_path: Path) -> None:
    inv_s01 = "11111111-1111-4111-8111-111111111111"
    inv_s10 = "22222222-2222-4222-8222-222222222222"
    assert extract_investigation_id_from_note(f"live (inv={inv_s01})") == inv_s01

    source_bundle = {
        "provider_mode": "openai",
        "is_fixture_plumbing_only": False,
        "plumbing_notice": "Real model evaluation run.",
        "evaluation_run": {
            "id": "run-recover-test",
            "dataset_version": "dev-v2.0.0",
            "config_hash": "0123456789abcdef",
            "provider_mode": "openai",
            "config": {"split": "dev", "retrieval_k": 5},
            "started_at": "2026-12-24T18:00:00Z",
            "finished_at": "2026-12-24T18:05:00Z",
        },
        "evaluation_result": {
            "run_id": "run-recover-test",
            "dataset_version": "dev-v2.0.0",
            "provider_mode": "openai",
            "is_fixture_plumbing_only": False,
            "metrics": {"embedding_tokens_total": 100, "embedding_cost_usd_total": 0.000002},
            "denominators": {},
            "scenario_outcomes": [
                {
                    "scenario_id": "S01",
                    "seed": 1011,
                    "expected_incident": True,
                    "detected_incident": True,
                    "outcome": "pass",
                    "notes": f"openai live (inv={inv_s01})",
                },
                {
                    "scenario_id": "S10",
                    "seed": 1101,
                    "expected_incident": False,
                    "detected_incident": False,
                    "outcome": "pass",
                    "notes": f"openai live (inv={inv_s10})",
                },
            ],
        },
    }
    src_path = tmp_path / "src.json"
    out_json = tmp_path / "out.json"
    out_md = tmp_path / "out.md"
    src_path.write_text(json.dumps(source_bundle), encoding="utf-8")

    def fake_loader(ids: Any) -> dict[str, dict[str, Any]]:
        assert list(ids) == [inv_s01, inv_s10]
        return {
            inv_s01: {
                "id": inv_s01,
                "latency_ms": 5000,
                "token_usage": {
                    "input_tokens": 1000,
                    "output_tokens": 200,
                    "source": "reported",
                    "estimated_cost_usd": 0.00027,
                },
                "incident_opened_at": "2026-12-24T18:01:05+00:00",
                "earliest_alert_at": "2026-12-24T18:01:00+00:00",
                "incident_resolved_at": None,  # genuinely unavailable recovery time
                "structured_output": {
                    "status": "review_required",
                    "observations": [{"statement": "Payment 502", "evidence_ids": ["E1"]}],
                    "hypotheses": [
                        {
                            "rank": 1,
                            "cause_category": "dependency_unavailability",
                            "affected_service": "payment",
                            "supporting_evidence": ["E1"],
                            "contradicting_evidence": [],
                        }
                    ],
                    "evidence_registry": [{"local_id": "E1", "excerpt": "502 Bad Gateway"}],
                },
            },
            inv_s10: {
                "id": inv_s10,
                "latency_ms": 3000,
                "token_usage": {
                    "input_tokens": 800,
                    "output_tokens": 100,
                    "source": "reported",
                    "estimated_cost_usd": 0.00018,
                },
                "incident_opened_at": "2026-12-24T18:02:00+00:00",
                "earliest_alert_at": None,
                "incident_resolved_at": None,
                "structured_output": {
                    "status": "insufficient_evidence",
                    "observations": [],
                    "hypotheses": [],
                    "evidence_registry": [],
                },
            },
        }

    bundle = recover_and_score_report(
        src_path,
        dataset_name_or_path="dev",
        loader=fake_loader,
        output_path=out_json,
        markdown_output_path=out_md,
    )
    metrics = bundle["evaluation_result"]["metrics"]
    denoms = bundle["evaluation_result"]["denominators"]

    assert metrics["root_cause_top1_accuracy"] == 1.0
    assert metrics["citation_validity_rate"] == 1.0
    assert denoms["total_citations"] == 2
    assert metrics["substantive_evidence_support_rate"] == 1.0
    assert metrics["unsupported_hypothesis_rate"] == 0.0
    assert metrics["expected_abstention_accuracy"] == 1.0
    assert metrics["detection_time_ms_p50"] == 5000.0
    assert denoms["detection_time_samples"] == 1
    assert metrics["recovery_time_ms_p50"] is None
    assert denoms["recovery_time_samples"] == 0

    md = render_markdown_report(bundle)
    assert "| Detection Time (p50 / p95) | 5000.000 ms / 5000.000 ms | samples=1 |" in md
    assert "| Recovery Time (p50 / p95) | n/a (unknown) / n/a (unknown) | samples=0 |" in md


def test_run_live_scenario_maps_knowledge_docs_and_detection_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AI_PROVIDER", "fixture")
    dataset = load_dataset("dev")
    s01_case = next(c for c in dataset.scenarios if c.scenario_id == "S01")

    def fake_http(url: str, **kwargs: Any) -> tuple[dict[str, Any], dict[str, str]]:
        if url.endswith("/demo/runs"):
            return {"id": "sim-1"}, {}
        if "/faults" in url:
            return {"id": "fault-1"}, {}
        if "/incidents" in url:
            return {"items": [{"id": "inc-1"}]}, {}
        if url.endswith("/investigations/execute"):
            return {
                "status": "review_required",
                "observations": [{"statement": "502", "evidence_ids": ["E1"]}],
                "hypotheses": [
                    {
                        "rank": 1,
                        "cause_category": "dependency_outage",
                        "affected_service": "payment",
                        "supporting_evidence": ["E1"],
                    }
                ],
                "evidence_registry": [
                    {
                        "local_id": "E1",
                        "kind": "knowledge_chunk",
                        "source_ref": "simulation/fixtures/knowledge/payment-runbook.md",
                        "excerpt": "Check payment gateway availability.",
                    }
                ],
            }, {}
        if url.endswith("/stop"):
            return {"stopped": True}, {}
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr("evaluations.runner.client._http_json_with_headers", fake_http)
    obs = run_live_scenario(
        s01_case,
        controller_url="http://127.0.0.1:4200",
        api_url="http://127.0.0.1:4000",
        ai_engine_url="http://127.0.0.1:5000",
        project_id="00000000-0000-0000-0000-000000000001",
        provider_mode="fixture",
    )
    assert obs.retrieved_doc_ids == ("simulation/fixtures/knowledge/payment-runbook.md",)
    assert obs.detection_time_ms is not None and obs.detection_time_ms >= 0.0
    assert obs.recovery_time_ms is None
