"""Matched-comparison evaluation runner.

Each case executes in a fresh isolated platform project. Every strategy runs against
the same incident and input window so strategy differences remain strictly matched.
"""

from __future__ import annotations

import concurrent.futures
import contextlib
import json
import os
import threading
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from evaluations.matched import (
    DEFAULT_MAX_COST_PER_RUN_USD,
    MAX_CONCURRENT_ENGINE_CALLS,
    STRATEGIES,
    WINDOW_DURATION_SECONDS,
)
from evaluations.matched.budget import BudgetExhausted, BudgetLedger
from evaluations.matched.freeze import (
    DEFAULT_MANIFEST_PATH,
    DEFAULT_PAID_LOCK_PATH,
    check_and_record_paid_run,
    verify_manifest,
)
from evaluations.matched.hygiene import assert_no_leaks
from evaluations.matched.injectors import (
    ChangeRecordInjector,
    CompositeInjector,
    ContainerInjector,
    ControllerInjector,
    FaultHandle,
    FaultWatchdog,
    PostgresInjector,
    ToxiproxyInjector,
    default_http_request,
    sign_hs256_jwt,
)
from evaluations.matched.schema import MatchedCase, MatchedDataset
from evaluations.matched.store import (
    ProjectContext,
    SqlExecutor,
    create_case_project,
    ensure_manual_incident,
    finish_investigation,
    insert_running_investigation,
    list_validated_memories,
    load_history,
    preserved_routing,
    route_infrastructure,
    seed_history,
    VectorCopier,
    wait_for_active_revisions,
)

DEFAULT_HISTORY_PATH = Path(__file__).resolve().parent.parent / "datasets" / "matched" / "history.json"

CASE_STOCK = 100_000


# Deterministic Mulberry32 PRNG matching simulation/traffic/lib.js
def _mulberry32(seed: int) -> Callable[[], float]:
    state = seed & 0xFFFFFFFF

    def _next() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((state ^ (state >> 15)) * (1 | state)) & 0xFFFFFFFF
        t = (((t ^ (t >> 7)) * (61 | t)) & 0xFFFFFFFF) ^ t
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return _next


def _pick_operation(r: float, mix: dict[str, float]) -> str:
    c1 = float(mix["browse"])
    c2 = c1 + float(mix["auth"])
    c3 = c2 + float(mix["checkout"])
    if r < c1:
        return "browse"
    if r < c2:
        return "auth"
    if r < c3:
        return "checkout"
    return "order_lookup"


_USERS = ("alex.demo@example.invalid", "sam.demo@example.invalid", "jordan.demo@example.invalid")
_PRODUCTS = (
    "22222222-2222-4222-8222-222222222201",
    "22222222-2222-4222-8222-222222222202",
    "22222222-2222-4222-8222-222222222203",
)


