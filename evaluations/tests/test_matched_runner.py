"""Tests for budget enforcement, resume, unknown outcome, freeze refusal, memory guard, and overlap."""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from evaluations.matched.budget import BudgetExhausted, BudgetLedger
from evaluations.matched.freeze import check_and_record_paid_run, verify_manifest, write_manifest
from evaluations.matched.injectors import ChangeRecordInjector, CompositeInjector, FaultWatchdog
from evaluations.matched.runner import DEFAULT_HISTORY_PATH, RunnerConfig, _SeededTrafficDriver, load_existing_results, run_matched_eval
from evaluations.matched.schema import validate_matched_dataset
from evaluations.matched.store import VectorCopier, create_case_project, preserved_routing, ProjectContext, load_history, route_infrastructure, seed_history


class _FakeDb:
    def __init__(self) -> None:
        self.executed: list[tuple[str, tuple[Any, ...]]] = []
        self.attempts: dict[str, int] = {}
        self.memories: list[dict[str, Any]] = []

    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        if "SELECT workspace_id" in sql:
            return [{"workspace_id": "11111111-1111-4111-8111-111111111111"}]
        if "FROM platform.services" in sql:
            return []
        if "FROM platform.knowledge_sources" in sql:
            return []
        if "MAX(attempt)" in sql:
            inc_id = params[1]
            nxt = self.attempts.get(inc_id, 0) + 1
            self.attempts[inc_id] = nxt
            return [{"next_attempt": nxt}]
        if "FROM platform.incident_memory" in sql:
            pid = params[0]
            return [{"id": m["id"]} for m in self.memories if m["project_id"] == pid]
        return []

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        self.executed.append((sql, params))
        if "INSERT INTO platform.incident_memory" in sql:
            self.memories.append({"id": params[0], "project_id": params[1]})


class _FakeTraffic:
    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass


def _two_case_dataset(split: str = "dev"):
    return validate_matched_dataset(
        {
            "dataset_version": "t-v1",
            "split": split,
            "cases": [
                {
                    "case_id": "t-01",
                    "seed": 9001,
                    "workload": {"target_rps": 5, "baseline_seconds": 0, "hold_seconds": 5, "mix": {"browse": 0.4, "auth": 0.2, "checkout": 0.3, "order_lookup": 0.1}},
                    "faults": [],
                    "changes": [],
                    "expected": {"incident": True, "causes": [{"category": "dependency_outage", "service": "sim-payment"}], "abstain": False},
                    "relevant_docs": [],
                    "label_note": "first",
                    "difficulty": "easy",
                },
                {
                    "case_id": "t-02",
                    "seed": 9002,
                    "workload": {"target_rps": 5, "baseline_seconds": 0, "hold_seconds": 5, "mix": {"browse": 0.4, "auth": 0.2, "checkout": 0.3, "order_lookup": 0.1}},
                    "faults": [],
                    "changes": [],
                    "expected": {"incident": False, "causes": [], "abstain": True},
                    "relevant_docs": [],
                    "label_note": "second",
                    "difficulty": "easy",
                },
            ],
        }
    )


def _cfg(tmp_path: Path, **overrides: Any) -> RunnerConfig:
    defaults: dict[str, Any] = {
        "api_url": "http://127.0.0.1:4000",
        "engine_url": "http://127.0.0.1:5000",
        "controller_url": "http://127.0.0.1:4200",
        "gateway_url": "http://127.0.0.1:4100",
        "internal_jwt_secret": "test-secret",
        "source_project_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "openai",
        "strategies": ("rules", "agent"),
        "max_usd": 0.10,
        "max_cost_per_run_usd": 0.04,
        "ingestion_key_file": str(tmp_path / "ing.key"),
        "manifest_path": tmp_path / "independent.manifest.json",
        "paid_lock_path": tmp_path / "paid_lock.json",
    }
    defaults.update(overrides)
    return RunnerConfig(**defaults)


def test_budget_ledger_requires_max_usd_and_settles_unknown() -> None:
    with pytest.raises(ValueError, match="--max-usd"):
        BudgetLedger(max_usd=None, provider="openai")

    ledger = BudgetLedger(max_usd=0.05, provider="openai")
    ledger.reserve("r1", 0.03)
    assert ledger.remaining_usd == 0.02
    with pytest.raises(BudgetExhausted):
        ledger.reserve("r2", 0.03)
    # Unknown settles full reservation
    ledger.settle("r1", None)
    assert ledger.spent_usd == 0.03
    assert ledger.unknown_cost_count == 1
    assert ledger.remaining_usd == 0.02


