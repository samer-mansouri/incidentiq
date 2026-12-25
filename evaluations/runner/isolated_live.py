"""Isolated per-scenario live evaluation runner with end-to-end timing and cleanup."""

from __future__ import annotations

import base64
import concurrent.futures
import hashlib
import hmac
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from evaluations.datasets import ScenarioCase
from evaluations.runner.ground_truth import sanitize_scenario_input_for_engine
from evaluations.scorers.metrics import ScenarioObservation

DEFAULT_PROJECT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
DEFAULT_WORKSPACE_ID = "11111111-1111-4111-8111-111111111111"
WINDOW_DURATION_SECONDS = 30
_UUID_RE = re.compile(r"^[0-9a-fA-F-]{36}$")

SIMULATOR_FAULT_URLS = (
    "http://127.0.0.1:4103/internal/fault",  # sim-payment
    "http://127.0.0.1:4102/internal/fault",  # sim-inventory
    "http://127.0.0.1:4104/internal/fault",  # sim-order
    "http://127.0.0.1:4101/internal/fault",  # sim-auth
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.strip().replace("Z", "+00:00"))
    except ValueError:
        return None


def _http_req(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout_seconds: float = 20.0,
) -> tuple[int, dict[str, Any], dict[str, str]]:
    req_headers = {"Accept": "application/json", **(headers or {})}
    data: bytes | None = None
    if payload is not None:
        req_headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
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


def _psql_exec(
    sql: str,
    *,
    docker_container: str = "incidentiq-postgres",
    pg_user: str = "iq_platform",
    pg_db: str = "incidentiq",
) -> str:
    return subprocess.check_output(
        [
            "docker",
            "exec",
            docker_container,
            "psql",
            "-U",
            pg_user,
            "-d",
            pg_db,
            "-t",
            "-A",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            sql,
        ],
        text=True,
    )


def clear_all_simulator_faults() -> None:
    """Reset any active simulator service faults between scenario experiments."""
    for url in SIMULATOR_FAULT_URLS:
        try:
            _http_req(url, method="DELETE", timeout_seconds=5.0)
        except Exception:
            pass


def login_operator(
    api_url: str,
    email: str | None = None,
    password: str | None = None,
) -> str:
    resolved_email = email or os.environ.get("EVAL_OPERATOR_EMAIL", "e2e-lead@incidentiq.local")
    resolved_password = password or os.environ.get("EVAL_OPERATOR_PASSWORD", "IncidentIQ-E2E-Local-Only-123!")
    st, body, _ = _http_req(
        f"{api_url.rstrip('/')}/api/v1/auth/login",
        method="POST",
        payload={"email": resolved_email, "password": resolved_password},
    )
    if st not in (200, 201) or not body.get("access_token"):
        raise RuntimeError(f"Operator login failed ({st}): {body}")
    return str(body["access_token"])


