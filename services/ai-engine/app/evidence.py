"""Read-only evidence preparation, internal API telemetry correlation, redaction, and token budgeting."""

from __future__ import annotations

import hashlib
import json
import urllib.parse
import urllib.request
from typing import Any, Callable

from app.auth import sign_internal_service_jwt
from app.config import Settings
from app.security import redact_secrets

EvidenceFetcher = Callable[[dict[str, Any]], list[dict[str, Any]]]
HttpGetFn = Callable[[str, dict[str, str], float], dict[str, Any]]

_ALLOWED_KINDS = {
    "log_event",
    "trace",
    "error_group",
    "knowledge_chunk",
    "deployment",
    "detector_window",
}


class InternalContextError(RuntimeError):
    """Raised when fetching authorized incident context from NestJS fails."""


def _compute_content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _default_http_get(url: str, headers: dict[str, str], timeout_seconds: float) -> dict[str, Any]:
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
        return json.loads(resp.read().decode("utf-8"))


def correlate_telemetry_context(
    context_payload: dict[str, Any],
    request_data: dict[str, Any],
) -> list[dict[str, Any]]:
    """Correlate incident logs, traces, detector windows, error groups, and deployments.

    Produces normalized evidence entries ordered by correlation relevance without
    ever accessing database connections or benchmark labels.
    """
    if isinstance(context_payload.get("evidence"), list) and context_payload["evidence"]:
        return list(context_payload["evidence"])

    pinned = request_data.get("pinned_revisions") or []
    default_revision = str(pinned[0]) if pinned else None
    entries: list[dict[str, Any]] = []

    traces_by_id: dict[str, dict[str, Any]] = {}
    for trace in context_payload.get("traces") or []:
        if isinstance(trace, dict):
            tid = str(trace.get("trace_id") or trace.get("id") or "").strip()
            if tid:
                traces_by_id[tid] = trace

    # Support both `logs` and `telemetry_events` from NestJS internal context
    raw_logs = list(context_payload.get("logs") or context_payload.get("telemetry_events") or [])
    severity_rank = {"FATAL": 0, "ERROR": 1, "WARN": 2, "INFO": 3, "DEBUG": 4, "TRACE": 5}
    raw_logs.sort(
        key=lambda item: severity_rank.get(
            str((item or {}).get("severity") or (item or {}).get("level") or "INFO").upper(),
            6,
        )
    )

    # Correlate logs with matching trace_ids first
    seen_trace_ids: set[str] = set()
    for idx, log in enumerate(raw_logs[:25], start=1):
        if not isinstance(log, dict):
            continue
        trace_id = str(log.get("trace_id") or "").strip()
        service = str(log.get("service") or log.get("service_slug") or "unknown")
        severity = str(log.get("severity") or log.get("level") or "INFO").upper()
        ts = str(log.get("timestamp") or log.get("event_time") or log.get("observed_at") or "")
        msg = str(log.get("message") or log.get("body") or log.get("excerpt") or "")
        source_ref = str(log.get("event_id") or log.get("id") or log.get("source_ref") or f"log_{idx}")

        corr_suffix = ""
        if trace_id and trace_id in traces_by_id:
            tr = traces_by_id[trace_id]
            span_services = tr.get("services") or []
            corr_suffix = f" [trace_id={trace_id} services={','.join(str(s) for s in span_services)}]"
            seen_trace_ids.add(trace_id)
        elif trace_id:
            corr_suffix = f" [trace_id={trace_id}]"

        excerpt = f"[{ts}] {severity} {service}: {msg}{corr_suffix}".strip()
        entries.append(
            {
                "local_id": f"E{len(entries) + 1}",
                "kind": "log_event",
                "source_ref": source_ref,
                "source_revision": log.get("source_revision") or default_revision,
                "excerpt": excerpt,
                "content_hash": str(log.get("content_hash") or _compute_content_hash(f"{source_ref}:{excerpt}")),
            }
        )

    # Add structured causal trace analysis entry when NestJS provides causal_analysis
    causal = context_payload.get("causal_analysis")
    if isinstance(causal, dict):
        orig_list = causal.get("originating_error_services") or []
        sym_list = causal.get("upstream_symptom_services") or []
        crit_list = causal.get("critical_path_latency") or []
        dep_graph = causal.get("dependency_graph") or []
        if orig_list or sym_list or crit_list or dep_graph:
            causal_parts = ["Causal trace analysis:"]
            if dep_graph:
                edges_str = ", ".join(
                    f"{e.get('edge')} (calls={e.get('calls')}, errors={e.get('errors')})"
                    for e in dep_graph[:6]
                    if isinstance(e, dict)
                )
                if edges_str:
                    causal_parts.append(f"dependency_graph=[{edges_str}]")
            if orig_list:
                orig_str = ", ".join(
                    f"{o.get('service')}({o.get('error_traces')} error traces)"
                    for o in orig_list[:4]
                    if isinstance(o, dict)
                )
                if orig_str:
                    causal_parts.append(f"originating_error_services=[{orig_str}]")
            if sym_list:
                sym_str = ", ".join(
                    f"{s.get('service')}({s.get('symptom_traces')} upstream symptom traces)"
                    for s in sym_list[:4]
                    if isinstance(s, dict)
                )
                if sym_str:
                    causal_parts.append(f"upstream_symptom_services=[{sym_str}]")
            if crit_list:
                crit_str = ", ".join(
                    f"{c.get('service')}(max_ms={c.get('max_duration_ms')})"
                    for c in crit_list[:4]
                    if isinstance(c, dict)
                )
                if crit_str:
                    causal_parts.append(f"critical_path_latency=[{crit_str}]")
            causal_excerpt = " ".join(causal_parts)
            entries.append(
                {
                    "local_id": f"E{len(entries) + 1}",
                    "kind": "trace",
                    "source_ref": "causal:trace-analysis",
                    "source_revision": default_revision,
                    "excerpt": causal_excerpt,
                    "content_hash": _compute_content_hash(f"causal:{causal_excerpt}"),
                }
            )

    # Add trace summaries (prioritizing traces correlated with logs, then remaining traces)
    ordered_traces = [
        tr for tid, tr in traces_by_id.items() if tid in seen_trace_ids
    ] + [
        tr for tid, tr in traces_by_id.items() if tid not in seen_trace_ids
    ]
    for idx, tr in enumerate(ordered_traces, start=1):
        tid = str(tr.get("trace_id") or tr.get("id") or f"trace_{idx}")
        chain = tr.get("call_chain") or tr.get("services") or []
        services = " -> ".join(str(s) for s in chain) or "unknown"
        status = str(tr.get("status") or tr.get("status_code") or "error")
        duration_ms = tr.get("max_duration_ms") or tr.get("duration_ms")
        dur_part = f" max_duration_ms={duration_ms}" if duration_ms is not None else ""
        span_count = tr.get("span_count")
        span_part = f" spans={span_count}" if span_count is not None else ""
        orig_svc = tr.get("originating_error_service")
        orig_part = f" originating_error={orig_svc}" if orig_svc else ""
        crit_svc = tr.get("critical_path_service")
        crit_part = f" critical_path_leaf={crit_svc}" if crit_svc else ""
        summary = str(
            tr.get("summary")
            or f"Trace {tid} chain=[{services}] status={status}{orig_part}{crit_part}{dur_part}{span_part}"
        )
        entries.append(
            {
                "local_id": f"E{len(entries) + 1}",
                "kind": "trace",
                "source_ref": f"trace:{tid}",
                "source_revision": tr.get("source_revision") or default_revision,
                "excerpt": summary,
                "content_hash": str(tr.get("content_hash") or _compute_content_hash(f"{tid}:{summary}")),
            }
        )

    raw_windows = [w for w in (context_payload.get("detector_windows") or []) if isinstance(w, dict)]
    result_rank = {"breached": 0, "silence": 1, "insufficient_sample": 2, "healthy": 3}
    raw_windows.sort(key=lambda w: result_rank.get(str(w.get("result") or "").lower(), 4))

    for idx, win in enumerate(raw_windows[:15], start=1):
        source_ref = str(win.get("id") or win.get("source_ref") or f"det_{idx}")
        scope_key = str(win.get("scope_key") or win.get("service") or win.get("service_slug") or "unknown_scope")
        rule_id = str(win.get("rule_id") or "detector")
        rule_version = str(win.get("rule_version") or "v1")
        result_label = str(win.get("result") or "unknown")
        metrics = win.get("metrics") if isinstance(win.get("metrics"), dict) else {}

        # Read from nested metrics JSONB (detector-window.schema.json); never treat missing as 0 or healthy
        req_count = metrics.get("request_count")
        err_count = metrics.get("error_count", win.get("error_count"))
        err_ratio = metrics.get("error_ratio", win.get("error_rate"))
        p95_ms = metrics.get("p95_latency_ms")
        dep_failures = metrics.get("dependency_failures")

        parts = [f"Detector {rule_id}@{rule_version} scope={scope_key} result={result_label}"]
        if req_count is not None:
            parts.append(f"request_count={req_count}")
        if err_count is not None:
            parts.append(f"error_count={err_count}")
        if err_ratio is not None:
            parts.append(f"error_ratio={err_ratio}")
        if p95_ms is not None:
            parts.append(f"p95_latency_ms={p95_ms}")
        if dep_failures is not None:
            parts.append(f"dependency_failures={dep_failures}")
        if req_count is None and err_count is None and err_ratio is None:
            parts.append("measurements=missing")

        summary = str(win.get("summary") or win.get("excerpt") or " ".join(parts))
        entries.append(
            {
                "local_id": f"E{len(entries) + 1}",
                "kind": "detector_window",
                "source_ref": source_ref,
                "source_revision": win.get("source_revision") or default_revision,
                "excerpt": summary,
                "content_hash": str(win.get("content_hash") or _compute_content_hash(f"{source_ref}:{summary}")),
            }
        )

    for idx, grp in enumerate(context_payload.get("error_groups") or [], start=1):
        if not isinstance(grp, dict):
            continue
        source_ref = str(grp.get("id") or grp.get("fingerprint") or f"errgrp_{idx}")
        summary = str(grp.get("summary") or grp.get("message") or f"Error group {source_ref}")
        entries.append(
            {
                "local_id": f"E{len(entries) + 1}",
                "kind": "error_group",
                "source_ref": source_ref,
                "source_revision": grp.get("source_revision") or default_revision,
                "excerpt": summary,
                "content_hash": str(grp.get("content_hash") or _compute_content_hash(f"{source_ref}:{summary}")),
            }
        )

    for idx, dep in enumerate(context_payload.get("deployments") or [], start=1):
        if not isinstance(dep, dict):
            continue
        source_ref = str(dep.get("id") or dep.get("revision") or f"dep_{idx}")
        summary = str(dep.get("summary") or f"Deployment {source_ref} on {dep.get('service', 'unknown')}")
        entries.append(
            {
                "local_id": f"E{len(entries) + 1}",
                "kind": "deployment",
                "source_ref": source_ref,
                "source_revision": dep.get("revision") or default_revision,
                "excerpt": summary,
                "content_hash": str(dep.get("content_hash") or _compute_content_hash(f"{source_ref}:{summary}")),
            }
        )

    return entries


