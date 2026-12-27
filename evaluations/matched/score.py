"""Pure scoring, Wilson intervals, exact McNemar comparisons, and Markdown reporting."""

from __future__ import annotations

import json
import math
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

from evaluations.matched import SERVICE_SHORT_TO_CANON, STRATEGIES
from evaluations.matched.schema import ExpectedCause, MatchedCase, MatchedDataset

Z_95 = 1.959963984540054
TELEMETRY_KINDS: frozenset[str] = frozenset(
    {"log_event", "trace", "metric_series", "detector_window", "error_group"}
)


def wilson_ci_95(k: int, n: int) -> tuple[float, float] | None:
    """Return the exact Wilson 95% confidence interval (low, high) for k/n."""
    if n <= 0:
        return None
    p = k / n
    z2 = Z_95 * Z_95
    denom = 1.0 + z2 / n
    center = (p + z2 / (2.0 * n)) / denom
    half = (Z_95 * math.sqrt((p * (1.0 - p) + z2 / (4.0 * n)) / n)) / denom
    low = max(0.0, center - half)
    high = min(1.0, center + half)
    return (round(low, 6), round(high, 6))


def rate_entry(k: int, n: int) -> dict[str, Any]:
    return {
        "k": k,
        "n": n,
        "value": round(k / n, 6) if n > 0 else None,
        "ci95": wilson_ci_95(k, n),
    }


def mcnemar_exact(b: int, c: int) -> dict[str, Any]:
    """Two-sided exact McNemar test over discordant pairs (b: A right/B wrong, c: A wrong/B right)."""
    n = b + c
    if n == 0:
        return {"b": b, "c": c, "n_discordant": 0, "p_value": 1.0}
    m = min(b, c)
    # Use log-space / scaled sum to avoid float overflow for large n.
    if n <= 1000:
        tail = sum(math.comb(n, i) for i in range(0, m + 1)) / (2.0 ** n)
    else:
        log2_n = n * math.log(2.0)
        tail = sum(
            math.exp(math.lgamma(n + 1) - math.lgamma(i + 1) - math.lgamma(n - i + 1) - log2_n)
            for i in range(0, m + 1)
        )
    return {"b": b, "c": c, "n_discordant": n, "p_value": round(min(1.0, 2.0 * tail), 6)}


def _norm_service(raw: Any) -> str:
    key = str(raw or "").strip().lower()
    return SERVICE_SHORT_TO_CANON.get(key, key)


def _norm_category(raw: Any) -> str:
    return str(raw or "").strip().lower().replace("-", "_").replace(" ", "_")


def _percentile(values: Sequence[float], pct: float) -> float | None:
    if not values:
        return None
    s = sorted(float(v) for v in values)
    if len(s) == 1:
        return round(s[0], 3)
    rank = (len(s) - 1) * pct
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return round(s[lo], 3)
    w = rank - lo
    return round(s[lo] * (1.0 - w) + s[hi] * w, 3)


def _cause_variants(cause: ExpectedCause) -> list[tuple[str, str]]:
    variants = [(_norm_category(cause.category), _norm_service(cause.service))]
    for alt in cause.accepted:
        variants.append((_norm_category(alt["category"]), _norm_service(alt["service"])))
    return variants


def _hyp_matches_cause(hyp: dict[str, Any], cause: ExpectedCause) -> bool:
    h_cat = _norm_category(hyp.get("cause_category"))
    h_svc = _norm_service(hyp.get("affected_service"))
    return (h_cat, h_svc) in _cause_variants(cause)


def _hyp_matches_service(hyp: dict[str, Any], cause: ExpectedCause) -> bool:
    h_svc = _norm_service(hyp.get("affected_service"))
    return h_svc in {svc for _, svc in _cause_variants(cause)}


def _hyp_matches_category(hyp: dict[str, Any], cause: ExpectedCause) -> bool:
    h_cat = _norm_category(hyp.get("cause_category"))
    return h_cat in {cat for cat, _ in _cause_variants(cause)}


