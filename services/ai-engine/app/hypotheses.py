"""Normalises model hypotheses and tests them against the structured evidence."""

from __future__ import annotations

import re
from typing import Any

from app.causal import CATEGORIES, Facts

_EVIDENCE = re.compile(r"\bE[0-9]+\b")
_CHANGE = {"bad_release", "config_regression"}
# These start at the caller even when a downstream service also fails.
_CALLER_CAUSES = _CHANGE | {"retry_storm", "cache_failure", "infrastructure_failure", "network_degradation"}
_WEAK_KINDS = {"knowledge_chunk", "similar_incident", "causal_analysis"}


def _texts(value: Any, limit: int = 8) -> list[str]:
    return [str(v).strip()[:500] for v in value if str(v).strip()][:limit] if isinstance(value, list) else []


def canonical_service(name: Any, known: set[str]) -> str:
    slug = re.sub(r"[^a-z0-9-]+", "-", str(name or "").lower()).strip("-")
    if slug in known or not slug:
        return slug or "unknown"
    return next((k for k in sorted(known) if k.split("-")[-1] == slug.split("-")[-1]), slug)


def normalise(raw: Any, valid: set[str], known: set[str]) -> tuple[list[dict[str, Any]], int]:
    """Drops citations of evidence that was never collected, and hypotheses left without support."""
    out: list[dict[str, Any]] = []
    dropped = 0
    seen: set[tuple[str, str]] = set()
    for hyp in raw if isinstance(raw, list) else []:
        if not isinstance(hyp, dict) or not str(hyp.get("summary") or "").strip():
            continue
        cited = [str(e) for key in ("supporting_evidence", "contradicting_evidence") for e in hyp.get(key) or []] + _EVIDENCE.findall(str(hyp["summary"]))
        dropped += sum(e not in valid for e in cited)
        support = list(dict.fromkeys(e for e in map(str, hyp.get("supporting_evidence") or []) if e in valid))
        category = str(hyp.get("cause_category") or "").strip().lower()
        category = category if category in CATEGORIES else "unknown"
        service = canonical_service(hyp.get("affected_service"), known)
        if not support or (service, category) in seen:
            continue
        seen.add((service, category))
        out.append({
            "rank": len(out) + 1, "cause_category": category, "affected_service": service,
            "summary": _EVIDENCE.sub(lambda m: m.group(0) if m.group(0) in valid else "", str(hyp["summary"])).strip()[:1200] or "No summary",
            "supporting_evidence": support,
            "contradicting_evidence": list(dict.fromkeys(e for e in map(str, hyp.get("contradicting_evidence") or []) if e in valid and e not in support)),
            "confidence": hyp.get("confidence") if hyp.get("confidence") in {"low", "medium", "high"} else "low",
            "limitations": str(hyp.get("limitations") or "")[:600],
            "verification_steps": _texts(hyp.get("verification_steps"), 6),
            "missing_evidence": _texts(hyp.get("missing_evidence")), "uncertainties": _texts(hyp.get("uncertainties")),
        })
        if len(out) == 5:
            break
    return out, dropped


def verify(hyp: dict[str, Any], facts: Facts, analysis: dict[str, Any], kinds_of: Any, excerpt_of: Any) -> list[dict[str, Any]]:
    """Each check states what was compared; "not_tested" means the data to decide was not available."""
    service, category = hyp["affected_service"], hyp["cause_category"]
    checks: list[dict[str, Any]] = []

    def check(text: str, result: str, *ids: str | None) -> None:
        checks.append({"check": text[:300], "result": result, "evidence_ids": [i for i in dict.fromkeys(ids) if i]})

    stat = facts.stats.get(service)
    if service in analysis["reported_down"] and category == "infrastructure_failure":
        check(f"An infrastructure or automation source reported a failure of {service}", "supported", *analysis["reported_down"][service][:4])
    elif stat is None:
        check(f"{service} failed, slowed down or stopped during the incident", "not_tested")
    else:
        ok = service in analysis["affected"] or category in {"cache_failure", "network_degradation"}
        check(f"{service} failed, slowed down or stopped during the incident", "supported" if ok else "contradicted", stat["id"])

    short = service.removeprefix("sim-")
    about = [e for e in hyp["supporting_evidence"] if short in excerpt_of(e).lower()]
    check(f"The cited evidence is about {service}", "supported" if about else "contradicted", *about[:4])

    match = next((c for c in analysis["candidates"] if c["service"] == service and c["category"] == category), None)
    if category in _CHANGE:
        change = match["evidence"] if match else []
        changed = [c["id"] for c in facts.changes.values() if c["id"] in change]
        check(f"{service} changed shortly before the incident", "supported" if changed else "contradicted", *changed)
    elif category != "unknown":
        check(f"Measurements or logs show {category.replace('_', ' ')} at {service}", "supported" if match else "not_tested", *(match["evidence"][:4] if match else []))

    deeper = analysis["explained"].get(service)
    if deeper and category not in _CALLER_CAUSES:
        edge_ids = [facts.edges[(service, d)]["id"] for d in deeper if (service, d) in facts.edges]
        check(f"No failing service downstream explains it better ({', '.join(deeper)} also failed)", "contradicted", *edge_ids)
    elif stat is not None:
        check("No failing service downstream explains it better", "supported", stat["id"])

    direct = kinds_of(hyp["supporting_evidence"]) - _WEAK_KINDS
    check("The cause rests on telemetry, not only on documentation or earlier incidents", "supported" if direct else "contradicted")
    return checks


def settle(hyps: list[dict[str, Any]], kinds_of: Any) -> list[dict[str, Any]]:
    """Orders verified hypotheses; a contradicted one is never the leading explanation while another stands."""

    def failures(h: dict[str, Any]) -> int:
        return sum(c["result"] == "contradicted" for c in h["support_checks"])

    for h in hyps:
        supported = sum(c["result"] == "supported" for c in h["support_checks"])
        independent = len(kinds_of(h["supporting_evidence"]) - _WEAK_KINDS)
        if failures(h) or independent < 2 or supported < 3:
            h["confidence"] = "low" if failures(h) or independent == 0 else min(h["confidence"], "medium", key=["low", "medium", "high"].index)
        for c in h["support_checks"]:
            if c["result"] == "contradicted":
                h["contradicting_evidence"] = list(dict.fromkeys(h["contradicting_evidence"] + [e for e in c["evidence_ids"] if e not in h["supporting_evidence"]]))
    ordered = sorted(hyps, key=lambda h: (failures(h) > 0, failures(h) if failures(h) else 0, h["rank"]))
    for n, h in enumerate(ordered, start=1):
        h["rank"] = n
        h["state"] = "rejected" if failures(h) else "leading" if n == 1 else "alternative"
    return ordered