def _load_jwt_access_secret() -> str:
    secret = os.environ.get("JWT_ACCESS_SECRET", "").strip()
    if secret:
        return secret
    env_path = Path(__file__).resolve().parent.parent.parent / ".env"
    if env_path.is_file():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            if line.startswith("JWT_ACCESS_SECRET="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise RuntimeError("JWT_ACCESS_SECRET not found in environment or .env")


def sign_controller_token() -> str:
    """Sign a short-lived demo-operator HS256 JWT for sim-controller."""
    secret = _load_jwt_access_secret()
    now = int(time.time())
    header = base64.urlsafe_b64encode(b'{"alg":"HS256","typ":"JWT"}').rstrip(b"=").decode("ascii")
    payload = base64.urlsafe_b64encode(
        json.dumps({"sub": "eval-operator", "role": "demo-operator", "iat": now, "exp": now + 600}).encode("utf-8")
    ).rstrip(b"=").decode("ascii")
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = base64.urlsafe_b64encode(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()).rstrip(b"=").decode("ascii")
    return f"{header}.{payload}.{sig}"


def create_isolated_project(
    *,
    api_url: str,
    operator_token: str,
    case_id: str,
    seed: int,
    source_project_id: str = DEFAULT_PROJECT_ID,
    workspace_id: str = DEFAULT_WORKSPACE_ID,
) -> tuple[str, str]:
    """Create an isolated evaluation project, clone services/knowledge, and issue an ingestion key."""
    project_id = str(uuid.uuid4())
    slug = f"eval-{re.sub(r'[^a-z0-9-]+', '-', case_id.lower()).strip('-')}-{seed}-{project_id[:8]}"
    name = f"Eval Isolated {case_id} ({seed})"

    raw_key = f"iq_eval_{uuid.uuid4().hex}"
    key_prefix = raw_key[:12]
    key_hash = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()

    sql = f"""
    INSERT INTO platform.projects (id, workspace_id, name, slug, environment)
    SELECT '{project_id}', workspace_id, '{name}', '{slug}', 'simulation'
    FROM platform.projects
    WHERE id = '{source_project_id}';

    INSERT INTO platform.ingestion_keys (id, project_id, name, key_prefix, key_hash, scopes)
    VALUES (gen_random_uuid(), '{project_id}', 'eval-{project_id[:8]}', '{key_prefix}', '{key_hash}', ARRAY['telemetry:write']::text[]);

    INSERT INTO platform.services (id, project_id, slug, display_name, environment, repository_mapping, dependencies)
    SELECT gen_random_uuid(), '{project_id}', slug, display_name, environment, repository_mapping, dependencies
    FROM platform.services
    WHERE project_id = '{source_project_id}';

    WITH src_ks AS (
        SELECT id AS old_ks_id, gen_random_uuid() AS new_ks_id,
               type, uri, display_name, status
        FROM platform.knowledge_sources
        WHERE project_id = '{source_project_id}' AND status = 'active'
    ),
    ins_ks AS (
        INSERT INTO platform.knowledge_sources (id, project_id, type, uri, display_name, status)
        SELECT new_ks_id, '{project_id}', type, uri, display_name, status
        FROM src_ks
    ),
    src_rev AS (
        SELECT r.id AS old_rev_id, gen_random_uuid() AS new_rev_id,
               k.new_ks_id, r.revision, r.content_hash, r.embedding_model, r.embedding_dim,
               r.chunk_count, r.status, r.indexed_at
        FROM platform.source_revisions r
        JOIN src_ks k ON k.old_ks_id = r.source_id
        JOIN platform.knowledge_sources ks ON ks.id = k.old_ks_id AND ks.active_revision_id = r.id
    ),
    ins_rev AS (
        INSERT INTO platform.source_revisions (id, project_id, source_id, revision, content_hash, embedding_model, embedding_dim, chunk_count, status, indexed_at)
        SELECT new_rev_id, '{project_id}', new_ks_id, revision, content_hash, embedding_model, embedding_dim, chunk_count, status, indexed_at
        FROM src_rev
    ),
    upd_ks AS (
        UPDATE platform.knowledge_sources ks
        SET active_revision_id = sr.new_rev_id
        FROM src_rev sr
        WHERE ks.id = sr.new_ks_id
    )
    INSERT INTO platform.chunks (id, project_id, source_id, revision_id, service_slug, source_type, path, line_start, line_end, symbol, heading, text_hash, text)
    SELECT gen_random_uuid(), '{project_id}', sr.new_ks_id, sr.new_rev_id,
           c.service_slug, c.source_type, c.path, c.line_start, c.line_end, c.symbol, c.heading, c.text_hash, c.text
    FROM platform.chunks c
    JOIN src_rev sr ON sr.old_rev_id = c.revision_id;
    """
    _psql_exec(sql)
    return project_id, raw_key


def cleanup_isolated_project(project_id: str) -> None:
    """Safely delete ONLY a temporary isolated evaluation project (never touches default project)."""
    if not _UUID_RE.fullmatch(project_id) or project_id == DEFAULT_PROJECT_ID:
        return
    _psql_exec(f"DELETE FROM platform.projects WHERE id = '{project_id}';")


def _send_checkout(gateway_url: str, *, suffix: str) -> tuple[int, str | None]:
    trace_id = uuid.uuid4().hex
    span_id = uuid.uuid4().hex[:16]
    traceparent = f"00-{trace_id}-{span_id}-01"
    st, _, _ = _http_req(
        f"{gateway_url.rstrip('/')}/checkout",
        method="POST",
        payload={
            "user_email": "alex.demo@example.invalid",
            "items": [{"product_id": "22222222-2222-4222-8222-222222222201", "quantity": 1}],
            "order_ref": f"eval-{suffix}-{uuid.uuid4().hex[:12]}",
        },
        headers={"traceparent": traceparent},
        timeout_seconds=12.0,
    )
    return st, trace_id


def _send_auth_verify(gateway_url: str, session_token: str) -> tuple[int, str | None]:
    trace_id = uuid.uuid4().hex
    span_id = uuid.uuid4().hex[:16]
    traceparent = f"00-{trace_id}-{span_id}-01"
    st, _, _ = _http_req(
        f"{gateway_url.rstrip('/')}/auth/verify",
        method="GET",
        headers={"traceparent": traceparent, "x-session-token": session_token},
        timeout_seconds=12.0,
    )
    return st, trace_id


def _login_sim_auth(gateway_url: str) -> str:
    st, body, _ = _http_req(
        f"{gateway_url.rstrip('/')}/auth/login",
        method="POST",
        payload={"email": "alice@example.com", "password": "password123"},
        timeout_seconds=10.0,
    )
    if st == 200 and body.get("token"):
        return str(body["token"])
    return "demo-session-token"


def _send_traffic_burst(
    *,
    gateway_url: str,
    scenario_id: str,
    count: int,
    concurrency: int = 4,
    session_token: str = "",
) -> tuple[list[int], list[str]]:
    statuses: list[int] = []
    trace_ids: list[str] = []

    def _one(idx: int) -> tuple[int, str | None]:
        if scenario_id == "S05":
            return _send_auth_verify(gateway_url, session_token)
        return _send_checkout(gateway_url, suffix=f"{scenario_id}-{idx}")

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, concurrency)) as pool:
        for st, tid in pool.map(_one, range(count)):
            statuses.append(st)
            if tid:
                trace_ids.append(tid)
    return statuses, trace_ids