def _sorted_hypotheses(resp: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(resp, dict):
        return []
    hyps = [h for h in (resp.get("hypotheses") or []) if isinstance(h, dict)]
    return sorted(hyps, key=lambda h: int(h.get("rank", 999)))


def _is_abstained(resp: dict[str, Any] | None) -> bool:
    if not isinstance(resp, dict):
        return False
    return resp.get("status") == "insufficient_evidence" and not _sorted_hypotheses(resp)


def _doc_matches(source_ref: str, target_doc: str) -> bool:
    ref = source_ref.split(":")[0].strip().lower()
    tgt = target_doc.strip().lower()
    return ref == tgt or ref.endswith("/" + tgt) or tgt.endswith("/" + ref) or (tgt in ref)


def _extract_knowledge_refs(resp: dict[str, Any] | None) -> list[str]:
    if not isinstance(resp, dict):
        return []
    refs: list[str] = []
    seen: set[str] = set()
    for entry in resp.get("evidence_registry") or []:
        if not isinstance(entry, dict) or entry.get("kind") != "knowledge_chunk":
            continue
        ref = str(entry.get("source_ref") or "").split(":")[0].strip()
        if ref and ref not in seen:
            seen.add(ref)
            refs.append(ref)
    return refs


def _leading_has_service_and_telemetry(resp: dict[str, Any] | None) -> bool:
    hyps = _sorted_hypotheses(resp)
    if not hyps or not isinstance(resp, dict):
        return False
    lead = hyps[0]
    named = _norm_service(lead.get("affected_service"))
    short = named.removeprefix("sim-")
    registry = {
        str(e["local_id"]): e
        for e in (resp.get("evidence_registry") or [])
        if isinstance(e, dict) and e.get("local_id")
    }
    cited = [str(eid) for eid in (lead.get("supporting_evidence") or [])]
    has_telemetry = False
    mentions_service = False
    for eid in cited:
        entry = registry.get(eid)
        if not entry:
            continue
        kind = str(entry.get("kind") or "")
        if kind in TELEMETRY_KINDS:
            has_telemetry = True
        text = f"{entry.get('source_ref') or ''} {entry.get('excerpt') or ''}".lower()
        if named in text or (short and short in text):
            mentions_service = True
    return has_telemetry and mentions_service


def _score_citations(resp: dict[str, Any] | None) -> tuple[int, int]:
    if not isinstance(resp, dict):
        return (0, 0)
    valid_ids = {
        str(e["local_id"])
        for e in (resp.get("evidence_registry") or [])
        if isinstance(e, dict) and e.get("local_id")
    }
    valid = 0
    total = 0
    for obs in resp.get("observations") or []:
        if isinstance(obs, dict):
            for eid in obs.get("evidence_ids") or []:
                total += 1
                if str(eid) in valid_ids:
                    valid += 1
    for hyp in resp.get("hypotheses") or []:
        if isinstance(hyp, dict):
            for eid in (hyp.get("supporting_evidence") or []) + (hyp.get("contradicting_evidence") or []):
                total += 1
                if str(eid) in valid_ids:
                    valid += 1
    return (valid, total)


def score_detection(cases_by_id: dict[str, MatchedCase], records: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Compute case-level detector precision, recall, FPR, and latency."""
    seen: dict[str, dict[str, Any]] = {}
    for rec in records:
        cid = str(rec["case_id"])
        if cid not in seen:
            seen[cid] = rec
    tp = fp = tn = fn = 0
    latencies: list[float] = []
    undetected_positives: list[str] = []
    for cid, case in sorted(cases_by_id.items()):
        rec = seen.get(cid)
        if rec is None:
            continue
        det = bool(rec.get("detected"))
        if case.expected.incident and det:
            tp += 1
            if rec.get("detection_latency_ms") is not None:
                latencies.append(float(rec["detection_latency_ms"]))
        elif case.expected.incident and not det:
            fn += 1
            undetected_positives.append(cid)
        elif not case.expected.incident and det:
            fp += 1
        else:
            tn += 1
    return {
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "precision": rate_entry(tp, tp + fp),
        "recall": rate_entry(tp, tp + fn),
        "false_positive_rate": rate_entry(fp, fp + tn),
        "detection_latency_median_ms": _percentile(latencies, 0.50),
        "detection_latency_p95_ms": _percentile(latencies, 0.95),
        "detection_latency_samples": len(latencies),
        "undetected_positive_cases": undetected_positives,
    }


def _evaluate_record_for_rca(rec: dict[str, Any], case: MatchedCase) -> dict[str, Any]:
    outcome = rec.get("outcome", "unknown")
    resp = rec.get("response") if outcome == "succeeded" else None
    hyps = _sorted_hypotheses(resp)
    causes = case.expected.causes
    top1 = bool(hyps and any(_hyp_matches_cause(hyps[0], c) for c in causes))
    top1_svc = bool(hyps and any(_hyp_matches_service(hyps[0], c) for c in causes))
    top1_cat = bool(hyps and any(_hyp_matches_category(hyps[0], c) for c in causes))
    r3 = bool(any(_hyp_matches_cause(h, c) for h in hyps[:3] for c in causes))
    r5 = bool(any(_hyp_matches_cause(h, c) for h in hyps[:5] for c in causes))
    covered = sum(1 for c in causes if any(_hyp_matches_cause(h, c) for h in hyps))
    compound_cov = (covered / len(causes)) if causes else None
    return {
        "top1": top1,
        "top1_svc": top1_svc,
        "top1_cat": top1_cat,
        "recall_at_3": r3,
        "recall_at_5": r5,
        "compound_coverage": compound_cov,
        "abstained": _is_abstained(resp),
        "lead_service_telemetry": _leading_has_service_and_telemetry(resp),
    }


def score_strategy(
    strategy: str,
    dataset: MatchedDataset,
    records: Sequence[dict[str, Any]],
) -> tuple[dict[str, Any], dict[str, bool]]:
    """Score one strategy; returns (summary_dict, per_case_top1_map)."""
    cases_by_id = {c.case_id: c for c in dataset.cases}
    by_case: dict[str, dict[str, Any]] = {}
    for rec in records:
        if rec.get("strategy") == strategy:
            by_case[str(rec["case_id"])] = rec

    total_cases = 0
    succeeded = 0
    failed_cases: list[str] = []
    unknown_cases: list[str] = []
    undetected_cases: list[str] = []

    rca_n = top1_k = svc_k = cat_k = r3_k = r5_k = 0
    compound_covs: list[float] = []
    abs_exp_n = abs_correct_k = 0
    abs_inc_n = abs_incorrect_k = 0
    cit_valid = cit_total = 0
    lead_tel_n = lead_tel_k = 0
    ret_recalls: list[float] = []
    ret_mrrs: list[float] = []

    latencies: list[float] = []
    tool_calls_total = 0
    generations_total = 0
    in_tokens_total = 0
    out_tokens_total = 0
    emb_tokens_total = 0
    total_tokens_total = 0
    cost_total = 0.0
    cost_known_all = True

    by_category: dict[str, list[bool]] = defaultdict(list)
    by_difficulty: dict[str, list[bool]] = defaultdict(list)
    per_case_top1: dict[str, bool] = {}

    for case in dataset.cases:
        rec = by_case.get(case.case_id)
        if rec is None:
            continue
        total_cases += 1
        outcome = str(rec.get("outcome") or "unknown")
        if outcome == "succeeded":
            succeeded += 1
        elif outcome == "unknown":
            unknown_cases.append(case.case_id)
        else:
            failed_cases.append(case.case_id)
        if case.expected.incident and not rec.get("detected"):
            undetected_cases.append(case.case_id)

        if rec.get("wall_ms") is not None:
            latencies.append(float(rec["wall_ms"]))
        tool_calls_total += int(rec.get("tool_calls") or 0)
        generations_total += int(rec.get("generations") or 0)
        in_tok = int(rec.get("input_tokens") or 0)
        out_tok = int(rec.get("output_tokens") or 0)
        emb_tok = int(rec.get("embedding_tokens") or 0)
        tot_tok = int(rec.get("total_tokens") if rec.get("total_tokens") is not None else in_tok + out_tok)
        in_tokens_total += in_tok
        out_tokens_total += out_tok
        emb_tokens_total += emb_tok
        total_tokens_total += tot_tok
        if rec.get("cost_usd") is not None:
            cost_total += float(rec["cost_usd"])
        elif rec.get("settled_cost_usd") is not None:
            cost_total += float(rec["settled_cost_usd"])
            if outcome == "unknown":
                cost_known_all = False
        else:
            cost_known_all = False

        resp = rec.get("response") if outcome == "succeeded" else None
        ev = _evaluate_record_for_rca(rec, case)

        # Citations & retrieval
        cv, ct = _score_citations(resp)
        cit_valid += cv
        cit_total += ct

        if _sorted_hypotheses(resp):
            lead_tel_n += 1
            if ev["lead_service_telemetry"]:
                lead_tel_k += 1

        if case.relevant_docs:
            k_refs = _extract_knowledge_refs(resp)[:5]
            hits = sum(1 for d in case.relevant_docs if any(_doc_matches(r, d) for r in k_refs))
            ret_recalls.append(hits / len(case.relevant_docs))
            rr = 0.0
            for rank_i, ref in enumerate(k_refs, start=1):
                if any(_doc_matches(ref, d) for d in case.relevant_docs):
                    rr = 1.0 / rank_i
                    break
            ret_mrrs.append(rr)

        # Abstention
        if case.expected.abstain:
            abs_exp_n += 1
            if ev["abstained"]:
                abs_correct_k += 1
        elif case.expected.incident:
            abs_inc_n += 1
            if ev["abstained"]:
                abs_incorrect_k += 1

        # RCA metrics (failed, unknown, and undetected cases remain in denominator)
        if case.expected.incident and case.expected.causes:
            rca_n += 1
            top1_k += int(ev["top1"])
            svc_k += int(ev["top1_svc"])
            cat_k += int(ev["top1_cat"])
            r3_k += int(ev["recall_at_3"])
            r5_k += int(ev["recall_at_5"])
            per_case_top1[case.case_id] = bool(ev["top1"])
            if len(case.expected.causes) > 1 and ev["compound_coverage"] is not None:
                compound_covs.append(ev["compound_coverage"])
            by_category[case.expected.causes[0].category].append(bool(ev["top1"]))
            by_difficulty[case.difficulty].append(bool(ev["top1"]))

    top1_entry = rate_entry(top1_k, rca_n)
    svc_entry = rate_entry(svc_k, rca_n)
    cat_entry = rate_entry(cat_k, rca_n)
    r3_entry = rate_entry(r3_k, rca_n)
    r5_entry = rate_entry(r5_k, rca_n)
    abs_cor_entry = rate_entry(abs_correct_k, abs_exp_n)
    abs_inc_entry = rate_entry(abs_incorrect_k, abs_inc_n)
    cit_entry = rate_entry(cit_valid, cit_total)
    lead_tel_entry = rate_entry(lead_tel_k, lead_tel_n)
    comp_entry = rate_entry(succeeded, total_cases)

    summary: dict[str, Any] = {
        "strategy": strategy,
        "cases": total_cases,
        "rca_cases": rca_n,
        "top1_accuracy": top1_entry["value"],
        "top1_accuracy_detail": top1_entry,
        "service_accuracy": svc_entry["value"],
        "service_accuracy_detail": svc_entry,
        "category_accuracy": cat_entry["value"],
        "category_accuracy_detail": cat_entry,
        "recall_at_3": r3_entry["value"],
        "recall_at_3_detail": r3_entry,
        "recall_at_5": r5_entry["value"],
        "recall_at_5_detail": r5_entry,
        "compound_coverage": round(sum(compound_covs) / len(compound_covs), 6) if compound_covs else None,
        "compound_cases": len(compound_covs),
        "abstention_correct": abs_cor_entry["value"],
        "abstention_correct_detail": abs_cor_entry,
        "abstention_incorrect": abs_inc_entry["value"],
        "abstention_incorrect_detail": abs_inc_entry,
        "citation_validity": cit_entry["value"],
        "citation_validity_detail": cit_entry,
        "leading_service_telemetry_rate": lead_tel_entry["value"],
        "leading_service_telemetry_detail": lead_tel_entry,
        "retrieval_recall_at_5": round(sum(ret_recalls) / len(ret_recalls), 6) if ret_recalls else None,
        "retrieval_mrr": round(sum(ret_mrrs) / len(ret_mrrs), 6) if ret_mrrs else None,
        "retrieval_cases": len(ret_recalls),
        "completion_rate": comp_entry["value"],
        "completion_rate_detail": comp_entry,
        "tool_calls": tool_calls_total,
        "generations": generations_total,
        "input_tokens": in_tokens_total,
        "output_tokens": out_tokens_total,
        "embedding_tokens": emb_tokens_total,
        "tokens": total_tokens_total,
        "total_cost_usd": round(cost_total, 8),
        "cost_complete": cost_known_all,
        "median_latency_ms": _percentile(latencies, 0.50),
        "p95_latency_ms": _percentile(latencies, 0.95),
        "failed_cases": failed_cases,
        "unknown_cases": unknown_cases,
        "undetected_cases": undetected_cases,
        "by_category": {
            cat: rate_entry(sum(vals), len(vals)) for cat, vals in sorted(by_category.items())
        },
        "by_difficulty": {
            diff: rate_entry(sum(vals), len(vals)) for diff, vals in sorted(by_difficulty.items())
        },
    }
    return summary, per_case_top1


def score_results(
    dataset: MatchedDataset,
    records: Sequence[dict[str, Any]],
    *,
    name: str | None = None,
    notes: str = "",
) -> dict[str, Any]:
    """Compute the full matched-comparison summary JSON from dataset + JSONL records."""
    cases_by_id = {c.case_id: c for c in dataset.cases}
    present_strategies = [s for s in STRATEGIES if any(r.get("strategy") == s for r in records)]
    for r in records:
        st = str(r.get("strategy") or "")
        if st and st not in present_strategies:
            present_strategies.append(st)

    strategy_summaries: list[dict[str, Any]] = []
    per_strategy_top1: dict[str, dict[str, bool]] = {}
    for strategy in present_strategies:
        summary, top1_map = score_strategy(strategy, dataset, records)
        strategy_summaries.append(summary)
        per_strategy_top1[strategy] = top1_map

    pairwise: list[dict[str, Any]] = []
    for i, strat_a in enumerate(present_strategies):
        for strat_b in present_strategies[i + 1 :]:
            map_a = per_strategy_top1[strat_a]
            map_b = per_strategy_top1[strat_b]
            shared = sorted(set(map_a.keys()).intersection(map_b.keys()))
            b = sum(1 for cid in shared if map_a[cid] and not map_b[cid])
            c = sum(1 for cid in shared if not map_a[cid] and map_b[cid])
            mc = mcnemar_exact(b, c)
            pairwise.append({"strategy_a": strat_a, "strategy_b": strat_b, "n_paired": len(shared), **mc})

    return {
        "name": name or f"matched-{dataset.split}",
        "created_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "dataset": dataset.dataset_version,
        "split": dataset.split,
        "case_count": len(cases_by_id),
        "notes": notes,
        "detection": score_detection(cases_by_id, records),
        "strategies": strategy_summaries,
        "pairwise_mcnemar_top1": pairwise,
    }


def _fmt_rate(detail: dict[str, Any]) -> str:
    k = detail["k"]
    n = detail["n"]
    if n == 0 or detail["value"] is None:
        return f"n/a ({k}/{n})"
    lo, hi = detail["ci95"]
    return f"{k}/{n} ({detail['value']:.3f}, 95% CI [{lo:.3f}, {hi:.3f}])"


def _fmt_num(val: Any, suffix: str = "") -> str:
    if val is None:
        return "n/a"
    if isinstance(val, float):
        return f"{val:.3f}{suffix}"
    return f"{val}{suffix}"


def render_markdown(summary: dict[str, Any]) -> str:
    """Render a strictly factual Markdown report directly from the scored summary."""
    det = summary["detection"]
    lines: list[str] = [
        f"# Matched Evaluation Report: {summary['name']}",
        "",
        f"- **Dataset:** `{summary['dataset']}` (split `{summary['split']}`, cases `{summary['case_count']}`)",
        f"- **Created at:** `{summary['created_at']}`",
    ]
    if summary.get("notes"):
        lines.append(f"- **Notes:** {summary['notes']}")

    lines.extend(
        [
            "",
            "## Detection",
            "",
            f"- Precision: {_fmt_rate(det['precision'])}",
            f"- Recall: {_fmt_rate(det['recall'])}",
            f"- False-positive rate: {_fmt_rate(det['false_positive_rate'])}",
            f"- Detection latency median / p95: {_fmt_num(det['detection_latency_median_ms'], ' ms')} / {_fmt_num(det['detection_latency_p95_ms'], ' ms')} (samples={det['detection_latency_samples']})",
            f"- Undetected positive cases: {', '.join(det['undetected_positive_cases']) or 'none'}",
            "",
            "## Strategy Comparison",
            "",
            "| Strategy | Cases | Top-1 (cat+svc) | Top-1 Service | Top-1 Category | R@3 | R@5 | Compound Cov | Abstain OK | Abstain Err | Citation Valid | Lead Telemetry | Ret R@5 / MRR | Complete | Cost USD | Latency p50/p95 ms |",
            "| --- | ---: | --- | --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | --- | ---: | --- |",
        ]
    )

    for s in summary["strategies"]:
        lines.append(
            f"| `{s['strategy']}` | {s['cases']} | "
            f"{_fmt_rate(s['top1_accuracy_detail'])} | "
            f"{_fmt_rate(s['service_accuracy_detail'])} | "
            f"{_fmt_rate(s['category_accuracy_detail'])} | "
            f"{_fmt_rate(s['recall_at_3_detail'])} | "
            f"{_fmt_rate(s['recall_at_5_detail'])} | "
            f"{_fmt_num(s['compound_coverage'])} | "
            f"{_fmt_rate(s['abstention_correct_detail'])} | "
            f"{_fmt_rate(s['abstention_incorrect_detail'])} | "
            f"{_fmt_rate(s['citation_validity_detail'])} | "
            f"{_fmt_rate(s['leading_service_telemetry_detail'])} | "
            f"{_fmt_num(s['retrieval_recall_at_5'])} / {_fmt_num(s['retrieval_mrr'])} | "
            f"{_fmt_rate(s['completion_rate_detail'])} | "
            f"${s['total_cost_usd']:.4f} | "
            f"{_fmt_num(s['median_latency_ms'])} / {_fmt_num(s['p95_latency_ms'])} |"
        )

    lines.extend(["", "## Resource Usage", "", "| Strategy | Tool Calls | Generations | Input Tokens | Output Tokens | Embedding Tokens | Total Tokens | Cost Complete |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |"])
    for s in summary["strategies"]:
        lines.append(
            f"| `{s['strategy']}` | {s['tool_calls']} | {s['generations']} | "
            f"{s['input_tokens']} | {s['output_tokens']} | {s['embedding_tokens']} | "
            f"{s['tokens']} | {s['cost_complete']} |"
        )

    if summary["pairwise_mcnemar_top1"]:
        lines.extend(
            [
                "",
                "## Paired Top-1 Comparisons (Exact McNemar)",
                "",
                "| Strategy A | Strategy B | Paired | A only (b) | B only (c) | Exact p | Observed direction |",
                "| --- | --- | ---: | ---: | ---: | ---: | --- |",
            ]
        )
        for p in summary["pairwise_mcnemar_top1"]:
            sa, sb = p["strategy_a"], p["strategy_b"]
            if p["b"] > p["c"]:
                direction = f"{sa} ahead ({p['b']} vs {p['c']}); {sb} worse ({p['c']} vs {p['b']})"
            elif p["c"] > p["b"]:
                direction = f"{sb} ahead ({p['c']} vs {p['b']}); {sa} worse ({p['b']} vs {p['c']})"
            else:
                direction = f"tied ({p['b']} vs {p['c']})"
            lines.append(
                f"| `{sa}` | `{sb}` | {p['n_paired']} | "
                f"{p['b']} | {p['c']} | {p['p_value']:.4f} | {direction} |"
            )

    lines.extend(["", "## Failed, Unknown, and Undetected Cases", ""])
    for s in summary["strategies"]:
        lines.append(
            f"- `{s['strategy']}`: failed={s['failed_cases'] or 'none'}, "
            f"unknown={s['unknown_cases'] or 'none'}, "
            f"undetected={s['undetected_cases'] or 'none'}"
        )

    lines.extend(["", "## Breakdown by Difficulty", ""])
    for s in summary["strategies"]:
        parts = [f"{d}={_fmt_rate(e)}" for d, e in sorted(s["by_difficulty"].items())]
        lines.append(f"- `{s['strategy']}`: " + ("; ".join(parts) if parts else "n/a"))

    lines.extend(["", "## Breakdown by Category", ""])
    for s in summary["strategies"]:
        parts = [f"{c}={_fmt_rate(e)}" for c, e in sorted(s["by_category"].items())]
        lines.append(f"- `{s['strategy']}`: " + ("; ".join(parts) if parts else "n/a"))

    lines.append("")
    return "\n".join(lines)


def write_score_outputs(
    summary: dict[str, Any],
    out_json: Path,
    out_md: Path | None = None,
) -> None:
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    if out_md is not None:
        out_md.parent.mkdir(parents=True, exist_ok=True)
        out_md.write_text(render_markdown(summary) + "\n", encoding="utf-8")
