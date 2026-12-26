"""Evaluation scorers for detection, root-cause, retrieval, citations, abstention, latency, and cost."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Sequence

VALID_COST_SOURCES = frozenset({"fixture_zero_cost", "estimated", "billed", "reported", "unknown"})
VALID_TOKEN_SOURCES = frozenset({"fixture_zero_tokens", "estimated", "reported", "unknown"})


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
    detection_time_ms: float | None = None
    recovery_time_ms: float | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    embedding_tokens: int | None = None
    token_source: str = "unknown"
    cost_usd: float | None = None
    generation_cost_usd: float | None = None
    embedding_cost_usd: float | None = None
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


def _timing_stats(values: Sequence[float]) -> dict[str, float | int | None]:
    sorted_vals = sorted(float(v) for v in values)
    mean_val = round(sum(sorted_vals) / len(sorted_vals), 3) if sorted_vals else None
    return {
        "mean": mean_val,
        "p50": _percentile(sorted_vals, 0.50),
        "p95": _percentile(sorted_vals, 0.95),
        "samples": len(sorted_vals),
    }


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
    det_times = _timing_stats(
        [o.detection_time_ms for o in observations if o.detection_time_ms is not None]
    )
    rec_times = _timing_stats(
        [o.recovery_time_ms for o in observations if o.recovery_time_ms is not None]
    )

    return {
        "precision": _safe_div(tp, tp + fp),
        "recall": _safe_div(tp, positives),
        "false_positive_rate": _safe_div(fp, negatives),
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "positive_scenarios": positives,
        "negative_scenarios": negatives,
        "detection_time_ms_mean": det_times["mean"],
        "detection_time_ms_p50": det_times["p50"],
        "detection_time_ms_p95": det_times["p95"],
        "detection_time_samples": det_times["samples"],
        "recovery_time_ms_mean": rec_times["mean"],
        "recovery_time_ms_p50": rec_times["p50"],
        "recovery_time_ms_p95": rec_times["p95"],
        "recovery_time_samples": rec_times["samples"],
    }


_CAUSE_CATEGORY_ALIASES: dict[str, str] = {
    "dependency_outage": "dependency_outage",
    "dependency_unavailability": "dependency_outage",
    "dependency_unavailable": "dependency_outage",
    "dependency_degradation": "dependency_outage",
    "payment_dependency_unavailability": "dependency_outage",
    "payment_dependency_unavailable": "dependency_outage",
    "service_unavailability": "dependency_outage",
    "external_dependency_outage": "dependency_outage",
    "latency_degradation": "latency_degradation",
    "latency_spike": "latency_degradation",
    "high_latency": "latency_degradation",
    "inventory_latency": "latency_degradation",
    "database_connectivity": "database_connectivity",
    "database_error": "database_connectivity",
    "db_connection_error": "database_connectivity",
    "database_connectivity_failure": "database_connectivity",
    "db_error": "database_connectivity",
    "pool_contention": "pool_contention",
    "connection_pool_exhaustion": "pool_contention",
    "connection_pool_contention": "pool_contention",
    "connection_pool_timeout": "pool_contention",
    "resource_exhaustion": "pool_contention",
    "cache_failure": "cache_failure",
    "cache_unavailable": "cache_failure",
    "auth_cache_failure": "cache_failure",
    "auth_cache_issue": "cache_failure",
    "auth_failure": "auth_failure",
    "auth_outage": "auth_failure",
    "authentication_failure": "auth_failure",
    "auth_unavailable": "auth_failure",
    "gateway_error": "gateway_error",
    "gateway_502": "gateway_error",
    "gateway_timeout": "gateway_error",
    "gateway_failure": "gateway_error",
    "transient_fault": "transient_fault",
}


def normalize_cause_category(raw: Any) -> str:
    """Normalize snake_case model cause categories to canonical evaluation labels."""
    key = str(raw or "").strip().lower().replace("-", "_").replace(" ", "_")
    return _CAUSE_CATEGORY_ALIASES.get(key, key)


def _normalize_service_slug(raw: Any) -> str:
    slug = str(raw or "").strip().lower()
    return slug[4:] if slug.startswith("sim-") else slug


def _hypothesis_matches(
    hypothesis: dict[str, Any],
    expected_cause: str | None,
    expected_service: str | None,
) -> bool:
    cause_ok = True if expected_cause is None else (
        normalize_cause_category(hypothesis.get("cause_category"))
        == normalize_cause_category(expected_cause)
    )
    service_ok = True if expected_service is None else (
        _normalize_service_slug(hypothesis.get("affected_service"))
        == _normalize_service_slug(expected_service)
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


_TOKEN_RE = __import__("re").compile(r"[a-z0-9]{3,}")
_STOPWORDS = frozenset({
    "the", "and", "for", "with", "from", "that", "this", "was", "were", "are",
    "has", "have", "not", "but", "into", "during", "when", "where", "which",
    "service", "incident", "window", "error", "errors", "failed", "failure",
})
_SERVICE_SLUGS = frozenset({"gateway", "order", "inventory", "payment", "auth"})
_FAILURE_CLAIM_TERMS = frozenset({
    "outage", "unavailable", "503", "502", "500", "timeout", "latency",
    "pool", "contention", "database", "connectivity", "cache", "breached",
})


def _claim_tokens(text: str) -> set[str]:
    return {t for t in _TOKEN_RE.findall((text or "").lower()) if t not in _STOPWORDS}


def _evidence_substantively_supports_claim(
    entry: dict[str, Any] | None,
    claim_text: str,
) -> bool:
    if entry is None:
        return False
    if "excerpt" not in entry:
        return True
    excerpt = str(entry.get("excerpt") or "").strip()
    if len(excerpt) < 8:
        return False
    claim_toks = _claim_tokens(claim_text)
    if not claim_toks:
        return True
    ev_text = f"{excerpt} {entry.get('source_ref') or ''}".lower()
    ev_toks = _claim_tokens(ev_text)

    # Reject purely healthy INFO log entries cited for failure/latency claims
    kind = str(entry.get("kind") or "").lower()
    if kind == "log_event" and " info " in f" {ev_text} ":
        if claim_toks.intersection(_FAILURE_CLAIM_TERMS) and not ev_toks.intersection(_FAILURE_CLAIM_TERMS):
            if "duration_ms=" not in ev_text:
                return False

    # If claim names a specific service and evidence is a log_event/detector_window,
    # require the evidence to mention at least one claimed service slug.
    claimed_services = claim_toks.intersection(_SERVICE_SLUGS)
    if claimed_services and kind in ("log_event", "detector_window"):
        if not any(svc in ev_text for svc in claimed_services):
            return False

    matched = {
        t for t in claim_toks
        if t in ev_toks or (len(t) >= 5 and t[:5] in ev_text)
    }
    min_required = 1 if len(claim_toks) <= 2 else 2
    return len(matched) >= min_required


def _has_nonempty_excerpt(entry: dict[str, Any] | None) -> bool:
    if entry is None:
        return False
    return "excerpt" not in entry or bool(str(entry.get("excerpt") or "").strip())


def score_retrieval_and_citations(
    observations: Sequence[ScenarioObservation],
    *,
    k: int = 5,
) -> dict[str, Any]:
    if k <= 0:
        raise ValueError("k must be positive")

    recall_scores: list[float] = []
    precision_scores: list[float] = []
    mrr_scores: list[float] = []
    total_citations = 0
    valid_citations = 0

    total_evidence_items = 0
    substantively_supported_items = 0
    independently_supported_items = 0
    total_hypotheses = 0
    unsupported_hypotheses = 0

    for obs in observations:
        expected_docs = set(obs.expected_relevant_doc_ids)
        if expected_docs:
            top_k = list(obs.retrieved_doc_ids[:k])
            top_k_docs = set(top_k)
            hits = len(expected_docs.intersection(top_k_docs))
            recall_scores.append(hits / len(expected_docs))
            precision_scores.append(hits / len(top_k) if top_k else 0.0)
            rr = 0.0
            for idx, doc_id in enumerate(top_k, start=1):
                if doc_id in expected_docs:
                    rr = 1.0 / idx
                    break
            mrr_scores.append(rr)

        resp = obs.investigation_response or {}
        registry = resp.get("evidence_registry") or []
        valid_ids: set[str] = set()
        registry_by_id: dict[str, dict[str, Any]] = {}
        for entry in registry:
            if not isinstance(entry, dict) or not entry.get("local_id"):
                continue
            eid = str(entry["local_id"])
            valid_ids.add(eid)
            registry_by_id[eid] = entry

        for observation in resp.get("observations") or []:
            if not isinstance(observation, dict):
                continue
            total_evidence_items += 1
            eids = [str(eid) for eid in (observation.get("evidence_ids") or [])]
            for eid in eids:
                total_citations += 1
                if eid in valid_ids:
                    valid_citations += 1
            claim_text = str(observation.get("statement") or "")
            if eids and all(_has_nonempty_excerpt(registry_by_id.get(eid)) for eid in eids):
                substantively_supported_items += 1
            if eids and all(
                _evidence_substantively_supports_claim(registry_by_id.get(eid), claim_text)
                for eid in eids
            ):
                independently_supported_items += 1

        for hyp in resp.get("hypotheses") or []:
            if not isinstance(hyp, dict):
                continue
            total_evidence_items += 1
            total_hypotheses += 1
            supporting = [str(eid) for eid in (hyp.get("supporting_evidence") or [])]
            contradicting = [str(eid) for eid in (hyp.get("contradicting_evidence") or [])]
            for eid in supporting + contradicting:
                total_citations += 1
                if eid in valid_ids:
                    valid_citations += 1

            has_invalid = any(eid not in valid_ids for eid in supporting + contradicting)
            hyp_claim = " ".join(
                str(hyp.get(f) or "")
                for f in ("summary", "affected_service", "cause_category")
            )
            if not supporting or has_invalid:
                unsupported_hypotheses += 1
            else:
                if all(_has_nonempty_excerpt(registry_by_id.get(eid)) for eid in supporting):
                    substantively_supported_items += 1
                if all(
                    _evidence_substantively_supports_claim(registry_by_id.get(eid), hyp_claim)
                    for eid in supporting
                ):
                    independently_supported_items += 1

    retrieval_recall_at_k = (
        round(sum(recall_scores) / len(recall_scores), 6) if recall_scores else None
    )
    retrieval_precision_at_k = (
        round(sum(precision_scores) / len(precision_scores), 6) if precision_scores else None
    )
    retrieval_mrr = round(sum(mrr_scores) / len(mrr_scores), 6) if mrr_scores else None

    return {
        "retrieval_recall_at_k": retrieval_recall_at_k,
        "retrieval_precision_at_k": retrieval_precision_at_k,
        "retrieval_mrr": retrieval_mrr,
        "k": k,
        "retrieval_evaluated_count": len(recall_scores),
        "citation_validity_rate": _safe_div(valid_citations, total_citations),
        "valid_citations": valid_citations,
        "total_citations": total_citations,
        "substantive_evidence_support_rate": _safe_div(
            substantively_supported_items, total_evidence_items
        ),
        "independent_evidence_support_rate": _safe_div(
            independently_supported_items, total_evidence_items
        ),
        "substantively_supported_items": substantively_supported_items,
        "independently_supported_items": independently_supported_items,
        "total_evidence_items": total_evidence_items,
        "unsupported_hypothesis_count": unsupported_hypotheses,
        "total_hypotheses": total_hypotheses,
        "unsupported_hypothesis_rate": _safe_div(unsupported_hypotheses, total_hypotheses),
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


def _resolve_cost_for_observation(obs: ScenarioObservation) -> tuple[float | None, float | None, float | None]:
    gen = float(obs.generation_cost_usd) if obs.generation_cost_usd is not None else None
    emb = float(obs.embedding_cost_usd) if obs.embedding_cost_usd is not None else None
    if obs.cost_usd is not None:
        total = float(obs.cost_usd)
    elif gen is not None or emb is not None:
        total = (gen or 0.0) + (emb or 0.0)
    else:
        total = None
    return total, gen, emb


def score_latency_and_cost(
    observations: Sequence[ScenarioObservation],
    *,
    provider_mode: str = "fixture",
) -> dict[str, Any]:
    lat_stats = _timing_stats([o.latency_ms for o in observations if o.latency_ms is not None])

    token_sources = {o.token_source for o in observations}
    invalid_token_sources = token_sources - VALID_TOKEN_SOURCES
    if invalid_token_sources:
        raise ValueError(f"Invalid token_source values: {sorted(invalid_token_sources)}")

    sources = {o.cost_source for o in observations}
    invalid_sources = sources - VALID_COST_SOURCES
    if invalid_sources:
        raise ValueError(f"Invalid cost_source values: {sorted(invalid_sources)}")

    if provider_mode == "fixture":
        input_tokens_total: int | None = sum(o.input_tokens or 0 for o in observations)
        output_tokens_total: int | None = sum(o.output_tokens or 0 for o in observations)
        embedding_tokens_total: int | None = sum(o.embedding_tokens or 0 for o in observations)
        total_tokens: int | None = (
            (input_tokens_total or 0) + (output_tokens_total or 0) + (embedding_tokens_total or 0)
        )
        token_usage_status = "fixture_zero_tokens"
        cost_status = "fixture_zero_cost"
        cost_usd_total: float | None = 0.0
        generation_cost_usd_total: float | None = 0.0
        embedding_cost_usd_total: float | None = 0.0
    else:
        known_in = [o.input_tokens for o in observations if o.input_tokens is not None]
        known_out = [o.output_tokens for o in observations if o.output_tokens is not None]
        known_emb = [o.embedding_tokens for o in observations if o.embedding_tokens is not None]

        input_tokens_total = sum(known_in) if known_in else None
        output_tokens_total = sum(known_out) if known_out else None
        embedding_tokens_total = sum(known_emb) if known_emb else None
        if input_tokens_total is not None or output_tokens_total is not None or embedding_tokens_total is not None:
            total_tokens = (input_tokens_total or 0) + (output_tokens_total or 0) + (embedding_tokens_total or 0)
        else:
            total_tokens = None

        if not observations or (not known_in and not known_out and not known_emb):
            token_usage_status = "unknown"
        elif "unknown" in token_sources:
            token_usage_status = "unknown"
        elif "estimated" in token_sources:
            token_usage_status = "estimated"
        else:
            token_usage_status = "reported"

        resolved_costs = [_resolve_cost_for_observation(o) for o in observations]
        known_totals = [c[0] for c in resolved_costs if c[0] is not None]
        known_gens = [c[1] for c in resolved_costs if c[1] is not None]
        known_embs = [c[2] for c in resolved_costs if c[2] is not None]

        cost_usd_total = round(sum(known_totals), 6) if known_totals else None
        generation_cost_usd_total = round(sum(known_gens), 6) if known_gens else None
        embedding_cost_usd_total = round(sum(known_embs), 6) if known_embs else None

        if not known_totals or "unknown" in sources or len(known_totals) < len(observations):
            cost_status = "unknown"
        elif "estimated" in sources:
            cost_status = "estimated"
        elif "reported" in sources:
            cost_status = "reported"
        else:
            cost_status = "billed"

    return {
        "latency_ms_mean": lat_stats["mean"],
        "latency_ms_p50": lat_stats["p50"],
        "latency_ms_p95": lat_stats["p95"],
        "latency_samples": lat_stats["samples"],
        "input_tokens_total": input_tokens_total,
        "output_tokens_total": output_tokens_total,
        "embedding_tokens_total": embedding_tokens_total,
        "total_tokens": total_tokens,
        "token_usage_status": token_usage_status,
        "cost_usd_total": cost_usd_total,
        "generation_cost_usd_total": generation_cost_usd_total,
        "embedding_cost_usd_total": embedding_cost_usd_total,
        "cost_status": cost_status,
        "cost_is_billed": 1 if cost_status in {"billed", "reported"} else 0,
        "cost_is_reported": 1 if cost_status in {"billed", "reported"} else 0,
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
        "incident_detection_precision": detection["precision"],
        "incident_detection_recall": detection["recall"],
        "incident_detection_fpr": detection["false_positive_rate"],
        "detection_time_ms_mean": detection["detection_time_ms_mean"],
        "detection_time_ms_p50": detection["detection_time_ms_p50"],
        "detection_time_ms_p95": detection["detection_time_ms_p95"],
        "recovery_time_ms_mean": detection["recovery_time_ms_mean"],
        "recovery_time_ms_p50": detection["recovery_time_ms_p50"],
        "recovery_time_ms_p95": detection["recovery_time_ms_p95"],
        "root_cause_top1_accuracy": root_cause["top1_accuracy"],
        "root_cause_recall_at_3": root_cause["recall_at_3"],
        f"retrieval_recall_at_{retrieval_k}": retrieval["retrieval_recall_at_k"],
        f"retrieval_precision_at_{retrieval_k}": retrieval["retrieval_precision_at_k"],
        "retrieval_mrr": retrieval["retrieval_mrr"],
        "citation_validity_rate": retrieval["citation_validity_rate"],
        "substantive_evidence_support_rate": retrieval["substantive_evidence_support_rate"],
        "independent_evidence_support_rate": retrieval["independent_evidence_support_rate"],
        "unsupported_hypothesis_rate": retrieval["unsupported_hypothesis_rate"],
        "abstention_rate": abstention["abstention_rate"],
        "expected_abstention_accuracy": abstention["expected_abstention_accuracy"],
        "latency_ms_mean": perf["latency_ms_mean"],
        "latency_ms_p50": perf["latency_ms_p50"],
        "latency_ms_p95": perf["latency_ms_p95"],
        "input_tokens_total": perf["input_tokens_total"],
        "output_tokens_total": perf["output_tokens_total"],
        "embedding_tokens_total": perf["embedding_tokens_total"],
        "total_tokens": perf["total_tokens"],
        "cost_usd_total": perf["cost_usd_total"],
        "generation_cost_usd_total": perf["generation_cost_usd_total"],
        "embedding_cost_usd_total": perf["embedding_cost_usd_total"],
        "cost_is_billed": perf["cost_is_billed"],
        "cost_is_reported": perf["cost_is_reported"],
        "cost_is_estimated": perf["cost_is_estimated"],
        "cost_is_unknown": perf["cost_is_unknown"],
    }

    denominators: dict[str, int] = {
        "total_scenarios": len(observations),
        "positive_scenarios": detection["positive_scenarios"],
        "negative_scenarios": detection["negative_scenarios"],
        "detection_time_samples": detection["detection_time_samples"],
        "recovery_time_samples": detection["recovery_time_samples"],
        "root_cause_evaluated": root_cause["evaluated_count"],
        "retrieval_evaluated": retrieval["retrieval_evaluated_count"],
        "total_citations": retrieval["total_citations"],
        "total_evidence_items": retrieval["total_evidence_items"],
        "total_hypotheses": retrieval["total_hypotheses"],
        "unsupported_hypothesis_count": retrieval["unsupported_hypothesis_count"],
        "expected_abstention_scenarios": abstention["expected_abstention_count"],
        "latency_samples": perf["latency_samples"],
    }

    return {
        "metrics": metrics,
        "denominators": denominators,
        "cost_report": {
            "provider_mode": provider_mode,
            "cost_status": perf["cost_status"],
            "token_usage_status": perf["token_usage_status"],
            "cost_usd_total": perf["cost_usd_total"],
            "generation_cost_usd_total": perf["generation_cost_usd_total"],
            "embedding_cost_usd_total": perf["embedding_cost_usd_total"],
            "input_tokens_total": perf["input_tokens_total"],
            "output_tokens_total": perf["output_tokens_total"],
            "embedding_tokens_total": perf["embedding_tokens_total"],
            "total_tokens": perf["total_tokens"],
        },
    }
