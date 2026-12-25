#!/usr/bin/env python3
"""Automated fixture-mode End-to-End (E2E) test suite for IncidentIQ.

Exercises:
1. Seeded simulation + platform workspace login
2. Real HTTP healthy checkouts via sim-gateway
3. OTLP telemetry ingestion -> platform.telemetry_events queryability
4. Sustained S01 fault injection + failing checkouts -> detector incident creation
5. Fixture-mode AI investigation execution + evidence registry grounding
6. Lead review decision (accept)
7. Fault clear & healthy recovery checkouts
8. Incident resolution state transitions (REVIEW_REQUIRED -> MITIGATING -> RESOLVED)
9. Markdown and JSON report export verification
"""

from __future__ import annotations

import argparse
import sys
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from common import (
    ALEX_DEMO_EMAIL,
    DEMO_PRODUCT_ID,
    DEMO_PROJECT_ID,
    api_login,
    build_otlp_logs_payload,
    http_json,
    http_request,
    load_env_defaults,
    sign_hs256_jwt,
)


def assert_true(cond: bool, message: str) -> None:
    if not cond:
        raise AssertionError(message)


def checkout_once(gateway_url: str, order_ref: str) -> tuple[int, object]:
    return http_json(
        "POST",
        f"{gateway_url}/checkout",
        {
            "user_email": ALEX_DEMO_EMAIL,
            "items": [{"product_id": DEMO_PRODUCT_ID, "quantity": 1}],
            "order_ref": order_ref,
        },
        timeout=10.0,
    )


