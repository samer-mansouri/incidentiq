"""Schema-validated evaluation report exporter (JSON + Markdown)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
SCHEMAS_DIR = REPO_ROOT / "packages" / "contracts" / "schemas"


def _validate_against_schema(payload: dict[str, Any], schema_filename: str) -> None:
    schema_path = SCHEMAS_DIR / schema_filename
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    try:
        from jsonschema import Draft202012Validator, FormatChecker

        validator = Draft202012Validator(schema, format_checker=FormatChecker())
        errors = sorted(validator.iter_errors(payload), key=lambda e: list(e.path))
        if errors:
            messages = "; ".join(e.message for e in errors)
            raise ValueError(f"Payload failed {schema_filename} validation: {messages}")
    except ImportError:
        for req in schema.get("required", []):
            if req not in payload:
                raise ValueError(f"Payload missing required field {req!r} for {schema_filename}")


def validate_evaluation_run(run_payload: dict[str, Any]) -> None:
    _validate_against_schema(run_payload, "evaluation-run.schema.json")


def validate_evaluation_result(result_payload: dict[str, Any]) -> None:
    _validate_against_schema(result_payload, "evaluation-result.schema.json")


def build_export_bundle(
    *,
    evaluation_run: dict[str, Any],
    evaluation_result: dict[str, Any],
    retrieval_comparison: dict[str, Any] | None = None,
    cost_report: dict[str, Any] | None = None,
) -> dict[str, Any]:
    validate_evaluation_run(evaluation_run)
    validate_evaluation_result(evaluation_result)

    provider_mode = evaluation_result["provider_mode"]
    is_plumbing = bool(evaluation_result["is_fixture_plumbing_only"])

    bundle: dict[str, Any] = {
        "provider_mode": provider_mode,
        "is_fixture_plumbing_only": is_plumbing,
        "plumbing_notice": (
            "Fixture-mode plumbing verification only; NOT model accuracy."
            if is_plumbing
            else "Real model evaluation run."
        ),
        "evaluation_run": evaluation_run,
        "evaluation_result": evaluation_result,
    }
    if retrieval_comparison is not None:
        bundle["retrieval_comparison"] = retrieval_comparison
    if cost_report is not None:
        bundle["cost_report"] = cost_report
    return bundle


def _fmt(val: Any, suffix: str = "") -> str:
    if val is None:
        return "n/a (unknown)"
    if isinstance(val, float):
        return f"{val:.4f}{suffix}" if abs(val) < 10 and suffix == "" else f"{val:.3f}{suffix}"
    return f"{val}{suffix}"


def render_markdown_report(bundle: dict[str, Any]) -> str:
    """Render a human-readable Markdown report from a validated export bundle."""
    run = bundle["evaluation_run"]
    result = bundle["evaluation_result"]
    metrics = result.get("metrics") or {}
    denominators = result.get("denominators") or {}
    cost = bundle.get("cost_report") or {}
    retrieval = bundle.get("retrieval_comparison")
    outcomes = result.get("scenario_outcomes") or []

    notice = bundle.get("plumbing_notice") or (
        "Fixture-mode plumbing verification only; NOT model accuracy."
        if bundle.get("is_fixture_plumbing_only")
        else "Real model evaluation run."
    )

    lines: list[str] = [
        "# IncidentIQ Evaluation Report",
        "",
        f"> **Mode Notice:** {notice}",
        "",
        "## Run Metadata",
        "",
        f"- **Run ID:** `{run['id']}`",
        f"- **Dataset Version:** `{run['dataset_version']}`",
        f"- **Provider Mode:** `{bundle['provider_mode']}` (`is_fixture_plumbing_only={bundle['is_fixture_plumbing_only']}`)",
        f"- **Config Hash:** `{run['config_hash']}`",
        f"- **Started At:** `{run['started_at']}`",
        f"- **Finished At:** `{run.get('finished_at') or 'n/a'}`",
        "",
        "## Detection & Timing Metrics",
        "",
        "| Metric | Value | Notes / Sample Count |",
        "| --- | --- | --- |",
        f"| Incident Detection Precision | {_fmt(metrics.get('incident_detection_precision'))} | total={denominators.get('total_scenarios', 0)} |",
        f"| Incident Detection Recall | {_fmt(metrics.get('incident_detection_recall'))} | positives={denominators.get('positive_scenarios', 0)} |",
        f"| False-Positive Rate | {_fmt(metrics.get('incident_detection_fpr'))} | negatives={denominators.get('negative_scenarios', 0)} |",
        f"| Detection Time (p50 / p95) | {_fmt(metrics.get('detection_time_ms_p50'), ' ms')} / {_fmt(metrics.get('detection_time_ms_p95'), ' ms')} | samples={denominators.get('detection_time_samples', 0)} |",
        f"| Recovery Time (p50 / p95) | {_fmt(metrics.get('recovery_time_ms_p50'), ' ms')} / {_fmt(metrics.get('recovery_time_ms_p95'), ' ms')} | samples={denominators.get('recovery_time_samples', 0)} |",
        "",
        "## Root-Cause, Retrieval & Evidence Quality",
        "",
        "| Metric | Value | Denominator |",
        "| --- | --- | --- |",
        f"| Root-Cause Top-1 Accuracy | {_fmt(metrics.get('root_cause_top1_accuracy'))} | {denominators.get('root_cause_evaluated', 0)} |",
        f"| Root-Cause Recall@3 | {_fmt(metrics.get('root_cause_recall_at_3'))} | {denominators.get('root_cause_evaluated', 0)} |",
        f"| Retrieval Recall@5 | {_fmt(metrics.get('retrieval_recall_at_5'))} | {denominators.get('retrieval_evaluated', 0)} |",
        f"| Retrieval Precision@5 | {_fmt(metrics.get('retrieval_precision_at_5'))} | {denominators.get('retrieval_evaluated', 0)} |",
        f"| Retrieval MRR | {_fmt(metrics.get('retrieval_mrr'))} | {denominators.get('retrieval_evaluated', 0)} |",
        f"| Citation Validity Rate | {_fmt(metrics.get('citation_validity_rate'))} | {denominators.get('total_citations', 0)} citations |",
        f"| Substantive Evidence Support Rate | {_fmt(metrics.get('substantive_evidence_support_rate'))} | {denominators.get('total_evidence_items', 0)} items |",
        f"| Independent Evidence Support Rate | {_fmt(metrics.get('independent_evidence_support_rate'))} | {denominators.get('total_evidence_items', 0)} items |",
        f"| Unsupported Hypothesis Rate | {_fmt(metrics.get('unsupported_hypothesis_rate'))} | {denominators.get('unsupported_hypothesis_count', 0)}/{denominators.get('total_hypotheses', 0)} hypotheses |",
        f"| Abstention Rate | {_fmt(metrics.get('abstention_rate'))} | {denominators.get('total_scenarios', 0)} scenarios |",
        f"| Expected Abstention Accuracy | {_fmt(metrics.get('expected_abstention_accuracy'))} | {denominators.get('expected_abstention_scenarios', 0)} expected |",
        "",
        "## Latency, Token Usage & Cost Accounting",
        "",
        "| Metric | Value | Status / Details |",
        "| --- | --- | --- |",
        f"| Investigation Latency (mean / p50 / p95) | {_fmt(metrics.get('latency_ms_mean'), ' ms')} / {_fmt(metrics.get('latency_ms_p50'), ' ms')} / {_fmt(metrics.get('latency_ms_p95'), ' ms')} | samples={denominators.get('latency_samples', 0)} |",
        f"| Generation Input Tokens | {_fmt(cost.get('input_tokens_total', metrics.get('input_tokens_total')))} | token_status=`{cost.get('token_usage_status', 'unknown')}` |",
        f"| Generation Output Tokens | {_fmt(cost.get('output_tokens_total', metrics.get('output_tokens_total')))} | token_status=`{cost.get('token_usage_status', 'unknown')}` |",
        f"| Embedding Tokens | {_fmt(cost.get('embedding_tokens_total', metrics.get('embedding_tokens_total')))} | token_status=`{cost.get('token_usage_status', 'unknown')}` |",
        f"| Total Tokens | {_fmt(cost.get('total_tokens', metrics.get('total_tokens')))} | token_status=`{cost.get('token_usage_status', 'unknown')}` |",
        f"| Generation Cost (USD) | {_fmt(cost.get('generation_cost_usd_total', metrics.get('generation_cost_usd_total')), ' USD')} | cost_status=`{cost.get('cost_status', 'unknown')}` |",
        f"| Embedding Cost (USD) | {_fmt(cost.get('embedding_cost_usd_total', metrics.get('embedding_cost_usd_total')), ' USD')} | cost_status=`{cost.get('cost_status', 'unknown')}` |",
        f"| Total Cost (USD) | {_fmt(cost.get('cost_usd_total', metrics.get('cost_usd_total')), ' USD')} | cost_status=`{cost.get('cost_status', 'unknown')}` |",
    ]

    if retrieval:
        lines.extend(
            [
                "",
                "## Vector-Only vs Hybrid RRF Retrieval Comparison",
                "",
                "| Retriever | Recall@K | MRR | Queries |",
                "| --- | --- | --- | --- |",
                f"| Vector-only | {_fmt(retrieval.get('vector_recall_at_k'))} | {_fmt(retrieval.get('vector_mrr'))} | {retrieval.get('query_count', 0)} |",
                f"| Hybrid RRF (k={retrieval.get('rrf_k', 60)}) | {_fmt(retrieval.get('hybrid_recall_at_k'))} | {_fmt(retrieval.get('hybrid_mrr'))} | {retrieval.get('query_count', 0)} |",
                f"| Delta (Hybrid - Vector) | {_fmt(retrieval.get('recall_delta'))} | {_fmt(retrieval.get('mrr_delta'))} | - |",
            ]
        )

    lines.extend(
        [
            "",
            "## Scenario Outcomes",
            "",
            "| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    )
    for item in outcomes:
        lines.append(
            f"| {item['scenario_id']} | {item['seed']} | {item['expected_incident']} | "
            f"{item['detected_incident']} | {item['outcome']} | {item.get('notes', '')} |"
        )
    lines.append("")
    return "\n".join(lines)


def export_markdown_report(output_path: str | Path, bundle: dict[str, Any]) -> Path:
    dest = Path(output_path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(render_markdown_report(bundle) + "\n", encoding="utf-8")
    return dest


def export_evaluation_report(
    output_path: str | Path,
    *,
    evaluation_run: dict[str, Any],
    evaluation_result: dict[str, Any],
    retrieval_comparison: dict[str, Any] | None = None,
    cost_report: dict[str, Any] | None = None,
    markdown_output_path: str | Path | None = None,
) -> Path:
    bundle = build_export_bundle(
        evaluation_run=evaluation_run,
        evaluation_result=evaluation_result,
        retrieval_comparison=retrieval_comparison,
        cost_report=cost_report,
    )
    dest = Path(output_path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(bundle, indent=2) + "\n", encoding="utf-8")
    if markdown_output_path is not None:
        export_markdown_report(markdown_output_path, bundle)
    return dest
