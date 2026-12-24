"""Typed LangGraph investigation workflow with bounded repair and citation validation."""

from __future__ import annotations

import copy
import re
import time
from typing import Any, TypedDict

from langgraph.graph import END, StateGraph

from app.config import Settings
from app.contracts import ContractValidator
from app.evidence import (
    EvidenceFetcher,
    default_evidence_fetcher,
    normalize_and_budget_evidence,
)
from app.providers import (
    AnalysisProvider,
    FixtureProvider,
    OpenAIProvider,
    build_insufficient_evidence_response,
)
from app.security import redact_structure

_EVIDENCE_ID_RE = re.compile(r"\bE[0-9]+\b")


class InvestigationState(TypedDict, total=False):
    request: dict[str, Any]
    evidence_registry: list[dict[str, Any]]
    candidate_response: dict[str, Any]
    validation_errors: list[str]
    repair_attempts: int
    started_at: float
    deadline_ms: int
    provider_mode: str
    final_response: dict[str, Any]


def validate_citations(
    response: dict[str, Any],
    evidence_registry: list[dict[str, Any]],
) -> list[str]:
    """Ensure every E[0-9]+ reference in observations/hypotheses exists in evidence_registry."""
    valid_ids = {entry["local_id"] for entry in evidence_registry if isinstance(entry, dict) and "local_id" in entry}
    errors: list[str] = []

    for idx, obs in enumerate(response.get("observations") or []):
        for eid in obs.get("evidence_ids") or []:
            if eid not in valid_ids:
                errors.append(f"observations[{idx}].evidence_ids references unknown ID {eid}")
        for match in _EVIDENCE_ID_RE.findall(str(obs.get("statement", ""))):
            if match not in valid_ids:
                errors.append(f"observations[{idx}].statement cites unknown ID {match}")

    for idx, hyp in enumerate(response.get("hypotheses") or []):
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

    if response.get("status") == "insufficient_evidence" and (response.get("hypotheses") or []):
        errors.append("insufficient_evidence status must not contain hypotheses")

    return errors


def _remaining_seconds(state: InvestigationState) -> float:
    elapsed_ms = (time.monotonic() - state["started_at"]) * 1000.0
    return max(0.0, (state["deadline_ms"] - elapsed_ms) / 1000.0)