class InternalApiEvidenceFetcher:
    """Fetches authorized incident telemetry & correlated logs/traces via NestJS /internal/v1/*."""

    def __init__(
        self,
        base_url: str,
        jwt_secret: str,
        *,
        timeout_seconds: float = 5.0,
        http_get: HttpGetFn | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.jwt_secret = jwt_secret
        self.timeout_seconds = timeout_seconds
        self._http_get = http_get or _default_http_get

    def __call__(self, request_data: dict[str, Any]) -> list[dict[str, Any]]:
        run_id = str(request_data["run_id"])
        incident_id = str(request_data["incident_id"])
        project_id = str(request_data["project_id"])
        correlation_id = str(request_data.get("correlation_id") or "")
        window = request_data.get("input_window") or {}

        params: dict[str, str] = {
            "project_id": project_id,
            "incident_id": incident_id,
        }
        if window.get("start"):
            params["start"] = str(window["start"])
        if window.get("end"):
            params["end"] = str(window["end"])

        qs = urllib.parse.urlencode(params)
        url = f"{self.base_url}/internal/v1/investigations/{urllib.parse.quote(run_id)}/context?{qs}"

        token = sign_internal_service_jwt(
            self.jwt_secret,
            scope="investigations:context:read",
        )
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
        }
        if correlation_id:
            headers["X-Correlation-Id"] = correlation_id

        try:
            payload = self._http_get(url, headers, self.timeout_seconds)
        except Exception as exc:
            status = getattr(exc, "code", None)
            detail = f"{type(exc).__name__}({status})" if status is not None else type(exc).__name__
            raise InternalContextError(
                f"Failed to fetch internal investigation context: {detail}"
            ) from exc

        if not isinstance(payload, dict):
            raise InternalContextError("Internal investigation context response must be a JSON object")

        resp_project = payload.get("project_id")
        if resp_project is not None and str(resp_project) != project_id:
            raise InternalContextError("Tenant mismatch in internal investigation context response")

        return correlate_telemetry_context(payload, request_data)


def default_evidence_fetcher(request_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Deterministic fixture evidence fetcher (never touches database or benchmark labels)."""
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


def create_evidence_fetcher(settings: Settings) -> EvidenceFetcher:
    """Select internal NestJS API context fetcher when PLATFORM_API_URL is configured."""
    if settings.platform_api_url:
        return InternalApiEvidenceFetcher(
            base_url=settings.platform_api_url,
            jwt_secret=settings.internal_service_jwt_secret,
            timeout_seconds=min(10.0, float(settings.request_timeout_seconds)),
        )
    return default_evidence_fetcher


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