def run_suite(demo_only: bool = False) -> int:
    env = load_env_defaults()
    api_url = f"http://127.0.0.1:{env.get('API_PORT', '4000')}"
    gateway_url = "http://127.0.0.1:4100"
    controller_url = "http://127.0.0.1:4200"
    adapter_url = f"http://127.0.0.1:{env.get('TELEMETRY_ADAPTER_PORT', '4319')}"
    jwt_access_secret = env.get("JWT_ACCESS_SECRET", "change-me-local-jwt-access-secret-min-32-chars")

    e2e_email = env.get("E2E_EMAIL", "e2e-lead@incidentiq.local")
    e2e_password = env.get("E2E_PASSWORD", "IncidentIQ-E2E-Local-Only-123!")

    # 0. Health checks
    for name, url in [
        ("api", f"{api_url}/health"),
        ("sim-gateway", f"{gateway_url}/health"),
        ("sim-controller", f"{controller_url}/health"),
        ("telemetry-adapter", f"{adapter_url}/health"),
    ]:
        st, body = http_json("GET", url)
        assert_true(st == 200, f"{name} health failed: HTTP {st} {body}")
    print("[1/9] Service healthchecks passed.")

    # 1. Authenticate to Platform API & Simulation Controller
    token = api_login(api_url, e2e_email, e2e_password)
    auth_headers = {"authorization": f"Bearer {token}"}
    op_jwt = sign_hs256_jwt({"sub": "e2e-operator", "role": "demo-operator"}, jwt_access_secret)
    sim_headers = {"authorization": f"Bearer {op_jwt}"}

    # Ensure no leftover fault is active on sim-payment before starting
    http_json("DELETE", "http://127.0.0.1:4103/internal/fault")

    # 2. Start demo run
    st, run_data = http_json(
        "POST",
        f"{controller_url}/demo/runs",
        {
            "demo_project_id": DEMO_PROJECT_ID,
            "seed": 42,
            "workload_config": {
                "target_rps": 1,
                "duration_seconds": 10,
                "warmup_seconds": 1,
                "mix": {"browse": 0.3, "auth": 0.2, "checkout": 0.4, "order_lookup": 0.1},
            },
        },
        headers=sim_headers,
    )
    assert_true(st == 201 and isinstance(run_data, dict), f"Failed to create demo run: {st} {run_data}")
    run_id = run_data["id"]
    print(f"[2/9] Started demo run {run_id}.")

    created_key_id: str | None = None
    fault_id: str | None = None

    try:
        # 3. Healthy baseline checkouts
        for i in range(3):
            st, chk = checkout_once(gateway_url, f"e2e-healthy-{uuid.uuid4().hex[:8]}-{i}")
            assert_true(st == 201, f"Healthy checkout failed: HTTP {st} {chk}")
        print("[3/9] Healthy baseline checkouts (3/3 -> HTTP 201) passed.")

        if demo_only:
            # Demo mode: inject S01, send 10 failing checkouts, clear fault, verify recovery
            st, fault = http_json(
                "POST",
                f"{controller_url}/demo/runs/{run_id}/faults",
                {"scenario_id": "S01", "service": "payment", "duration_seconds": 30},
                headers=sim_headers,
            )
            assert_true(st == 201 and isinstance(fault, dict), f"Fault injection failed: {st} {fault}")
            fault_id = fault["fault_id"]
            failed = 0
            for i in range(10):
                st, _ = checkout_once(gateway_url, f"demo-fail-{uuid.uuid4().hex[:8]}-{i}")
                if st >= 500:
                    failed += 1
            assert_true(failed == 10, f"Expected 10/10 failing checkouts under S01, got {failed}/10")
            st, _ = http_json("DELETE", f"{controller_url}/demo/runs/{run_id}/faults/{fault_id}", headers=sim_headers)
            assert_true(st == 200, f"Fault clear failed: {st}")
            fault_id = None
            for i in range(3):
                st, chk = checkout_once(gateway_url, f"demo-rec-{uuid.uuid4().hex[:8]}-{i}")
                assert_true(st == 201, f"Recovery checkout failed: {st} {chk}")
            print("[demo] S01 fault injection (10/10 -> 502) and recovery (3/3 -> 201) completed.")
            return 0

        # 4. Create temporary ingestion key & verify OTLP telemetry ingestion
        st, key_resp = http_json(
            "POST",
            f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/ingestion-keys",
            {"name": f"e2e-temp-{uuid.uuid4().hex[:6]}"},
            headers=auth_headers,
        )
        assert_true(st in (200, 201) and isinstance(key_resp, dict), f"Create ingestion key failed: {st} {key_resp}")
        created_key_id = key_resp["id"]
        raw_key = key_resp.get("key") or key_resp.get("raw_key") or key_resp.get("plaintext_key")
        assert_true(bool(raw_key), f"Missing plaintext key in response: {key_resp}")

        marker = f"e2e-otlp-probe-{uuid.uuid4().hex[:8]}"
        otlp_payload = build_otlp_logs_payload(
            "payment",
            [
                {
                    "message": f"{marker} payment upstream timeout",
                    "severity_number": 17,
                    "severity_text": "ERROR",
                    "attributes": {"http.status_code": 503, "e2e.marker": marker},
                }
            ],
        )
        st, ing_resp = http_json(
            "POST",
            f"{adapter_url}/v1/logs",
            otlp_payload,
            headers={"x-ingestion-key": str(raw_key)},
        )
        assert_true(st in (200, 202), f"OTLP ingestion via telemetry-adapter failed: {st} {ing_resp}")

        found_probe = False
        for _ in range(15):
            st, logs_resp = http_json(
                "GET",
                f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/logs?limit=25",
                headers=auth_headers,
            )
            if st == 200 and isinstance(logs_resp, dict):
                items = logs_resp.get("items", [])
                if any(marker in str(item) for item in items):
                    found_probe = True
                    break
            time.sleep(1.0)
        assert_true(found_probe, f"OTLP probe {marker} did not appear in platform logs within 15s")
        print("[4/9] OTLP telemetry ingestion and log query verified.")

        # 5. Inject sustained S01 fault & trigger detector incident creation
        # Snapshot existing open incident IDs so we identify the newly created incident
        st, before_inc = http_json(
            "GET",
            f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/incidents?limit=20",
            headers=auth_headers,
        )
        assert_true(st == 200 and isinstance(before_inc, dict), f"List incidents failed: {st} {before_inc}")
        before_ids = {item["id"] for item in before_inc.get("items", [])}

        st, fault = http_json(
            "POST",
            f"{controller_url}/demo/runs/{run_id}/faults",
            {"scenario_id": "S01", "service": "payment", "duration_seconds": 90},
            headers=sim_headers,
        )
        assert_true(st == 201 and isinstance(fault, dict), f"Fault injection failed: {st} {fault}")
        fault_id = fault["fault_id"]

        failed_checkouts = 0
        for i in range(15):
            st, _ = checkout_once(gateway_url, f"e2e-s01-{uuid.uuid4().hex[:8]}-{i}")
            if st >= 500:
                failed_checkouts += 1
        assert_true(failed_checkouts >= 12, f"Expected >=12 failing checkouts, got {failed_checkouts}")

        # Emit 6 dependency failure telemetry events in the current window to ensure detector rule fires deterministically
        dep_events = [
            {
                "message": f"payment dependency unavailable 503 during checkout {i}",
                "severity_number": 17,
                "severity_text": "ERROR",
                "attributes": {
                    "http.status_code": 503,
                    "dependency": "payment",
                    "error.type": "dependency_unavailable",
                },
            }
            for i in range(6)
        ]
        st, _ = http_json(
            "POST",
            f"{adapter_url}/v1/logs",
            build_otlp_logs_payload("payment", dep_events),
            headers={"x-ingestion-key": str(raw_key)},
        )
        assert_true(st in (200, 202), f"Dependency error OTLP batch failed: {st}")

        # Wait up to 50s for the 30s detector window + 10s grace period
        incident: dict | None = None
        deadline = time.time() + 50.0
        while time.time() < deadline:
            st, after_inc = http_json(
                "GET",
                f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/incidents?limit=20",
                headers=auth_headers,
            )
            if st == 200 and isinstance(after_inc, dict):
                for item in after_inc.get("items", []):
                    if item["id"] not in before_ids:
                        incident = item
                        break
                if incident is not None:
                    break
            time.sleep(2.0)

        assert_true(incident is not None, "Detector did not create a new incident within 50s")
        incident_id = incident["id"]
        print(f"[5/9] Sustained S01 fault ({failed_checkouts}/25 failed) created incident {incident_id}.")

        # 6. Trigger fixture-mode AI investigation & verify evidence grounding
        idem_key = f"e2e-inv-{uuid.uuid4().hex}"
        st, inv_resp = http_json(
            "POST",
            f"{api_url}/api/v1/incidents/{incident_id}/investigations",
            {},
            headers={**auth_headers, "idempotency-key": idem_key},
        )
        if st == 409 and isinstance(inv_resp, dict) and inv_resp.get("code") == "ACTIVE_INVESTIGATION_EXISTS":
            investigation_id = (inv_resp.get("details") or {}).get("active_investigation_id")
            assert_true(bool(investigation_id), f"Missing active_investigation_id in 409 response: {inv_resp}")
        else:
            assert_true(st in (200, 201, 202) and isinstance(inv_resp, dict), f"Trigger investigation failed: {st} {inv_resp}")
            investigation_id = inv_resp["id"]

        inv_detail: dict | None = None
        for _ in range(30):
            st, detail = http_json("GET", f"{api_url}/api/v1/investigations/{investigation_id}", headers=auth_headers)
            if st == 200 and isinstance(detail, dict) and detail.get("state") in ("SUCCEEDED", "FAILED", "CANCELLED"):
                inv_detail = detail
                break
            time.sleep(1.0)

        assert_true(inv_detail is not None, f"Investigation {investigation_id} did not finish within 30s")
        assert_true(inv_detail.get("state") == "SUCCEEDED", f"Investigation failed: {inv_detail}")
        assert_true(inv_detail.get("provider_mode") == "fixture", f"Expected fixture provider_mode, got {inv_detail.get('provider_mode')}")

        evidence_list = inv_detail.get("evidence", [])
        if evidence_list:
            ev_id = evidence_list[0]["id"]
            st, ev_item = http_json(
                "GET",
                f"{api_url}/api/v1/investigations/{investigation_id}/evidence/{ev_id}",
                headers=auth_headers,
            )
            assert_true(st == 200 and isinstance(ev_item, dict), f"Evidence fetch failed: {st} {ev_item}")
        print(f"[6/9] Fixture investigation {investigation_id} SUCCEEDED ({len(evidence_list)} evidence items).")

        # 7. Lead review decision
        st, inc_now = http_json("GET", f"{api_url}/api/v1/incidents/{incident_id}", headers=auth_headers)
        assert_true(st == 200 and isinstance(inc_now, dict), f"Get incident failed: {st}")
        version = int(inc_now["version"])

        st, review_resp = http_json(
            "POST",
            f"{api_url}/api/v1/incidents/{incident_id}/reviews",
            {
                "decision": "accept",
                "reason": "E2E automated fixture verification",
                "expected_version": version,
            },
            headers=auth_headers,
        )
        assert_true(st in (200, 201), f"Lead review failed: {st} {review_resp}")
        print("[7/9] Lead review (accept) recorded.")

        # 8. Clear fault & verify recovery checkouts
        st, _ = http_json("DELETE", f"{controller_url}/demo/runs/{run_id}/faults/{fault_id}", headers=sim_headers)
        assert_true(st == 200, f"Fault clear failed: {st}")
        fault_id = None
        # Stop background workload before recovery checkouts to avoid CI pool contention
        http_json("POST", f"{controller_url}/demo/runs/{run_id}/stop", {}, headers=sim_headers)
        time.sleep(2.0)
        for _ in range(5):
            try:
                st_probe, _ = checkout_once(gateway_url, f"e2e-rec-probe-{uuid.uuid4().hex[:8]}")
                if st_probe == 201:
                    break
            except Exception:
                pass
            time.sleep(2.0)
        for i in range(3):
            st, chk = 502, {}
            for _ in range(5):
                try:
                    st, chk = checkout_once(gateway_url, f"e2e-rec-{uuid.uuid4().hex[:8]}-{i}")
                    if st == 201:
                        break
                except Exception:
                    st = 504
                time.sleep(2.0)
            assert_true(st == 201, f"Recovery checkout failed: HTTP {st} {chk}")
        print("[8/9] Fault cleared and recovery checkouts (3/3 -> HTTP 201) passed.")

        # 9. Resolve incident & export JSON + Markdown reports
        st, inc_now = http_json("GET", f"{api_url}/api/v1/incidents/{incident_id}", headers=auth_headers)
        assert_true(st == 200 and isinstance(inc_now, dict), f"Get incident failed: {st}")
        version = int(inc_now["version"])

        for target_state in ("MITIGATING", "RESOLVED"):
            st, tr = http_json(
                "PATCH",
                f"{api_url}/api/v1/incidents/{incident_id}/state",
                {"state": target_state, "expected_version": version, "reason": f"E2E transition to {target_state}"},
                headers=auth_headers,
            )
            assert_true(st == 200 and isinstance(tr, dict), f"Transition to {target_state} failed: {st} {tr}")
            version = int(tr["version"])

        st, json_report = http_json(
            "GET",
            f"{api_url}/api/v1/incidents/{incident_id}/report?format=json",
            headers=auth_headers,
        )
        assert_true(st == 200 and isinstance(json_report, dict), f"JSON report failed: {st} {json_report}")

        st, _hdrs, md_report = http_request(
            "GET",
            f"{api_url}/api/v1/incidents/{incident_id}/report?format=markdown",
            headers=auth_headers,
        )
        assert_true(st == 200 and incident_id in md_report, f"Markdown report failed: HTTP {st}")
        print("[9/9] Incident resolved and JSON + Markdown reports verified.")
        print("E2E SUITE PASSED.")
        return 0
    finally:
        if fault_id:
            http_json("DELETE", f"{controller_url}/demo/runs/{run_id}/faults/{fault_id}", headers=sim_headers)
        http_json("DELETE", "http://127.0.0.1:4103/internal/fault")
        if created_key_id:
            http_json(
                "DELETE",
                f"{api_url}/api/v1/projects/{DEMO_PROJECT_ID}/ingestion-keys/{created_key_id}",
                headers=auth_headers,
            )


def main() -> int:
    parser = argparse.ArgumentParser(description="IncidentIQ fixture-mode E2E suite")
    parser.add_argument("--demo-only", action="store_true", help="Run quick demo traffic + S01 fault/recovery")
    args = parser.parse_args()
    return run_suite(demo_only=args.demo_only)


if __name__ == "__main__":
    raise SystemExit(main())
