"""Reproducible CLI runner for the IncidentIQ evaluation harness."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

from evaluations.datasets import EvaluationDataset, load_dataset
from evaluations.results.exporter import REPO_ROOT, export_evaluation_report
from evaluations.runner.client import run_live_scenario, run_plumbing_scenario
from evaluations.runner.ground_truth import BenchmarkGroundTruthReader
from evaluations.runner.isolated_live import login_operator, run_isolated_live_scenario
from evaluations.runner.recover import recover_and_score_report
from evaluations.scorers.metrics import ScenarioObservation, compute_all_metrics
from evaluations.scorers.retrieval_comparison import (
    CorpusDocument,
    RetrievalEvalQuery,
    compare_vector_vs_hybrid,
    rank_hybrid_rrf,
)

KNOWLEDGE_DIR = REPO_ROOT / "simulation" / "fixtures" / "knowledge"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def compute_config_hash(config: dict[str, Any], dataset_version: str) -> str:
    canonical = json.dumps(
        {"dataset_version": dataset_version, "config": config},
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def load_knowledge_corpus() -> list[CorpusDocument]:
    if not KNOWLEDGE_DIR.is_dir():
        return []
    docs: list[CorpusDocument] = []
    for path in sorted(KNOWLEDGE_DIR.glob("*.md")):
        rel = path.relative_to(REPO_ROOT).as_posix()
        docs.append(CorpusDocument(doc_id=rel, text=path.read_text(encoding="utf-8")))
    return docs


def run_evaluation(
    *,
    dataset_name_or_path: str = "dev",
    provider_mode: str = "fixture",
    mode: str = "plumbing",
    output_path: str | Path | None = None,
    markdown_output_path: str | Path | None = None,
    controller_url: str = "http://127.0.0.1:4200",
    api_url: str = "http://127.0.0.1:4000",
    ai_engine_url: str = "http://127.0.0.1:5000",
    project_id: str = "00000000-0000-0000-0000-000000000001",
    operator_token: str = "",
    internal_jwt: str = "",
    database_url_benchmark: str | None = None,
    persist_db: bool = False,
    run_id: str | None = None,
) -> dict[str, Any]:
    if provider_mode not in {"fixture", "openai"}:
        raise ValueError(f"Unsupported provider_mode: {provider_mode}")
    if provider_mode == "fixture" and os.environ.get("AI_PROVIDER", "fixture") != "fixture":
        raise RuntimeError("AI_PROVIDER must be 'fixture' when provider_mode='fixture'")
    if mode not in {"plumbing", "live", "isolated-live"}:
        raise ValueError(f"Unsupported runner mode: {mode}")

    dataset: EvaluationDataset = load_dataset(dataset_name_or_path)
    corpus = load_knowledge_corpus()

    resolved_operator_token = operator_token
    last_login_at = time.monotonic()
    if mode == "isolated-live" and not resolved_operator_token:
        resolved_operator_token = login_operator(api_url)

    config: dict[str, Any] = {
        "split": dataset.split,
        "mode": mode,
        "provider_mode": provider_mode,
        "retrieval_k": 5,
        "rrf_k": 60,
        "seeds": [c.seed for c in dataset.scenarios],
    }
    config_hash = compute_config_hash(config, dataset.dataset_version)
    actual_run_id = run_id or str(uuid.uuid4())
    started_at = _utc_now_iso()

    observations: list[ScenarioObservation] = []
    retrieval_queries: list[RetrievalEvalQuery] = []

    for case in dataset.scenarios:
        relevant_docs = tuple(case.ground_truth.get("expected_relevant_doc_ids") or ())
        query_text = str(case.input_data.get("query") or "")
        retrieved_docs: tuple[str, ...] = ()
        if corpus and query_text:
            retrieved_docs = tuple(rank_hybrid_rrf(query_text, corpus, top_k=5))
        if relevant_docs and query_text:
            retrieval_queries.append(
                RetrievalEvalQuery(
                    query_id=case.case_id,
                    query=query_text,
                    relevant_doc_ids=relevant_docs,
                )
            )

        if mode == "plumbing":
            obs = run_plumbing_scenario(case, retrieved_doc_ids=retrieved_docs)
        elif mode == "isolated-live":
            if not operator_token and (time.monotonic() - last_login_at) > 480.0:
                resolved_operator_token = login_operator(api_url)
                last_login_at = time.monotonic()
            raw_obs = run_isolated_live_scenario(
                case,
                controller_url=controller_url,
                api_url=api_url,
                operator_token=resolved_operator_token,
                provider_mode=provider_mode,
            )
            obs = ScenarioObservation(
                **{
                    **raw_obs.__dict__,
                    "retrieved_doc_ids": retrieved_docs,
                }
            )
        else:
            obs = run_live_scenario(
                case,
                controller_url=controller_url,
                api_url=api_url,
                ai_engine_url=ai_engine_url,
                project_id=project_id,
                operator_token=resolved_operator_token,
                internal_jwt=internal_jwt,
                provider_mode=provider_mode,
            )
        observations.append(obs)

    finished_at = _utc_now_iso()
    scored = compute_all_metrics(observations, provider_mode=provider_mode, retrieval_k=5)
    retrieval_comparison = (
        compare_vector_vs_hybrid(retrieval_queries, corpus, k=5, rrf_k=60)
        if retrieval_queries and corpus
        else None
    )

    evaluation_run: dict[str, Any] = {
        "id": actual_run_id,
        "dataset_version": dataset.dataset_version,
        "config_hash": config_hash,
        "provider_mode": provider_mode,
        "config": config,
        "started_at": started_at,
        "finished_at": finished_at,
    }

    is_fixture_plumbing_only = provider_mode == "fixture"
    evaluation_result: dict[str, Any] = {
        "run_id": actual_run_id,
        "dataset_version": dataset.dataset_version,
        "provider_mode": provider_mode,
        "is_fixture_plumbing_only": is_fixture_plumbing_only,
        "metrics": scored["metrics"],
        "denominators": scored["denominators"],
        "scenario_outcomes": [
            {
                "scenario_id": obs.scenario_id,
                "seed": obs.seed,
                "expected_incident": obs.expected_incident,
                "detected_incident": obs.detected_incident,
                "outcome": (
                    "abstained"
                    if (obs.investigation_response or {}).get("status") == "insufficient_evidence"
                    else (
                        "pass"
                        if obs.expected_incident == obs.detected_incident
                        else "mismatch"
                    )
                ),
                "notes": obs.notes,
            }
            for obs in observations
        ],
    }

    if persist_db:
        reader = BenchmarkGroundTruthReader(database_url=database_url_benchmark)
        reader.persist_evaluation_run(
            run_id=actual_run_id,
            dataset_version=dataset.dataset_version,
            config_hash=config_hash,
            provider_mode=provider_mode,
            config=config,
            results=evaluation_result,
            started_at=started_at,
            finished_at=finished_at,
        )

    if output_path is not None:
        export_evaluation_report(
            output_path,
            evaluation_run=evaluation_run,
            evaluation_result=evaluation_result,
            retrieval_comparison=retrieval_comparison,
            cost_report=scored["cost_report"],
            markdown_output_path=markdown_output_path,
        )

    return {
        "evaluation_run": evaluation_run,
        "evaluation_result": evaluation_result,
        "retrieval_comparison": retrieval_comparison,
        "cost_report": scored["cost_report"],
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="IncidentIQ Evaluation Harness Runner")
    parser.add_argument("--dataset", default="dev", help="Dataset name (dev, held_out) or JSON path")
    parser.add_argument(
        "--provider-mode",
        default="fixture",
        choices=["fixture", "openai"],
        help="Provider mode (default: fixture)",
    )
    parser.add_argument(
        "--mode",
        default="plumbing",
        choices=["plumbing", "live", "isolated-live"],
        help="Execution mode (plumbing, live, or isolated-live)",
    )
    parser.add_argument(
        "--output",
        default="evaluations/results/fixture-plumbing-dev.json",
        help="Output JSON report path",
    )
    parser.add_argument(
        "--markdown-output",
        default=None,
        help="Optional output Markdown report path",
    )
    parser.add_argument("--controller-url", default="http://127.0.0.1:4200")
    parser.add_argument("--api-url", default="http://127.0.0.1:4000")
    parser.add_argument("--ai-engine-url", default="http://127.0.0.1:5000")
    parser.add_argument("--project-id", default="00000000-0000-0000-0000-000000000001")
    parser.add_argument("--persist-db", action="store_true")
    parser.add_argument(
        "--recover-from",
        default=None,
        help="Recover and re-score persisted investigations from an existing JSON report without LLM calls",
    )

    args = parser.parse_args(argv)
    if args.recover_from:
        report = recover_and_score_report(
            args.recover_from,
            dataset_name_or_path=args.dataset,
            output_path=args.output,
            markdown_output_path=args.markdown_output,
        )
    else:
        report = run_evaluation(
            dataset_name_or_path=args.dataset,
            provider_mode=args.provider_mode,
            mode=args.mode,
            output_path=args.output,
            markdown_output_path=args.markdown_output,
            controller_url=args.controller_url,
            api_url=args.api_url,
            ai_engine_url=args.ai_engine_url,
            project_id=args.project_id,
            persist_db=args.persist_db,
        )
    print(
        json.dumps(
            {
                "run_id": report["evaluation_run"]["id"],
                "dataset_version": report["evaluation_run"]["dataset_version"],
                "provider_mode": report["evaluation_result"]["provider_mode"],
                "is_fixture_plumbing_only": report["evaluation_result"]["is_fixture_plumbing_only"],
                "output": args.output,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
