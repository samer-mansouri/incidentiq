"""Scenario execution clients (fixture plumbing mode and live HTTP mode)."""

from __future__ import annotations

import hashlib
import json
import os
import time
import urllib.request
from typing import Any

from evaluations.datasets import ScenarioCase
from evaluations.runner.ground_truth import (
    assert_no_ground_truth_leakage,
    sanitize_scenario_input_for_engine,
)
from evaluations.scorers.metrics import ScenarioObservation


def _http_json_with_headers(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout_seconds: float = 30.0,
) -> tuple[dict[str, Any], dict[str, str]]:
    req_headers = {"Accept": "application/json", **(headers or {})}
    data: bytes | None = None
    if payload is not None:
        assert_no_ground_truth_leakage(payload)
        req_headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
        resp_headers = {k.lower(): v for k, v in resp.headers.items()}
        return json.loads(resp.read().decode("utf-8")), resp_headers


def _http_json(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout_seconds: float = 30.0,
) -> dict[str, Any]:
    body, _ = _http_json_with_headers(
        url, method=method, payload=payload, headers=headers, timeout_seconds=timeout_seconds
    )
    return body


def _build_plumbing_evidence_registry(case: ScenarioCase) -> list[dict[str, Any]]:
    """Construct operational evidence strictly from public scenario inputs (no ground truth)."""
    sanitized = sanitize_scenario_input_for_engine(
        {
            "case_id": case.case_id,
            "scenario_id": case.scenario_id,
            "seed": case.seed,
            "input": case.input_data,
        }
    )
    inp = sanitized["input"]
    if inp.get("evidence_window_empty"):
        return []

    fault_req = inp.get("fault_request") or {}
    service = fault_req.get("service") or inp.get("service_hint") or "gateway"
    duration = fault_req.get("duration_seconds") or 0
    params = fault_req.get("parameters") or {}

    excerpt = (
        f"service={service} scenario={case.scenario_id} seed={case.seed} "
        f"duration_seconds={duration} params={json.dumps(params, sort_keys=True)}"
    )
    content_hash = hashlib.sha256(excerpt.encode("utf-8")).hexdigest()
    return [
        {
            "local_id": "E1",
            "kind": "telemetry_log",
            "source_ref": f"sim-{service}/logs",
            "source_revision": "plumbing-v1",
            "excerpt": excerpt,
            "content_hash": content_hash,
        }
    ]


def _build_plumbing_investigation_response(
    case: ScenarioCase,
    evidence_registry: list[dict[str, Any]],
) -> dict[str, Any]:
    """Produce a schema-valid fixture plumbing InvestigationResponse (not model accuracy)."""
    if not evidence_registry:
        return {
            "schema_version": 1,
            "incident_id": f"inc-{case.case_id}",
            "run_id": f"run-{case.case_id}",
            "status": "insufficient_evidence",
            "observations": [],
            "hypotheses": [],
            "recommended_actions": [
                {
                    "action": "Collect additional telemetry before acting",
                    "requires_review": True,
                }
            ],
            "limitations": ["Fixture plumbing mode: empty evidence window simulated."],
            "model": {
                "id": "fixture-v1",
                "prompt_version": "v1",
                "provider_mode": "fixture",
                "langfuse_trace_id": None,
            },
            "evidence_registry": [],
        }

    sanitized_service = (
        (case.input_data.get("fault_request") or {}).get("service")
        or case.input_data.get("service_hint")
        or "payment"
    )
    return {
        "schema_version": 1,
        "incident_id": f"inc-{case.case_id}",
        "run_id": f"run-{case.case_id}",
        "status": "review_required",
        "observations": [
            {
                "statement": f"Observed telemetry entry E1 for {case.case_id}",
                "evidence_ids": ["E1"],
            }
        ],
        "hypotheses": [
            {
                "rank": 1,
                "cause_category": "fixture_plumbing_placeholder",
                "affected_service": str(sanitized_service),
                "summary": "Fixture plumbing verification hypothesis grounded in E1.",
                "supporting_evidence": ["E1"],
                "contradicting_evidence": [],
                "confidence": "low",
                "limitations": "Fixture-mode plumbing verification only; NOT model accuracy.",
                "verification_steps": [f"Inspect {sanitized_service} logs and metrics"],
            }
        ],
        "recommended_actions": [
            {
                "action": "Human review required before any remediation",
                "requires_review": True,
            }
        ],
        "limitations": ["Fixture-mode plumbing verification only; NOT model accuracy."],
        "model": {
            "id": "fixture-v1",
            "prompt_version": "v1",
            "provider_mode": "fixture",
            "langfuse_trace_id": None,
        },
        "evidence_registry": evidence_registry,
    }