class _SeededTrafficDriver:
    """Background seeded HTTP traffic driver targeting sim-gateway.

    Requests start on a fixed schedule and may overlap, as they do from real users: a driver that waits for each
    answer never fills a connection pool and slows down together with the service it should be measuring.
    """

    MAX_IN_FLIGHT = 24

    def __init__(
        self,
        gateway_url: str,
        workload: dict[str, Any],
        seed: int,
        http_fn: Callable[..., tuple[int, dict[str, Any]]] = default_http_request,
    ) -> None:
        self.gateway_url = gateway_url.rstrip("/")
        self.workload = workload
        self.seed = seed
        self.http_fn = http_fn
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._slots = threading.Semaphore(self.MAX_IN_FLIGHT)
        self._recent_refs: list[str] = []
        self.requests_sent = 0
        self.errors = 0

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=10.0)

    def _run(self) -> None:
        rand = _mulberry32(self.seed)
        rps = max(1.0, min(30.0, float(self.workload.get("target_rps", 6))))
        interval = 1.0 / rps
        mix = self.workload["mix"]
        idx = 0
        due = time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(max_workers=self.MAX_IN_FLIGHT) as pool:
            while not self._stop.is_set():
                op = _pick_operation(rand(), mix)
                user = _USERS[int(rand() * len(_USERS)) % len(_USERS)]
                product = _PRODUCTS[int(rand() * len(_PRODUCTS)) % len(_PRODUCTS)]
                idx += 1
                if self._slots.acquire(blocking=False):
                    pool.submit(self._send, op, user, product, idx)
                else:
                    self._count(errors=1)
                due += interval
                self._stop.wait(max(0.0, due - time.monotonic()))

    def _count(self, *, sent: int = 0, errors: int = 0) -> None:
        with self._lock:
            self.requests_sent += sent
            self.errors += errors

    def _send(self, op: str, user: str, product: str, idx: int) -> None:
        try:
            if op == "browse":
                self.http_fn(f"{self.gateway_url}/products", method="GET", timeout_seconds=8.0)
            elif op == "auth":
                _, session = self.http_fn(
                    f"{self.gateway_url}/auth/login", method="POST", payload={"email": user}, timeout_seconds=8.0
                )
                # A session is used after it is created, which is what reads the session cache.
                if isinstance(session, dict) and isinstance(session.get("token"), str):
                    self.http_fn(
                        f"{self.gateway_url}/auth/verify",
                        method="GET",
                        headers={"Authorization": f"Bearer {session['token']}"},
                        timeout_seconds=8.0,
                    )
            elif op == "checkout":
                st, body = self.http_fn(
                    f"{self.gateway_url}/checkout",
                    method="POST",
                    payload={"user_email": user, "items": [{"product_id": product, "quantity": 1 + (idx % 2)}]},
                    timeout_seconds=10.0,
                )
                if st in (201, 502) and isinstance(body.get("order_ref"), str):
                    with self._lock:
                        self._recent_refs = [*self._recent_refs[-39:], body["order_ref"]]
            else:
                with self._lock:
                    refs = self._recent_refs
                    ref = refs[idx % len(refs)] if refs else None
                if ref is None:
                    self.http_fn(f"{self.gateway_url}/products", method="GET", timeout_seconds=8.0)
                else:
                    self.http_fn(f"{self.gateway_url}/orders/{ref}", method="GET", timeout_seconds=8.0)
            self._count(sent=1)
        except Exception:
            self._count(errors=1)
        finally:
            self._slots.release()


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _to_iso(dt: datetime) -> str:
    return dt.isoformat().replace("+00:00", "Z")


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.strip().replace("Z", "+00:00"))
    except ValueError:
        return None


