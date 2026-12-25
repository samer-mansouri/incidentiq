"""Typed LangGraph investigation workflow with hybrid RAG, bounded repair, and observability."""

from __future__ import annotations

import copy
import logging
import re
import time
from typing import Any, TypedDict

from langgraph.graph import END, StateGraph

from app.config import Settings
from app.contracts import ContractValidator
from app.evidence import (
    EvidenceFetcher,
    InternalContextError,
    create_evidence_fetcher,
    normalize_and_budget_evidence,
)
from app.observability import LangfuseExporter
from app.providers import (
    AnalysisProvider,
    FixtureProvider,
    OpenAIProvider,
    build_insufficient_evidence_response,
)
from app.retrieval import (
    HybridRetriever,
    build_hybrid_retriever,
    to_evidence_entries,
)
from app.security import redact_secrets, redact_structure

logger = logging.getLogger(__name__)
_EVIDENCE_ID_RE = re.compile(r"\bE[0-9]+\b")
_QUERY_TERM_RE = re.compile(r"[a-zA-Z0-9_/-]{3,}")


class InvestigationState(TypedDict, total=False):
    request: dict[str, Any]
    evidence_registry: list[dict[str, Any]]
    candidate_response: dict[str, Any]
    validation_errors: list[str]
    repair_attempts: int
    started_at: float
    deadline_ms: int
    provider_mode: str
    model_id: str
    prompt_version: str
    token_usage: dict[str, Any]
    stages: list[dict[str, Any]]
    limitations: list[str]
    final_response: dict[str, Any]
    execution_metadata: dict[str, Any]


def validate_citations(
    response: dict[str, Any],
    evidence_registry: list[dict[str, Any]],
) -> list[str]:
    """Ensure every E[0-9]+ reference in observations/hypotheses exists in evidence_registry."""
    valid_ids = {entry["local_id"] for entry in evidence_registry if isinstance(entry, dict) and "local_id" in entry}
    errors: list[str] = []
    status = response.get("status")

    for idx, obs in enumerate(response.get("observations") or []):
        obs_ids = obs.get("evidence_ids") or []
        if status == "review_required" and not obs_ids:
            errors.append(f"observations[{idx}].evidence_ids must cite at least one evidence entry")
        for eid in obs_ids:
            if eid not in valid_ids:
                errors.append(f"observations[{idx}].evidence_ids references unknown ID {eid}")
        for match in _EVIDENCE_ID_RE.findall(str(obs.get("statement", ""))):
            if match not in valid_ids:
                errors.append(f"observations[{idx}].statement cites unknown ID {match}")

    for idx, hyp in enumerate(response.get("hypotheses") or []):
        supp_ids = hyp.get("supporting_evidence") or []
        if status == "review_required" and not supp_ids:
            errors.append(f"hypotheses[{idx}].supporting_evidence must cite at least one evidence entry")
        for field in ("supporting_evidence", "contradicting_evidence"):
            for eid in hyp.get(field) or []:
                if eid not in valid_ids:
                    errors.append(f"hypotheses[{idx}].{field} references unknown ID {eid}")
        for match in _EVIDENCE_ID_RE.findall(str(hyp.get("summary", ""))):
            if match not in valid_ids:
                errors.append(f"hypotheses[{idx}].summary cites unknown ID {match}")

    for idx, action in enumerate(response.get("recommended_actions") or []):
        if action.get("requires_review") is not True:
            errors.append(f"recommended_actions[{idx}].requires_review must be true")

    if status == "insufficient_evidence" and (response.get("hypotheses") or []):
        errors.append("insufficient_evidence status must not contain hypotheses")

    return errors


def _remaining_seconds(state: InvestigationState) -> float:
    elapsed_ms = (time.monotonic() - state["started_at"]) * 1000.0
    return max(0.0, (state["deadline_ms"] - elapsed_ms) / 1000.0)