def test_runner_budget_stop_unknown_outcome_and_resume_no_double_pay(tmp_path: Path) -> None:
    ds = _two_case_dataset("dev")
    db, shop = _FakeDb(), _FakeDb()
    out_path = tmp_path / "res.jsonl"
    calls: list[tuple[str, str]] = []

    def engine_fn(url: str, payload: dict, headers: dict, timeout: float):
        strat = payload["config"]["strategy"]
        calls.append((payload["incident_id"], strat))
        if len(calls) == 2:
            raise TimeoutError("connection dropped after send")
        return (
            200,
            {
                "status": "review_required",
                "hypotheses": [],
                "observations": [],
                "evidence_registry": [],
                "execution": {"strategy": strat, "tool_calls": 1, "generations": 1, "estimated_cost_usd": 0.02},
            },
            {"x-ai-input-tokens": "100", "x-ai-output-tokens": "20", "x-ai-total-tokens": "120", "x-ai-model-calls": "1"},
        )

    # max_usd=0.08, max_cost_per_run=0.04:
    # r1 reserves 0.04, settles 0.02 (spent=0.02)
    # r2 reserves 0.04, raises TimeoutError -> unknown -> settles 0.04 (spent=0.06)
    # r3 needs 0.04 reservation -> 0.06+0.04 > 0.08 -> stops cleanly!
    summary = run_matched_eval(
        ds,
        cfg=_cfg(tmp_path, max_usd=0.08, max_cost_per_run_usd=0.04),
        db=db,
        shop_db=shop,
        out_path=out_path,
        injector=CompositeInjector({}, FaultWatchdog({})),
        change_injector=ChangeRecordInjector("http://127.0.0.1:4000", http_fn=lambda *a, **k: (201, {})),
        engine_fn=engine_fn,
        poll_incidents_fn=lambda pid: [],
        traffic_factory=lambda *a: _FakeTraffic(),
        sleep_fn=lambda s: None,
        align_fn=lambda: 0.0,
    )
    assert summary["budget_stopped"] is True
    assert shop.executed and all("SET stock_qty" in sql for sql, _ in shop.executed), "every case starts with full stock"
    assert summary["written_records"] == 2
    assert summary["budget"]["spent_usd"] == 0.06
    assert summary["budget"]["unknown_cost_count"] == 1
    assert (tmp_path / "ing.key").is_file()

    # Check both strategies of t-01 got same incident_id and sequential attempts.
    rows = load_existing_results(out_path)
    assert rows[0]["incident_id"] == rows[1]["incident_id"]
    assert rows[0]["attempt"] == 1
    assert rows[1]["attempt"] == 2
    assert rows[1]["outcome"] == "unknown"

    # Resume with higher budget: t-01 (both succeeded and unknown!) must NOT be called again!
    calls_before = len(calls)
    summary2 = run_matched_eval(
        ds,
        cfg=_cfg(tmp_path, max_usd=0.20, max_cost_per_run_usd=0.04, resume=True),
        db=db,
        out_path=out_path,
        injector=CompositeInjector({}, FaultWatchdog({})),
        change_injector=ChangeRecordInjector("http://127.0.0.1:4000", http_fn=lambda *a, **k: (201, {})),
        engine_fn=engine_fn,
        poll_incidents_fn=lambda pid: [],
        traffic_factory=lambda *a: _FakeTraffic(),
        sleep_fn=lambda s: None,
        align_fn=lambda: 0.0,
    )
    assert summary2["skipped_pairs"] == 2
    assert len(calls) - calls_before == 2  # only t-02 strategies ran
    assert summary2["budget"]["unknown_cost_count"] == 1
    assert summary2["budget"]["spent_usd"] == 0.10


