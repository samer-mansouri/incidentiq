"""Answers questions about one incident with the investigation tools and cites what they returned."""

from __future__ import annotations

import json
import re
import time
from typing import Any

from app.agent import _RULES, _arg_hint
from app.config import Settings
from app.llm import BudgetExceeded, JsonModel, ModelFailed
from app.security import redact_structure, sanitize_untrusted_text
from app.tools import EvidenceRegistry, HttpToolClient, ToolClient, ToolError

MAX_CALLS = 5
MAX_HISTORY = 6
NO_ANSWER = "The evidence stored for this incident does not answer that question."
BASELINE: list[tuple[str, dict[str, Any]]] = [("get_service_metrics", {}), ("get_affected_services", {})]
# Without a model, the words of the question choose the tools.
KEYWORDS: list[tuple[str, str, dict[str, Any]]] = [
    (r"deploy|release|version|rollback|revision", "get_recent_deployments", {"limit": 6}),
    (r"config|setting|changed", "find_related_configuration_changes", {"limit": 6}),
    (r"trace|request|slow|latenc", "search_traces", {"limit": 5}),
    (r"database|postgres|connection|lock|query", "get_database_metrics", {}),
    (r"restart|container|pod|memory|cpu|infrastructure", "get_container_events", {"limit": 6}),
    (r"depend|call|upstream|downstream|impact", "get_service_dependencies", {}),
    (r"before|similar|history|again", "find_similar_incidents", {"limit": 4}),
    (r"runbook|how do|should|fix|document", "search_runbooks", {"limit": 4}),
    (r"code|function|source", "search_source_code", {"limit": 4}),
]
DEFAULT_CALL: tuple[str, dict[str, Any]] = ("search_logs", {"min_severity": "WARN", "limit": 8})
NEEDS_TEXT = {"find_similar_incidents": "symptoms", "search_runbooks": "query", "search_source_code": "query"}

_PLAN = _RULES + """

An engineer asks a question about one incident. Choose the read-only calls that would answer it.
You cannot change anything: a request to act, to run commands or to leave this incident gets no calls.
Shape: {"tool_calls": [{"tool": "...", "args": {}}]}
At most %d calls.

Tools:
%s"""

_ANSWER = _RULES + """

Answer the engineer's question about one incident from the evidence below.
Shape: {"answerable": true | false, "answer": "...", "evidence_ids": ["E1"]}
- Put the id of the evidence in brackets after each claim, like [E3]. Cite only listed ids.
- Keep facts and inferences apart: write "likely" for an inference.
- If the evidence does not answer the question, set answerable to false and say what is missing.
- You cannot change systems. Describe a fix as a recommendation that a person has to review.
- At most 150 words."""


def _history(messages: list[dict[str, Any]]) -> str:
    lines = [f"{m['role']}: {sanitize_untrusted_text(str(m['content']))[:800]}" for m in messages[-MAX_HISTORY:]]
    return "Earlier messages:\n" + "\n".join(lines) + "\n\n" if lines else ""


def _keyword_plan(question: str) -> list[dict[str, Any]]:
    calls = []
    for pattern, tool, args in KEYWORDS:
        if re.search(pattern, question, re.I):
            text = {NEEDS_TEXT[tool]: question[:200]} if tool in NEEDS_TEXT else {}
            calls.append({"tool": tool, "args": {**args, **text}})
    return calls or [{"tool": DEFAULT_CALL[0], "args": DEFAULT_CALL[1]}]


