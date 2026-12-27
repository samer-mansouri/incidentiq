"""Fault injectors and watchdog for matched-comparison evaluations.

Every injector implements start / clear / verify_cleared with an explicit allowlist.
Docker actions use fixed argument lists (never a shell string) and verify the
com.docker.compose.project label equals EVAL_COMPOSE_PROJECT before acting.
"""

from __future__ import annotations

import atexit
import base64
import hashlib
import hmac
import json
import os
import re
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Protocol

from evaluations.matched import SERVICES
from evaluations.matched.hygiene import assert_no_leaks, make_external_key
from evaluations.matched.schema import ALLOWED_SCENARIOS, CONTROLLER_ALLOWED_SERVICES, ChangeSpec, FaultSpec

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DEPLOYMENT_SCHEMA_PATH = REPO_ROOT / "packages" / "contracts" / "schemas" / "deployment-record.schema.json"

ALLOWED_TOXIPROXY_PROXIES: frozenset[str] = frozenset({"order_payment", "order_inventory", "gateway_order"})
ALLOWED_SIM_TABLES: frozenset[str] = frozenset(
    {"products", "inventory_reservations", "orders", "order_items"}
)
ALLOWED_CONTAINER_SERVICES: frozenset[str] = SERVICES
DEFAULT_SIM_LOCK_TIMEOUT_MS = 120_000
_SAFE_NAME_RE = re.compile(r"^[a-zA-Z0-9_.-]+$")


def _utc_now_iso(offset_seconds: int = 0) -> str:
    dt = datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)
    return dt.isoformat().replace("+00:00", "Z")


def default_http_request(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout_seconds: float = 15.0,
) -> tuple[int, dict[str, Any]]:
    req_headers = {"Accept": "application/json", **(headers or {})}
    data: bytes | None = None
    if payload is not None:
        req_headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            raw = resp.read().decode("utf-8")
            body = json.loads(raw) if raw.strip() else {}
            return resp.status, body
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError:
            body = {"raw": raw}
        return err.code, body


def sign_hs256_jwt(payload: dict[str, Any], secret: str) -> str:
    if not secret:
        raise ValueError("JWT secret is required")
    header = base64.urlsafe_b64encode(b'{"alg":"HS256","typ":"JWT"}').rstrip(b"=").decode("ascii")
    body = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).rstrip(b"=").decode("ascii")
    signing_input = f"{header}.{body}".encode("ascii")
    sig = base64.urlsafe_b64encode(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()).rstrip(b"=").decode("ascii")
    return f"{header}.{body}.{sig}"


def _default_cmd_runner(args: list[str], timeout: float = 20.0) -> subprocess.CompletedProcess[str]:
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        raise TypeError("Command must be a fixed list of strings")
    return subprocess.run(args, shell=False, check=True, capture_output=True, text=True, timeout=timeout)


@dataclass
class FaultHandle:
    injector: str
    service: str
    data: dict[str, Any] = field(default_factory=dict)
    cleared: bool = False


class Injector(Protocol):
    name: str

    def start(self, spec: FaultSpec, ctx: dict[str, Any]) -> FaultHandle: ...
    def clear(self, handle: FaultHandle) -> None: ...
    def verify_cleared(self, handle: FaultHandle) -> bool: ...


HttpFn = Callable[..., tuple[int, dict[str, Any]]]
CmdFn = Callable[..., subprocess.CompletedProcess[str]]


