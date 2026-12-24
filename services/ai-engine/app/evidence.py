"""Read-only evidence preparation, redaction, and token budgeting."""

from __future__ import annotations

import hashlib
from typing import Any, Callable

from app.security import redact_secrets

EvidenceFetcher = Callable[[dict[str, Any]], list[dict[str, Any]]]

_ALLOWED_KINDS = {
    "log_event",
    "trace",
    "error_group",
    "knowledge_chunk",
    "deployment",
    "detector_window",
}


def _compute_content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def default_evidence_fetcher(request_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Deterministic fixture evidence fetcher (never touches PostgreSQL or benchmark labels)."""
    incident_id = str(request_data.get("incident_id", ""))
    project_id = str(request_data.get("project_id", ""))
    if incident_id.startswith("inc_empty") or project_id == "proj_empty":
        return []

    pinned = request_data.get("pinned_revisions") or []
    revision = str(pinned[0]) if pinned else None
    window = request_data.get("input_window", {})
    start = window.get("start", "unknown")

    return [
        {
            "local_id": "E1",
            "kind": "log_event",
            "source_ref": f"evt_{incident_id}_001",
            "source_revision": revision,
            "excerpt": f"[{start}] ERROR payment service: Mock provider returned 503 unavailable response",
            "content_hash": _compute_content_hash(f"{incident_id}:E1:{start}"),
        },
        {
            "local_id": "E2",
            "kind": "detector_window",
            "source_ref": f"det_{incident_id}_001",
            "source_revision": revision,
            "excerpt": "Error rate on payment /payments rose above threshold (5xx_rate=0.42) in selected window",
            "content_hash": _compute_content_hash(f"{incident_id}:E2:{start}"),
        },
    ]


def normalize_and_budget_evidence(
    raw_entries: list[dict[str, Any]],
    max_input_tokens: int,
) -> list[dict[str, Any]]:
    """Normalize evidence entries to contract schema, redact secrets, and enforce token budget."""
    # Reserve tokens for system prompt and response formatting overhead (~4 chars/token).
    char_budget = max(512, (max_input_tokens - 200) * 4)
    used_chars = 0
    normalized: list[dict[str, Any]] = []

    for idx, raw in enumerate(raw_entries, start=1):
        if not isinstance(raw, dict):
            continue

        local_id = str(raw.get("local_id") or f"E{idx}")
        kind = str(raw.get("kind") or "log_event")
        if kind not in _ALLOWED_KINDS:
            kind = "log_event"

        source_ref = redact_secrets(str(raw.get("source_ref") or f"ref_{idx}"))
        source_revision = raw.get("source_revision")
        if source_revision is not None:
            source_revision = str(source_revision)

        excerpt = redact_secrets(str(raw.get("excerpt") or ""))[:4096]
        if not excerpt.strip():
            continue

        entry_cost = len(excerpt) + len(source_ref) + 64
        if used_chars + entry_cost > char_budget and normalized:
            break
        if used_chars + entry_cost > char_budget and not normalized:
            allowed_excerpt = max(64, char_budget - len(source_ref) - 64)
            excerpt = excerpt[:allowed_excerpt]

        used_chars += len(excerpt) + len(source_ref) + 64
        content_hash = str(raw.get("content_hash") or _compute_content_hash(excerpt))
        if len(content_hash) < 8:
            content_hash = _compute_content_hash(f"{local_id}:{excerpt}")

        normalized.append(
            {
                "local_id": local_id,
                "kind": kind,
                "source_ref": source_ref,
                "source_revision": source_revision,
                "excerpt": excerpt,
                "content_hash": content_hash,
            }
        )

    return normalized
