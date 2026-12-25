"""Regression tests for scenario isolation, independent substantive support, and S10 abstention."""

from __future__ import annotations

from typing import Any

import pytest

from evaluations.datasets import load_dataset
from evaluations.runner.isolated_live import (
    DEFAULT_PROJECT_ID,
    cleanup_isolated_project,
    clear_all_simulator_faults,
    run_isolated_live_scenario,
)
from evaluations.scorers.metrics import ScenarioObservation, score_retrieval_and_citations


def test_cleanup_isolated_project_never_deletes_default_project(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    executed: list[str] = []
    monkeypatch.setattr(
        "evaluations.runner.isolated_live._psql_exec",
        lambda sql, **kw: executed.append(sql) or "",
    )
    cleanup_isolated_project(DEFAULT_PROJECT_ID)
    cleanup_isolated_project("not-a-uuid")
    assert executed == []

    temp_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    cleanup_isolated_project(temp_id)
    assert len(executed) == 1
    assert temp_id in executed[0]


def test_clear_all_simulator_faults_resets_every_service(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, str]] = []

    def fake_req(url: str, *, method: str = "GET", **kw: Any) -> tuple[int, dict[str, Any], dict[str, str]]:
        calls.append((method, url))
        return 200, {"cleared": True}, {}

    monkeypatch.setattr("evaluations.runner.isolated_live._http_req", fake_req)
    clear_all_simulator_faults()
    assert len(calls) == 4
    assert all(m == "DELETE" for m, _ in calls)


def test_substantive_evidence_support_rejects_unrelated_citation_excerpts() -> None:
    obs_unrelated = ScenarioObservation(
        case_id="sub-1",
        scenario_id="S03",
        seed=1031,
        expected_incident=True,
        detected_incident=True,
        investigation_response={
            "status": "review_required",
            "observations": [
                {
                    "statement": "Inventory database connection lock contention caused 503",
                    "evidence_ids": ["E1"],
                }
            ],
            "hypotheses": [
                {
                    "rank": 1,
                    "cause_category": "database_connectivity",
                    "affected_service": "inventory",
                    "summary": "PostgreSQL lock contention in inventory",
                    "supporting_evidence": ["E1"],
                    "contradicting_evidence": [],
                }
            ],
            "evidence_registry": [
                {
                    "local_id": "E1",
                    "kind": "log_event",
                    "source_ref": "sim-auth/logs",
                    "excerpt": "200 OK user alice logged in cleanly",
                }
            ],
        },
    )
    res = score_retrieval_and_citations([obs_unrelated], k=5)
    assert res["citation_validity_rate"] == 1.0  # ID exists
    assert res["independent_evidence_support_rate"] == 0.0  # excerpt does NOT substantiate claim


def test_isolated_live_scenario_cleans_up_project_and_faults_on_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AI_PROVIDER", "fixture")
    monkeypatch.setenv("JWT_ACCESS_SECRET", "test-secret-min-32-chars-for-unit-test")
    dataset = load_dataset("dev")
    s00 = next(c for c in dataset.scenarios if c.scenario_id == "S00")

    cleaned: list[str] = []
    faults_cleared = 0

    def fake_clear() -> None:
        nonlocal faults_cleared
        faults_cleared += 1

    monkeypatch.setattr("evaluations.runner.isolated_live.clear_all_simulator_faults", fake_clear)
    monkeypatch.setattr(
        "evaluations.runner.isolated_live.create_isolated_project",
        lambda **kw: ("99999999-9999-4999-8999-999999999999", "key-1"),
    )
    monkeypatch.setattr(
        "evaluations.runner.isolated_live.cleanup_isolated_project",
        lambda pid: cleaned.append(pid),
    )
    monkeypatch.setattr(
        "evaluations.runner.isolated_live._http_req",
        lambda url, **kw: (500, {"error": "boom"}, {}),
    )

    with pytest.raises(RuntimeError, match="Failed starting demo run"):
        run_isolated_live_scenario(s00, operator_token="tok", provider_mode="fixture")

    assert faults_cleared == 2
    assert cleaned == ["99999999-9999-4999-8999-999999999999"]


def test_substantive_evidence_rejects_healthy_info_and_wrong_service() -> None:
    from evaluations.scorers.metrics import _evidence_substantively_supports_claim

    healthy_gateway_log = {
        "local_id": "E1",
        "kind": "log_event",
        "source_ref": "evt_ok",
        "excerpt": "[2026-12-25T00:00:00Z] INFO sim-gateway: GET /products completed 200 OK",
    }
    assert not _evidence_substantively_supports_claim(
        healthy_gateway_log,
        "Payment dependency outage 503 on sim-payment",
    )

    wrong_service_log = {
        "local_id": "E2",
        "kind": "log_event",
        "source_ref": "evt_order",
        "excerpt": "[2026-12-25T00:00:01Z] WARN sim-order: Order compensation triggered",
    }
    assert not _evidence_substantively_supports_claim(
        wrong_service_log,
        "Connection pool contention on sim-inventory",
    )

    matching_log = {
        "local_id": "E3",
        "kind": "log_event",
        "source_ref": "evt_inv",
        "excerpt": "[2026-12-25T00:00:01Z] ERROR sim-inventory: pool_acquire_timeout during reserve",
    }
    assert _evidence_substantively_supports_claim(
        matching_log,
        "Connection pool contention on sim-inventory",
    )
