"""Tests for matched scoring maths, Wilson intervals, McNemar test, and Markdown report."""

from __future__ import annotations

import math

from evaluations.matched.schema import validate_matched_dataset
from evaluations.matched.score import (
    mcnemar_exact,
    render_markdown,
    score_results,
    wilson_ci_95,
)


def _mini_dataset():
    return validate_matched_dataset(
        {
            "dataset_version": "mini-v1",
            "split": "dev",
            "cases": [
                {
                    "case_id": "c1",
                    "seed": 1,
                    "workload": {"target_rps": 5, "mix": {"browse": 0.4, "auth": 0.2, "checkout": 0.3, "order_lookup": 0.1}},
                    "faults": [{"injector": "controller", "service": "sim-payment", "params": {"scenario_id": "S01"}}],
                    "changes": [],
                    "expected": {"incident": True, "causes": [{"category": "dependency_outage", "service": "sim-payment"}], "abstain": False},
                    "relevant_docs": ["payment-runbook.md"],
                    "label_note": "payment 503",
                    "difficulty": "easy",
                },
                {
                    "case_id": "c2",
                    "seed": 2,
                    "workload": {"target_rps": 5, "mix": {"browse": 0.4, "auth": 0.2, "checkout": 0.3, "order_lookup": 0.1}},
                    "faults": [{"injector": "controller", "service": "sim-payment", "params": {"scenario_id": "S16"}}],
                    "changes": [],
                    "expected": {
                        "incident": True,
                        "causes": [
                            {"category": "transient_error_rate", "service": "sim-payment"},
                            {"category": "cache_failure", "service": "sim-auth"},
                        ],
                        "abstain": False,
                    },
                    "relevant_docs": ["auth-runbook.md"],
                    "label_note": "compound",
                    "difficulty": "hard",
                },
                {
                    "case_id": "c3",
                    "seed": 3,
                    "workload": {"target_rps": 5, "mix": {"browse": 0.4, "auth": 0.2, "checkout": 0.3, "order_lookup": 0.1}},
                    "faults": [],
                    "changes": [],
                    "expected": {"incident": False, "causes": [], "abstain": True},
                    "relevant_docs": [],
                    "label_note": "healthy",
                    "difficulty": "easy",
                },
                {
                    "case_id": "c4",
                    "seed": 4,
                    "workload": {"target_rps": 5, "mix": {"browse": 0.4, "auth": 0.2, "checkout": 0.3, "order_lookup": 0.1}},
                    "faults": [{"injector": "controller", "service": "sim-inventory", "params": {"scenario_id": "S02"}}],
                    "changes": [],
                    "expected": {"incident": True, "causes": [{"category": "latency_degradation", "service": "sim-inventory"}], "abstain": False},
                    "relevant_docs": ["inventory-runbook.md"],
                    "label_note": "inventory latency",
                    "difficulty": "medium",
                },
            ],
        }
    )


def _resp(status: str, hyps: list[dict], registry: list[dict], obs: list[dict] | None = None) -> dict:
    return {
        "schema_version": 1,
        "status": status,
        "hypotheses": hyps,
        "observations": obs or [],
        "evidence_registry": registry,
    }


def test_wilson_ci_and_mcnemar_hand_computed() -> None:
    lo, hi = wilson_ci_95(3, 4)
    # Hand calculation for k=3, n=4, z=1.959963984540054:
    z = 1.959963984540054
    p = 0.75
    denom = 1 + z * z / 4
    center = (p + z * z / 8) / denom
    half = z * math.sqrt((p * (1 - p) + z * z / 16) / 4) / denom
    assert math.isclose(lo, round(center - half, 6), abs_tol=1e-6)
    assert math.isclose(hi, round(center + half, 6), abs_tol=1e-6)
    assert wilson_ci_95(0, 0) is None

    # Exact McNemar for b=6, c=0 -> 2 * (1/64) = 0.03125
    mc = mcnemar_exact(6, 0)
    assert mc["n_discordant"] == 6
    assert math.isclose(mc["p_value"], 0.03125, abs_tol=1e-6)
    assert mcnemar_exact(0, 0)["p_value"] == 1.0


