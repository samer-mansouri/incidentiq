"""Tests for fault injector allowlists, label guards, limit restore, and exception cleanup."""

from __future__ import annotations

import json
import subprocess

import pytest

from evaluations.matched.injectors import (
    ChangeRecordInjector,
    CompositeInjector,
    ContainerInjector,
    ControllerInjector,
    FaultHandle,
    FaultWatchdog,
    PostgresInjector,
    ToxiproxyInjector,
)
from evaluations.matched.schema import ChangeSpec, FaultSpec


def test_controller_injector_allowlist_and_cleanup() -> None:
    calls: list[tuple[str, str]] = []

    def fake_http(url: str, *, method: str = "GET", payload=None, headers=None, timeout_seconds=15.0):
        calls.append((method, url))
        if url.endswith("/demo/runs") and method == "POST":
            return 201, {"id": "run-1"}
        if url.endswith("/faults") and method == "POST":
            return 201, {"fault_id": "flt-1"}
        return 200, {"active": False}

    inj = ControllerInjector("http://ctrl:4200", jwt_secret="s", http_fn=fake_http)
    with pytest.raises(ValueError, match="does not allow service"):
        inj.start(FaultSpec("controller", "sim-auth", {"scenario_id": "S01"}), {"project_id": "p", "seed": 1, "workload_config": {}})

    h = inj.start(FaultSpec("controller", "sim-payment", {"scenario_id": "S01", "status_code": 503}), {"project_id": "p", "seed": 1, "workload_config": {}})
    inj.clear(h)
    assert inj.verify_cleared(h) is True
    assert ("DELETE", "http://ctrl:4200/demo/runs/run-1/faults/flt-1") in calls


def test_container_injector_checks_label_and_restores_limits() -> None:
    commands: list[list[str]] = []
    current_label = "other-project"

    def fake_cmd(args: list[str], timeout: float = 20.0):
        assert isinstance(args, list)
        commands.append(args)
        if args[1] == "inspect":
            stdout = json.dumps([
                {
                    "Config": {"Labels": {"com.docker.compose.project": current_label}},
                    "HostConfig": {"NanoCpus": 500_000_000, "Memory": 268435456, "MemorySwap": 536870912},
                    "State": {"Running": True, "Paused": False},
                }
            ])
            return subprocess.CompletedProcess(args, 0, stdout=stdout, stderr="")
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    inj = ContainerInjector("eval-stack", {"sim-payment": "eval-pay-1"}, cmd_fn=fake_cmd)
    with pytest.raises(PermissionError, match="EVAL_COMPOSE_PROJECT"):
        inj.start(FaultSpec("container", "sim-payment", {"action": "stop"}), {})

    current_label = "eval-stack"
    h = inj.start(FaultSpec("container", "sim-payment", {"action": "update_limits", "cpus": 0.1, "memory": "96m"}), {})
    inj.clear(h)
    assert ["docker", "update", "--cpus", "0.10", "--memory", "96m", "--memory-swap", "96m", "eval-pay-1"] in commands
    assert ["docker", "update", "--cpus", "0.50", "--memory", "268435456", "--memory-swap", "536870912", "eval-pay-1"] in commands
    assert inj.verify_cleared(h) is True


def test_toxiproxy_injector_allowlist_and_lifecycle() -> None:
    toxics: list[dict] = []

    def fake_http(url: str, *, method: str = "GET", payload=None, headers=None, timeout_seconds=15.0):
        if method == "POST":
            toxics.append(payload)
            return 201, payload
        if method == "DELETE":
            name = url.rsplit("/", 1)[-1]
            toxics[:] = [t for t in toxics if t["name"] != name]
            return 204, {}
        return 200, {"toxics": list(toxics)}

    inj = ToxiproxyInjector("http://tp:8474", http_fn=fake_http)
    with pytest.raises(ValueError, match="not in allowlist"):
        inj.start(FaultSpec("toxiproxy", "sim-order", {"proxy": "bad_proxy"}), {"seed": 1})
    h = inj.start(FaultSpec("toxiproxy", "sim-order", {"proxy": "order_payment", "latency_ms": 1200}), {"seed": 42})
    assert len(toxics) == 1
    assert inj.verify_cleared(h) is False
    inj.clear(h)
    assert inj.verify_cleared(h) is True


def test_postgres_injector_allowlist_and_cleanup() -> None:
    seen_sql: list[str] = []

    class _FakeProc:
        def poll(self):
            return 0

        def terminate(self):
            pass

        def wait(self, timeout=5.0):
            return 0

        def kill(self):
            pass

    def fake_popen(args: list[str]):
        seen_sql.append(args[-1])
        return _FakeProc()

    def fake_cmd(args: list[str], timeout: float = 20.0):
        return subprocess.CompletedProcess(args, 0, stdout="0\n", stderr="")

    inj = PostgresInjector("postgresql://iq_sim:pass@localhost/db", cmd_fn=fake_cmd, popen_fn=fake_popen)
    with pytest.raises(ValueError, match="not in simulation allowlist"):
        inj.start(FaultSpec("postgres", "sim-inventory", {"mode": "lock", "table": "incidents"}), {"seed": 1})
    h = inj.start(FaultSpec("postgres", "sim-inventory", {"mode": "lock", "table": "products"}, duration_seconds=30), {"seed": 7})
    assert "statement_timeout" in seen_sql[0]
    assert "LOCK TABLE simulation.products" in seen_sql[0]
    inj.clear(h)
    assert inj.verify_cleared(h) is True


def test_change_record_injector_validates_schema_and_hygiene() -> None:
    posted: list[dict] = []

    def fake_http(url: str, *, method: str = "GET", payload=None, headers=None, timeout_seconds=15.0):
        posted.append({"url": url, "headers": headers, "payload": payload})
        return 201, {"ok": True}

    inj = ChangeRecordInjector("http://api:4000", http_fn=fake_http)
    inj.post_change(
        ChangeSpec("sim-order", "deploy", "ord-2.0.1", "ord-2.0.0", "Update serialization library"),
        source_key="iq_src_abc",
        seed=10,
        idx=0,
    )
    assert posted[0]["url"] == "http://api:4000/api/v1/infrastructure/deployments"
    assert posted[0]["headers"]["X-Source-Key"] == "iq_src_abc"

    with pytest.raises(ValueError, match="label hygiene"):
        inj.build_record(
            ChangeSpec("sim-order", "deploy", "ord-2.0.2", "ord-2.0.1", "Roll out bad_release for S11"),
            seed=10,
            idx=1,
        )


def test_composite_injector_cleans_up_on_partial_failure() -> None:
    cleared: list[str] = []

    class _OkInj:
        name = "ok"

        def start(self, spec: FaultSpec, ctx: dict) -> FaultHandle:
            return FaultHandle("ok", spec.service)

        def clear(self, handle: FaultHandle) -> None:
            cleared.append(handle.service)

        def verify_cleared(self, handle: FaultHandle) -> bool:
            return True

    class _FailInj:
        name = "fail"

        def start(self, spec: FaultSpec, ctx: dict) -> FaultHandle:
            raise RuntimeError("boom")

        def clear(self, handle: FaultHandle) -> None:
            pass

        def verify_cleared(self, handle: FaultHandle) -> bool:
            return True

    injs = {"ok": _OkInj(), "fail": _FailInj()}
    comp = CompositeInjector(injs, FaultWatchdog(injs))
    with pytest.raises(RuntimeError, match="boom"):
        comp.start_all([FaultSpec("ok", "sim-payment", {}), FaultSpec("fail", "sim-order", {})], {})
    assert cleared == ["sim-payment"]