def run_plumbing_scenario(
    case: ScenarioCase,
    *,
    retrieved_doc_ids: tuple[str, ...] = (),
) -> ScenarioObservation:
    """Execute a deterministic zero-cost fixture plumbing check for one scenario."""
    start = time.perf_counter()
    evidence_registry = _build_plumbing_evidence_registry(case)
    response = _build_plumbing_investigation_response(case, evidence_registry)
    elapsed_ms = round((time.perf_counter() - start) * 1000.0, 3)

    # In plumbing mode, detection reflects whether a sustained fault (>=15s) was injected in input.
    fault_req = case.input_data.get("fault_request") or {}
    fault_dur = int(fault_req.get("duration_seconds") or 0)
    sustained_scenarios = {"S01", "S02", "S03", "S04", "S05"}
    detected_incident = (
        case.scenario_id in sustained_scenarios
        or (fault_req.get("scenario_id") not in (None, "S00", "S09", "S10") and fault_dur >= 15)
    )
    detection_time_ms = 1200.0 if detected_incident else None
    recovery_time_ms = float(fault_dur * 1000) if detected_incident and fault_dur > 0 else None

    gt = case.ground_truth
    return ScenarioObservation(
        case_id=case.case_id,
        scenario_id=case.scenario_id,
        seed=case.seed,
        expected_incident=bool(gt["expected_incident"]),
        detected_incident=detected_incident,
        expected_cause_category=gt.get("expected_cause_category"),
        expected_origin_service=gt.get("expected_origin_service"),
        expected_abstention=bool(gt.get("expected_abstention", False)),
        expected_relevant_doc_ids=tuple(gt.get("expected_relevant_doc_ids") or ()),
        retrieved_doc_ids=retrieved_doc_ids,
        investigation_response=response,
        latency_ms=elapsed_ms,
        detection_time_ms=detection_time_ms,
        recovery_time_ms=recovery_time_ms,
        input_tokens=0,
        output_tokens=0,
        embedding_tokens=0,
        token_source="fixture_zero_tokens",
        cost_usd=0.0,
        generation_cost_usd=0.0,
        embedding_cost_usd=0.0,
        cost_source="fixture_zero_cost",
        notes="fixture-mode plumbing verification only (not model accuracy)",
    )