def build_investigation_graph(
    settings: Settings,
    validator: ContractValidator,
    evidence_fetcher: EvidenceFetcher | None = None,
    provider_override: AnalysisProvider | None = None,
) -> Any:
    """Build and compile the bounded LangGraph investigation workflow."""
    fetcher = evidence_fetcher or default_evidence_fetcher

    def _select_provider(request_data: dict[str, Any]) -> tuple[AnalysisProvider, str]:
        if provider_override is not None:
            mode = request_data.get("config", {}).get("provider_mode") or settings.ai_provider
            return provider_override, mode

        req_mode = request_data.get("config", {}).get("provider_mode")
        mode = (req_mode or settings.ai_provider or "fixture").lower()
        if mode == "openai":
            return OpenAIProvider(settings), "openai"
        return FixtureProvider(), "fixture"

    def prepare_evidence(state: InvestigationState) -> InvestigationState:
        req = state["request"]
        config = req.get("config", {})
        max_input_tokens = min(
            int(config.get("max_input_tokens", settings.max_input_tokens)),
            settings.max_input_tokens,
        )
        raw_evidence = fetcher(req)
        evidence_registry = normalize_and_budget_evidence(raw_evidence, max_input_tokens=max_input_tokens)
        return {
            "evidence_registry": evidence_registry,
            "repair_attempts": 0,
        }

    def generate_analysis(state: InvestigationState) -> InvestigationState:
        req = state["request"]
        evidence_registry = state.get("evidence_registry") or []
        provider, mode = _select_provider(req)

        if not evidence_registry:
            candidate = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=[],
                limitations=["No telemetry or knowledge evidence was returned for the selected window."],
                provider_mode=mode,
            )
            return {"candidate_response": redact_structure(candidate), "provider_mode": mode}

        remaining = _remaining_seconds(state)
        if remaining <= 0.05:
            candidate = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=evidence_registry,
                limitations=["Investigation deadline budget exceeded before analysis generation."],
                provider_mode=mode,
            )
            return {"candidate_response": redact_structure(candidate), "provider_mode": mode}

        try:
            raw_candidate = provider.generate(req, evidence_registry, timeout_seconds=remaining)
        except Exception as exc:
            raw_candidate = build_insufficient_evidence_response(
                request_data=req,
                evidence_registry=evidence_registry,
                limitations=[f"Provider execution failed safely: {type(exc).__name__}"],
                provider_mode=mode,
            )

        return {
            "candidate_response": redact_structure(raw_candidate),
            "provider_mode": mode,
        }

    def validate_output(state: InvestigationState) -> InvestigationState:
        candidate = state["candidate_response"]
        evidence_registry = state.get("evidence_registry") or []
        schema_errors = validator.validate_response(candidate)
        citation_errors = validate_citations(candidate, evidence_registry)
        all_errors = schema_errors + citation_errors
        if not all_errors:
            return {"validation_errors": [], "final_response": candidate}
        return {"validation_errors": all_errors}

    def repair_or_abstain(state: InvestigationState) -> InvestigationState:
        attempts = state.get("repair_attempts", 0) + 1
        req = state["request"]
        evidence_registry = state.get("evidence_registry") or []
        mode = state.get("provider_mode", "fixture")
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
            return {"repair_attempts": attempts, "candidate_response": redact_structure(abstained)}

        # Bounded deterministic repair: strip ungrounded citations & enforce requires_review=True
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
                    "All candidate observations/hypotheses relied on ungrounded citations; abstained safely."
                ],
                provider_mode=mode,
            )
            return {"repair_attempts": attempts, "candidate_response": redact_structure(abstained)}

        candidate["observations"] = repaired_observations
        candidate["hypotheses"] = repaired_hypotheses
        candidate["recommended_actions"] = repaired_actions
        candidate["evidence_registry"] = evidence_registry
        candidate["limitations"] = list(candidate.get("limitations") or []) + [
            "Ungrounded citations were removed during output validation repair."
        ]
        return {"repair_attempts": attempts, "candidate_response": redact_structure(candidate)}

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

    def route_after_validation(state: InvestigationState) -> str:
        if not state.get("validation_errors"):
            return "done"
        if state.get("repair_attempts", 0) < 1:
            return "repair"
        return "abstain"

    graph = StateGraph(InvestigationState)
    graph.add_node("prepare_evidence", prepare_evidence)
    graph.add_node("generate_analysis", generate_analysis)
    graph.add_node("validate_output", validate_output)
    graph.add_node("repair_or_abstain", repair_or_abstain)
    graph.add_node("abstain_final", abstain_final)

    graph.set_entry_point("prepare_evidence")
    graph.add_edge("prepare_evidence", "generate_analysis")
    graph.add_edge("generate_analysis", "validate_output")
    graph.add_conditional_edges(
        "validate_output",
        route_after_validation,
        {
            "done": END,
            "repair": "repair_or_abstain",
            "abstain": "abstain_final",
        },
    )
    graph.add_edge("repair_or_abstain", "validate_output")
    graph.add_edge("abstain_final", END)

    return graph.compile()


def execute_investigation(
    compiled_graph: Any,
    request_data: dict[str, Any],
) -> dict[str, Any]:
    """Run the compiled LangGraph workflow with bounded deadline state."""
    initial_state: InvestigationState = {
        "request": request_data,
        "started_at": time.monotonic(),
        "deadline_ms": int(request_data.get("deadline_ms", 60000)),
        "repair_attempts": 0,
    }
    final_state = compiled_graph.invoke(initial_state)
    return final_state["final_response"]