def _build_retrieval_query(
    request_data: dict[str, Any],
    evidence_registry: list[dict[str, Any]],
) -> str:
    terms: list[str] = []
    for entry in evidence_registry[:4]:
        excerpt = redact_secrets(str(entry.get("excerpt", "")))
        for tok in _QUERY_TERM_RE.findall(excerpt):
            lower = tok.lower()
            if lower not in terms:
                terms.append(lower)
            if len(terms) >= 12:
                break
        if len(terms) >= 12:
            break
    if not terms:
        terms.append(str(request_data.get("incident_id", "incident")))
    return " ".join(terms)


def build_investigation_graph(
    settings: Settings,
    validator: ContractValidator,
    evidence_fetcher: EvidenceFetcher | None = None,
    provider_override: AnalysisProvider | None = None,
    hybrid_retriever: HybridRetriever | None = None,
    langfuse_exporter: LangfuseExporter | None = None,
) -> Any:
    """Build and compile the bounded LangGraph investigation workflow."""
    fetcher = evidence_fetcher or create_evidence_fetcher(settings)
    exporter = langfuse_exporter or LangfuseExporter(settings)

    def _select_provider(request_data: dict[str, Any]) -> tuple[AnalysisProvider, str]:
        if provider_override is not None:
            mode = request_data.get("config", {}).get("provider_mode") or settings.ai_provider
            return provider_override, mode

        req_mode = request_data.get("config", {}).get("provider_mode")
        mode = (req_mode or settings.ai_provider or "fixture").lower()
        if mode == "openai":
            return OpenAIProvider(settings), "openai"
        return FixtureProvider(), "fixture"

    def _select_retriever(provider_mode: str) -> HybridRetriever | None:
        if hybrid_retriever is not None:
            return hybrid_retriever
        if settings.platform_api_url:
            return build_hybrid_retriever(settings, provider_mode=provider_mode)
        return None

    def gather_telemetry(state: InvestigationState) -> InvestigationState:
        stage_start = time.monotonic()
        req = state["request"]
        config = req.get("config", {})
        max_input_tokens = min(
            int(config.get("max_input_tokens", settings.max_input_tokens)),
            settings.max_input_tokens,
        )
        limitations = list(state.get("limitations") or [])
        stages = list(state.get("stages") or [])

        try:
            raw_evidence = fetcher(req)
            evidence_registry = normalize_and_budget_evidence(raw_evidence, max_input_tokens=max_input_tokens)
            stage_status = "ok"
        except InternalContextError as exc:
            logger.warning("Internal context fetch failed: %s", exc)
            evidence_registry = []
            limitations.append(str(exc))
            stage_status = "error"

        stages.append(
            {
                "stage": "gather_telemetry",
                "status": stage_status,
                "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                "evidence_count": len(evidence_registry),
            }
        )
        return {
            "evidence_registry": evidence_registry,
            "repair_attempts": 0,
            "stages": stages,
            "limitations": limitations,
        }

    def retrieve_knowledge(state: InvestigationState) -> InvestigationState:
        stage_start = time.monotonic()
        req = state["request"]
        config = req.get("config", {})
        stages = list(state.get("stages") or [])
        limitations = list(state.get("limitations") or [])
        existing = list(state.get("evidence_registry") or [])
        pinned = [str(r) for r in (req.get("pinned_revisions") or []) if str(r).strip()]
        mode = (config.get("provider_mode") or settings.ai_provider or "fixture").lower()
        retriever = _select_retriever(mode)

        if retriever is None or not pinned or _remaining_seconds(state) <= 0.1:
            stages.append(
                {
                    "stage": "retrieve_knowledge",
                    "status": "skipped",
                    "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                    "chunks_retrieved": 0,
                }
            )
            return {"stages": stages}

        max_input_tokens = min(
            int(config.get("max_input_tokens", settings.max_input_tokens)),
            settings.max_input_tokens,
        )
        max_rewrites = min(1, max(0, int(config.get("max_query_rewrites", 0))))
        query = _build_retrieval_query(req, existing)

        try:
            chunks = retriever.retrieve(
                project_id=str(req["project_id"]),
                query=query,
                active_revision_ids=pinned,
                top_k=5,
            )
            if not chunks and max_rewrites > 0 and _remaining_seconds(state) > 0.2:
                broad_query = " ".join(query.split()[:4])
                chunks = retriever.retrieve(
                    project_id=str(req["project_id"]),
                    query=broad_query,
                    active_revision_ids=pinned,
                    top_k=5,
                )

            kb_entries = to_evidence_entries(chunks, start_index=len(existing) + 1)
            merged = normalize_and_budget_evidence(existing + kb_entries, max_input_tokens=max_input_tokens)
            stages.append(
                {
                    "stage": "retrieve_knowledge",
                    "status": "ok",
                    "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                    "chunks_retrieved": len(chunks),
                    "collection_name": getattr(retriever, "collection_name", "knowledge_chunks"),
                }
            )
            return {"evidence_registry": merged, "stages": stages}
        except Exception as exc:
            logger.warning("Hybrid RAG retrieval degraded safely: %s", type(exc).__name__)
            limitations.append(f"Knowledge retrieval unavailable ({type(exc).__name__}); proceeding with telemetry evidence.")
            stages.append(
                {
                    "stage": "retrieve_knowledge",
                    "status": "degraded",
                    "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                    "chunks_retrieved": 0,
                }
            )
            return {"stages": stages, "limitations": limitations}

    def generate_analysis(state: InvestigationState) -> InvestigationState:
        stage_start = time.monotonic()
        req = state["request"]
        config = req.get("config", {})
        evidence_registry = state.get("evidence_registry") or []
        stages = list(state.get("stages") or [])
        prior_limitations = list(state.get("limitations") or [])
        provider, mode = _select_provider(req)
        model_id = config.get("model_id") or ("fixture-v1" if mode == "fixture" else settings.openai_model)
        prompt_version = config.get("prompt_version") or "v1"
        default_usage = {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "source": "estimated"}

        has_operational_evidence = any(
            isinstance(e, dict)
            and e.get("kind") in {"log_event", "trace", "error_group", "detector_window"}
            for e in evidence_registry
        )

        if not evidence_registry or not has_operational_evidence:
            candidate = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=evidence_registry,
                limitations=prior_limitations
                or [
                    "No operational telemetry, traces, or detector windows were observed in the incident window; static knowledge chunks alone are insufficient."
                ],
                provider_mode=mode,
            )
            stages.append(
                {
                    "stage": "generate_analysis",
                    "status": "abstained_no_evidence",
                    "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                }
            )
            return {
                "candidate_response": redact_structure(candidate),
                "provider_mode": mode,
                "model_id": model_id,
                "prompt_version": prompt_version,
                "token_usage": default_usage,
                "stages": stages,
            }

        remaining = _remaining_seconds(state)
        if remaining <= 0.05:
            candidate = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=evidence_registry,
                limitations=prior_limitations + ["Investigation deadline budget exceeded before analysis generation."],
                provider_mode=mode,
            )
            stages.append(
                {
                    "stage": "generate_analysis",
                    "status": "abstained_timeout",
                    "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                }
            )
            return {
                "candidate_response": redact_structure(candidate),
                "provider_mode": mode,
                "model_id": model_id,
                "prompt_version": prompt_version,
                "token_usage": default_usage,
                "stages": stages,
            }

        try:
            raw_candidate = provider.generate(req, evidence_registry, timeout_seconds=remaining)
            usage = getattr(provider, "last_usage", None) or default_usage
            if prior_limitations and isinstance(raw_candidate, dict):
                raw_candidate["limitations"] = list(raw_candidate.get("limitations") or []) + prior_limitations
            gen_status = "ok"
        except Exception as exc:
            raw_candidate = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=evidence_registry,
                limitations=prior_limitations + [f"Provider execution failed safely: {type(exc).__name__}"],
                provider_mode=mode,
            )
            usage = default_usage
            gen_status = "error"

        stages.append(
            {
                "stage": "generate_analysis",
                "status": gen_status,
                "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
            }
        )
        return {
            "candidate_response": redact_structure(raw_candidate),
            "provider_mode": mode,
            "model_id": model_id,
            "prompt_version": prompt_version,
            "token_usage": usage,
            "stages": stages,
        }

    def validate_output(state: InvestigationState) -> InvestigationState:
        stage_start = time.monotonic()
        candidate = state["candidate_response"]
        evidence_registry = state.get("evidence_registry") or []
        stages = list(state.get("stages") or [])
        schema_errors = validator.validate_response(candidate)
        citation_errors = validate_citations(candidate, evidence_registry)
        all_errors = schema_errors + citation_errors
        stages.append(
            {
                "stage": "validate_output",
                "status": "ok" if not all_errors else "failed",
                "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                "error_count": len(all_errors),
            }
        )
        if not all_errors:
            return {"validation_errors": [], "final_response": candidate, "stages": stages}
        return {"validation_errors": all_errors, "stages": stages}

    def repair_or_abstain(state: InvestigationState) -> InvestigationState:
        stage_start = time.monotonic()
        attempts = state.get("repair_attempts", 0) + 1
        req = state["request"]
        evidence_registry = state.get("evidence_registry") or []
        mode = state.get("provider_mode", "fixture")
        stages = list(state.get("stages") or [])
        candidate = copy.deepcopy(state["candidate_response"])
        valid_ids = {e["local_id"] for e in evidence_registry}

        if attempts > 1 or _remaining_seconds(state) <= 0.05 or not isinstance(candidate, dict):
            abstained = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=evidence_registry,
                limitations=[
                    "Output failed validation after bounded repair; abstaining safely.",
                    *(state.get("validation_errors") or [])[:3],
                ],
                provider_mode=mode,
            )
            stages.append(
                {
                    "stage": "repair_or_abstain",
                    "status": "abstained",
                    "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                }
            )
            return {"repair_attempts": attempts, "candidate_response": redact_structure(abstained), "stages": stages}

        repaired_observations: list[dict[str, Any]] = []
        for obs in candidate.get("observations") or []:
            if not isinstance(obs, dict):
                continue
            kept_ids = [eid for eid in (obs.get("evidence_ids") or []) if eid in valid_ids]
            stmt = _EVIDENCE_ID_RE.sub(lambda m: m.group(0) if m.group(0) in valid_ids else "[UNGROUNDED_REF]", str(obs.get("statement", "")))
            if kept_ids and stmt.strip():
                repaired_observations.append({"statement": stmt, "evidence_ids": kept_ids})

        repaired_hypotheses: list[dict[str, Any]] = []
        for idx, hyp in enumerate(candidate.get("hypotheses") or [], start=1):
            if not isinstance(hyp, dict):
                continue
            supp = [eid for eid in (hyp.get("supporting_evidence") or []) if eid in valid_ids]
            contra = [eid for eid in (hyp.get("contradicting_evidence") or []) if eid in valid_ids]
            summary = _EVIDENCE_ID_RE.sub(lambda m: m.group(0) if m.group(0) in valid_ids else "[UNGROUNDED_REF]", str(hyp.get("summary", "")))
            if supp and summary.strip():
                hyp_copy = dict(hyp)
                hyp_copy["rank"] = idx
                hyp_copy["supporting_evidence"] = supp
                hyp_copy["contradicting_evidence"] = contra
                hyp_copy["summary"] = summary
                repaired_hypotheses.append(hyp_copy)

        repaired_actions = []
        for act in candidate.get("recommended_actions") or []:
            if isinstance(act, dict) and str(act.get("action", "")).strip():
                repaired_actions.append({"action": str(act["action"]), "requires_review": True})
        if not repaired_actions:
            repaired_actions = [{"action": "Review evidence registry manually before acting", "requires_review": True}]

        if not repaired_observations and not repaired_hypotheses:
            abstained = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=evidence_registry,
                limitations=[
                    "Candidate output could not be grounded against evidence_registry after validation; abstaining safely.",
                    *(state.get("validation_errors") or [])[:3],
                ],
                provider_mode=mode,
            )
            stages.append(
                {
                    "stage": "repair_or_abstain",
                    "status": "abstained",
                    "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
                }
            )
            return {"repair_attempts": attempts, "candidate_response": redact_structure(abstained), "stages": stages}

        candidate["observations"] = repaired_observations
        candidate["hypotheses"] = repaired_hypotheses
        candidate["recommended_actions"] = repaired_actions
        candidate["evidence_registry"] = evidence_registry
        candidate["limitations"] = list(candidate.get("limitations") or []) + [
            "Ungrounded citations were removed during output validation repair."
        ]
        stages.append(
            {
                "stage": "repair_or_abstain",
                "status": "repaired",
                "duration_ms": round((time.monotonic() - stage_start) * 1000.0, 2),
            }
        )
        return {"repair_attempts": attempts, "candidate_response": redact_structure(candidate), "stages": stages}

    def abstain_final(state: InvestigationState) -> InvestigationState:
        abstained = build_insufficient_evidence_response(
            request_data=state["request"],
            evidence_registry=state.get("evidence_registry") or [],
            limitations=[
                "Output failed strict contract/citation validation after maximum repair attempts.",
                *(state.get("validation_errors") or [])[:3],
            ],
            provider_mode=state.get("provider_mode", "fixture"),
        )
        return {"final_response": redact_structure(abstained)}

    def finalize_observability(state: InvestigationState) -> InvestigationState:
        final_resp = copy.deepcopy(state["final_response"])
        latency_ms = round((time.monotonic() - state["started_at"]) * 1000.0, 2)
        metadata: dict[str, Any] = {
            "model_id": state.get("model_id") or final_resp.get("model", {}).get("id", "unknown"),
            "prompt_version": state.get("prompt_version") or final_resp.get("model", {}).get("prompt_version", "v1"),
            "provider_mode": state.get("provider_mode") or final_resp.get("model", {}).get("provider_mode", "fixture"),
            "token_usage": state.get("token_usage") or {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "source": "estimated"},
            "latency_ms": latency_ms,
            "repair_attempts": state.get("repair_attempts", 0),
            "stages": state.get("stages") or [],
            "langfuse_trace_id": None,
        }

        trace_id = exporter.export_investigation_trace(state["request"], metadata, final_resp)
        if trace_id:
            metadata["langfuse_trace_id"] = trace_id
            if isinstance(final_resp.get("model"), dict):
                final_resp["model"]["langfuse_trace_id"] = trace_id

        return {"final_response": final_resp, "execution_metadata": metadata}

    def route_after_validation(state: InvestigationState) -> str:
        if not state.get("validation_errors"):
            return "done"
        if state.get("repair_attempts", 0) < 1:
            return "repair"
        return "abstain"

    graph = StateGraph(InvestigationState)
    graph.add_node("gather_telemetry", gather_telemetry)
    graph.add_node("retrieve_knowledge", retrieve_knowledge)
    graph.add_node("generate_analysis", generate_analysis)
    graph.add_node("validate_output", validate_output)
    graph.add_node("repair_or_abstain", repair_or_abstain)
    graph.add_node("abstain_final", abstain_final)
    graph.add_node("finalize_observability", finalize_observability)

    graph.set_entry_point("gather_telemetry")
    graph.add_edge("gather_telemetry", "retrieve_knowledge")
    graph.add_edge("retrieve_knowledge", "generate_analysis")
    graph.add_edge("generate_analysis", "validate_output")
    graph.add_conditional_edges(
        "validate_output",
        route_after_validation,
        {
            "done": "finalize_observability",
            "repair": "repair_or_abstain",
            "abstain": "abstain_final",
        },
    )
    graph.add_edge("repair_or_abstain", "validate_output")
    graph.add_edge("abstain_final", "finalize_observability")
    graph.add_edge("finalize_observability", END)

    return graph.compile()


def execute_investigation_with_metadata(
    compiled_graph: Any,
    request_data: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Run the compiled LangGraph workflow and return (response, execution_metadata)."""
    initial_state: InvestigationState = {
        "request": request_data,
        "started_at": time.monotonic(),
        "deadline_ms": int(request_data.get("deadline_ms", 60000)),
        "repair_attempts": 0,
        "stages": [],
        "limitations": [],
    }
    final_state = compiled_graph.invoke(initial_state)
    return final_state["final_response"], final_state.get("execution_metadata") or {}


def execute_investigation(
    compiled_graph: Any,
    request_data: dict[str, Any],
) -> dict[str, Any]:
    """Run the compiled LangGraph workflow with bounded deadline state."""
    response, _ = execute_investigation_with_metadata(compiled_graph, request_data)
    return response