def run_live_scenario(
    case: ScenarioCase,
    *,
    controller_url: str,
    api_url: str,
    ai_engine_url: str,
    project_id: str,
    operator_token: str = "",
    internal_jwt: str = "",
    provider_mode: str = "fixture",
) -> ScenarioObservation:
    """Execute a scenario against live simulator controller, platform API, and AI engine."""
    if provider_mode == "fixture" and os.environ.get("AI_PROVIDER", "fixture") != "fixture":
        raise RuntimeError("AI_PROVIDER must be 'fixture' when provider_mode='fixture'")

    sanitized = sanitize_scenario_input_for_engine(
        {
            "case_id": case.case_id,
            "scenario_id": case.scenario_id,
            "seed": case.seed,
            "input": case.input_data,
        }
    )
    inp = sanitized["input"]
    ctrl_headers = {"Authorization": f"Bearer {operator_token}"} if operator_token else {}
    internal_headers = {"Authorization": f"Bearer {internal_jwt}"} if internal_jwt else {}

    start = time.perf_counter()
    run_resp = _http_json(
        f"{controller_url.rstrip('/')}/demo/runs",
        method="POST",
        payload={
            "demo_project_id": project_id,
            "seed": case.seed,
            "workload_config": inp["workload_config"],
        },
        headers=ctrl_headers,
    )
    sim_run_id = run_resp["id"]

    fault_req = inp.get("fault_request")
    fault_injected_perf: float | None = None
    if fault_req is not None:
        fault_injected_perf = time.perf_counter()
        _http_json(
            f"{controller_url.rstrip('/')}/demo/runs/{sim_run_id}/faults",
            method="POST",
            payload=fault_req,
            headers=ctrl_headers,
        )

    incidents_resp = _http_json(
        f"{api_url.rstrip('/')}/api/v1/projects/{project_id}/incidents",
        method="GET",
        headers=ctrl_headers,
    )
    incidents = incidents_resp.get("items") or []
    detected_incident = len(incidents) > 0
    detected_perf = time.perf_counter() if detected_incident else None

    ai_resp: dict[str, Any] | None = None
    ai_headers: dict[str, str] = {}
    if incidents:
        target_inc = incidents[0]
        ai_req = {
            "schema_version": 1,
            "project_id": project_id,
            "incident_id": target_inc["id"],
            "run_id": f"eval-{case.case_id}",
            "correlation_id": f"corr-{case.case_id}",
            "config": {
                "model_id": "fixture-v1" if provider_mode == "fixture" else os.environ.get("OPENAI_MODEL", "gpt-4o-mini"),
                "prompt_version": "v1",
            },
        }
        ai_resp, ai_headers = _http_json_with_headers(
            f"{ai_engine_url.rstrip('/')}/internal/v1/investigations/execute",
            method="POST",
            payload=ai_req,
            headers=internal_headers,
        )

    _http_json(
        f"{controller_url.rstrip('/')}/demo/runs/{sim_run_id}/stop",
        method="POST",
        payload={},
        headers=ctrl_headers,
    )
    elapsed_ms = round((time.perf_counter() - start) * 1000.0, 3)

    retrieved_docs: list[str] = []
    for entry in (ai_resp or {}).get("evidence_registry") or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("kind") == "knowledge_chunk" and entry.get("source_ref"):
            ref = str(entry["source_ref"])
            if ref not in retrieved_docs:
                retrieved_docs.append(ref)

    detection_time_ms: float | None = None
    if detected_perf is not None and fault_injected_perf is not None:
        detection_time_ms = round(max(0.0, (detected_perf - fault_injected_perf) * 1000.0), 3)

    recovery_time_ms: float | None = None

    in_tok: int | None = 0 if provider_mode == "fixture" else None
    out_tok: int | None = 0 if provider_mode == "fixture" else None
    emb_tok: int | None = 0 if provider_mode == "fixture" else None
    token_source = "fixture_zero_tokens" if provider_mode == "fixture" else "unknown"
    if provider_mode != "fixture" and ai_headers:
        raw_in = ai_headers.get("x-ai-input-tokens")
        raw_out = ai_headers.get("x-ai-output-tokens")
        raw_emb = ai_headers.get("x-ai-embedding-tokens")
        if raw_in is not None and raw_out is not None and raw_in.isdigit() and raw_out.isdigit():
            in_tok = int(raw_in)
            out_tok = int(raw_out)
            if raw_emb is not None and raw_emb.isdigit():
                emb_tok = int(raw_emb)
            token_source = "reported" if emb_tok is not None else "unknown"

    gt = case.ground_truth
    return ScenarioObservation(
        case_id=case.case_id,
        scenario_id=case.scenario_id,
        seed=case.seed,
        expected_incident=bool(gt["expected_incident"]),
        detected_incident=detected_incident,
        expected_cause_category=gt.get("expected_cause_category"),
        expected_origin_service=gt.get("expected_origin_service"),
        expected_abstention=bool(gt.get("expected_abstention", False)),
        expected_relevant_doc_ids=tuple(gt.get("expected_relevant_doc_ids") or ()),
        retrieved_doc_ids=tuple(retrieved_docs),
        investigation_response=ai_resp,
        latency_ms=elapsed_ms,
        detection_time_ms=detection_time_ms,
        recovery_time_ms=recovery_time_ms,
        input_tokens=in_tok,
        output_tokens=out_tok,
        embedding_tokens=emb_tok,
        token_source=token_source,
        cost_usd=0.0 if provider_mode == "fixture" else None,
        generation_cost_usd=0.0 if provider_mode == "fixture" else None,
        embedding_cost_usd=0.0 if provider_mode == "fixture" else None,
        cost_source="fixture_zero_cost" if provider_mode == "fixture" else "unknown",
        notes=f"live run sim_run_id={sim_run_id}",
    )