def align_to_window_boundary(
    *,
    window_seconds: int = WINDOW_DURATION_SECONDS,
    now_fn: Callable[[], float] = time.time,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> float:
    """Sleep until the next 30s wall-clock boundary and return that epoch timestamp."""
    now = now_fn()
    rem = window_seconds - (now % window_seconds)
    if 0.05 < rem < window_seconds:
        sleep_fn(rem)
    return now_fn()


def sign_internal_engine_token(secret: str) -> str:
    """Sign an HS256 internal service JWT matching InvestigationHandler."""
    now = int(time.time())
    return sign_hs256_jwt(
        {
            "sub": "matched-eval-runner",
            "iss": "incidentiq-worker",
            "aud": "ai-engine",
            "role": "internal_service",
            "scope": "investigations:execute",
            "iat": now,
            "exp": now + 180,
        },
        secret,
    )


def default_engine_call(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
    timeout_seconds: float,
) -> tuple[int, dict[str, Any], dict[str, str]]:
    req_headers = {"Accept": "application/json", "Content-Type": "application/json", **headers}
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=req_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            raw = resp.read().decode("utf-8")
            body = json.loads(raw) if raw.strip() else {}
            return resp.status, body, resp_headers
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError:
            body = {"raw": raw}
        return err.code, body, {k.lower(): v for k, v in err.headers.items()}


def load_existing_results(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    records: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            records.append(json.loads(line))
    return records


def _append_jsonl(path: Path, record: dict[str, Any], lock: threading.Lock) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, separators=(",", ":"), sort_keys=False) + "\n"
    with lock:
        with path.open("a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()


def _parse_int_header(headers: dict[str, str], name: str) -> int | None:
    raw = headers.get(name.lower())
    if raw is None or raw == "":
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _extract_cost_usd(
    provider: str,
    response: dict[str, Any] | None,
    headers: dict[str, str],
) -> float | None:
    if provider == "fixture":
        return 0.0
    if isinstance(response, dict):
        execution = response.get("execution")
        if isinstance(execution, dict) and execution.get("estimated_cost_usd") is not None:
            try:
                return float(execution["estimated_cost_usd"])
            except (TypeError, ValueError):
                pass
    raw_hdr = headers.get("x-ai-cost-usd")
    if raw_hdr:
        try:
            return float(raw_hdr)
        except ValueError:
            pass
    return None


@dataclass
class RunnerConfig:
    api_url: str
    engine_url: str
    controller_url: str
    gateway_url: str
    internal_jwt_secret: str
    source_project_id: str
    provider: str = "fixture"
    strategies: tuple[str, ...] = STRATEGIES
    max_usd: float | None = None
    max_cost_per_run_usd: float = DEFAULT_MAX_COST_PER_RUN_USD
    model_id: str | None = None
    deadline_ms: int = 60_000
    detector_wait_seconds: float = 90.0
    settle_seconds: float = 20.0
    case_timeout_seconds: float = 300.0
    ingestion_key_file: str | None = None
    overlap: bool = False
    resume: bool = False
    manifest_path: Path = DEFAULT_MANIFEST_PATH
    paid_lock_path: Path = DEFAULT_PAID_LOCK_PATH
    max_concurrent_engine_calls: int = MAX_CONCURRENT_ENGINE_CALLS
    sim_controller_jwt_secret: str = ""
    sim_controller_token: str = ""
    compose_project: str = ""
    container_map: dict[str, str] = field(default_factory=dict)
    toxiproxy_url: str = ""
    sim_dsn: str = ""
    service_fault_urls: dict[str, str] = field(default_factory=dict)
    qdrant_url: str = ""
    qdrant_collection: str = ""
    qdrant_api_key: str = ""
    history_path: str = ""
    metrics_dir: str = ""
    source_keys_file: str = ""

    @classmethod
    def from_env(cls, **overrides: Any) -> "RunnerConfig":
        container_map_raw = os.environ.get("EVAL_CONTAINER_MAP", "")
        container_map = json.loads(container_map_raw) if container_map_raw.strip() else {}
        svc_urls_raw = os.environ.get("EVAL_SERVICE_FAULT_URLS", "")
        svc_urls = json.loads(svc_urls_raw) if svc_urls_raw.strip() else {}
        data: dict[str, Any] = {
            "api_url": os.environ.get("PLATFORM_API_URL", "http://127.0.0.1:4000"),
            "engine_url": os.environ.get("AI_ENGINE_URL", "http://127.0.0.1:5000"),
            "controller_url": os.environ.get("SIM_CONTROLLER_URL", "http://127.0.0.1:4200"),
            "gateway_url": os.environ.get("SIM_GATEWAY_URL", "http://127.0.0.1:4100"),
            "internal_jwt_secret": os.environ.get("INTERNAL_SERVICE_JWT_SECRET", ""),
            "source_project_id": os.environ.get("EVAL_SOURCE_PROJECT_ID", ""),
            "ingestion_key_file": os.environ.get("EVAL_INGESTION_KEY_FILE"),
            "sim_controller_jwt_secret": os.environ.get("JWT_ACCESS_SECRET", ""),
            "sim_controller_token": os.environ.get("SIM_CONTROLLER_TOKEN", ""),
            "compose_project": os.environ.get("EVAL_COMPOSE_PROJECT", ""),
            "container_map": container_map,
            "toxiproxy_url": os.environ.get("TOXIPROXY_URL", ""),
            "sim_dsn": os.environ.get("DATABASE_URL_SIMULATION", ""),
            "service_fault_urls": svc_urls,
            "qdrant_url": os.environ.get("QDRANT_URL", ""),
            "qdrant_collection": os.environ.get("EVAL_QDRANT_COLLECTION", ""),
            "qdrant_api_key": os.environ.get("QDRANT_API_KEY", ""),
            "metrics_dir": os.environ.get("EVAL_METRICS_DIR", ""),
            "source_keys_file": os.environ.get("EVAL_SOURCE_KEYS_FILE", ""),
            "history_path": str(DEFAULT_HISTORY_PATH),
        }
        data.update(overrides)
        return cls(**data)


def build_default_injector(cfg: RunnerConfig) -> CompositeInjector:
    injectors: dict[str, Any] = {}
    if cfg.controller_url:
        injectors["controller"] = ControllerInjector(
            cfg.controller_url,
            jwt_secret=cfg.sim_controller_jwt_secret,
            static_token=cfg.sim_controller_token,
            service_fault_urls=cfg.service_fault_urls,
        )
    if cfg.compose_project and cfg.container_map:
        injectors["container"] = ContainerInjector(cfg.compose_project, cfg.container_map)
    if cfg.toxiproxy_url:
        injectors["toxiproxy"] = ToxiproxyInjector(cfg.toxiproxy_url)
    if cfg.sim_dsn:
        injectors["postgres"] = PostgresInjector(cfg.sim_dsn)
    watchdog = FaultWatchdog(injectors)
    watchdog.install_hooks()
    return CompositeInjector(injectors, watchdog)


def _execute_strategy(
    *,
    case: MatchedCase,
    split: str,
    strategy: str,
    project: ProjectContext,
    incident_id: str,
    manual_incident: bool,
    detected: bool,
    detection_latency_ms: float | None,
    incident_count: int,
    input_window: dict[str, str],
    available_memories: list[str],
    db: SqlExecutor,
    cfg: RunnerConfig,
    ledger: BudgetLedger,
    engine_fn: Callable[..., tuple[int, dict[str, Any], dict[str, str]]],
    forbidden_case_ids: tuple[str, ...],
) -> dict[str, Any]:
    run_key = f"{case.case_id}:{strategy}"
    reserved = ledger.reserve(run_key, cfg.max_cost_per_run_usd)

    inv_id, attempt = insert_running_investigation(
        db,
        project_id=project.project_id,
        incident_id=incident_id,
        strategy=strategy,
        provider_mode=cfg.provider,
        input_window=input_window,
        pinned_revisions=project.pinned_revisions,
        model_id=cfg.model_id,
    )

    req_config: dict[str, Any] = {
        "provider_mode": cfg.provider,
        "strategy": strategy,
        "max_query_rewrites": 1,
        "max_input_tokens": 9000,
        "max_output_tokens": 1800,
        "max_tool_calls": 24,
        "max_generations": 3 if strategy in {"agent", "agent_memory"} else 1,
        "max_cost_usd": min(0.25, cfg.max_cost_per_run_usd),
    }
    if cfg.model_id:
        req_config["model_id"] = cfg.model_id

    payload = {
        "schema_version": 1,
        "run_id": inv_id,
        "incident_id": incident_id,
        "project_id": project.project_id,
        "correlation_id": incident_id,
        "input_window": input_window,
        "pinned_revisions": list(project.pinned_revisions),
        "config": req_config,
        "deadline_ms": int(cfg.deadline_ms),
    }
    assert_no_leaks(payload, forbidden_case_ids=forbidden_case_ids)

    token = sign_internal_engine_token(cfg.internal_jwt_secret)
    headers = {"Authorization": f"Bearer {token}", "X-Correlation-Id": incident_id}

    started = time.monotonic()
    outcome = "unknown"
    response_body: dict[str, Any] | None = None
    resp_headers: dict[str, str] = {}
    error_message: str | None = None
    actual_cost: float | None = None

    try:
        status_code, body, resp_headers = engine_fn(
            f"{cfg.engine_url.rstrip('/')}/internal/v1/investigations/execute",
            payload,
            headers,
            max(5.0, cfg.deadline_ms / 1000.0 + 5.0),
        )
        if status_code == 200 and isinstance(body, dict) and body.get("status"):
            response_body = body
            outcome = "failed" if body.get("status") in {"failed", "cancelled"} else "succeeded"
            actual_cost = _extract_cost_usd(cfg.provider, body, resp_headers)
        elif 400 <= status_code < 500 and status_code not in (408, 429):
            outcome = "failed"
            error_message = f"HTTP {status_code}: {body}"
            actual_cost = 0.0
        else:
            # 5xx, 408, 429 after dispatch -> outcome of paid call is unknown.
            outcome = "unknown"
            error_message = f"HTTP {status_code}: {body}"
            actual_cost = None
    except Exception as exc:
        outcome = "unknown"
        error_message = str(exc)
        actual_cost = None

    wall_ms = round((time.monotonic() - started) * 1000.0, 3)
    settled_cost = ledger.settle(run_key, actual_cost)

    in_tokens = _parse_int_header(resp_headers, "x-ai-input-tokens")
    out_tokens = _parse_int_header(resp_headers, "x-ai-output-tokens")
    total_tokens = _parse_int_header(resp_headers, "x-ai-total-tokens")
    model_calls = _parse_int_header(resp_headers, "x-ai-model-calls")
    execution = (response_body or {}).get("execution") if isinstance(response_body, dict) else {}
    execution = execution if isinstance(execution, dict) else {}
    emb_tokens = execution.get("embedding_tokens")
    if emb_tokens is None and cfg.provider == "fixture":
        emb_tokens = 0

    token_usage = {
        "input_tokens": in_tokens,
        "output_tokens": out_tokens,
        "total_tokens": total_tokens,
        "embedding_tokens": emb_tokens,
        "model_calls": model_calls,
        "estimated_cost_usd": actual_cost,
        "source": resp_headers.get("x-ai-token-usage-source") or ("fixture_zero" if cfg.provider == "fixture" else "unknown"),
    }

    finish_investigation(
        db,
        project_id=project.project_id,
        investigation_id=inv_id,
        state="SUCCEEDED" if outcome == "succeeded" else "FAILED",
        latency_ms=int(round(wall_ms)),
        token_usage=token_usage,
        model_id=resp_headers.get("x-ai-model-id") or cfg.model_id,
        prompt_version=resp_headers.get("x-ai-prompt-version"),
        error_message=error_message,
    )

    return {
        "case_id": case.case_id,
        "split": split,
        "strategy": strategy,
        "provider": cfg.provider,
        "project_id": project.project_id,
        "incident_id": incident_id,
        "investigation_id": inv_id,
        "attempt": attempt,
        "manual_incident": manual_incident,
        "detected": detected,
        "detection_latency_ms": detection_latency_ms,
        "incident_count": incident_count,
        "input_window": input_window,
        "available_memories": list(available_memories),
        "outcome": outcome,
        "error": error_message,
        "wall_ms": wall_ms,
        "headers": {
            k: v
            for k, v in resp_headers.items()
            if k.startswith("x-ai-") or k == "x-langfuse-trace-id"
        },
        "input_tokens": in_tokens,
        "output_tokens": out_tokens,
        "total_tokens": total_tokens,
        "embedding_tokens": emb_tokens,
        "tool_calls": execution.get("tool_calls"),
        "generations": execution.get("generations", model_calls),
        "cost_usd": actual_cost,
        "reserved_cost_usd": reserved,
        "settled_cost_usd": settled_cost,
        "response": response_body,
        "recorded_at": _to_iso(_utc_now()),
    }


def _has_telemetry(db: SqlExecutor, project_id: str, sleep_fn: Callable[[float], None]) -> bool:
    """A case without any telemetry measures a broken setup, not the detector. Losing one service still leaves the others."""
    for _ in range(10):
        rows = db.query("SELECT 1 AS found FROM platform.telemetry_events WHERE project_id = %s LIMIT 1", (project_id,))
        if rows:
            return True
        sleep_fn(2.0)
    return False


def _poll_incidents(
    db: SqlExecutor,
    project_id: str,
    since: datetime,
    timeout_seconds: float,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> list[dict[str, Any]]:
    """Incidents that the detector opened for this case, oldest first. A failed query stops the run."""

    def read() -> list[dict[str, Any]]:
        return db.query(
            """
            SELECT i.id::text AS id, i.affected_services, min(a.created_at)::text AS detected_at
            FROM platform.incidents i
            JOIN platform.incident_alerts ia ON ia.project_id = i.project_id AND ia.incident_id = i.id
            JOIN platform.alerts a ON a.project_id = ia.project_id AND a.id = ia.alert_id
            WHERE i.project_id = %s AND i.origin = 'detector' AND a.created_at >= %s
            GROUP BY i.id
            ORDER BY min(a.created_at)
            """,
            (project_id, _to_iso(since)),
        )

    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if read():
            # Alerts of the last window may still join or open an incident.
            sleep_fn(5.0)
            return read()
        sleep_fn(2.0)
    return []


def restock_shop(shop_db: SqlExecutor) -> None:
    """Gives every case the same stock. Earlier cases sell it out, and an empty shop never reaches the payment service."""
    shop_db.execute("UPDATE simulation.products SET stock_qty = %s", (CASE_STOCK,))


def run_matched_eval(
    dataset: MatchedDataset,
    *,
    cfg: RunnerConfig,
    db: SqlExecutor,
    out_path: Path,
    shop_db: SqlExecutor | None = None,
    case_filter: set[str] | None = None,
    injector: CompositeInjector | None = None,
    change_injector: ChangeRecordInjector | None = None,
    engine_fn: Callable[..., tuple[int, dict[str, Any], dict[str, str]]] = default_engine_call,
    poll_incidents_fn: Callable[[str], list[dict[str, Any]]] | None = None,
    traffic_factory: Callable[[str, dict[str, Any], int], Any] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    align_fn: Callable[[], float] | None = None,
    now_fn: Callable[[], datetime] = _utc_now,
) -> dict[str, Any]:
    """Run matched-comparison evaluation over a dataset split."""
    for s in cfg.strategies:
        if s not in STRATEGIES:
            raise ValueError(f"Unknown strategy {s!r}; allowed: {STRATEGIES}")

    manifest_hash: str | None = None
    if dataset.split == "independent":
        manifest = verify_manifest(cfg.manifest_path)
        manifest_hash = str(manifest["manifest_hash"])
        if cfg.provider == "openai":
            check_and_record_paid_run(
                manifest_hash,
                out_path,
                resume=cfg.resume,
                lock_path=cfg.paid_lock_path,
            )

    ledger = BudgetLedger(max_usd=cfg.max_usd, provider=cfg.provider)
    existing = load_existing_results(out_path) if cfg.resume else []
    done_pairs: set[tuple[str, str]] = set()
    if cfg.resume:
        prior_spent = 0.0
        prior_unknown = 0
        for rec in existing:
            key = (str(rec["case_id"]), str(rec["strategy"]))
            done_pairs.add(key)
            if cfg.provider == "openai":
                if rec.get("outcome") == "unknown":
                    prior_unknown += 1
                    prior_spent += float(rec.get("settled_cost_usd") or rec.get("reserved_cost_usd") or cfg.max_cost_per_run_usd)
                elif rec.get("cost_usd") is not None:
                    prior_spent += float(rec["cost_usd"])
                else:
                    prior_spent += float(rec.get("settled_cost_usd") or 0.0)
        ledger.seed_prior_usage(prior_spent, unknown_count=prior_unknown)

    selected_cases = [
        c for c in dataset.cases if case_filter is None or c.case_id in case_filter
    ]
    forbidden_case_ids = tuple(c.case_id for c in dataset.cases)
    run_tag = uuid.uuid4().hex[:8]
    active_injector = injector or build_default_injector(cfg)
    active_changes = change_injector or ChangeRecordInjector(cfg.api_url)
    write_lock = threading.Lock()
    aligner = align_fn or (lambda: align_to_window_boundary(sleep_fn=sleep_fn))

    max_workers = max(1, min(MAX_CONCURRENT_ENGINE_CALLS, int(cfg.max_concurrent_engine_calls)))
    engine_pool = concurrent.futures.ThreadPoolExecutor(max_workers=max_workers)
    pending_futures: list[concurrent.futures.Future[dict[str, Any]]] = []
    budget_stopped = False
    recorded_results: list[dict[str, Any]] = []
    history = load_history(cfg.history_path) if cfg.history_path else []
    vectors = VectorCopier(cfg.qdrant_url, cfg.qdrant_collection, cfg.qdrant_api_key) if cfg.qdrant_url else None
    skipped_pairs = 0

    def _collect_future(fut: concurrent.futures.Future[dict[str, Any]]) -> dict[str, Any]:
        rec = fut.result()
        _append_jsonl(out_path, rec, write_lock)
        recorded_results.append(rec)
        return rec

    def _drain_pending() -> None:
        while pending_futures:
            _collect_future(pending_futures.pop(0))

    last_cleared: datetime | None = None
    routing = contextlib.ExitStack()
    routing.enter_context(
        preserved_routing(ingestion_key_file=cfg.ingestion_key_file, metrics_dir=cfg.metrics_dir, source_keys_file=cfg.source_keys_file)
    )
    try:
        for idx, case in enumerate(selected_cases):
            pending_strategies = [s for s in cfg.strategies if (case.case_id, s) not in done_pairs]
            skipped_pairs += len(cfg.strategies) - len(pending_strategies)
            if not pending_strategies:
                continue

            if budget_stopped:
                break

            if shop_db is not None:
                restock_shop(shop_db)

            # Services export telemetry in batches. Without this pause the last batch of a case reaches the next project.
            if last_cleared is not None:
                pause = cfg.settle_seconds - (now_fn() - last_cleared).total_seconds()
                if pause > 0:
                    sleep_fn(pause)

            project = create_case_project(
                db,
                run_tag=run_tag,
                case_index=idx,
                seed=case.seed,
                source_project_id=cfg.source_project_id,
                ingestion_key_file=cfg.ingestion_key_file,
                forbidden_case_ids=forbidden_case_ids,
                vectors=vectors,
            )
            route_infrastructure(project, metrics_dir=cfg.metrics_dir, source_keys_file=cfg.source_keys_file)
            wait_for_active_revisions(
                db,
                project.project_id,
                len(project.pinned_revisions),
                timeout_seconds=10.0,
                sleep_fn=sleep_fn,
            )

            # Every split gets the same reviewed history; only the memory strategy may read it.
            seed_history(db, project_id=project.project_id, entries=history, current_case_id=case.case_id)
            available_memories = list_validated_memories(db, project.project_id)

            traffic = (
                traffic_factory(cfg.gateway_url, case.workload, case.seed)
                if traffic_factory is not None
                else _SeededTrafficDriver(cfg.gateway_url, case.workload, case.seed)
            )
            handles: list[FaultHandle] = []
            active_injector.watchdog.start_case_timer(cfg.case_timeout_seconds)
            window_start = now_fn()
            fault_started_at = window_start
            fault_cleared_at = window_start

            try:
                traffic.start()
                baseline_s = int(case.workload.get("baseline_seconds", 30))
                if baseline_s > 0:
                    sleep_fn(baseline_s)

                aligner()
                fault_started_at = now_fn()

                for chg_idx, chg in enumerate(case.changes):
                    active_changes.post_change(
                        chg,
                        source_key=project.deployment_source_key,
                        seed=case.seed,
                        idx=chg_idx,
                        base_time=fault_started_at,
                    )

                if case.faults:
                    workload_cfg = {
                        "target_rps": case.workload["target_rps"],
                        "duration_seconds": max(10, int(case.workload.get("hold_seconds", 65))),
                        "warmup_seconds": 0,
                        "mix": case.workload["mix"],
                    }
                    handles = active_injector.start_all(
                        case.faults,
                        {
                            "project_id": project.project_id,
                            "seed": case.seed,
                            "workload_config": workload_cfg,
                        },
                    )

                hold_s = int(case.workload.get("hold_seconds", 65))
                if hold_s > 0:
                    sleep_fn(hold_s)
            finally:
                try:
                    if handles:
                        active_injector.clear_handles(handles)
                    active_injector.watchdog.clear_all()
                finally:
                    fault_cleared_at = now_fn()
                    traffic.stop()
                    last_cleared = now_fn()
            # A fault that survives its case would spoil every case after it.
            left = [k for k, ok in active_injector.watchdog.verify_all_cleared(handles).items() if not ok]
            if left:
                raise RuntimeError(f"Faults are still active: {', '.join(left)}")

            if poll_incidents_fn is None and not _has_telemetry(db, project.project_id, sleep_fn):
                raise RuntimeError("No telemetry reached the project of this case. Check the adapter and its key file.")

            if poll_incidents_fn is not None:
                incidents = poll_incidents_fn(project.project_id)
            else:
                incidents = _poll_incidents(db, project.project_id, window_start, cfg.detector_wait_seconds, sleep_fn)

            detected = len(incidents) > 0
            incident_count = len(incidents)
            detection_latency_ms: float | None = None
            if detected:
                incident_id = str(incidents[0]["id"])
                manual_incident = False
                opened_dt = _parse_iso(incidents[0].get("detected_at"))
                if opened_dt is not None:
                    detection_latency_ms = round(
                        max(0.0, (opened_dt - fault_started_at).total_seconds() * 1000.0), 3
                    )
            else:
                manual_incident = True
                affected = sorted({f.service for f in case.faults})
                incident_id = ensure_manual_incident(
                    db,
                    project_id=project.project_id,
                    seed=case.seed,
                    affected_services=affected,
                    opened_at_iso=_to_iso(window_start),
                    last_seen_at_iso=_to_iso(fault_cleared_at),
                    forbidden_case_ids=forbidden_case_ids,
                )

            input_window = {
                "start": _to_iso(window_start - timedelta(seconds=60)),
                "end": _to_iso(fault_cleared_at + timedelta(seconds=15)),
            }

            if cfg.overlap:
                # Drain any completed futures before submitting more to avoid unbounded queue.
                still_running: list[concurrent.futures.Future[dict[str, Any]]] = []
                for f in pending_futures:
                    if f.done():
                        _collect_future(f)
                    else:
                        still_running.append(f)
                pending_futures = still_running

            for strategy in pending_strategies:
                try:
                    if cfg.overlap:
                        fut = engine_pool.submit(
                            _execute_strategy,
                            case=case,
                            split=dataset.split,
                            strategy=strategy,
                            project=project,
                            incident_id=incident_id,
                            manual_incident=manual_incident,
                            detected=detected,
                            detection_latency_ms=detection_latency_ms,
                            incident_count=incident_count,
                            input_window=input_window,
                            available_memories=available_memories,
                            db=db,
                            cfg=cfg,
                            ledger=ledger,
                            engine_fn=engine_fn,
                            forbidden_case_ids=forbidden_case_ids,
                        )
                        pending_futures.append(fut)
                    else:
                        rec = _execute_strategy(
                            case=case,
                            split=dataset.split,
                            strategy=strategy,
                            project=project,
                            incident_id=incident_id,
                            manual_incident=manual_incident,
                            detected=detected,
                            detection_latency_ms=detection_latency_ms,
                            incident_count=incident_count,
                            input_window=input_window,
                            available_memories=available_memories,
                            db=db,
                            cfg=cfg,
                            ledger=ledger,
                            engine_fn=engine_fn,
                            forbidden_case_ids=forbidden_case_ids,
                        )
                        _append_jsonl(out_path, rec, write_lock)
                        recorded_results.append(rec)
                except BudgetExhausted:
                    budget_stopped = True
                    break

            if cfg.overlap and budget_stopped:
                _drain_pending()
                break

        _drain_pending()
    finally:
        engine_pool.shutdown(wait=True)
        routing.close()

    return {
        "split": dataset.split,
        "provider": cfg.provider,
        "manifest_hash": manifest_hash,
        "results_path": str(out_path),
        "written_records": len(recorded_results),
        "skipped_pairs": skipped_pairs,
        "budget_stopped": budget_stopped,
        "budget": ledger.summary(),
    }