class ControllerInjector:
    """Injects allowlisted S00-S17 scenarios via the sim-controller HTTP API."""

    name = "controller"

    def __init__(
        self,
        controller_url: str,
        *,
        jwt_secret: str = "",
        static_token: str = "",
        service_fault_urls: dict[str, str] | None = None,
        http_fn: HttpFn = default_http_request,
    ) -> None:
        self.controller_url = controller_url.rstrip("/")
        self.jwt_secret = jwt_secret
        self.static_token = static_token
        self.service_fault_urls = dict(service_fault_urls or {})
        self.http_fn = http_fn

    def _headers(self) -> dict[str, str]:
        if self.static_token:
            return {"Authorization": f"Bearer {self.static_token}"}
        now = int(time.time())
        tok = sign_hs256_jwt(
            {"sub": "eval-runner", "role": "demo-operator", "iat": now, "exp": now + 600},
            self.jwt_secret,
        )
        return {"Authorization": f"Bearer {tok}"}

    def validate(self, spec: FaultSpec) -> None:
        scenario_id = spec.params.get("scenario_id")
        if scenario_id not in ALLOWED_SCENARIOS:
            raise ValueError(f"Scenario {scenario_id!r} is not allowlisted")
        short = spec.service[4:] if spec.service.startswith("sim-") else spec.service
        allowed_svcs = CONTROLLER_ALLOWED_SERVICES[scenario_id]
        if short not in allowed_svcs:
            raise ValueError(f"Scenario {scenario_id} does not allow service {short!r}")
        if not (5 <= int(spec.duration_seconds) <= 300):
            raise ValueError("duration_seconds must be between 5 and 300")

    def start(self, spec: FaultSpec, ctx: dict[str, Any]) -> FaultHandle:
        self.validate(spec)
        short = spec.service[4:] if spec.service.startswith("sim-") else spec.service
        headers = self._headers()
        sim_run_id = ctx.get("sim_run_id")
        if not sim_run_id:
            st, body = self.http_fn(
                f"{self.controller_url}/demo/runs",
                method="POST",
                payload={
                    "demo_project_id": ctx["project_id"],
                    "seed": int(ctx["seed"]),
                    "workload_config": ctx["workload_config"],
                },
                headers=headers,
            )
            if st not in (200, 201) or not body.get("id"):
                raise RuntimeError(f"Controller run start failed ({st}): {body}")
            sim_run_id = str(body["id"])
            ctx["sim_run_id"] = sim_run_id

        ctrl_params = {k: v for k, v in spec.params.items() if k != "scenario_id"}
        payload = {
            "scenario_id": spec.params["scenario_id"],
            "service": short,
            "duration_seconds": int(spec.duration_seconds),
            "parameters": ctrl_params,
        }
        st, body = self.http_fn(
            f"{self.controller_url}/demo/runs/{sim_run_id}/faults",
            method="POST",
            payload=payload,
            headers=headers,
        )
        if st not in (200, 201):
            raise RuntimeError(f"Controller fault start failed ({st}): {body}")
        fault_id = str(body.get("fault_id") or body.get("id") or "")
        return FaultHandle(
            injector=self.name,
            service=spec.service,
            data={"sim_run_id": sim_run_id, "fault_id": fault_id, "short": short},
        )

    def clear(self, handle: FaultHandle) -> None:
        headers = self._headers()
        run_id = handle.data.get("sim_run_id")
        fault_id = handle.data.get("fault_id")
        errors: list[str] = []
        if run_id and fault_id:
            try:
                st, body = self.http_fn(
                    f"{self.controller_url}/demo/runs/{run_id}/faults/{fault_id}",
                    method="DELETE",
                    headers=headers,
                    timeout_seconds=10.0,
                )
                if st not in (200, 204, 404):
                    errors.append(f"DELETE fault returned {st}: {body}")
            except Exception as exc:
                errors.append(str(exc))
        # Belt-and-braces reset of the service fault URL if configured.
        short = handle.data.get("short") or handle.service.removeprefix("sim-")
        fault_url = self.service_fault_urls.get(short)
        if fault_url:
            try:
                self.http_fn(fault_url, method="DELETE", timeout_seconds=5.0)
            except Exception as exc:
                errors.append(str(exc))
        if run_id:
            try:
                self.http_fn(
                    f"{self.controller_url}/demo/runs/{run_id}/stop",
                    method="POST",
                    payload={},
                    headers=headers,
                    timeout_seconds=10.0,
                )
            except Exception as exc:
                errors.append(str(exc))
        handle.cleared = not errors
        if errors:
            raise RuntimeError("Controller clear errors: " + "; ".join(errors))

    def verify_cleared(self, handle: FaultHandle) -> bool:
        if handle.data.get("short") == "collector":
            st, body = self.http_fn(f"{self.controller_url}/internal/telemetry-state", method="GET", timeout_seconds=5.0)
            return st == 200 and not bool(body.get("telemetry_dropped"))
        fault_url = self.service_fault_urls.get(handle.data.get("short", ""))
        if not fault_url:
            return handle.cleared
        st, body = self.http_fn(fault_url, method="GET", timeout_seconds=5.0)
        return st == 200 and not bool(body.get("active", False))


