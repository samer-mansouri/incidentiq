"""Tests for evaluation datasets (dev.json and held_out.json)."""

from __future__ import annotations

import copy
import pytest

from evaluations.datasets import (
    REQUIRED_SCENARIO_IDS,
    load_dataset,
    validate_dataset_payload,
)


def test_dev_and_held_out_datasets_cover_required_scenarios() -> None:
    dev = load_dataset("dev")
    held_out = load_dataset("held_out")

    assert dev.split == "dev"
    assert held_out.split == "held_out"

    dev_types = {s.scenario_id for s in dev.scenarios}
    held_out_types = {s.scenario_id for s in held_out.scenarios}
    assert REQUIRED_SCENARIO_IDS.issubset(dev_types)
    assert REQUIRED_SCENARIO_IDS.issubset(held_out_types)


def test_dev_and_held_out_splits_are_disjoint() -> None:
    dev = load_dataset("dev")
    held_out = load_dataset("held_out")

    dev_ids = {s.case_id for s in dev.scenarios}
    held_out_ids = {s.case_id for s in held_out.scenarios}
    assert dev_ids.isdisjoint(held_out_ids)

    dev_seeds = {s.seed for s in dev.scenarios}
    held_out_seeds = {s.seed for s in held_out.scenarios}
    assert dev_seeds.isdisjoint(held_out_seeds)


def test_dataset_validator_rejects_ground_truth_in_input() -> None:
    payload = {
        "dataset_version": "bad-v1",
        "split": "dev",
        "scenarios": [
            {
                "case_id": "bad-1",
                "scenario_id": "S00",
                "seed": 1,
                "input": {"expected_incident": False},
                "ground_truth": {"expected_incident": False},
            },
            {
                "case_id": "bad-2",
                "scenario_id": "S01",
                "seed": 2,
                "input": {},
                "ground_truth": {"expected_incident": True},
            },
            {
                "case_id": "bad-3",
                "scenario_id": "S09",
                "seed": 3,
                "input": {},
                "ground_truth": {"expected_incident": False},
            },
            {
                "case_id": "bad-4",
                "scenario_id": "S10",
                "seed": 4,
                "input": {},
                "ground_truth": {"expected_incident": False},
            },
        ],
    }
    with pytest.raises(ValueError, match="forbidden ground-truth keys"):
        validate_dataset_payload(copy.deepcopy(payload))