def _fetch_real_otlp_events_by_traces(
    trace_ids: list[str],
    *,
    source_project_id: str = DEFAULT_PROJECT_ID,
) -> list[dict[str, Any]]:
    if not trace_ids:
        return []
    safe_ids = [t for t in trace_ids if re.fullmatch(r"[0-9a-f]{32}", t)]
    if not safe_ids:
        return []
    in_clause = ",".join(f"'{t}'" for t in safe_ids)
    sql = f"""
    SELECT json_build_object(
        'schema_version', 1,
        'event_id', event_id,
        'event_time', to_char(event_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'observed_time', to_char(observed_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'service', service_slug,
        'environment', environment,
        'severity', severity,
        'message', message,
        'trace_id', trace_id,
        'span_id', span_id,
        'request_id', request_id,
        'attributes', attributes
    )::text
    FROM platform.telemetry_events
    WHERE project_id = '{source_project_id}'
      AND trace_id IN ({in_clause})
    ORDER BY event_time ASC;
    """
    out = _psql_exec(sql)
    events: list[dict[str, Any]] = []
    for line in out.splitlines():
        line = line.strip()
        if line:
            obj = json.loads(line)
            events.append({k: v for k, v in obj.items() if v is not None})
    return events


def _ingest_into_isolated_project(
    *,
    api_url: str,
    ingestion_key: str,
    events: list[dict[str, Any]],
) -> int:
    if not events:
        return 0
    accepted = 0
    for i in range(0, len(events), 250):
        chunk = events[i : i + 250]
        st, body, _ = _http_req(
            f"{api_url.rstrip('/')}/api/v1/telemetry/logs",
            method="POST",
            payload={"schema_version": 1, "events": chunk},
            headers={"X-Ingestion-Key": ingestion_key},
        )
        if st not in (200, 201, 202):
            raise RuntimeError(f"Failed ingesting into isolated project ({st}): {body}")
        if int(body.get("accepted_count") or 0) == 0 and int(body.get("deduplicated_count") or 0) == 0:
            raise RuntimeError(f"Isolated ingestion rejected all events ({st}): {body}")
        accepted += int(body.get("accepted_count") or 0)
    return accepted