class ContainerInjector:
    """Applies docker stop/pause/update limits ONLY to containers in EVAL_COMPOSE_PROJECT."""

    name = "container"

    def __init__(
        self,
        compose_project: str,
        container_map: dict[str, str],
        *,
        cmd_fn: CmdFn = _default_cmd_runner,
    ) -> None:
        if not compose_project or not _SAFE_NAME_RE.match(compose_project):
            raise ValueError("EVAL_COMPOSE_PROJECT must be a non-empty safe identifier")
        self.compose_project = compose_project
        self.container_map = dict(container_map)
        self.cmd_fn = cmd_fn

    def _resolve_and_verify(self, service: str) -> tuple[str, dict[str, Any]]:
        if service not in ALLOWED_CONTAINER_SERVICES:
            raise ValueError(f"Service {service!r} is not in container allowlist")
        container = self.container_map.get(service)
        if not container or not _SAFE_NAME_RE.match(container):
            raise ValueError(f"No allowlisted container configured for {service!r}")
        proc = self.cmd_fn(["docker", "inspect", container])
        items = json.loads(proc.stdout)
        if not isinstance(items, list) or not items:
            raise RuntimeError(f"Container {container!r} not found")
        info = items[0]
        labels = ((info.get("Config") or {}).get("Labels") or {})
        actual_project = labels.get("com.docker.compose.project")
        if actual_project != self.compose_project:
            raise PermissionError(
                f"Refusing docker action on {container!r}: label com.docker.compose.project="
                f"{actual_project!r} does not match EVAL_COMPOSE_PROJECT={self.compose_project!r}"
            )
        return container, info

    def start(self, spec: FaultSpec, ctx: dict[str, Any]) -> FaultHandle:
        action = spec.params.get("action")
        if action not in {"stop", "pause", "update_limits"}:
            raise ValueError(f"Unsupported container action: {action!r}")
        container, info = self._resolve_and_verify(spec.service)
        host_cfg = info.get("HostConfig") or {}
        original = {
            "nano_cpus": int(host_cfg.get("NanoCpus") or 0),
            "memory": int(host_cfg.get("Memory") or 0),
            "memory_swap": int(host_cfg.get("MemorySwap") or 0),
        }

        if action == "stop":
            self.cmd_fn(["docker", "stop", "--time", "2", container])
        elif action == "pause":
            self.cmd_fn(["docker", "pause", container])
        else:
            args = ["docker", "update"]
            if spec.params.get("cpus") is not None:
                cpus = float(spec.params["cpus"])
                if not (0.05 <= cpus <= 4.0):
                    raise ValueError(f"cpus out of safe range: {cpus}")
                args.extend(["--cpus", f"{cpus:.2f}"])
            if spec.params.get("memory") is not None:
                mem = str(spec.params["memory"])
                if not re.fullmatch(r"\d+[mMgG]", mem):
                    raise ValueError(f"Invalid memory limit format: {mem!r}")
                args.extend(["--memory", mem, "--memory-swap", mem])
            args.append(container)
            self.cmd_fn(args)

        return FaultHandle(
            injector=self.name,
            service=spec.service,
            data={"container": container, "action": action, "original": original},
        )

    def clear(self, handle: FaultHandle) -> None:
        container, _ = self._resolve_and_verify(handle.service)
        action = handle.data["action"]
        if action == "stop":
            self.cmd_fn(["docker", "start", container])
        elif action == "pause":
            self.cmd_fn(["docker", "unpause", container])
        elif action == "update_limits":
            orig = handle.data.get("original") or {}
            args = ["docker", "update"]
            nano_cpus = int(orig.get("nano_cpus") or 0)
            memory = int(orig.get("memory") or 0)
            memory_swap = int(orig.get("memory_swap") or 0)
            args.extend(["--cpus", f"{nano_cpus / 1e9:.2f}" if nano_cpus > 0 else "0"])
            if memory > 0:
                args.extend(["--memory", str(memory), "--memory-swap", str(memory_swap if memory_swap >= memory else -1)])
            else:
                args.extend(["--memory", "0", "--memory-swap", "0"])
            args.append(container)
            self.cmd_fn(args)
        handle.cleared = True

    def verify_cleared(self, handle: FaultHandle) -> bool:
        _, info = self._resolve_and_verify(handle.service)
        state = info.get("State") or {}
        action = handle.data["action"]
        if action == "stop":
            return bool(state.get("Running")) and not bool(state.get("Paused"))
        if action == "pause":
            return bool(state.get("Running")) and not bool(state.get("Paused"))
        orig = handle.data.get("original") or {}
        host_cfg = info.get("HostConfig") or {}
        return (
            int(host_cfg.get("NanoCpus") or 0) == int(orig.get("nano_cpus") or 0)
            and int(host_cfg.get("Memory") or 0) == int(orig.get("memory") or 0)
        )


