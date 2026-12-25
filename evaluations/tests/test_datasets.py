"""Tests for evaluation datasets (dev.json and held_out.json)."""

from __future__ import annotations

import copy
from collections import Counter
import pytest

from evaluations.datasets import (
    REQUIRED_SCENARIO_IDS,
    load_dataset,
    validate_dataset_payload,
    validate_disjoint_splits,
)


def test_dev_and_held_out_datasets_cover_all_mvp_scenarios_with_multiple_seeds() -> None:
    dev = load_dataset("dev")
    held_out = load_dataset("held_out")

    assert dev.split == "dev"
    assert held_out.split == "held_out"

    expected_mvp = {"S00", "S01", "S02", "S03", "S04", "S05", "S09", "S10"}
    assert REQUIRED_SCENARIO_IDS == expected_mvp

    dev_counts = Counter(s.scenario_id for s in dev.scenarios)
    held_counts = Counter(s.scenario_id for s in held_out.scenarios)

    assert expected_mvp.issubset(dev_counts.keys())
    assert expected_mvp.issubset(held_counts.keys())

    for sid in expected_mvp:
        assert dev_counts[sid] >= 2, f"dev missing multiple seeds for {sid}"
        assert held_counts[sid] >= 2, f"held_out missing multiple seeds for {sid}"


def test_dev_and_held_out_splits_are_disjoint() -> None:
    dev = load_dataset("dev")
    held_out = load_dataset("held_out")

    validate_disjoint_splits(dev, held_out)

    dev_queries = {s.input_data.get("query") for s in dev.scenarios}
    held_queries = {s.input_data.get("query") for s in held_out.scenarios}
    assert dev_queries.isdisjoint(held_queries)


def test_dataset_validator_rejects_ground_truth_in_input() -> None:
    payload = {
        "dataset_version": "bad-v1",
        "split": "dev",
        "scenarios": [
            {
                "case_id": f"bad-{sid}",
                "scenario_id": sid,
                "seed": idx,
                "input": {"expected_incident": False} if sid == "S00" else {},
                "ground_truth": {"expected_incident": sid in {"S01", "S02", "S03", "S04", "S05"}},
            }
            for idx, sid in enumerate(sorted(REQUIRED_SCENARIO_IDS), start=1)
        ],
    }
    with pytest.raises(ValueError, match="forbidden ground-truth keys"):
        validate_dataset_payload(copy.deepcopy(payload))


def test_independent_test_dataset_is_valid_and_disjoint() -> None:
    dev = load_dataset("dev")
    held_out = load_dataset("held_out")
    ind = load_dataset("independent_test")

    assert ind.split == "independent_test"
    ind_counts = Counter(s.scenario_id for s in ind.scenarios)
    for sid in REQUIRED_SCENARIO_IDS:
        assert ind_counts[sid] >= 2, f"independent_test missing multiple seeds for {sid}"

    validate_disjoint_splits(dev, ind)
    validate_disjoint_splits(held_out, ind)

    dev_queries = {s.input_data.get("query") for s in dev.scenarios}
    held_queries = {s.input_data.get("query") for s in held_out.scenarios}
    ind_queries = {s.input_data.get("query") for s in ind.scenarios}
    assert ind_queries.isdisjoint(dev_queries)
    assert ind_queries.isdisjoint(held_queries)
