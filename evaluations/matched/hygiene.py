"""Opaque identifier generation and payload leak scanning for label hygiene."""

from __future__ import annotations

import hashlib
import re
from typing import Any, Iterable

from evaluations.matched import CATEGORIES

_SCENARIO_ID_RE = re.compile(r"(?<![A-Za-z0-9])S(?:0[0-9]|1[0-7])(?![A-Za-z0-9])")

_FORBIDDEN_TERMS: tuple[str, ...] = (
    # Simulator fault modes
    "error_503",
    "db_error",
    "pool_contention",
    "cache_unavailable",
    "slow_query",
    "deadlock",
    "retry_storm",
    "bad_release",
    "cpu_pressure",
    "memory_pressure",
    "upstream_timeout",
    "telemetry_drop",
    "error_rate",
    # Revealing / label words
    "ground_truth",
    "expected_incident",
    "expected_cause",
    "expected_origin",
    "expected_abstention",
    "label_note",
    "defective",
    "fault_inject",
    "injected fault",
    "regression injected",
    "broken release",
    "distractor",
    "toxiproxy",
    "benchmark",
    "eval-s0",
    "eval-s1",
    *sorted(CATEGORIES),
)

_FORBIDDEN_RES: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (
        term,
        re.compile(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])", re.IGNORECASE),
    )
    for term in sorted(set(_FORBIDDEN_TERMS))
)


def opaque_token(salt: str, seed: int, length: int = 10) -> str:
    """Return a deterministic opaque hex token derived from seed and salt."""
    digest = hashlib.sha256(f"{salt}:{seed}".encode("utf-8")).hexdigest()
    return digest[:length]


def make_project_identity(run_tag: str, index: int, seed: int) -> tuple[str, str]:
    """Return opaque (project_name, project_slug) without scenario or case hints."""
    tok = opaque_token(f"proj:{run_tag}:{index}", seed, 10)
    return (f"Workspace Service {tok}", f"svc-{tok}")


def make_source_name(prefix: str, seed: int) -> str:
    tok = opaque_token(f"src:{prefix}", seed, 8)
    return f"{prefix}-{tok}"


def make_external_key(service: str, seed: int, idx: int) -> str:
    tok = opaque_token(f"chg:{service}:{idx}", seed, 12)
    return f"rel-{tok}"


def make_incident_title(seed: int) -> str:
    tok = opaque_token("inc", seed, 8)
    return f"Service check {tok}"


def make_incident_fingerprint(project_id: str, seed: int) -> str:
    return hashlib.sha256(f"{project_id}:manual:{seed}".encode("utf-8")).hexdigest()


def _iter_strings(obj: Any, path: str = "$") -> Iterable[tuple[str, str]]:
    if isinstance(obj, str):
        yield path, obj
    elif isinstance(obj, dict):
        for k, v in obj.items():
            yield f"{path}.<key>", str(k)
            yield from _iter_strings(v, f"{path}.{k}")
    elif isinstance(obj, (list, tuple)):
        for i, item in enumerate(obj):
            yield from _iter_strings(item, f"{path}[{i}]")


def scan_payload_for_leaks(
    payload: Any,
    *,
    forbidden_case_ids: Iterable[str] = (),
) -> list[str]:
    """Scan any outgoing payload recursively for scenario IDs, fault modes, categories, or case IDs."""
    findings: list[str] = []
    case_id_list = [cid for cid in forbidden_case_ids if cid and len(cid) >= 4]

    for path, text in _iter_strings(payload):
        if _SCENARIO_ID_RE.search(text):
            findings.append(f"{path}: contains scenario id in {text!r}")
        for term, pattern in _FORBIDDEN_RES:
            if pattern.search(text):
                findings.append(f"{path}: contains forbidden term {term!r} in {text!r}")
        lowered = text.lower()
        for cid in case_id_list:
            if cid.lower() in lowered:
                findings.append(f"{path}: contains case_id {cid!r} in {text!r}")

    return findings


def assert_no_leaks(payload: Any, *, forbidden_case_ids: Iterable[str] = ()) -> None:
    leaks = scan_payload_for_leaks(payload, forbidden_case_ids=forbidden_case_ids)
    if leaks:
        raise ValueError("Outgoing payload failed label hygiene check:\n" + "\n".join(leaks))