class ToxiproxyInjector:
    """Adds/removes latency or timeout toxics on allowlisted Toxiproxy links."""

    name = "toxiproxy"

    def __init__(self, base_url: str, *, http_fn: HttpFn = default_http_request) -> None:
        self.base_url = base_url.rstrip("/")
        self.http_fn = http_fn

    def start(self, spec: FaultSpec, ctx: dict[str, Any]) -> FaultHandle:
        proxy = str(spec.params.get("proxy") or "order_payment")
        if proxy not in ALLOWED_TOXIPROXY_PROXIES:
            raise ValueError(f"Proxy {proxy!r} is not in allowlist")
        toxic_type = str(spec.params.get("toxic_type") or "latency")
        if toxic_type not in {"latency", "timeout"}:
            raise ValueError(f"Unsupported toxic_type: {toxic_type!r}")
        toxic_name = f"eval_{proxy}_{int(ctx.get('seed', 0))}"

        if toxic_type == "latency":
            attrs = {
                "latency": int(spec.params.get("latency_ms", 1200)),
                "jitter": int(spec.params.get("jitter_ms", 100)),
            }
        else:
            attrs = {"timeout": int(spec.params.get("timeout_ms", 2000))}

        st, body = self.http_fn(
            f"{self.base_url}/proxies/{proxy}/toxics",
            method="POST",
            payload={
                "name": toxic_name,
                "type": toxic_type,
                "stream": str(spec.params.get("stream") or "downstream"),
                "toxicity": float(spec.params.get("toxicity", 1.0)),
                "attributes": attrs,
            },
        )
        if st not in (200, 201):
            raise RuntimeError(f"Toxiproxy add toxic failed ({st}): {body}")
        return FaultHandle(
            injector=self.name,
            service=spec.service,
            data={"proxy": proxy, "toxic_name": toxic_name},
        )

    def clear(self, handle: FaultHandle) -> None:
        proxy = handle.data["proxy"]
        toxic_name = handle.data["toxic_name"]
        st, body = self.http_fn(
            f"{self.base_url}/proxies/{proxy}/toxics/{toxic_name}",
            method="DELETE",
            timeout_seconds=10.0,
        )
        if st not in (200, 204, 404):
            raise RuntimeError(f"Toxiproxy delete toxic failed ({st}): {body}")
        handle.cleared = True

    def verify_cleared(self, handle: FaultHandle) -> bool:
        proxy = handle.data["proxy"]
        toxic_name = handle.data["toxic_name"]
        st, body = self.http_fn(f"{self.base_url}/proxies/{proxy}", method="GET", timeout_seconds=5.0)
        if st != 200:
            return False
        toxics = body.get("toxics") or []
        return all(t.get("name") != toxic_name for t in toxics)