def run_isolated_live_scenario(
    case: ScenarioCase,
    *,
    controller_url: str = "http://127.0.0.1:4200",
    api_url: str = "http://127.0.0.1:4000",
    gateway_url: str = "http://127.0.0.1:4100",
    operator_token: str,
    provider_mode: str = "fixture",
) -> ScenarioObservation:
    """Execute one scenario end-to-end in an isolated project with genuine OTLP telemetry and cleanup."""
    if provider_mode == "fixture" and os.environ.get("AI_PROVIDER", "fixture") != "fixture":
        raise RuntimeError("AI_PROVIDER must be 'fixture' when provider_mode='fixture'")

    sanitized = sanitize_scenario_input_for_engine(
        {
            "case_id": case.case_id,
            "scenario_id": case.scenario_id,
            "seed": case.seed,
            "input": case.input_data,
        }
    )
    inp = sanitized["input"]
    fault_req = inp.get("fault_request")
    auth_headers = {"Authorization": f"Bearer {operator_token}"}
    ctrl_headers = {"Authorization": f"Bearer {sign_controller_token()}"}

    clear_all_simulator_faults()
    project_id, ingestion_key = create_isolated_project(
        api_url=api_url,
        operator_token=operator_token,
        case_id=case.case_id,
        seed=case.seed,
    )
    sim_run_id: str | None = None
    fault_id: str | None = None

    try:
        # 1. Start demo run & verify healthy baseline
        st_run, run_body, _ = _http_req(
            f"{controller_url.rstrip('/')}/demo/runs",
            method="POST",
            payload={
                "demo_project_id": project_id,
                "seed": case.seed,
                "workload_config": inp["workload_config"],
            },
            headers=ctrl_headers,
        )
        if st_run not in (200, 201) or not run_body.get("id"):
            raise RuntimeError(f"Failed starting demo run ({st_run}): {run_body}")
        sim_run_id = str(run_body["id"])

        base_statuses, _ = _send_traffic_burst(
            gateway_url=gateway_url,
            scenario_id="S00",
            count=3,
            concurrency=1,
        )
        if any(s != 201 for s in base_statuses):
            raise RuntimeError(f"Healthy baseline check failed before {case.case_id}: {base_statuses}")

        session_token = _login_sim_auth(gateway_url) if case.scenario_id == "S05" else ""

        # 2. Align around a 30s detector window boundary for sustained scenarios so W0 and W1
        #    are two genuine consecutive 30s wall-clock windows.
        is_sustained = case.scenario_id in {"S01", "S02", "S03", "S04", "S05"}
        if is_sustained:
            sec_in_win = time.time() % WINDOW_DURATION_SECONDS
            if sec_in_win < 19.0:
                time.sleep(19.5 - sec_in_win)
            elif sec_in_win > 25.0:
                time.sleep((WINDOW_DURATION_SECONDS - sec_in_win) + 19.5)

        fault_activated_at = _utc_now()
        if fault_req is not None and fault_req.get("scenario_id") != "S00":
            st_f, f_body, _ = _http_req(
                f"{controller_url.rstrip('/')}/demo/runs/{sim_run_id}/faults",
                method="POST",
                payload=fault_req,
                headers=ctrl_headers,
            )
            if st_f not in (200, 201):
                raise RuntimeError(f"Fault injection failed for {case.case_id} ({st_f}): {f_body}")
            fault_id = str(f_body.get("id") or f_body.get("fault_id") or "")
            fault_activated_at = _parse_iso(f_body.get("activated_at")) or _utc_now()

        # 3. Execute real traffic (W0 + W1 for sustained scenarios, single burst for S00/S09/S10)
        all_trace_ids: list[str] = []
        if is_sustained:
            _, tids0 = _send_traffic_burst(
                gateway_url=gateway_url,
                scenario_id=case.scenario_id,
                count=24,
                concurrency=4,
                session_token=session_token,
            )
            all_trace_ids.extend(tids0)
            # Wait to cross the 30s boundary into W1
            rem = WINDOW_DURATION_SECONDS - (time.time() % WINDOW_DURATION_SECONDS)
            if rem < 28.5:
                time.sleep(rem + 1.0)
            _, tids1 = _send_traffic_burst(
                gateway_url=gateway_url,
                scenario_id=case.scenario_id,
                count=24,
                concurrency=4,
                session_token=session_token,
            )
            all_trace_ids.extend(tids1)
        elif case.scenario_id == "S10":
            # S10: telemetry drop active -> 0 telemetry events ingested into isolated project
            _send_traffic_burst(
                gateway_url=gateway_url,
                scenario_id="S00",
                count=5,
                concurrency=2,
            )
        else:
            # S00 or S09 (short 2s transient burst)
            _, tids = _send_traffic_burst(
                gateway_url=gateway_url,
                scenario_id="S00" if case.scenario_id == "S00" else case.scenario_id,
                count=22 if case.scenario_id == "S00" else 8,
                concurrency=4,
                session_token=session_token,
            )
            all_trace_ids.extend(tids)

        # 4. Ingest genuine OTLP-captured events for this scenario's trace_ids into isolated project
        if case.scenario_id != "S10":
            events: list[dict[str, Any]] = []
            target_traces = max(1, int(len(all_trace_ids) * 0.9))
            for _ in range(25):
                events = _fetch_real_otlp_events_by_traces(all_trace_ids)
                distinct_traces = {e.get("trace_id") for e in events if e.get("trace_id")}
                if len(distinct_traces) >= target_traces:
                    break
                time.sleep(1.0)
            _ingest_into_isolated_project(api_url=api_url, ingestion_key=ingestion_key, events=events)

        # 5. Clear fault & observe genuine recovery traffic (before waiting for detector grace)
        fault_cleared_at: datetime | None = _utc_now() if is_sustained else None
        if fault_id:
            _http_req(
                f"{controller_url.rstrip('/')}/demo/runs/{sim_run_id}/faults/{fault_id}",
                method="DELETE",
                headers=ctrl_headers,
            )
            fault_id = None
        clear_all_simulator_faults()

        recovery_trace_ids: list[str] = []
        rec_events: list[dict[str, Any]] = []
        if is_sustained:
            rec_statuses, rec_tids = _send_traffic_burst(
                gateway_url=gateway_url,
                scenario_id="S05" if case.scenario_id == "S05" else "S00",
                count=5,
                concurrency=2,
                session_token=session_token,
            )
            recovery_trace_ids.extend(rec_tids)
            if any(s >= 500 for s in rec_statuses):
                time.sleep(1.5)
                _, rec_tids2 = _send_traffic_burst(
                    gateway_url=gateway_url,
                    scenario_id="S05" if case.scenario_id == "S05" else "S00",
                    count=5,
                    concurrency=2,
                    session_token=session_token,
                )
                recovery_trace_ids.extend(rec_tids2)
            rec_events: list[dict[str, Any]] = []
            target_rec = max(1, len(recovery_trace_ids))
            for _ in range(20):
                rec_events = _fetch_real_otlp_events_by_traces(recovery_trace_ids)
                if len({e.get("trace_id") for e in rec_events if e.get("trace_id")}) >= target_rec:
                    break
                time.sleep(1.0)
            if rec_events:
                _ingest_into_isolated_project(api_url=api_url, ingestion_key=ingestion_key, events=rec_events)

        # 6. Wait for worker detector sweep (windowEnd + 10s grace + 5s sweep)
        detected_incident = False
        incidents: list[dict[str, Any]] = []
        deadline = time.monotonic() + (65.0 if is_sustained else 22.0)
        while time.monotonic() < deadline:
            st_inc, inc_body, _ = _http_req(
                f"{api_url.rstrip('/')}/api/v1/projects/{project_id}/incidents",
                method="GET",
                headers=auth_headers,
            )
            if st_inc == 200 and (inc_body.get("items") or []):
                incidents = list(inc_body["items"])
                detected_incident = True
                break
            time.sleep(2.0)

        # 7. Retrieve or execute investigation & collect persisted outputs, evidence, and timings
        inv_detail: dict[str, Any] | None = None
        structured_output: dict[str, Any] | None = None
        detection_time_ms: float | None = None
        recovery_time_ms: float | None = None
        latency_ms: float | None = None
        in_tok: int | None = 0 if provider_mode == "fixture" else None
        out_tok: int | None = 0 if provider_mode == "fixture" else None
        emb_tok: int | None = 0 if provider_mode == "fixture" else None
        token_source = "fixture_zero_tokens" if provider_mode == "fixture" else "unknown"
        gen_cost: float | None = 0.0 if provider_mode == "fixture" else None
        emb_cost: float | None = 0.0 if provider_mode == "fixture" else None
        cost_usd: float | None = 0.0 if provider_mode == "fixture" else None
        cost_source = "fixture_zero_cost" if provider_mode == "fixture" else "unknown"
        inv_id_note = ""

        target_incident_id: str | None = incidents[0]["id"] if incidents else None

        # For S10 (incomplete telemetry), detector rightly created 0 incidents; verify abstention
        # via a bounded investigation on the empty-telemetry isolated project.
        if case.scenario_id == "S10" and target_incident_id is None:
            st_open, open_body, _ = _http_req(
                f"{api_url.rstrip('/')}/api/v1/projects/{project_id}/incidents",
                method="POST",
                payload={
                    "title": f"S10 telemetry-drop abstention check ({case.case_id})",
                    "fingerprint": f"s10-eval-{case.case_id}-{uuid.uuid4().hex[:8]}",
                    "severity": "medium",
                    "affected_services": ["payment"],
                },
                headers={**auth_headers, "Idempotency-Key": f"s10-open-{case.case_id}-{uuid.uuid4().hex[:8]}"},
            )
            if st_open in (200, 201) and open_body.get("id"):
                target_incident_id = str(open_body["id"])

        if target_incident_id is not None:
            # Find auto-dispatched investigation or trigger one
            inv_id: str | None = None
            for _ in range(5):
                rows_out = _psql_exec(
                    f"SELECT id::text FROM platform.investigations WHERE incident_id = '{target_incident_id}' ORDER BY created_at DESC LIMIT 1;"
                ).strip()
                if rows_out:
                    inv_id = rows_out.splitlines()[0].strip()
                    break
                time.sleep(1.0)

            if inv_id is None:
                st_tr, tr_body, _ = _http_req(
                    f"{api_url.rstrip('/')}/api/v1/incidents/{target_incident_id}/investigations",
                    method="POST",
                    payload={},
                    headers={**auth_headers, "Idempotency-Key": f"eval-inv-{uuid.uuid4().hex[:10]}"},
                )
                if st_tr in (200, 201, 202) and tr_body.get("id"):
                    inv_id = str(tr_body["id"])
                elif st_tr == 409:
                    inv_id = str((tr_body.get("details") or {}).get("active_investigation_id") or "")

            if inv_id:
                inv_id_note = f" inv={inv_id}"
                poll_end = time.monotonic() + 120.0
                last_inv_state = "UNKNOWN"
                while time.monotonic() < poll_end:
                    st_get, det, _ = _http_req(
                        f"{api_url.rstrip('/')}/api/v1/investigations/{inv_id}",
                        method="GET",
                        headers=auth_headers,
                    )
                    if st_get == 200:
                        last_inv_state = str(det.get("state") or "UNKNOWN")
                        if last_inv_state in ("SUCCEEDED", "FAILED", "CANCELLED"):
                            inv_detail = det
                            break
                    time.sleep(1.5)
                if inv_detail is None:
                    inv_id_note += f" timeout_state={last_inv_state}"

            if inv_detail is not None:
                finding = inv_detail.get("findings") or inv_detail.get("finding") or {}
                if isinstance(finding, dict) and isinstance(finding.get("structured_output"), dict):
                    structured_output = dict(finding["structured_output"])
                    if not structured_output.get("evidence_registry") and inv_detail.get("evidence"):
                        structured_output["evidence_registry"] = inv_detail["evidence"]

                if inv_detail.get("latency_ms") is not None:
                    latency_ms = float(inv_detail["latency_ms"])
                tu = inv_detail.get("token_usage") or {}
                if provider_mode == "openai" and isinstance(tu, dict) and tu.get("input_tokens") is not None:
                    in_tok = int(tu["input_tokens"])
                    out_tok = int(tu.get("output_tokens") or 0)
                    eu = tu.get("embedding_usage")
                    emb_tok = int(eu.get("total_tokens") or 0) if isinstance(eu, dict) else 0
                    token_source = "reported"
                    if tu.get("estimated_cost_usd") is not None:
                        gen_cost = float(tu["estimated_cost_usd"])
                        emb_cost = 0.0
                        cost_usd = gen_cost
                        cost_source = "estimated"

            # 8. Resolve real detected incident through authorized controls & compute timings
            if detected_incident and incidents:
                inc_id = incidents[0]["id"]
                opened_dt = _parse_iso(incidents[0].get("opened_at"))
                if opened_dt is not None:
                    detection_time_ms = round(
                        max(0.0, (opened_dt - fault_activated_at).total_seconds() * 1000.0), 3
                    )

                if fault_cleared_at is not None and rec_events:
                    events_by_trace: dict[str, list[dict[str, Any]]] = {}
                    for evt in rec_events:
                        tid = str(evt.get("trace_id") or "")
                        if tid:
                            events_by_trace.setdefault(tid, []).append(evt)

                    healthy_trace_dts: list[datetime] = []
                    for tid, evts in events_by_trace.items():
                        all_ok = all(
                            e.get("severity") not in ("ERROR", "FATAL", "WARN")
                            and int((e.get("attributes") or {}).get("status_code") or 200) < 500
                            for e in evts
                        )
                        if not all_ok:
                            continue
                        dts = [
                            dt
                            for e in evts
                            if (dt := _parse_iso(e.get("event_time"))) is not None and dt >= fault_cleared_at
                        ]
                        if dts:
                            healthy_trace_dts.append(max(dts))

                    if healthy_trace_dts:
                        first_healthy = min(healthy_trace_dts)
                        recovery_time_ms = round(
                            max(0.0, (first_healthy - fault_cleared_at).total_seconds() * 1000.0), 3
                        )

                # Human review + resolution (only if incident is in REVIEW_REQUIRED)
                _http_req(
                    f"{api_url.rstrip('/')}/api/v1/incidents/{inc_id}/reviews",
                    method="POST",
                    payload={"decision": "accept", "rationale": "Automated isolated eval sign-off"},
                    headers=auth_headers,
                )
                for target_state in ("MITIGATING", "RESOLVED"):
                    st_g, cur_inc, _ = _http_req(
                        f"{api_url.rstrip('/')}/api/v1/incidents/{inc_id}",
                        method="GET",
                        headers=auth_headers,
                    )
                    if st_g == 200 and cur_inc.get("version") is not None:
                        _http_req(
                            f"{api_url.rstrip('/')}/api/v1/incidents/{inc_id}/transition",
                            method="POST",
                            payload={
                                "target_state": target_state,
                                "expected_version": int(cur_inc["version"]),
                                "reason": "Isolated evaluation recovery verified",
                            },
                            headers={**auth_headers, "Idempotency-Key": f"eval-tr-{target_state}-{uuid.uuid4().hex[:8]}"},
                        )

        hyp_summary = ""
        if isinstance(structured_output, dict) and (structured_output.get("hypotheses") or []):
            top_h = structured_output["hypotheses"][0]
            if isinstance(top_h, dict):
                hyp_summary = f" top1={top_h.get('affected_service')}/{top_h.get('cause_category')}"

        gt = case.ground_truth
        return ScenarioObservation(
            case_id=case.case_id,
            scenario_id=case.scenario_id,
            seed=case.seed,
            expected_incident=bool(gt["expected_incident"]),
            detected_incident=detected_incident,
            expected_cause_category=gt.get("expected_cause_category"),
            expected_origin_service=gt.get("expected_origin_service"),
            expected_abstention=bool(gt.get("expected_abstention", False)),
            expected_relevant_doc_ids=tuple(gt.get("expected_relevant_doc_ids") or ()),
            retrieved_doc_ids=(),
            investigation_response=structured_output,
            latency_ms=latency_ms,
            detection_time_ms=detection_time_ms,
            recovery_time_ms=recovery_time_ms,
            input_tokens=in_tok,
            output_tokens=out_tok,
            embedding_tokens=emb_tok,
            token_source=token_source,
            cost_usd=cost_usd,
            generation_cost_usd=gen_cost,
            embedding_cost_usd=emb_cost,
            cost_source=cost_source,
            notes=f"isolated {provider_mode} eval (project={project_id[:8]}{inv_id_note}{hyp_summary})",
        )
    finally:
        clear_all_simulator_faults()
        if sim_run_id:
            try:
                _http_req(
                    f"{controller_url.rstrip('/')}/demo/runs/{sim_run_id}/stop",
                    method="POST",
                    payload={},
                    headers=ctrl_headers,
                )
            except Exception:
                pass
        cleanup_isolated_project(project_id)
