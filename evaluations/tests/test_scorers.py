"""Tests for evaluation scorers."""

from __future__ import annotations

import pytest

from evaluations.scorers import (
    ScenarioObservation,
    compute_all_metrics,
    score_abstention,
    score_incident_detection,
    score_latency_and_cost,
    score_retrieval_and_citations,
    score_root_cause,
)


def _sample_observations() -> list[ScenarioObservation]:
    return [
        ScenarioObservation(
            case_id="c-s00",
            scenario_id="S00",
            seed=1,
            expected_incident=False,
            detected_incident=False,
            expected_relevant_doc_ids=("doc-arch",),
            retrieved_doc_ids=("doc-arch", "doc-pay"),
            investigation_response={
                "status": "review_required",
                "observations": [{"statement": "Healthy", "evidence_ids": ["E1"]}],
                "hypotheses": [],
                "evidence_registry": [{"local_id": "E1"}],
            },
            latency_ms=10.0,
            input_tokens=100,
            output_tokens=50,
            cost_usd=0.001,
            cost_source="estimated",
        ),
        ScenarioObservation(
            case_id="c-s01",
            scenario_id="S01",
            seed=2,
            expected_incident=True,
            detected_incident=True,
            expected_cause_category="dependency_outage",
            expected_origin_service="payment",
            expected_relevant_doc_ids=("doc-pay", "doc-order"),
            retrieved_doc_ids=("doc-pay", "doc-gw", "doc-order"),
            investigation_response={
                "status": "review_required",
                "observations": [{"statement": "503s", "evidence_ids": ["E1"]}],
                "hypotheses": [
                    {
                        "rank": 1,
                        "cause_category": "dependency_outage",
                        "affected_service": "payment",
                        "supporting_evidence": ["E1"],
                        "contradicting_evidence": [],
                    }
                ],
                "evidence_registry": [{"local_id": "E1"}],
            },
            latency_ms=30.0,
            input_tokens=200,
            output_tokens=100,
            cost_usd=0.002,
            cost_source="estimated",
        ),
        ScenarioObservation(
            case_id="c-s09",
            scenario_id="S09",
            seed=3,
            expected_incident=False,
            detected_incident=True,  # false positive
            investigation_response={
                "status": "review_required",
                "observations": [{"statement": "Blip", "evidence_ids": ["E99"]}],  # invalid citation
                "hypotheses": [],
                "evidence_registry": [{"local_id": "E1"}],
            },
            latency_ms=20.0,
            input_tokens=150,
            output_tokens=50,
            cost_usd=0.0015,
            cost_source="estimated",
        ),
        ScenarioObservation(
            case_id="c-s10",
            scenario_id="S10",
            seed=4,
            expected_incident=False,
            detected_incident=False,
            expected_abstention=True,
            investigation_response={
                "status": "insufficient_evidence",
                "observations": [],
                "hypotheses": [],
                "evidence_registry": [],
            },
            latency_ms=5.0,
            input_tokens=50,
            output_tokens=20,
            cost_usd=0.0005,
            cost_source="estimated",
        ),
    ]


def test_incident_detection_recall_and_fpr() -> None:
    obs = _sample_observations()
    res = score_incident_detection(obs)
    assert res["tp"] == 1
    assert res["fn"] == 0
    assert res["fp"] == 1
    assert res["tn"] == 2
    assert res["recall"] == 1.0
    assert res["false_positive_rate"] == pytest.approx(1 / 3, rel=1e-5)


def test_root_cause_top1_and_recall3() -> None:
    obs = _sample_observations()
    res = score_root_cause(obs)
    assert res["evaluated_count"] == 1
    assert res["top1_accuracy"] == 1.0
    assert res["recall_at_3"] == 1.0


def test_retrieval_recall_and_citation_validity() -> None:
    obs = _sample_observations()
    res = score_retrieval_and_citations(obs, k=5)
    assert res["retrieval_evaluated_count"] == 2
    assert res["retrieval_recall_at_k"] == 1.0
    # 2 valid citations (E1 in s00 obs, E1 in s01 obs, E1 in s01 hyp) + 1 invalid (E99 in s09) = 3/4
    assert res["total_citations"] == 4
    assert res["valid_citations"] == 3
    assert res["citation_validity_rate"] == 0.75


def test_abstention_rate_and_expected_abstention() -> None:
    obs = _sample_observations()
    res = score_abstention(obs)
    assert res["abstention_count"] == 1
    assert res["abstention_rate"] == 0.25
    assert res["expected_abstention_accuracy"] == 1.0