def test_score_results_metrics_denominators_and_factual_markdown() -> None:
    ds = _mini_dataset()
    records = [
        # rules: gets c1 right, c2 half compound (top-1 right, 1/2 covered), c3 abstains ok, c4 unknown outcome
        {
            "case_id": "c1", "strategy": "rules", "detected": True, "detection_latency_ms": 40000.0,
            "outcome": "succeeded", "wall_ms": 100.0, "tool_calls": 2, "generations": 0,
            "input_tokens": 0, "output_tokens": 0, "embedding_tokens": 0, "cost_usd": 0.0,
            "response": _resp(
                "review_required",
                [{"rank": 1, "cause_category": "dependency_outage", "affected_service": "sim-payment", "supporting_evidence": ["E1", "E2"]}],
                [
                    {"local_id": "E1", "kind": "log_event", "source_ref": "sim-payment", "excerpt": "503 on sim-payment"},
                    {"local_id": "E2", "kind": "knowledge_chunk", "source_ref": "simulation/fixtures/knowledge/payment-runbook.md:1-10", "excerpt": "runbook"},
                ],
                obs=[{"statement": "s", "evidence_ids": ["E1", "E99"]}],  # 1 invalid citation out of 3
            ),
        },
        {
            "case_id": "c2", "strategy": "rules", "detected": True, "detection_latency_ms": 42000.0,
            "outcome": "succeeded", "wall_ms": 150.0, "tool_calls": 3, "generations": 0,
            "input_tokens": 0, "output_tokens": 0, "embedding_tokens": 0, "cost_usd": 0.0,
            "response": _resp(
                "review_required",
                [{"rank": 1, "cause_category": "transient_error_rate", "affected_service": "sim-payment", "supporting_evidence": ["E1"]}],
                [{"local_id": "E1", "kind": "log_event", "source_ref": "sim-payment", "excerpt": "503 spike"}],
            ),
        },
        {
            "case_id": "c3", "strategy": "rules", "detected": False,
            "outcome": "succeeded", "wall_ms": 80.0, "tool_calls": 1, "generations": 0,
            "input_tokens": 0, "output_tokens": 0, "embedding_tokens": 0, "cost_usd": 0.0,
            "response": _resp("insufficient_evidence", [], []),
        },
        {
            "case_id": "c4", "strategy": "rules", "detected": False,
            "outcome": "unknown", "wall_ms": 5000.0, "cost_usd": None, "settled_cost_usd": 0.05,
            "response": None,
        },
        # agent: gets c1 wrong (wrong category, right service), c2 wrong, c3 wrong abstention, c4 succeeded & right
        {
            "case_id": "c1", "strategy": "agent", "detected": True,
            "outcome": "succeeded", "wall_ms": 1000.0, "tool_calls": 5, "generations": 2,
            "input_tokens": 500, "output_tokens": 100, "embedding_tokens": 50, "cost_usd": 0.01,
            "response": _resp(
                "review_required",
                [{"rank": 1, "cause_category": "latency_degradation", "affected_service": "sim-payment", "supporting_evidence": ["E1"]}],
                [{"local_id": "E1", "kind": "knowledge_chunk", "source_ref": "payment-runbook.md", "excerpt": "text"}],
            ),
        },
        {
            "case_id": "c2", "strategy": "agent", "detected": True,
            "outcome": "succeeded", "wall_ms": 1200.0, "tool_calls": 6, "generations": 2,
            "input_tokens": 600, "output_tokens": 120, "embedding_tokens": 40, "cost_usd": 0.012,
            "response": _resp("insufficient_evidence", [], []),
        },
        {
            "case_id": "c3", "strategy": "agent", "detected": False,
            "outcome": "succeeded", "wall_ms": 900.0, "tool_calls": 4, "generations": 1,
            "input_tokens": 300, "output_tokens": 80, "embedding_tokens": 20, "cost_usd": 0.005,
            "response": _resp(
                "review_required",
                [{"rank": 1, "cause_category": "dependency_outage", "affected_service": "sim-gateway", "supporting_evidence": ["E1"]}],
                [{"local_id": "E1", "kind": "trace", "source_ref": "sim-gateway", "excerpt": "ok"}],
            ),
        },
        {
            "case_id": "c4", "strategy": "agent", "detected": False,
            "outcome": "succeeded", "wall_ms": 1100.0, "tool_calls": 5, "generations": 2,
            "input_tokens": 400, "output_tokens": 90, "embedding_tokens": 30, "cost_usd": 0.008,
            "response": _resp(
                "review_required",
                [{"rank": 1, "cause_category": "latency_degradation", "affected_service": "sim-inventory", "supporting_evidence": ["E1"]}],
                [{"local_id": "E1", "kind": "trace", "source_ref": "sim-inventory", "excerpt": "slow"}],
            ),
        },
    ]

    summary = score_results(ds, records, name="unit-test", notes="hand check")
    assert summary["name"] == "unit-test"
    assert summary["case_count"] == 4
    det = summary["detection"]
    assert (det["tp"], det["fp"], det["tn"], det["fn"]) == (2, 0, 1, 1)
    assert det["undetected_positive_cases"] == ["c4"]

    by_strat = {s["strategy"]: s for s in summary["strategies"]}
    rules = by_strat["rules"]
    assert rules["top1_accuracy_detail"]["k"] == 2
    assert rules["top1_accuracy_detail"]["n"] == 3  # c4 unknown & undetected stays in denominator!
    assert rules["compound_coverage"] == 0.5
    assert rules["citation_validity_detail"]["k"] == 4
    assert rules["citation_validity_detail"]["n"] == 5
    assert rules["leading_service_telemetry_detail"]["k"] == 2
    assert rules["leading_service_telemetry_detail"]["n"] == 2
    assert rules["abstention_correct"] == 1.0
    assert rules["abstention_incorrect"] == 0.0
    assert rules["unknown_cases"] == ["c4"]
    assert rules["undetected_cases"] == ["c4"]
    assert math.isclose(rules["retrieval_recall_at_5"], 1 / 3, abs_tol=1e-5)
    assert math.isclose(rules["retrieval_mrr"], 1 / 3, abs_tol=1e-5)
    assert rules["total_cost_usd"] == 0.05
    assert rules["cost_complete"] is False

    agent = by_strat["agent"]
    assert agent["top1_accuracy_detail"]["k"] == 1
    assert agent["top1_accuracy_detail"]["n"] == 3
    assert agent["service_accuracy_detail"]["k"] == 2  # c1 service matched, c4 matched
    assert agent["abstention_correct"] == 0.0
    assert math.isclose(agent["abstention_incorrect"], 1 / 3, abs_tol=1e-5)
    assert agent["leading_service_telemetry_detail"]["k"] == 2
    assert agent["leading_service_telemetry_detail"]["n"] == 3  # c1 only cited knowledge_chunk
    assert agent["embedding_tokens"] == 140
    assert math.isclose(agent["total_cost_usd"], 0.035, abs_tol=1e-6)

    mc = summary["pairwise_mcnemar_top1"][0]
    assert (mc["strategy_a"], mc["strategy_b"], mc["b"], mc["c"]) == ("rules", "agent", 2, 1)

    md = render_markdown(summary)
    assert "agent worse (1 vs 2)" in md
    assert "c4" in md
    assert "unit-test" in md
