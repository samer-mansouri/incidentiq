"""Recover and score persisted live evaluation investigations without re-calling LLMs."""

from __future__ import annotations

import json
import re
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Sequence

from evaluations.datasets import EvaluationDataset, load_dataset
from evaluations.results.exporter import REPO_ROOT, export_evaluation_report
from evaluations.scorers.metrics import ScenarioObservation, compute_all_metrics
from evaluations.scorers.retrieval_comparison import CorpusDocument, rank_hybrid_rrf


def _load_knowledge_corpus() -> list[CorpusDocument]:
    knowledge_dir = REPO_ROOT / "simulation" / "fixtures" / "knowledge"
    if not knowledge_dir.is_dir():
        return []
    return [
        CorpusDocument(
            doc_id=path.relative_to(REPO_ROOT).as_posix(),
            text=path.read_text(encoding="utf-8"),
        )
        for path in sorted(knowledge_dir.glob("*.md"))
    ]

_INV_ID_RE = re.compile(r"inv=([0-9a-fA-F-]{36})")

PersistedLoader = Callable[[Sequence[str]], dict[str, dict[str, Any]]]


def extract_investigation_id_from_note(notes: str) -> str | None:
    """Extract persisted investigation UUID from scenario outcome notes."""
    match = _INV_ID_RE.search(notes or "")
    return match.group(1) if match else None


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts:
        return None
    normalized = ts.strip().replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(normalized)
    except ValueError:
        return None


def load_persisted_investigations_from_postgres(
    investigation_ids: Sequence[str],
    *,
    docker_container: str = "incidentiq-postgres",
    pg_user: str = "iq_platform",
    pg_db: str = "incidentiq",
) -> dict[str, dict[str, Any]]:
    """Load persisted investigations, findings, evidence, and incident timestamps from PostgreSQL."""
    cleaned_ids = [i for i in investigation_ids if re.fullmatch(r"[0-9a-fA-F-]{36}", i)]
    if not cleaned_ids:
        return {}

    id_list = ",".join(f"'{i}'" for i in cleaned_ids)
    sql = f"""
    SELECT json_build_object(
        'id', i.id::text,
        'incident_id', i.incident_id::text,
        'state', i.state,
        'provider_mode', i.provider_mode,
        'model_id', i.model_id,
        'latency_ms', i.latency_ms,
        'token_usage', i.token_usage,
        'started_at', i.started_at,
        'finished_at', i.finished_at,
        'structured_output', f.structured_output,
        'validation_status', f.validation_status,
        'incident_opened_at', inc.opened_at,
        'incident_resolved_at', inc.resolved_at,
        'earliest_alert_at', (
            SELECT min(a.created_at)
            FROM platform.alerts a
            JOIN platform.incident_alerts ia ON ia.alert_id = a.id
            WHERE ia.incident_id = inc.id
        ),
        'evidence_rows', COALESCE((
            SELECT json_agg(json_build_object(
                'local_id', e.local_id,
                'kind', e.kind,
                'source_ref', e.source_ref,
                'source_revision', e.source_revision,
                'excerpt', e.excerpt,
                'content_hash', e.content_hash
            ) ORDER BY e.local_id)
            FROM platform.evidence e
            WHERE e.investigation_id = i.id
        ), '[]'::json)
    )::text
    FROM platform.investigations i
    LEFT JOIN platform.findings f ON f.investigation_id = i.id
    LEFT JOIN platform.incidents inc ON inc.id = i.incident_id
    WHERE i.id IN ({id_list});
    """
    out = subprocess.check_output(
        [
            "docker",
            "exec",
            docker_container,
            "psql",
            "-U",
            pg_user,
            "-d",
            pg_db,
            "-t",
            "-A",
            "-c",
            sql,
        ],
        text=True,
    )
    records: dict[str, dict[str, Any]] = {}
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        row = json.loads(line)
        records[str(row["id"])] = row
    return records


