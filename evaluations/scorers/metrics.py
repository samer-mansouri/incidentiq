"""Evaluation scorers for detection, root-cause, retrieval, citations, abstention, latency, and cost."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Sequence

VALID_COST_SOURCES = frozenset({"fixture_zero_cost", "estimated", "billed", "unknown"})


@dataclass(frozen=True)
class ScenarioObservation:
    case_id: str
    scenario_id: str
    seed: int
    expected_incident: bool
    detected_incident: bool
    expected_cause_category: str | None = None
    expected_origin_service: str | None = None
    expected_abstention: bool = False
    expected_relevant_doc_ids: tuple[str, ...] = ()
    retrieved_doc_ids: tuple[str, ...] = ()
    investigation_response: dict[str, Any] | None = None
    latency_ms: float | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    cost_usd: float | None = None
    cost_source: str = "unknown"
    notes: str = ""
    extra: dict[str, Any] = field(default_factory=dict)


def _safe_div(numerator: float, denominator: int) -> float | None:
    if denominator <= 0:
        return None
    return round(numerator / denominator, 6)


def _percentile(sorted_values: Sequence[float], pct: float) -> float | None:
    if not sorted_values:
        return None
    if len(sorted_values) == 1:
        return round(float(sorted_values[0]), 3)
    rank = (len(sorted_values) - 1) * pct
    low = math.floor(rank)
    high = math.ceil(rank)
    if low == high:
        return round(float(sorted_values[low]), 3)
    weight = rank - low
    val = sorted_values[low] * (1.0 - weight) + sorted_values[high] * weight
    return round(float(val), 3)


def score_incident_detection(observations: Sequence[ScenarioObservation]) -> dict[str, Any]:
    tp = fp = tn = fn = 0
    for obs in observations:
        if obs.expected_incident and obs.detected_incident:
            tp += 1
        elif not obs.expected_incident and obs.detected_incident:
            fp += 1
        elif not obs.expected_incident and not obs.detected_incident:
            tn += 1
        else:
            fn += 1

    positives = tp + fn
    negatives = fp + tn
    return {
        "recall": _safe_div(tp, positives),
        "false_positive_rate": _safe_div(fp, negatives),
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "positive_scenarios": positives,
        "negative_scenarios": negatives,
    }


def _hypothesis_matches(
    hypothesis: dict[str, Any],
    expected_cause: str | None,
    expected_service: str | None,
) -> bool:
    cause_ok = True if expected_cause is None else (
        str(hypothesis.get("cause_category", "")).strip().lower() == expected_cause.strip().lower()
    )
    service_ok = True if expected_service is None else (
        str(hypothesis.get("affected_service", "")).strip().lower() == expected_service.strip().lower()
    )
    return cause_ok and service_ok


def score_root_cause(observations: Sequence[ScenarioObservation]) -> dict[str, Any]:
    evaluated = 0
    top1_hits = 0
    recall3_hits = 0

    for obs in observations:
        if not obs.expected_incident:
            continue
        if obs.expected_cause_category is None and obs.expected_origin_service is None:
            continue
        evaluated += 1
        resp = obs.investigation_response or {}
        hypotheses = resp.get("hypotheses") or []
        sorted_hyps = sorted(
            [h for h in hypotheses if isinstance(h, dict)],
            key=lambda h: int(h.get("rank", 999)),
        )
        if not sorted_hyps:
            continue
        if _hypothesis_matches(
            sorted_hyps[0], obs.expected_cause_category, obs.expected_origin_service
        ):
            top1_hits += 1
        if any(
            _hypothesis_matches(h, obs.expected_cause_category, obs.expected_origin_service)
            for h in sorted_hyps[:3]
        ):
            recall3_hits += 1

    return {
        "top1_accuracy": _safe_div(top1_hits, evaluated),
        "recall_at_3": _safe_div(recall3_hits, evaluated),
        "top1_hits": top1_hits,
        "recall3_hits": recall3_hits,
        "evaluated_count": evaluated,
    }


def score_retrieval_and_citations(
    observations: Sequence[ScenarioObservation],
    *,
    k: int = 5,
) -> dict[str, Any]:
    if k <= 0:
        raise ValueError("k must be positive")

    recall_scores: list[float] = []
    total_citations = 0
    valid_citations = 0

    for obs in observations:
        expected_docs = set(obs.expected_relevant_doc_ids)
        if expected_docs:
            top_k_docs = set(obs.retrieved_doc_ids[:k])
            recall_scores.append(len(expected_docs.intersection(top_k_docs)) / len(expected_docs))

        resp = obs.investigation_response or {}
        registry = resp.get("evidence_registry") or []
        valid_ids = {
            str(entry["local_id"])
            for entry in registry
            if isinstance(entry, dict) and entry.get("local_id")
        }

        for observation in resp.get("observations") or []:
            if not isinstance(observation, dict):
                continue
            for eid in observation.get("evidence_ids") or []:
                total_citations += 1
                if str(eid) in valid_ids:
                    valid_citations += 1

        for hyp in resp.get("hypotheses") or []:
            if not isinstance(hyp, dict):
                continue
            for field_name in ("supporting_evidence", "contradicting_evidence"):
                for eid in hyp.get(field_name) or []:
                    total_citations += 1
                    if str(eid) in valid_ids:
                        valid_citations += 1

    retrieval_recall_at_k = (
        round(sum(recall_scores) / len(recall_scores), 6) if recall_scores else None
    )
    return {
        "retrieval_recall_at_k": retrieval_recall_at_k,
        "k": k,
        "retrieval_evaluated_count": len(recall_scores),
        "citation_validity_rate": _safe_div(valid_citations, total_citations),
        "valid_citations": valid_citations,
        "total_citations": total_citations,
    }


def score_abstention(observations: Sequence[ScenarioObservation]) -> dict[str, Any]:
    total = len(observations)
    abstained = 0
    expected_abs_total = 0
    expected_abs_hits = 0

    for obs in observations:
        resp = obs.investigation_response or {}
        is_abstained = resp.get("status") == "insufficient_evidence"
        if is_abstained:
            abstained += 1
        if obs.expected_abstention:
            expected_abs_total += 1
            if is_abstained and not (resp.get("hypotheses") or []):
                expected_abs_hits += 1

    return {
        "abstention_rate": _safe_div(abstained, total),
        "expected_abstention_accuracy": _safe_div(expected_abs_hits, expected_abs_total),
        "abstention_count": abstained,
        "total_scenarios": total,
        "expected_abstention_hits": expected_abs_hits,
        "expected_abstention_count": expected_abs_total,
    }


def score_latency_and_cost(
    observations: Sequence[ScenarioObservation],
    *,
    provider_mode: str = "fixture",
) -> dict[str, Any]:
    latencies = sorted(float(o.latency_ms) for o in observations if o.latency_ms is not None)
    latency_mean = round(sum(latencies) / len(latencies), 3) if latencies else None
    latency_p50 = _percentile(latencies, 0.50)
    latency_p95 = _percentile(latencies, 0.95)

    known_input_tokens = [o.input_tokens for o in observations if o.input_tokens is not None]
    known_output_tokens = [o.output_tokens for o in observations if o.output_tokens is not None]
    input_tokens_total = sum(known_input_tokens) if known_input_tokens else None
    output_tokens_total = sum(known_output_tokens) if known_output_tokens else None

    sources = {o.cost_source for o in observations}
    invalid_sources = sources - VALID_COST_SOURCES
    if invalid_sources:
        raise ValueError(f"Invalid cost_source values: {sorted(invalid_sources)}")

    if provider_mode == "fixture":
        cost_status = "fixture_zero_cost"
        cost_usd_total: float | None = 0.0
    else:
        known_costs = [float(o.cost_usd) for o in observations if o.cost_usd is not None]
        if not known_costs or "unknown" in sources:
            cost_status = "unknown"
            cost_usd_total = round(sum(known_costs), 6) if known_costs else None
        elif "estimated" in sources:
            cost_status = "estimated"
            cost_usd_total = round(sum(known_costs), 6)
        else:
            cost_status = "billed"
            cost_usd_total = round(sum(known_costs), 6)

    return {
        "latency_ms_mean": latency_mean,
        "latency_ms_p50": latency_p50,
        "latency_ms_p95": latency_p95,
        "latency_samples": len(latencies),
        "input_tokens_total": input_tokens_total,
        "output_tokens_total": output_tokens_total,
        "cost_usd_total": cost_usd_total,
        "cost_status": cost_status,
        "cost_is_billed": 1 if cost_status == "billed" else 0,
        "cost_is_estimated": 1 if cost_status == "estimated" else 0,
        "cost_is_unknown": 1 if cost_status == "unknown" else 0,
    }


def compute_all_metrics(
    observations: Sequence[ScenarioObservation],
    *,
    provider_mode: str = "fixture",
    retrieval_k: int = 5,
) -> dict[str, Any]:
    detection = score_incident_detection(observations)
    root_cause = score_root_cause(observations)
    retrieval = score_retrieval_and_citations(observations, k=retrieval_k)
    abstention = score_abstention(observations)
    perf = score_latency_and_cost(observations, provider_mode=provider_mode)

    metrics: dict[str, float | int | None] = {
        "incident_detection_recall": detection["recall"],
        "incident_detection_fpr": detection["false_positive_rate"],
        "root_cause_top1_accuracy": root_cause["top1_accuracy"],
        "root_cause_recall_at_3": root_cause["recall_at_3"],
        f"retrieval_recall_at_{retrieval_k}": retrieval["retrieval_recall_at_k"],
        "citation_validity_rate": retrieval["citation_validity_rate"],
        "abstention_rate": abstention["abstention_rate"],
        "expected_abstention_accuracy": abstention["expected_abstention_accuracy"],
        "latency_ms_mean": perf["latency_ms_mean"],
        "latency_ms_p50": perf["latency_ms_p50"],
        "latency_ms_p95": perf["latency_ms_p95"],
        "input_tokens_total": perf["input_tokens_total"],
        "output_tokens_total": perf["output_tokens_total"],
        "cost_usd_total": perf["cost_usd_total"],
        "cost_is_billed": perf["cost_is_billed"],
        "cost_is_estimated": perf["cost_is_estimated"],
        "cost_is_unknown": perf["cost_is_unknown"],
    }

    denominators: dict[str, int] = {
        "total_scenarios": len(observations),
        "positive_scenarios": detection["positive_scenarios"],
        "negative_scenarios": detection["negative_scenarios"],
        "root_cause_evaluated": root_cause["evaluated_count"],
        "retrieval_evaluated": retrieval["retrieval_evaluated_count"],
        "total_citations": retrieval["total_citations"],
        "expected_abstention_scenarios": abstention["expected_abstention_count"],
        "latency_samples": perf["latency_samples"],
    }

    return {
        "metrics": metrics,
        "denominators": denominators,
        "cost_report": {
            "provider_mode": provider_mode,
            "cost_status": perf["cost_status"],
            "cost_usd_total": perf["cost_usd_total"],
            "input_tokens_total": perf["input_tokens_total"],
            "output_tokens_total": perf["output_tokens_total"],
        },
    }
