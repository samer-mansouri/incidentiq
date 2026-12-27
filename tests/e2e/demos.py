#!/usr/bin/env python3
"""Six complete incident demonstrations against the running local stack.

  dependency  a payment outage, from healthy traffic to a resolved incident
  release     a release that breaks order handling, then an operator rollback in the simulation
  external    a storage failure in the separate reference application (examples/reference-app)
  automation  an Ansible run that fails halfway and leaves the payment service stopped
  database    a table lock in PostgreSQL that spreads from inventory to the shop's entry point
  kubernetes  a release in the lab cluster that passes its health check and still fails, then a real rollback

"kubernetes" needs the lab cluster (infrastructure/lab/lab.sh up k8s), kubectl and docker. "automation" needs ansible-playbook, COLLECTOR_URL and COLLECTOR_INBOUND_TOKEN of a collector with an Ansible source,
"database" needs psql and DATABASE_URL_SIMULATION.

Each one checks 15 steps and stops at the first that does not hold. Nothing is written to the platform except
through its public API and the telemetry endpoint. With AI_PROVIDER=openai every demonstration makes one paid
investigation, whose reported cost is printed.
"""

from __future__ import annotations

import argparse
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))

from common import (  # noqa: E402
    ALEX_DEMO_EMAIL, DEMO_PRODUCT_ID, DEMO_PROJECT_ID, ROOT_DIR, api_login, http_json, http_request, load_env_defaults,
    sign_hs256_jwt,
)

STEPS = [
    "Healthy baseline", "Application traffic", "Fault active", "Telemetry received", "Failure detected", "Incident opened",
    "Investigation planned", "Tools called", "Evidence retrieved", "Findings checked", "Evidence readable in the console API",
    "Human review", "Fault cleared", "Recovery observed", "Incident resolved, report exported",
]


