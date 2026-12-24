"""Dataset loading and validation for IncidentIQ evaluation datasets."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DATASETS_DIR = Path(__file__).resolve().parent
REQUIRED_SCENARIO_IDS = frozenset({"S00", "S01", "S02", "S03", "S04", "S05", "S09", "S10"})
GROUND_TRUTH_KEYS = frozenset(
    {
        "ground_truth",
        "expected_incident",
        "expected_cause_category",
        "expected_origin_service",
        "expected_abstention",
        "expected_relevant_doc_ids",
        "fault_params",
    }
)


@dataclass(frozen=True)
class ScenarioCase:
    case_id: str
    scenario_id: str
    seed: int
    input_data: dict[str, Any]
    ground_truth: dict[str, Any]


@dataclass(frozen=True)
class EvaluationDataset:
    dataset_version: str
    split: str
    description: str
    scenarios: tuple[ScenarioCase, ...]


def resolve_dataset_path(name_or_path: str | Path) -> Path:
    candidate = Path(name_or_path)
    if candidate.is_file():
        return candidate
    named = DATASETS_DIR / f"{name_or_path}.json"
    if named.is_file():
        return named
    raise FileNotFoundError(f"Evaluation dataset not found: {name_or_path}")


def validate_dataset_payload(payload: dict[str, Any]) -> None:
    if not isinstance(payload, dict):
        raise ValueError("Dataset payload must be a JSON object")
    for field in ("dataset_version", "split", "scenarios"):
        if field not in payload or not payload[field]:
            raise ValueError(f"Dataset missing required field: {field}")

    scenarios = payload["scenarios"]
    if not isinstance(scenarios, list) or not scenarios:
        raise ValueError("Dataset scenarios must be a non-empty list")

    seen_ids: set[str] = set()
    seen_scenario_types: set[str] = set()
    for item in scenarios:
        if not isinstance(item, dict):
            raise ValueError("Each scenario entry must be an object")
        for req in ("case_id", "scenario_id", "seed", "input", "ground_truth"):
            if req not in item:
                raise ValueError(f"Scenario entry missing required field: {req}")

        case_id = str(item["case_id"])
        if case_id in seen_ids:
            raise ValueError(f"Duplicate case_id in dataset: {case_id}")
        seen_ids.add(case_id)

        scenario_id = str(item["scenario_id"])
        seen_scenario_types.add(scenario_id)

        if not isinstance(item["seed"], int):
            raise ValueError(f"Scenario {case_id} seed must be an integer")

        input_data = item["input"]
        if not isinstance(input_data, dict):
            raise ValueError(f"Scenario {case_id} input must be an object")
        leaked = GROUND_TRUTH_KEYS.intersection(input_data.keys())
        if leaked:
            raise ValueError(
                f"Scenario {case_id} input contains forbidden ground-truth keys: {sorted(leaked)}"
            )

        gt = item["ground_truth"]
        if not isinstance(gt, dict) or "expected_incident" not in gt:
            raise ValueError(f"Scenario {case_id} ground_truth missing expected_incident")
        if not isinstance(gt["expected_incident"], bool):
            raise ValueError(f"Scenario {case_id} expected_incident must be boolean")

    missing = REQUIRED_SCENARIO_IDS - seen_scenario_types
    if missing:
        raise ValueError(f"Dataset missing required scenario types: {sorted(missing)}")


def validate_disjoint_splits(
    dev_dataset: EvaluationDataset,
    held_out_dataset: EvaluationDataset,
) -> None:
    """Ensure dev and held-out splits have strictly disjoint case IDs and seeds."""
    dev_ids = {s.case_id for s in dev_dataset.scenarios}
    held_ids = {s.case_id for s in held_out_dataset.scenarios}
    overlap_ids = dev_ids.intersection(held_ids)
    if overlap_ids:
        raise ValueError(f"Overlapping case_ids between splits: {sorted(overlap_ids)}")

    dev_seeds = {s.seed for s in dev_dataset.scenarios}
    held_seeds = {s.seed for s in held_out_dataset.scenarios}
    overlap_seeds = dev_seeds.intersection(held_seeds)
    if overlap_seeds:
        raise ValueError(f"Overlapping seeds between splits: {sorted(overlap_seeds)}")


def load_dataset(name_or_path: str | Path) -> EvaluationDataset:
    path = resolve_dataset_path(name_or_path)
    payload = json.loads(path.read_text(encoding="utf-8"))
    validate_dataset_payload(payload)
    cases = tuple(
        ScenarioCase(
            case_id=item["case_id"],
            scenario_id=item["scenario_id"],
            seed=item["seed"],
            input_data=item["input"],
            ground_truth=item["ground_truth"],
        )
        for item in payload["scenarios"]
    )
    return EvaluationDataset(
        dataset_version=str(payload["dataset_version"]),
        split=str(payload["split"]),
        description=str(payload.get("description") or ""),
        scenarios=cases,
    )
