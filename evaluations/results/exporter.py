"""Schema-validated evaluation report exporter."""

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


def export_evaluation_report(
    output_path: str | Path,
    *,
    evaluation_run: dict[str, Any],
    evaluation_result: dict[str, Any],
    retrieval_comparison: dict[str, Any] | None = None,
    cost_report: dict[str, Any] | None = None,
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
    return dest