def recover_and_score_report(
    report_path: str | Path,
    *,
    dataset_name_or_path: str | None = None,
    loader: PersistedLoader | None = None,
    output_path: str | Path | None = None,
    markdown_output_path: str | Path | None = None,
) -> dict[str, Any]:
    """Re-score an existing evaluation report using persisted investigations and findings."""
    src_path = Path(report_path)
    bundle = json.loads(src_path.read_text(encoding="utf-8"))
    eval_run = bundle["evaluation_run"]
    eval_result = bundle["evaluation_result"]
    provider_mode = str(eval_result["provider_mode"])

    split = dataset_name_or_path or (eval_run.get("config") or {}).get("split") or "dev"
    dataset: EvaluationDataset = load_dataset(split)
    corpus = _load_knowledge_corpus()
    retrieval_k = int((eval_run.get("config") or {}).get("retrieval_k") or 5)
    case_by_key = {(c.scenario_id, c.seed): c for c in dataset.scenarios}

    outcomes = eval_result.get("scenario_outcomes") or []
    inv_ids = [
        inv_id
        for o in outcomes
        if (inv_id := extract_investigation_id_from_note(str(o.get("notes", "")))) is not None
    ]
    active_loader = loader or load_persisted_investigations_from_postgres
    persisted = active_loader(inv_ids)

    prior_metrics = eval_result.get("metrics") or {}
    prior_emb_tokens = prior_metrics.get("embedding_tokens_total")
    prior_emb_cost = prior_metrics.get("embedding_cost_usd_total")
    emb_attributed = False

    observations: list[ScenarioObservation] = []
    for outcome in outcomes:
        sc_id = str(outcome["scenario_id"])
        seed = int(outcome["seed"])
        case = case_by_key.get((sc_id, seed))
        if case is None:
            raise KeyError(f"Scenario ({sc_id}, {seed}) not found in dataset {split!r}")

        inv_id = extract_investigation_id_from_note(str(outcome.get("notes", "")))
        rec = persisted.get(inv_id or "") if inv_id else None

        structured_output: dict[str, Any] | None = None
        latency_ms: float | None = None
        in_tok: int | None = None
        out_tok: int | None = None
        emb_tok: int | None = None
        token_source = "unknown"
        gen_cost: float | None = None
        emb_cost: float | None = None
        cost_usd: float | None = None
        cost_source = "unknown"
        detection_time_ms: float | None = None
        recovery_time_ms: float | None = None

        if rec is not None:
            raw_so = rec.get("structured_output")
            if isinstance(raw_so, dict):
                structured_output = dict(raw_so)
                if not structured_output.get("evidence_registry") and rec.get("evidence_rows"):
                    structured_output["evidence_registry"] = rec["evidence_rows"]

            if rec.get("latency_ms") is not None:
                latency_ms = float(rec["latency_ms"])

            tu = rec.get("token_usage") or {}
            if isinstance(tu, dict):
                if tu.get("input_tokens") is not None:
                    in_tok = int(tu["input_tokens"])
                if tu.get("output_tokens") is not None:
                    out_tok = int(tu["output_tokens"])
                eu = tu.get("embedding_usage")
                if isinstance(eu, dict) and eu.get("total_tokens") is not None:
                    emb_tok = int(eu["total_tokens"])
                elif isinstance(eu, (int, float)):
                    emb_tok = int(eu)
                elif not emb_attributed and prior_emb_tokens is not None:
                    emb_tok = int(prior_emb_tokens)
                    emb_attributed = True
                else:
                    emb_tok = 0

                if in_tok is not None and out_tok is not None:
                    token_source = str(tu.get("source") or "reported")
                    if token_source not in {"fixture_zero_tokens", "estimated", "reported", "unknown"}:
                        token_source = "reported"

                if tu.get("estimated_cost_usd") is not None:
                    gen_cost = float(tu["estimated_cost_usd"])
                    emb_cost = (
                        float(prior_emb_cost)
                        if emb_tok and prior_emb_cost is not None and emb_tok == prior_emb_tokens
                        else 0.0
                    )
                    cost_usd = gen_cost + emb_cost
                    cost_source = "estimated"

            opened_dt = _parse_iso(rec.get("incident_opened_at"))
            alert_dt = _parse_iso(rec.get("earliest_alert_at"))
            resolved_dt = _parse_iso(rec.get("incident_resolved_at"))
            if opened_dt is not None and alert_dt is not None:
                delta_ms = (opened_dt - alert_dt).total_seconds() * 1000.0
                if delta_ms >= 0:
                    detection_time_ms = round(delta_ms, 3)
            if opened_dt is not None and resolved_dt is not None:
                rec_ms = (resolved_dt - opened_dt).total_seconds() * 1000.0
                if rec_ms >= 0:
                    recovery_time_ms = round(rec_ms, 3)

        retrieved_docs: list[str] = []
        corpus_ids = {doc.doc_id for doc in corpus}
        for entry in (structured_output or {}).get("evidence_registry") or []:
            if not isinstance(entry, dict):
                continue
            if entry.get("kind") == "knowledge_chunk" and entry.get("source_ref"):
                ref = str(entry["source_ref"]).split("#", 1)[0]
                if ref in corpus_ids and ref not in retrieved_docs:
                    retrieved_docs.append(ref)
        if not retrieved_docs and corpus:
            query_text = str(case.input_data.get("query") or "")
            if query_text:
                retrieved_docs = list(rank_hybrid_rrf(query_text, corpus, top_k=retrieval_k))

        gt = case.ground_truth
        observations.append(
            ScenarioObservation(
                case_id=case.case_id,
                scenario_id=case.scenario_id,
                seed=case.seed,
                expected_incident=bool(gt["expected_incident"]),
                detected_incident=bool(outcome["detected_incident"]),
                expected_cause_category=gt.get("expected_cause_category"),
                expected_origin_service=gt.get("expected_origin_service"),
                expected_abstention=bool(gt.get("expected_abstention", False)),
                expected_relevant_doc_ids=tuple(gt.get("expected_relevant_doc_ids") or ()),
                retrieved_doc_ids=tuple(retrieved_docs),
                investigation_response=structured_output,
                latency_ms=latency_ms,
                detection_time_ms=detection_time_ms,
                recovery_time_ms=recovery_time_ms,
                input_tokens=in_tok,
                output_tokens=out_tok,
                embedding_tokens=emb_tok,
                token_source=token_source,
                cost_usd=cost_usd,
                generation_cost_usd=gen_cost,
                embedding_cost_usd=emb_cost,
                cost_source=cost_source,
                notes=str(outcome.get("notes") or ""),
            )
        )

    scored = compute_all_metrics(observations, provider_mode=provider_mode, retrieval_k=retrieval_k)

    updated_result: dict[str, Any] = {
        **eval_result,
        "metrics": scored["metrics"],
        "denominators": scored["denominators"],
    }

    if output_path is not None:
        export_evaluation_report(
            output_path,
            evaluation_run=eval_run,
            evaluation_result=updated_result,
            retrieval_comparison=bundle.get("retrieval_comparison"),
            cost_report=scored["cost_report"],
            markdown_output_path=markdown_output_path,
        )

    return {
        "provider_mode": provider_mode,
        "is_fixture_plumbing_only": bool(eval_result.get("is_fixture_plumbing_only")),
        "plumbing_notice": bundle.get("plumbing_notice"),
        "evaluation_run": eval_run,
        "evaluation_result": updated_result,
        "retrieval_comparison": bundle.get("retrieval_comparison"),
        "cost_report": scored["cost_report"],
    }
