"""Flask application factory for the IncidentIQ AI Engine."""

from __future__ import annotations

import json
import time
import uuid
from typing import Any

from flask import Flask, Response, jsonify, request

from app.agent import build_agent_graph, run_agent
from app.auth import AuthError, authenticate_internal_request
from app.config import Settings
from app.contracts import ContractValidator
from app.conversation import answer_question, request_errors
from app.evidence import EvidenceFetcher
from app.observability import LangfuseExporter
from app.providers import AnalysisProvider
from app.retrieval import HybridRetriever
from app.workflow import build_investigation_graph, execute_investigation_with_metadata


def _api_error(
    status_code: int,
    code: str,
    message: str,
    correlation_id: str,
    details: dict[str, Any] | None = None,
) -> tuple[Response, int]:
    body: dict[str, Any] = {
        "code": code,
        "message": message,
        "correlation_id": correlation_id,
    }
    if details is not None:
        body["details"] = details
    return jsonify(body), status_code


def _extract_correlation_id() -> str:
    header_cid = request.headers.get("X-Correlation-Id", "").strip()
    if header_cid:
        return header_cid
    payload = request.get_json(silent=True)
    if isinstance(payload, dict) and isinstance(payload.get("correlation_id"), str) and payload["correlation_id"].strip():
        return payload["correlation_id"].strip()
    return f"corr_{uuid.uuid4().hex[:12]}"


def create_app(
    settings: Settings | None = None,
    evidence_fetcher: EvidenceFetcher | None = None,
    provider_override: AnalysisProvider | None = None,
    hybrid_retriever: HybridRetriever | None = None,
    langfuse_exporter: LangfuseExporter | None = None,
) -> Flask:
    """Create and configure the Flask AI Engine application."""
    cfg = settings or Settings.from_env()
    validator = ContractValidator(cfg.schemas_dir)
    exporter = langfuse_exporter or LangfuseExporter(cfg)
    compiled_graph = build_investigation_graph(
        settings=cfg,
        validator=validator,
        evidence_fetcher=evidence_fetcher,
        provider_override=provider_override,
        hybrid_retriever=hybrid_retriever,
        langfuse_exporter=exporter,
    )

    agent_graph = build_agent_graph(validator)

    app = Flask(__name__)
    app.config["SETTINGS"] = cfg

    @app.get("/health")
    def health() -> tuple[Response, int]:
        return jsonify({"status": "ok", "service": "ai-engine", "provider": cfg.ai_provider}), 200

    @app.get("/ready")
    def ready() -> tuple[Response, int]:
        issues: list[str] = []
        if not cfg.internal_service_jwt_secret:
            issues.append("INTERNAL_SERVICE_JWT_SECRET is not set")
        if cfg.ai_provider == "openai" and not cfg.openai_api_key:
            issues.append("OPENAI_API_KEY is required when AI_PROVIDER=openai")
        if not cfg.schemas_dir.is_dir():
            issues.append("Contract schemas directory not found")

        if issues:
            return jsonify({"status": "not_ready", "service": "ai-engine", "issues": issues}), 503
        return jsonify({"status": "ready", "service": "ai-engine", "provider": cfg.ai_provider}), 200

    @app.post("/internal/v1/investigations/execute")
    def execute_investigation_endpoint() -> tuple[Response, int]:
        correlation_id = _extract_correlation_id()

        try:
            authenticate_internal_request(request, cfg.internal_service_jwt_secret)
        except AuthError as exc:
            return _api_error(exc.status_code, exc.code, exc.message, correlation_id)

        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return _api_error(
                400,
                "INVALID_REQUEST",
                "Request body must be a JSON object.",
                correlation_id,
            )

        validation_errors = validator.validate_request(payload)
        if validation_errors:
            return _api_error(
                400,
                "INVALID_REQUEST",
                "Request failed InvestigationExecuteRequest schema validation.",
                correlation_id,
                details={"errors": validation_errors},
            )

        if payload["config"].get("strategy"):
            if payload["config"]["provider_mode"] == "openai" and not cfg.openai_api_key:
                return _api_error(503, "PROVIDER_NOT_CONFIGURED", "The language model is not configured.", correlation_id)
            run = run_agent(agent_graph, cfg, payload)
            result = run.response
            metadata = {
                "model_id": result["model"]["id"],
                "prompt_version": result["model"]["prompt_version"],
                "provider_mode": run.provider_mode,
                "token_usage": {
                    "input_tokens": run.model.input_tokens if run.model else 0,
                    "output_tokens": run.model.output_tokens if run.model else 0,
                    "total_tokens": run.model.input_tokens + run.model.output_tokens if run.model else 0,
                    "source": run.model.source if run.model else "estimated",
                },
                "model_calls": run.model.generations if run.model else 0,
                "latency_ms": round((time.monotonic() - run.started) * 1000),
                # Summaries can hold any character; headers carry only names, outcomes and durations.
                "stages": [{k: s[k] for k in ("stage", "status", "duration_ms")} for s in run.stages],
            }
            metadata["langfuse_trace_id"] = exporter.export_investigation_trace(payload, metadata, result)
        else:
            result, metadata = execute_investigation_with_metadata(compiled_graph, payload)
        resp = jsonify(result)
        token_usage = metadata.get("token_usage") or {}
        resp.headers["X-AI-Model-Id"] = str(metadata.get("model_id", ""))
        resp.headers["X-AI-Prompt-Version"] = str(metadata.get("prompt_version", ""))
        resp.headers["X-AI-Provider-Mode"] = str(metadata.get("provider_mode", ""))
        resp.headers["X-AI-Input-Tokens"] = str(token_usage.get("input_tokens", 0))
        resp.headers["X-AI-Output-Tokens"] = str(token_usage.get("output_tokens", 0))
        resp.headers["X-AI-Total-Tokens"] = str(token_usage.get("total_tokens", 0))
        resp.headers["X-AI-Token-Usage-Source"] = str(token_usage.get("source", "estimated"))
        resp.headers["X-AI-Model-Calls"] = str(
            metadata["model_calls"] if "model_calls" in metadata else sum(1 for s in (metadata.get("stages") or []) if s.get("stage") == "generate_analysis" and s.get("status") == "ok")
        )
        resp.headers["X-AI-Latency-Ms"] = str(metadata.get("latency_ms", 0))
        resp.headers["X-AI-Stage-Metadata"] = json.dumps(metadata.get("stages") or [], separators=(",", ":"))
        if metadata.get("langfuse_trace_id"):
            resp.headers["X-Langfuse-Trace-Id"] = str(metadata["langfuse_trace_id"])
        return resp, 200

    @app.post("/internal/v1/conversations/answer")
    def answer_conversation() -> tuple[Response, int]:
        correlation_id = _extract_correlation_id()
        try:
            authenticate_internal_request(request, cfg.internal_service_jwt_secret, "conversations:answer")
        except AuthError as exc:
            return _api_error(exc.status_code, exc.code, exc.message, correlation_id)
        payload = request.get_json(silent=True)
        errors = request_errors(payload)
        if errors:
            return _api_error(400, "INVALID_REQUEST", "The question could not be read.", correlation_id, details={"errors": errors})
        if payload["provider_mode"] == "openai" and not cfg.openai_api_key:
            return _api_error(503, "PROVIDER_NOT_CONFIGURED", "The language model is not configured.", correlation_id)
        return jsonify(answer_question(cfg, payload)), 200

    return app
