"""Tests for matched datasets validity, coverage, disjointness, and label hygiene."""

from __future__ import annotations

import pytest

from evaluations.matched import SERVICES
from evaluations.matched.hygiene import (
    assert_no_leaks,
    make_incident_fingerprint,
    make_incident_title,
    make_project_identity,
    make_source_name,
    scan_payload_for_leaks,
)
from evaluations.matched.injectors import ChangeRecordInjector
from evaluations.matched.schema import (
    REQUIRED_INDEPENDENT_SCENARIOS,
    load_matched_dataset,
    validate_disjoint_matched_splits,
)


def test_matched_dataset_counts_and_disjointness() -> None:
    dev = load_matched_dataset("dev")
    val = load_matched_dataset("validation")
    ind = load_matched_dataset("independent")

    assert len(dev.cases) == 18
    assert len(val.cases) == 12
    assert len(ind.cases) == 84
    assert dev.split == "dev"
    assert val.split == "validation"
    assert ind.split == "independent"

    validate_disjoint_matched_splits(dev, val, ind)


def test_independent_covers_required_scenarios_and_injectors() -> None:
    ind = load_matched_dataset("independent")
    scenarios = {
        f.params["scenario_id"]
        for c in ind.cases
        for f in c.faults
        if f.injector == "controller"
    }
    assert REQUIRED_INDEPENDENT_SCENARIOS.issubset(scenarios)

    injectors = {f.injector for c in ind.cases for f in c.faults}
    assert injectors == {"controller", "container", "toxiproxy", "postgres"}

    tags = {t for c in ind.cases for t in c.tags}
    for required_tag in (
        "healthy",
        "harmless_change",
        "transient",
        "missing_telemetry",
        "stop",
        "pause",
        "cpu",
        "memory",
        "toxiproxy",
        "postgres",
        "distractor",
        "compound",
        "weak_fault",
        "low_traffic",
    ):
        assert required_tag in tags, f"independent missing tag {required_tag!r}"

    for c in ind.cases:
        for f in c.faults:
            assert f.service in SERVICES
        for cause in c.expected.causes:
            assert cause.service in SERVICES


def test_label_hygiene_clean_for_all_outgoing_payloads() -> None:
    chg_inj = ChangeRecordInjector("http://127.0.0.1:4000")
    for split in ("dev", "validation", "independent"):
        ds = load_matched_dataset(split)
        case_ids = [c.case_id for c in ds.cases]
        for idx, case in enumerate(ds.cases):
            name, slug = make_project_identity("run1", idx, case.seed)
            payload = {
                "project_name": name,
                "project_slug": slug,
                "ing_source": make_source_name("ing", case.seed),
                "dep_source": make_source_name("dep", case.seed),
                "manual_title": make_incident_title(case.seed),
                "manual_fp": make_incident_fingerprint("proj-1", case.seed),
                "changes": [
                    chg_inj.build_record(chg, seed=case.seed, idx=c_idx)
                    for c_idx, chg in enumerate(case.changes)
                ],
            }
            assert_no_leaks(payload, forbidden_case_ids=case_ids)


def test_label_hygiene_catches_scenario_mode_category_and_case_id() -> None:
    assert scan_payload_for_leaks({"title": "Testing S03 outage"})
    assert scan_payload_for_leaks({"summary": "Injected error_503 on service"})
    assert scan_payload_for_leaks({"summary": "pool_contention regression"})
    assert scan_payload_for_leaks({"summary": "Defective release rolled out"})
    assert scan_payload_for_leaks({"slug": "run-mc-i001"}, forbidden_case_ids=["mc-i001"])
    with pytest.raises(ValueError, match="label hygiene"):
        assert_no_leaks({"msg": "dependency_outage detected"})