class PostgresInjector:
    """Runs bounded locks or slow queries on simulation tables using the simulation role ONLY."""

    name = "postgres"

    def __init__(
        self,
        sim_dsn: str,
        *,
        cmd_fn: CmdFn | None = None,
        popen_fn: Callable[[list[str]], subprocess.Popen[str]] | None = None,
    ) -> None:
        if not sim_dsn:
            raise ValueError("DATABASE_URL_SIMULATION is required for postgres injector")
        self.sim_dsn = sim_dsn
        self.cmd_fn = cmd_fn or _default_cmd_runner
        self.popen_fn = popen_fn or (
            lambda args: subprocess.Popen(
                args, shell=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
            )
        )
        self._procs: dict[str, subprocess.Popen[str]] = {}

    def _build_sql(self, spec: FaultSpec, app_name: str) -> str:
        table = str(spec.params.get("table") or "products")
        if table not in ALLOWED_SIM_TABLES:
            raise ValueError(f"Table {table!r} is not in simulation allowlist")
        mode = str(spec.params.get("mode") or "lock")
        duration = max(1, min(int(spec.duration_seconds), 120))
        timeout_ms = min(DEFAULT_SIM_LOCK_TIMEOUT_MS, (duration + 10) * 1000)
        safe_app = re.sub(r"[^a-zA-Z0-9_-]", "", app_name)[:48]
        if mode == "lock":
            lock_mode = str(spec.params.get("lock_mode") or "EXCLUSIVE")
            if lock_mode not in {"SHARE", "EXCLUSIVE", "ACCESS EXCLUSIVE"}:
                raise ValueError(f"Unsupported lock_mode: {lock_mode!r}")
            return (
                f"SET application_name = '{safe_app}'; "
                f"SET statement_timeout = {timeout_ms}; "
                f"BEGIN; LOCK TABLE simulation.{table} IN {lock_mode} MODE; "
                f"SELECT pg_sleep({duration}); COMMIT;"
            )
        if mode == "slow_query":
            sleep_s = max(1, min(int(spec.params.get("sleep_seconds", duration)), 60))
            return (
                f"SET application_name = '{safe_app}'; "
                f"SET statement_timeout = {timeout_ms}; "
                f"SELECT count(*), pg_sleep({sleep_s}) FROM simulation.{table};"
            )
        raise ValueError(f"Unsupported postgres mode: {mode!r}")

    def start(self, spec: FaultSpec, ctx: dict[str, Any]) -> FaultHandle:
        app_name = f"eval_sim_{int(ctx.get('seed', 0))}_{int(time.time())}"
        sql = self._build_sql(spec, app_name)
        proc = self.popen_fn(["psql", self.sim_dsn, "-v", "ON_ERROR_STOP=1", "-c", sql])
        self._procs[app_name] = proc
        return FaultHandle(
            injector=self.name,
            service=spec.service,
            data={"app_name": app_name, "table": spec.params.get("table", "products")},
        )

    def clear(self, handle: FaultHandle) -> None:
        app_name = re.sub(r"[^a-zA-Z0-9_-]", "", str(handle.data["app_name"]))[:48]
        try:
            self.cmd_fn(
                [
                    "psql",
                    self.sim_dsn,
                    "-t",
                    "-A",
                    "-c",
                    f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                    f"WHERE application_name = '{app_name}' AND pid <> pg_backend_pid();",
                ]
            )
        finally:
            proc = self._procs.pop(app_name, None)
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
        handle.cleared = True

    def verify_cleared(self, handle: FaultHandle) -> bool:
        app_name = re.sub(r"[^a-zA-Z0-9_-]", "", str(handle.data["app_name"]))[:48]
        proc = self.cmd_fn(
            [
                "psql",
                self.sim_dsn,
                "-t",
                "-A",
                "-c",
                f"SELECT count(*) FROM pg_stat_activity "
                f"WHERE application_name = '{app_name}' AND pid <> pg_backend_pid();",
            ]
        )
        return proc.stdout.strip() == "0"