class Demo:
    def __init__(self, env: dict[str, str], name: str) -> None:
        self.env = env
        self.name = name
        self.api = env.get("DEMO_API_URL", f"http://127.0.0.1:{env.get('API_PORT', '4000')}")
        self.gateway = env.get("SIM_GATEWAY_URL_HOST", "http://127.0.0.1:4100")
        self.controller = env.get("SIM_CONTROLLER_URL_HOST", "http://127.0.0.1:4200")
        token = api_login(
            self.api,
            env.get("E2E_EMAIL", "e2e-lead@incidentiq.local"),
            env.get("E2E_PASSWORD", "IncidentIQ-E2E-Local-Only-123!"),
        )
        self.auth = {"authorization": f"Bearer {token}"}
        self.started = datetime.now(timezone.utc)
        self.results: list[dict[str, Any]] = []
        self.cleanup: list[Callable[[], Any]] = []

    # -- helpers ---------------------------------------------------------------
    def ok(self, detail: str) -> None:
        number = len(self.results) + 1
        self.results.append({"step": number, "name": STEPS[number - 1], "detail": detail})
        print(f"  [{number:>2}/15] {STEPS[number - 1]}: {detail}", flush=True)

    def need(self, cond: Any, message: str) -> None:
        if not cond:
            raise AssertionError(f"step {len(self.results) + 1} ({STEPS[len(self.results)]}): {message}")

    def get(self, path: str) -> Any:
        status, body = http_json("GET", f"{self.api}/api/v1/{path}", headers=self.auth)
        self.need(status == 200, f"GET {path} returned {status}: {body}")
        return body

    def send(self, method: str, path: str, body: Any = None, headers: dict[str, str] | None = None) -> Any:
        status, data = http_json(method, f"{self.api}/api/v1/{path}", body, headers={**self.auth, **(headers or {})})
        self.need(status in (200, 201, 202), f"{method} {path} returned {status}: {data}")
        return data

    @staticmethod
    def wait(read: Callable[[], Any], seconds: float, every: float = 2.0) -> Any:
        deadline = time.monotonic() + seconds
        while True:
            value = read()
            if value or time.monotonic() > deadline:
                return value
            time.sleep(every)

    def traffic(self, request: Callable[[], int], per_second: float, seconds: float) -> str:
        """Sends requests until the demonstration ends, and says what was sent in the first seconds."""
        stop, lock, answers = threading.Event(), threading.Lock(), []

        def one() -> None:
            try:
                code = request()
            except OSError:
                code = 0
            with lock:
                answers.append(code)

        def send() -> None:
            # Requests overlap, as they do from real users: a slow answer must not reduce the load.
            with ThreadPoolExecutor(max_workers=16) as pool:
                while not stop.wait(1 / per_second):
                    pool.submit(one)

        thread = threading.Thread(target=send, daemon=True)
        thread.start()
        self.cleanup.append(lambda: (stop.set(), thread.join(30)))
        time.sleep(seconds)
        with lock:
            good = sum(200 <= c < 300 for c in answers)
            self.need(answers and good >= 0.95 * len(answers), f"only {good} of {len(answers)} requests succeeded before the fault")
            return f"{len(answers)} requests in {seconds:.0f} seconds before the fault, {good} succeeded"

    # -- the shared path from telemetry to report --------------------------------
    def investigate(self, project: str, before: set[str], services: set[str], expected: tuple[str, set[str]], clear: Callable[[], str]) -> None:
        since = self.started.isoformat().replace("+00:00", "Z")

        def failing() -> Any:
            items = self.get(f"projects/{project}/traces?outcome=error&limit=50&from={since}")["items"]
            return [t for t in items if services & set(t["services"])]

        traces = self.wait(failing, 40)
        self.need(traces, "no failing trace arrived")
        self.ok(f"{len(traces)} failing traces across {', '.join(sorted({s for t in traces for s in t['services']}))}")

        def opened() -> Any:
            items = self.get(f"projects/{project}/incidents?limit=20")["items"]
            return next((i for i in items if i["id"] not in before and i["origin"] == "detector" and services & set(i["affected_services"])), None)

        incident = self.wait(opened, 120)
        self.need(incident, "the detector opened no incident within 120 seconds; an unresolved incident about the same service takes the new failure in, so resolve it first")
        self.ok("by the detector, from telemetry alone")
        incident_id = incident["id"]
        self.ok(f"{incident['title']} ({incident['severity']}, {', '.join(incident['affected_services'])})")

        def latest() -> Any:
            items = self.get(f"incidents/{incident_id}/investigations")["items"]
            return max(items, key=lambda i: i["attempt"]) if items else None

        run = self.wait(latest, 20)
        if not run:
            run = self.send("POST", f"incidents/{incident_id}/investigations", {}, {"idempotency-key": uuid.uuid4().hex})
        done = self.wait(lambda: (r := self.get(f"investigations/{run['id']}"))["state"] in ("SUCCEEDED", "FAILED", "CANCELLED") and r, 120)
        self.need(done and done["state"] == "SUCCEEDED", f"the investigation did not succeed: {done}")
        steps = self.get(f"investigations/{run['id']}/steps")["items"]
        stages = list(dict.fromkeys(s["stage"] for s in steps if s["kind"] == "stage"))
        self.need(len(stages) >= 5, f"only these stages were recorded: {stages}")
        self.ok(f"{len(stages)} recorded stages, {done['model_id']}, {done['latency_ms']} ms")
        tools = [s for s in steps if s["kind"] == "tool"]
        self.need(tools, "no tool call was recorded")
        self.ok(f"{len(tools)} calls: {', '.join(sorted({s['name'] for s in tools}))}")
        evidence = done["evidence"]
        self.need(evidence, "the investigation kept no evidence")
        self.ok(f"{len(evidence)} pieces")

        findings = (done["findings"] or {}).get("structured_output")
        self.need(findings and "hypotheses" in findings, "the investigation stored no structured findings")
        # Without causal checks a hypothesis carries no state, so only an explicit rejection is left out.
        hypotheses = [h for h in findings["hypotheses"] if h.get("state") != "rejected"]
        known = {e["local_id"] for e in evidence}
        cited = {ref for h in hypotheses for ref in h.get("supporting_evidence") or []}
        self.need(cited <= known, f"cited evidence that does not exist: {sorted(cited - known)}")
        if hypotheses:
            top = hypotheses[0]
            service, categories = expected
            category = top["cause_category"]
            named = top.get("affected_service")
            verdict = "matches" if named == service and category in categories else "DOES NOT match"
            self.ok(f"{len(hypotheses)} hypotheses, first: {category} in {named}; {verdict} the fault that was started")
        else:
            verdict = "abstained"
            self.ok("no hypothesis passed verification; the engine abstained")
        detail = self.get(f"investigations/{run['id']}/evidence/{evidence[0]['id']}")
        self.need(detail, "the evidence record is empty")
        self.ok(f"first record is a {evidence[0]['kind']}")

        version = self.get(f"incidents/{incident_id}")["version"]
        decision = "accept" if verdict == "matches" else "reject"
        self.send("POST", f"incidents/{incident_id}/reviews", {
            "decision": decision, "reason": f"Demonstration: compared with the fault that was started ({verdict})", "expected_version": version,
        })
        self.ok(decision)
        self.ok(clear())

        def recovered() -> Any:
            events = self.get(f"incidents/{incident_id}/report?format=json")["timeline"]
            return next((e for e in events if e["event_type"] == "incident.recovery_observed"), None)

        event = self.wait(recovered, 240, 5)
        self.need(event, "no recovery was recorded within 240 seconds")
        self.ok(event["summary"])

        for state in ("MITIGATING", "RESOLVED"):
            current = self.get(f"incidents/{incident_id}")
            if current["state"] != state:
                self.send("PATCH", f"incidents/{incident_id}/state", {
                    "state": state, "expected_version": current["version"], "reason": "Demonstration",
                })
        status, _, report = http_request("GET", f"{self.api}/api/v1/incidents/{incident_id}/report?format=markdown", headers=self.auth)
        self.need(status == 200 and incident_id in report, "the report is incomplete")
        usage = done.get("token_usage") or {}
        self.ok(f"{len(report)} characters of Markdown")
        self.summary = {
            "demo": self.name, "incident": incident_id, "investigation": run["id"], "provider": done["provider_mode"], "model": done["model_id"],
            "verdict": verdict, "tool_calls": len(tools), "latency_ms": done["latency_ms"], "cost_usd": usage.get("estimated_cost_usd"),
        }
        # Every step can work while the diagnosis is still wrong or missing. That is not a successful demonstration.
        if verdict != "matches":
            raise AssertionError(f"diagnosis: every step completed, but the engine's answer {'was an abstention' if verdict == 'abstained' else 'does not match the fault'}")

    # -- simulated services ------------------------------------------------------
    def simulated(
        self, scenario: str | None, service: str, expected: tuple[str, set[str]], release: bool = False,
        fault: Callable[[], Callable[[], Any]] | None = None,
    ) -> None:
        """Breaks one simulated service, with a built-in scenario or with a function that returns how to undo it."""
        operator = {"authorization": "Bearer " + sign_hs256_jwt(
            {"sub": "demo-operator", "role": "demo-operator"},
            self.env.get("JWT_ACCESS_SECRET", "change-me-local-jwt-access-secret-min-32-chars"), 1800)}

        def checkout() -> int:
            return http_json("POST", f"{self.gateway}/checkout", {
                "user_email": ALEX_DEMO_EMAIL, "items": [{"product_id": DEMO_PRODUCT_ID, "quantity": 1}], "order_ref": f"demo-{uuid.uuid4().hex[:12]}",
            }, timeout=20)[0]

        before = {i["id"] for i in self.get(f"projects/{DEMO_PROJECT_ID}/incidents?limit=100")["items"]}
        codes = [checkout() for _ in range(3)]
        self.need(codes == [201] * 3, f"checkouts returned {codes}")
        self.ok("3 of 3 checkouts succeeded")
        status, run = http_json("POST", f"{self.controller}/demo/runs", {
            "demo_project_id": DEMO_PROJECT_ID, "seed": 42,
            "workload_config": {"target_rps": 4, "duration_seconds": 600, "warmup_seconds": 1, "mix": {"browse": 0.3, "auth": 0.1, "checkout": 0.5, "order_lookup": 0.1}},
        }, headers=operator)
        self.need(status == 201, f"the traffic run was refused: {status} {run}")
        run_url = f"{self.controller}/demo/runs/{run['id']}"
        self.cleanup.append(lambda: http_json("POST", f"{run_url}/stop", {}, headers=operator))
        turn = itertools.count()
        self.ok(self.traffic(lambda: checkout() if next(turn) % 2 else http_request("GET", f"{self.gateway}/products", timeout=20)[0], 4, 45))

        revision = f"1.8.{int(time.time()) % 1000}"
        if release:
            self.record_release(f"sim-{service}", revision, "deploy", "Rework order pricing")
        if fault:
            undo = fault()
            self.cleanup.append(undo)
        else:
            status, started = http_json("POST", f"{run_url}/faults", {
                "scenario_id": scenario, "service": service, "duration_seconds": 300,
            }, headers=operator)
            self.need(status == 201, f"the fault was refused: {status} {started}")
            fault_url = f"{run_url}/faults/{started['fault_id']}"
            self.cleanup.append(lambda: http_json("DELETE", fault_url, headers=operator))

            def undo() -> None:
                status, _ = http_json("DELETE", fault_url, headers=operator)
                self.need(status == 200, f"clearing returned {status}")

        time.sleep(3)
        codes = [checkout() for _ in range(6)]
        self.need(any(c >= 500 for c in codes), f"checkouts still returned {codes}")
        self.ok(f"{sum(c >= 500 for c in codes)} of 6 checkouts fail")

        def clear() -> str:
            undo()
            if release:
                self.record_release(f"sim-{service}", "1.7.9", "rollback", f"Return to the release before {revision}")
            self.need(self.wait(lambda: checkout() == 201, 60), "checkouts still fail")
            return "rolled back, checkouts succeed" if release else "checkouts succeed"

        # A stopped service sends nothing, so the traces of its callers count as well.
        self.investigate(DEMO_PROJECT_ID, before, {f"sim-{service}", "sim-order"}, expected, clear)

    def record_release(self, service: str, revision: str, kind: str, summary: str) -> None:
        """Reports the change the way a delivery pipeline would, with a key that is deleted afterwards."""
        path = f"projects/{DEMO_PROJECT_ID}/event-sources"
        if not hasattr(self, "source_key"):
            made = self.send("POST", path, {
                "source_type": "deployment", "name": f"demo-pipeline-{uuid.uuid4().hex[:6]}", "source_instance": "demo", "environment": "simulation",
            })
            self.source_key = made.get("key") or made.get("api_key") or made.get("raw_key")
            source = made.get("id") or made["source"]["id"]
            self.cleanup.append(lambda: http_json("DELETE", f"{self.api}/api/v1/{path}/{source}", headers=self.auth))
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        status, body = http_json("POST", f"{self.api}/api/v1/infrastructure/deployments", {
            "schema_version": 1, "external_key": f"release-{uuid.uuid4().hex[:10]}", "service": service, "environment": "simulation",
            "kind": kind, "revision": revision, "status": "succeeded", "change_summary": summary, "started_at": now, "finished_at": now,
        }, headers={"x-source-key": str(self.source_key)})
        self.need(status in (200, 201, 202), f"the release was refused: {status} {body}")

    def failed_maintenance(self) -> Callable[[], None]:
        """Runs a real playbook with settings that cannot be read, then the same playbook with good ones."""
        container = f"{self.env.get('CONTAINER_PREFIX', 'incidentiq')}-sim-payment"
        folder = ROOT_DIR / "infrastructure" / "lab" / "ansible"
        collector, token = os.environ.get("COLLECTOR_URL"), os.environ.get("COLLECTOR_INBOUND_TOKEN")
        self.need(collector and token, "set COLLECTOR_URL and COLLECTOR_INBOUND_TOKEN")

        settings_file = Path(tempfile.mkdtemp(prefix="maintenance-")) / "payment.json"

        def run(settings: str) -> int:
            settings_file.write_text(settings, encoding="utf-8")
            done = subprocess.run(
                ["ansible-playbook", "-i", "sim-payment,", "-c", "local", str(folder / "maintenance.yml"), "-e", json.dumps({"container": container, "settings_file": str(settings_file)})],
                env={**os.environ, "ANSIBLE_CONFIG": str(folder / "ansible.cfg")}, capture_output=True, text=True, timeout=90, check=False)
            status, body = http_json("POST", f"{collector}/v1/ansible", json.loads(done.stdout), headers={"authorization": f"Bearer {token}"})
            self.need(status in (200, 202), f"the collector answered {status}: {body}")
            return done.returncode

        self.cleanup.append(lambda: subprocess.run(["docker", "start", container], capture_output=True, timeout=30, check=False))
        self.need(run('{"currency": "EUR",') != 0, "the maintenance run did not fail")

        def undo() -> None:
            self.need(run('{"currency": "EUR"}') == 0, "the corrected maintenance run failed")

        return undo

    def locked_table(self) -> Callable[[], None]:
        dsn = self.env.get("DATABASE_URL_SIMULATION") or os.environ.get("DATABASE_URL_SIMULATION")
        self.need(dsn, "set DATABASE_URL_SIMULATION")
        name = f"stock-report-{uuid.uuid4().hex[:8]}"
        subprocess.Popen(
            ["psql", str(dsn), "-c", "BEGIN", "-c", "LOCK TABLE simulation.inventory_reservations IN EXCLUSIVE MODE", "-c", "SELECT pg_sleep(280)"],
            env={**os.environ, "PGAPPNAME": name}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def undo() -> None:
            sql = f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '{name}'"
            subprocess.run(["psql", str(dsn), "-c", sql], capture_output=True, timeout=20, check=True)

        return undo

    # -- reference application in the lab cluster ---------------------------------
    def kubernetes(self) -> None:
        kubeconfig = os.environ.get("LAB_KUBECONFIG", str(ROOT_DIR / "infrastructure" / "lab" / "state" / "kubeconfig"))
        self.need(Path(kubeconfig).is_file(), "start the lab cluster first: infrastructure/lab/lab.sh up k8s")
        kubectl = ["kubectl", "--kubeconfig", kubeconfig, "-n", "lab"]

        def run(*command: str) -> str:
            done = subprocess.run(command, capture_output=True, text=True, timeout=150, check=False)
            self.need(done.returncode == 0, f"{' '.join(command[:1] + command[-3:])} failed: {done.stderr.strip()[:300]}")
            return done.stdout.strip()

        def rollout(name: str) -> None:
            run(*kubectl, "rollout", "status", f"deployment/{name}", "--timeout=120s")

        # The pods send their telemetry to the adapter of the platform, which the node reaches on the platform's network.
        adapter, node = f"{self.env.get('CONTAINER_PREFIX', 'incidentiq')}-telemetry-adapter", "incidentiq-lab-control-plane"
        network, address = next(iter(json.loads(run("docker", "inspect", "-f", "{{json .NetworkSettings.Networks}}", adapter)).items()))
        if network not in json.loads(run("docker", "inspect", "-f", "{{json .NetworkSettings.Networks}}", node)):
            run("docker", "network", "connect", network, node)
            self.cleanup.append(lambda: run("docker", "network", "disconnect", network, node))
        manifest = ROOT_DIR / "infrastructure" / "lab" / "kubernetes" / "workloads.yaml"
        self.cleanup.append(lambda: run(*kubectl, "replace", "-f", str(manifest)))
        run(*kubectl, "set", "env", "deployment/ledger", "deployment/storefront", f"OTEL_EXPORTER_OTLP_ENDPOINT=http://{address['IPAddress']}:4319", "SERVICE_VERSION=1.0.0")
        rollout("ledger")
        rollout("storefront")
        forward = subprocess.Popen([*kubectl, "port-forward", "--address", "127.0.0.1", "service/storefront", "14393:4300"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.cleanup.append(forward.terminate)
        store = "http://127.0.0.1:14393"
        self.need(self.wait(lambda: reachable(f"{store}/health"), 30, 0.5), "the storefront in the cluster cannot be reached")

        def purchase() -> int:
            return http_json("POST", f"{store}/storefront/orders", {"account": "acct-1", "amount_cents": 100}, timeout=10)[0]

        before = {i["id"] for i in self.get(f"projects/{DEMO_PROJECT_ID}/incidents?limit=100")["items"]}
        codes = [purchase() for _ in range(3)]
        self.need(all(c < 300 for c in codes), f"purchases returned {codes}")
        self.ok("3 of 3 purchases succeeded in the cluster")
        self.ok(self.traffic(purchase, 4, 45))

        self.record_release("ledger", "1.1.0", "deploy", "Move the data file of the ledger")
        run(*kubectl, "set", "env", "deployment/ledger", "SERVICE_VERSION=1.1.0", "LEDGER_DATA_FILE_MODE=missing")
        rollout("ledger")
        codes = [purchase() for _ in range(5)]
        self.need(all(c >= 500 for c in codes), f"purchases still returned {codes}")
        self.ok("the rollout succeeded and its pod is ready, but 5 of 5 purchases fail")

        def clear() -> str:
            run(*kubectl, "rollout", "undo", "deployment/ledger")
            rollout("ledger")
            self.record_release("ledger", "1.0.0", "rollback", "Return to the release before 1.1.0")
            self.need(self.wait(lambda: purchase() < 300, 30), "purchases still fail")
            return "kubectl rollout undo, purchases succeed"

        self.investigate(DEMO_PROJECT_ID, before, {"ledger"}, ("ledger", {"bad_release"}), clear)

    # -- reference application -----------------------------------------------------
    def external(self) -> None:
        slug = f"reference-{uuid.uuid4().hex[:8]}"
        project = self.send("POST", "projects", {"name": f"Reference app {slug[-4:]}", "slug": slug, "environment": "development"})["id"]
        for name, deps in (("storefront", ["ledger"]), ("ledger", [])):
            self.send("POST", f"projects/{project}/services", {"slug": name, "display_name": name.title(), "environment": "development", "dependencies": deps})
        key = self.send("POST", f"projects/{project}/ingestion-keys", {"name": "reference-app"})
        raw_key = key["key"]
        print(f"  project {project} created with its own ingestion key")

        ports = {"adapter": 14390, "ledger": 14391, "storefront": 14392}
        work = Path(tempfile.mkdtemp(prefix="reference-app-"))
        switch = work / "ledger-unavailable"
        adapter = ROOT_DIR / "services" / "telemetry-adapter" / "dist" / "index.js"
        self.need(adapter.is_file(), "build the telemetry adapter first: pnpm --filter @incidentiq/telemetry-adapter build")
        base = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME")}
        app = {**base, "OTEL_EXPORTER_OTLP_ENDPOINT": f"http://127.0.0.1:{ports['adapter']}", "SERVICE_NAMESPACE": "reference-app", "DEPLOYMENT_ENVIRONMENT": "development"}
        source = ROOT_DIR / "examples" / "reference-app" / "src"

        def start(command: list[str], env: dict[str, str]) -> None:
            process = subprocess.Popen(command, env=env, cwd=work, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.cleanup.append(process.terminate)

        start(["node", str(adapter)], {**base, "PORT": str(ports["adapter"]), "TELEMETRY_ADAPTER_PORT": str(ports["adapter"]), "PLATFORM_API_URL": self.api, "PROJECT_KEYS": json.dumps({"reference-app": raw_key})})
        start(["node", str(source / "ledger.mjs")], {**app, "LEDGER_PORT": str(ports["ledger"]), "LEDGER_DATA_FILE": str(work / "ledger.json"), "LEDGER_FAULT_FILE": str(switch)})
        start(["node", str(source / "storefront.mjs")], {**app, "STOREFRONT_PORT": str(ports["storefront"]), "LEDGER_URL": f"http://127.0.0.1:{ports['ledger']}"})
        store = f"http://127.0.0.1:{ports['storefront']}"
        self.need(self.wait(lambda: reachable(f"{store}/health"), 20, 0.5), "the reference application did not start")

        def purchase() -> int:
            return http_json("POST", f"{store}/storefront/orders", {"account": "acct-1", "amount_cents": 100}, timeout=10)[0]

        codes = [purchase() for _ in range(3)]
        self.need(all(c < 300 for c in codes), f"purchases returned {codes}")
        self.ok("3 of 3 purchases succeeded")
        self.ok(self.traffic(purchase, 4, 45))
        switch.touch()
        time.sleep(2)
        codes = [purchase() for _ in range(5)]
        self.need(all(c >= 500 for c in codes), f"purchases still returned {codes}")
        self.ok("the ledger cannot open its data file; 5 of 5 purchases fail")

        def clear() -> str:
            switch.unlink()
            self.need(self.wait(lambda: purchase() < 300, 30), "purchases still fail")
            return "data file available again, purchases succeed"

        self.investigate(project, set(), {"ledger"}, ("ledger", {"dependency_outage", "infrastructure_failure", "transient_error_rate"}), clear)


def reachable(url: str) -> bool:
    try:
        return http_request("GET", url, timeout=2)[0] == 200
    except OSError:
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("demo", choices=["dependency", "release", "external", "automation", "database", "kubernetes"])
    parser.add_argument("--json", type=Path, help="write the checked steps to this file")
    args = parser.parse_args()
    demo = Demo(load_env_defaults(), args.demo)
    print(f"Demonstration: {args.demo}")
    failure = None
    try:
        if args.demo == "dependency":
            demo.simulated("S01", "payment", ("sim-payment", {"dependency_outage"}))
        elif args.demo == "release":
            demo.simulated("S11", "order", ("sim-order", {"bad_release"}), release=True)
        elif args.demo == "automation":
            demo.simulated(None, "payment", ("sim-payment", {"infrastructure_failure"}), fault=demo.failed_maintenance)
        elif args.demo == "database":
            demo.simulated(None, "inventory", ("sim-inventory", {"database_deadlock"}), fault=demo.locked_table)
        elif args.demo == "kubernetes":
            demo.kubernetes()
        else:
            demo.external()
    except AssertionError as err:
        failure = str(err)
    finally:
        for undo in reversed(demo.cleanup):
            try:
                undo()
            except Exception as err:  # noqa: BLE001 - every remaining cleanup must still run
                print(f"  cleanup: {err}", file=sys.stderr)
    outcome = {**getattr(demo, "summary", {"demo": args.demo}), "passed": failure is None, "failure": failure, "steps": demo.results}
    if args.json:
        args.json.write_text(re.sub(r"iq[ks]_[A-Za-z0-9_-]+", "[key]", json.dumps(outcome, indent=2)) + "\n", encoding="utf-8")
    print(f"FAILED at {failure}" if failure else f"PASSED: {json.dumps({k: v for k, v in demo.summary.items()})}")
    return 1 if failure else 0


if __name__ == "__main__":
    raise SystemExit(main())