def test_latency_and_cost_distinguishes_estimated_billed_unknown_and_fixture() -> None:
    obs = _sample_observations()

    est = score_latency_and_cost(obs, provider_mode="openai")
    assert est["cost_status"] == "estimated"
    assert est["cost_is_estimated"] == 1
    assert est["cost_is_billed"] == 0
    assert est["cost_usd_total"] == pytest.approx(0.005, rel=1e-6)
    assert est["input_tokens_total"] == 500
    assert est["output_tokens_total"] == 220

    fix = score_latency_and_cost(obs, provider_mode="fixture")
    assert fix["cost_status"] == "fixture_zero_cost"
    assert fix["cost_usd_total"] == 0.0

    unknown_obs = [
        ScenarioObservation(
            case_id="u1",
            scenario_id="S00",
            seed=1,
            expected_incident=False,
            detected_incident=False,
            cost_source="unknown",
            cost_usd=None,
        )
    ]
    unk = score_latency_and_cost(unknown_obs, provider_mode="openai")
    assert unk["cost_status"] == "unknown"
    assert unk["cost_is_unknown"] == 1
    assert unk["cost_usd_total"] is None

    billed_obs = [
        ScenarioObservation(
            case_id="b1",
            scenario_id="S00",
            seed=1,
            expected_incident=False,
            detected_incident=False,
            cost_source="billed",
            cost_usd=0.0123,
        )
    ]
    bld = score_latency_and_cost(billed_obs, provider_mode="openai")
    assert bld["cost_status"] == "billed"
    assert bld["cost_is_billed"] == 1
    assert bld["cost_usd_total"] == pytest.approx(0.0123, rel=1e-6)


def test_compute_all_metrics_schema_types() -> None:
    obs = _sample_observations()
    summary = compute_all_metrics(obs, provider_mode="fixture")
    for val in summary["metrics"].values():
        assert val is None or isinstance(val, (int, float))
    for val in summary["denominators"].values():
        assert isinstance(val, int) and val >= 0


def test_detection_precision_and_timing_metrics() -> None:
    obs = [
        ScenarioObservation(
            case_id="t1",
            scenario_id="S01",
            seed=1,
            expected_incident=True,
            detected_incident=True,
            detection_time_ms=1000.0,
            recovery_time_ms=60000.0,
        ),
        ScenarioObservation(
            case_id="t2",
            scenario_id="S02",
            seed=2,
            expected_incident=True,
            detected_incident=True,
            detection_time_ms=2000.0,
            recovery_time_ms=40000.0,
        ),
        ScenarioObservation(
            case_id="t3",
            scenario_id="S09",
            seed=3,
            expected_incident=False,
            detected_incident=True,
        ),
    ]
    det = score_incident_detection(obs)
    assert det["precision"] == pytest.approx(2 / 3, rel=1e-5)
    assert det["recall"] == 1.0
    assert det["detection_time_ms_mean"] == 1500.0
    assert det["detection_time_ms_p50"] == 1500.0
    assert det["recovery_time_ms_mean"] == 50000.0
    assert det["detection_time_samples"] == 2
    assert det["recovery_time_samples"] == 2


def test_substantive_evidence_and_unsupported_hypothesis_detection() -> None:
    obs = [
        ScenarioObservation(
            case_id="e1",
            scenario_id="S01",
            seed=1,
            expected_incident=True,
            detected_incident=True,
            investigation_response={
                "status": "review_required",
                "observations": [
                    {"statement": "Supported obs", "evidence_ids": ["E1"]},
                    {"statement": "Empty obs", "evidence_ids": []},
                ],
                "hypotheses": [
                    {
                        "rank": 1,
                        "cause_category": "dependency_outage",
                        "affected_service": "payment",
                        "supporting_evidence": ["E1"],
                        "contradicting_evidence": [],
                    },
                    {
                        "rank": 2,
                        "cause_category": "unknown",
                        "affected_service": "order",
                        "supporting_evidence": [],
                        "contradicting_evidence": [],
                    },
                ],
                "evidence_registry": [{"local_id": "E1", "excerpt": "503 on /payments/authorize"}],
            },
        )
    ]
    ret = score_retrieval_and_citations(obs, k=5)
    assert ret["total_hypotheses"] == 2
    assert ret["unsupported_hypothesis_count"] == 1
    assert ret["unsupported_hypothesis_rate"] == 0.5
    assert ret["total_evidence_items"] == 4
    assert ret["substantively_supported_items"] == 2
    assert ret["substantive_evidence_support_rate"] == 0.5


def test_embedding_tokens_and_reported_vs_unknown_cost() -> None:
    reported_obs = [
        ScenarioObservation(
            case_id="r1",
            scenario_id="S01",
            seed=1,
            expected_incident=True,
            detected_incident=True,
            input_tokens=1000,
            output_tokens=300,
            embedding_tokens=200,
            token_source="reported",
            generation_cost_usd=0.00033,
            embedding_cost_usd=0.000004,
            cost_source="reported",
        )
    ]
    rep = score_latency_and_cost(reported_obs, provider_mode="openai")
    assert rep["token_usage_status"] == "reported"
    assert rep["total_tokens"] == 1500
    assert rep["embedding_tokens_total"] == 200
    assert rep["cost_status"] == "reported"
    assert rep["cost_is_reported"] == 1
    assert rep["cost_usd_total"] == pytest.approx(0.000334, rel=1e-6)