class ChangeRecordInjector:
    """Posts schema-validated deployment/config records via POST /api/v1/infrastructure/deployments."""

    def __init__(self, api_url: str, *, http_fn: HttpFn = default_http_request) -> None:
        self.api_url = api_url.rstrip("/")
        self.http_fn = http_fn
        self._schema = json.loads(DEPLOYMENT_SCHEMA_PATH.read_text(encoding="utf-8"))

    def build_record(self, spec: ChangeSpec, *, seed: int, idx: int, base_time: datetime | None = None) -> dict[str, Any]:
        started = (base_time or datetime.now(timezone.utc)) + timedelta(seconds=spec.offset_seconds)
        finished = started + timedelta(seconds=20) if spec.status != "started" else None
        record: dict[str, Any] = {
            "schema_version": 1,
            "external_key": make_external_key(spec.service, seed, idx),
            "service": spec.service,
            "environment": "simulation",
            "kind": spec.kind,
            "revision": spec.revision,
            "previous_revision": spec.previous_revision,
            "status": spec.status,
            "change_summary": spec.change_summary,
            "config_changes": list(spec.config_changes),
            "started_at": started.isoformat().replace("+00:00", "Z"),
            "finished_at": finished.isoformat().replace("+00:00", "Z") if finished else None,
        }
        assert_no_leaks(record)
        self._validate_schema(record)
        return record

    def _validate_schema(self, record: dict[str, Any]) -> None:
        try:
            from jsonschema import Draft202012Validator, FormatChecker

            validator = Draft202012Validator(self._schema, format_checker=FormatChecker())
            errors = sorted(validator.iter_errors(record), key=lambda e: list(e.path))
            if errors:
                raise ValueError("DeploymentRecord schema invalid: " + "; ".join(e.message for e in errors))
        except ImportError:
            for req in self._schema.get("required", []):
                if req not in record:
                    raise ValueError(f"DeploymentRecord missing {req!r}")

    def post_change(
        self,
        spec: ChangeSpec,
        *,
        source_key: str,
        seed: int,
        idx: int,
        base_time: datetime | None = None,
    ) -> dict[str, Any]:
        record = self.build_record(spec, seed=seed, idx=idx, base_time=base_time)
        st, body = self.http_fn(
            f"{self.api_url}/api/v1/infrastructure/deployments",
            method="POST",
            payload=record,
            headers={"X-Source-Key": source_key},
        )
        if st not in (200, 201, 202):
            raise RuntimeError(f"Deployment record POST failed ({st}): {body}")
        return record


class FaultWatchdog:
    """Tracks active fault handles and clears every handle on timeout, exit, or signal."""

    def __init__(self, injectors: dict[str, Injector]) -> None:
        self.injectors = injectors
        self._active: list[FaultHandle] = []
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None

    def register(self, handle: FaultHandle) -> None:
        with self._lock:
            self._active.append(handle)

    def start_case_timer(self, timeout_seconds: float) -> None:
        self.cancel_case_timer()
        timer = threading.Timer(timeout_seconds, self.clear_all)
        timer.daemon = True
        timer.start()
        self._timer = timer

    def cancel_case_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def clear_all(self) -> list[str]:
        self.cancel_case_timer()
        with self._lock:
            handles = list(reversed(self._active))
            self._active.clear()
        errors: list[str] = []
        for handle in handles:
            inj = self.injectors.get(handle.injector)
            if inj is None or handle.cleared:
                continue
            try:
                inj.clear(handle)
            except Exception as exc:
                errors.append(f"{handle.injector}:{handle.service}: {exc}")
        return errors

    def verify_all_cleared(self, handles: list[FaultHandle]) -> dict[str, bool]:
        results: dict[str, bool] = {}
        for h in handles:
            inj = self.injectors.get(h.injector)
            key = f"{h.injector}:{h.service}"
            results[key] = False if inj is None else bool(inj.verify_cleared(h))
        return results

    def install_hooks(self) -> None:
        atexit.register(self.clear_all)

        def _handle_signal(signum: int, _frame: Any) -> None:
            self.clear_all()
            raise SystemExit(128 + signum)

        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                signal.signal(sig, _handle_signal)
            except ValueError:
                pass  # Not on main thread


class CompositeInjector:
    """Dispatches FaultSpecs across registered injectors with guaranteed partial cleanup."""

    def __init__(self, injectors: dict[str, Injector], watchdog: FaultWatchdog | None = None) -> None:
        self.injectors = injectors
        self.watchdog = watchdog or FaultWatchdog(injectors)

    def start_all(self, specs: tuple[FaultSpec, ...] | list[FaultSpec], ctx: dict[str, Any]) -> list[FaultHandle]:
        handles: list[FaultHandle] = []
        try:
            for spec in specs:
                inj = self.injectors.get(spec.injector)
                if inj is None:
                    raise RuntimeError(f"Injector {spec.injector!r} is not configured")
                handle = inj.start(spec, ctx)
                handles.append(handle)
                self.watchdog.register(handle)
            return handles
        except Exception:
            self.clear_handles(handles)
            raise

    def clear_handles(self, handles: list[FaultHandle]) -> list[str]:
        errors: list[str] = []
        for handle in reversed(handles):
            inj = self.injectors.get(handle.injector)
            if inj is None:
                continue
            try:
                inj.clear(handle)
            except Exception as exc:
                errors.append(f"{handle.injector}:{handle.service}: {exc}")
        return errors