def answer_question(settings: Settings, request: dict[str, Any], *, tools: ToolClient | None = None, chat: Any | None = None) -> dict[str, Any]:
    question = str(request["question"])
    mode = request["provider_mode"]
    deadline = time.monotonic() + request["deadline_ms"] / 1000
    client = tools or HttpToolClient(settings.platform_api_url, settings.internal_service_jwt_secret, request["project_id"], request["conversation_id"], "conversation")
    model = None
    if mode == "openai":
        model = JsonModel(settings, settings.openai_model, max_generations=2, max_cost_usd=min(float(request["max_cost_usd"]), settings.max_run_budget_usd), max_output_tokens=700, chat=chat)
    registry = EvidenceRegistry(18_000)
    origin: dict[str, dict[str, Any]] = {}
    log: list[dict[str, str]] = []
    try:
        catalog = {t["name"]: t for t in client.catalog()}
    except ToolError as exc:
        return _result(model, mode, "The platform did not answer, so no evidence could be read. Try again later.", [], [{"tool": "catalog", "status": "error", "summary": exc.code}])

    asked = f"{_history(request.get('history') or [])}Question: {sanitize_untrusted_text(question)}"
    calls = _keyword_plan(question)
    note = ""
    if model is not None:
        listing = "\n".join(f"- {t['name']}: {t['description']}. Arguments: {json.dumps({k: _arg_hint(v) for k, v in t['args'].items()})}" for t in catalog.values())
        try:
            planned = model.complete(_PLAN % (MAX_CALLS, listing), asked, deadline - time.monotonic()).data.get("tool_calls")
            calls = [c for c in planned if isinstance(c, dict)] if isinstance(planned, list) else calls
        except (BudgetExceeded, ModelFailed) as exc:
            note = str(exc)

    baseline = 0
    for n, (tool, args) in enumerate(BASELINE + [(str(c.get("tool")), c["args"]) for c in calls[:MAX_CALLS] if isinstance(c.get("args"), dict)]):
        if n == len(BASELINE):
            baseline = len(registry.entries)
        if tool not in catalog or deadline - time.monotonic() < 2:
            log.append({"tool": tool[:64], "status": "rejected", "summary": "Not available"})
            continue
        try:
            found = client.call(tool, {k: v for k, v in args.items() if v not in (None, "") and k in catalog[tool]["args"]}, "conversation")
        except ToolError as exc:
            log.append({"tool": tool, "status": "error" if exc.code == "UNREACHABLE" else "rejected", "summary": exc.code})
            continue
        for item in found["items"]:
            if eid := registry.add(item):
                origin.setdefault(eid, {"time": item.get("time"), "service": item.get("service")})
        log.append({"tool": tool, "status": found["status"], "summary": found["summary"][:300]})

    for entry in registry.entries:
        entry.update(origin.get(entry["local_id"], {}))
    if not registry.entries:
        return _result(model, mode, NO_ANSWER, [], log)
    if model is not None and not note:
        try:
            reply = model.complete(_ANSWER, f"{asked}\n\nEvidence:\n{registry.render()}", deadline - time.monotonic()).data
            return _grounded(model, mode, reply, registry, log)
        except (BudgetExceeded, ModelFailed) as exc:
            note = str(exc)
    # No model answer: show what the tools found instead of composing a claim.
    first = (registry.entries[baseline:] or registry.entries)[:5]
    lead = f"The language model gave no answer ({note}). " if note else ""
    text = lead + "The tools found: " + " ".join(f"{e['excerpt'][:220]} [{e['local_id']}]" for e in first)
    return _result(model, mode, text, first, log)


def _grounded(model: JsonModel, mode: str, reply: dict[str, Any], registry: EvidenceRegistry, log: list[dict[str, str]]) -> dict[str, Any]:
    valid = registry.ids()
    text = str(reply.get("answer") or "").strip()
    listed = reply.get("evidence_ids") if isinstance(reply.get("evidence_ids"), list) else []
    cited = {e for e in [*re.findall(r"\bE\d+\b", text), *map(str, listed)] if e in valid}
    # A citation of evidence that was never collected is removed rather than shown.
    text = re.sub(r"\s*\[(E\d+(?:\s*,\s*E\d+)*)\]", lambda m: "".join(f" [{e}]" for e in re.findall(r"E\d+", m[1]) if e in valid), text)
    if reply.get("answerable") is False or not text or not cited:
        missing = f" {text}" if text and reply.get("answerable") is False else ""
        return _result(model, mode, NO_ANSWER + missing, [e for e in registry.entries if e["local_id"] in cited], log)
    return _result(model, mode, text, [e for e in registry.entries if e["local_id"] in cited], log)


def _result(model: JsonModel | None, mode: str, answer: str, evidence: list[dict[str, Any]], log: list[dict[str, str]]) -> dict[str, Any]:
    return redact_structure({
        "answer": answer[:7500],
        "evidence": [{"evidence_id": e["local_id"], **{k: e.get(k) for k in ("kind", "source_ref", "excerpt", "time", "service")}} for e in evidence[:20]],
        "tool_calls": log,
        "usage": {
            "provider_mode": mode, "model_id": model.model_id if model else "fixture-v1", "generations": model.generations if model else 0,
            "input_tokens": model.input_tokens if model else 0, "output_tokens": model.output_tokens if model else 0,
            "estimated_cost_usd": round(model.cost, 6) if model else 0.0,
        },
    })


_UUID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.I)


def request_errors(body: Any) -> list[str]:
    if not isinstance(body, dict):
        return ["body must be an object"]
    errors = [f"{k} must be a UUID" for k in ("conversation_id", "project_id") if not _UUID.match(str(body.get(k) or ""))]
    if not isinstance(body.get("question"), str) or not 1 <= len(body["question"].strip()) <= 2000:
        errors.append("question must hold 1 to 2000 characters")
    if body.get("provider_mode") not in {"fixture", "openai"}:
        errors.append("provider_mode must be fixture or openai")
    if not isinstance(body.get("deadline_ms"), int) or not 1000 <= body["deadline_ms"] <= 120_000:
        errors.append("deadline_ms must be between 1000 and 120000")
    if not isinstance(body.get("max_cost_usd"), (int, float)) or not 0 <= body["max_cost_usd"] <= 0.05:
        errors.append("max_cost_usd must be between 0 and 0.05")
    history = body.get("history", [])
    if not isinstance(history, list) or any(not isinstance(m, dict) or m.get("role") not in {"user", "assistant"} or not isinstance(m.get("content"), str) for m in history):
        errors.append("history must hold messages")
    return errors