def test_freeze_refuses_tampered_manifest_and_second_paid_run(tmp_path: Path) -> None:
    ds_file = tmp_path / "independent.json"
    eng_dir = tmp_path / "engine"
    eng_dir.mkdir()
    eng_file = eng_dir / "agent.py"
    eng_file.write_text("VERSION = 1\n", encoding="utf-8")
    ds = _two_case_dataset("independent")
    ds_file.write_text(
        json.dumps(
            {
                "dataset_version": ds.dataset_version,
                "split": ds.split,
                "cases": [
                    {
                        "case_id": c.case_id, "seed": c.seed, "workload": c.workload,
                        "faults": [], "changes": [],
                        "expected": {"incident": c.expected.incident, "causes": [{"category": x.category, "service": x.service} for x in c.expected.causes], "abstain": c.expected.abstain},
                        "relevant_docs": [], "label_note": c.label_note, "difficulty": c.difficulty,
                    }
                    for c in ds.cases
                ],
            }
        ),
        encoding="utf-8",
    )
    manifest_path = tmp_path / "independent.manifest.json"
    manifest = write_manifest(manifest_path, dataset_path=ds_file, engine_dir=eng_dir, prompts_dir=None, root=tmp_path)
    verify_manifest(manifest_path, root=tmp_path)

    # First paid run allowed; second paid run refused unless resume matches same path.
    lock_path = tmp_path / "lock.json"
    out_a = tmp_path / "a.jsonl"
    out_b = tmp_path / "b.jsonl"
    check_and_record_paid_run(manifest["manifest_hash"], out_a, resume=False, lock_path=lock_path)
    with pytest.raises(RuntimeError, match="already has a paid run"):
        check_and_record_paid_run(manifest["manifest_hash"], out_a, resume=False, lock_path=lock_path)
    with pytest.raises(RuntimeError, match="already has a paid run"):
        check_and_record_paid_run(manifest["manifest_hash"], out_b, resume=True, lock_path=lock_path)
    # Same out file with resume=True is allowed.
    check_and_record_paid_run(manifest["manifest_hash"], out_a, resume=True, lock_path=lock_path)

    # Tampering engine file causes manifest refusal.
    eng_file.write_text("VERSION = 2\n", encoding="utf-8")
    with pytest.raises(ValueError, match="modified"):
        verify_manifest(manifest_path, root=tmp_path)


def test_history_comes_from_dev_only_and_leaves_out_the_current_case(tmp_path: Path) -> None:
    entries = load_history(DEFAULT_HISTORY_PATH)
    dev = json.loads((DEFAULT_HISTORY_PATH.parent / "dev.json").read_text(encoding="utf-8"))["cases"]
    causes = {c["case_id"]: [(x["category"], x["service"]) for x in c["expected"]["causes"]] for c in dev}
    assert all((e["cause_category"], e["origin_service"]) in causes[e["from_case"]] for e in entries)

    db = _FakeDb()
    assert seed_history(db, project_id="p1", entries=entries, current_case_id="mc-d03") == len(entries) - 1
    assert seed_history(db, project_id="p2", entries=entries, current_case_id="mc-i017") == len(entries)
    memories = [p for sql, p in db.executed if "INSERT INTO platform.incident_memory" in sql]
    incidents = {p[0] for sql, p in db.executed if "INSERT INTO platform.incidents" in sql}
    assert all(m[2] in incidents for m in memories)

    for case in ("mc-v01", "mc-i001"):
        path = tmp_path / f"{case}.json"
        path.write_text(json.dumps({"incidents": [{**entries[0], "from_case": case}]}), encoding="utf-8")
        with pytest.raises(PermissionError, match="dev split"):
            load_history(path)


class _KnowledgeDb(_FakeDb):
    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        if "FROM platform.knowledge_sources" in sql:
            return [{"id": "s", "type": "runbook", "uri": "u", "display_name": "d", "active_revision_id": "22222222-2222-4222-8222-222222222222"}]
        if "FROM platform.chunks" in sql:
            return [{"id": "33333333-3333-4333-8333-333333333333"}]
        return super().query(sql, params)


def test_case_project_copies_vectors_under_its_own_scope() -> None:
    sent: list[tuple[str, str, dict[str, Any]]] = []
    stored = [{"id": "33333333-3333-4333-8333-333333333333", "vector": [0.1], "payload": {"project_id": "old", "revision_id": "old", "path": "a.md"}}]

    class _Copier(VectorCopier):
        def _send(self, method: str, suffix: str, body: dict[str, Any]) -> dict[str, Any]:
            sent.append((method, suffix, body))
            return {"result": {"points": stored, "next_page_offset": None}}

    db = _KnowledgeDb()
    copier = _Copier("http://q", "c")
    project = create_case_project(
        db, run_tag="r", case_index=0, seed=1, source_project_id="11111111-1111-4111-8111-111111111111", vectors=copier,
    )
    point = sent[-1][2]["points"][0]
    chunk_insert = next(p for sql, p in db.executed if "INSERT INTO platform.chunks" in sql)
    assert point["id"] == chunk_insert[0] != stored[0]["id"]
    assert point["payload"]["project_id"] == project.project_id
    assert point["payload"]["revision_id"] == project.pinned_revisions[0]

    stored.clear()
    with pytest.raises(RuntimeError, match="0 of 1"):
        create_case_project(
            db, run_tag="r", case_index=1, seed=1, source_project_id="11111111-1111-4111-8111-111111111111", vectors=copier,
        )


def test_infrastructure_is_routed_to_the_current_project(tmp_path: Path) -> None:
    target = tmp_path / "cadvisor.json"
    target.write_text(json.dumps([{"targets": ["cadvisor:8080"], "labels": {"iq_project": "old"}}]), encoding="utf-8")
    keys = tmp_path / "keys" / "k.json"
    keys.parent.mkdir()
    project = ProjectContext("new", "w", "n", "s", "i", "d", "dk", (), "iqs_x")
    route_infrastructure(project, metrics_dir=str(tmp_path), source_keys_file=str(keys))
    assert json.loads(target.read_text(encoding="utf-8"))[0] == {"targets": ["cadvisor:8080"], "labels": {"iq_project": "new"}}
    assert json.loads(keys.read_text(encoding="utf-8")) == {"docker": "iqs_x"}


def test_overlap_caps_engine_concurrency_at_two(tmp_path: Path) -> None:
    ds = _two_case_dataset("dev")
    db = _FakeDb()
    lock = threading.Lock()
    in_flight = 0
    max_seen = 0

    def engine_fn(url: str, payload: dict, headers: dict, timeout: float):
        nonlocal in_flight, max_seen
        with lock:
            in_flight += 1
            max_seen = max(max_seen, in_flight)
        time.sleep(0.03)
        with lock:
            in_flight -= 1
        return (
            200,
            {"status": "insufficient_evidence", "hypotheses": [], "observations": [], "evidence_registry": []},
            {"x-ai-input-tokens": "0", "x-ai-output-tokens": "0", "x-ai-total-tokens": "0", "x-ai-model-calls": "0"},
        )

    summary = run_matched_eval(
        ds,
        cfg=_cfg(tmp_path, provider="fixture", max_usd=None, overlap=True, strategies=("rules", "causal", "agent")),
        db=db,
        out_path=tmp_path / "ov.jsonl",
        injector=CompositeInjector({}, FaultWatchdog({})),
        change_injector=ChangeRecordInjector("http://127.0.0.1:4000", http_fn=lambda *a, **k: (201, {})),
        engine_fn=engine_fn,
        poll_incidents_fn=lambda pid: [],
        traffic_factory=lambda *a: _FakeTraffic(),
        sleep_fn=lambda s: None,
        align_fn=lambda: 0.0,
    )
    assert summary["written_records"] == 6
    assert max_seen <= 2


def test_traffic_overlaps_and_uses_the_sessions_it_creates() -> None:
    lock = threading.Lock()
    running = peak = 0
    calls: list[tuple[str, str | None]] = []

    def slow(url: str, **kwargs: Any) -> tuple[int, dict[str, Any]]:
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
            calls.append((url.rsplit("/", 1)[-1], (kwargs.get("headers") or {}).get("Authorization")))
        time.sleep(0.2)
        with lock:
            running -= 1
        return 200, {"token": "session-1"}

    driver = _SeededTrafficDriver("http://gateway", {"target_rps": 20, "mix": {"browse": 0.2, "auth": 0.8, "checkout": 0.0, "order_lookup": 0.0}}, 7, slow)
    driver.start()
    time.sleep(1.0)
    driver.stop()
    assert peak >= 3
    verified = [auth for name, auth in calls if name == "verify"]
    assert verified and set(verified) == {"Bearer session-1"}
    assert driver.errors == 0


def test_routing_returns_to_its_project_even_after_a_failed_run(tmp_path: Path) -> None:
    key = tmp_path / "ingestion-key"
    key.write_text("original", encoding="utf-8")
    key.chmod(0o600)
    with pytest.raises(RuntimeError):
        with preserved_routing(ingestion_key_file=str(key), source_keys_file=str(tmp_path / "absent.json")):
            key.write_text("case", encoding="utf-8")
            raise RuntimeError("stopped")
    assert key.read_text(encoding="utf-8") == "original"
    assert key.stat().st_mode & 0o777 == 0o600


def test_the_freeze_covers_the_whole_measured_system(tmp_path: Path) -> None:
    files = write_manifest(tmp_path / "manifest.json")["files"]
    for part in ("services/ai-engine/app/", "apps/api/src/investigation-tools/", "apps/api/src/topology/", "apps/worker/src/detection/", "simulation/order/src/", "evaluations/matched/"):
        assert any(name.startswith(part) for name in files), part
    assert not any("node_modules" in name or "/test/" in name for name in files)
