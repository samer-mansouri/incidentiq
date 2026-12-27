# IncidentIQ Demo Walkthrough

This guide walks through a complete local demonstration of IncidentIQ in deterministic `fixture` mode (zero external paid API calls).

## Prerequisites

1. Copy `.env.example` to `.env` and verify `AI_PROVIDER=fixture`.
2. Install workspace dependencies and start the stack:
   ```bash
   make bootstrap
   docker compose -p incidentiq -f compose.yaml --profile telemetry up -d --wait
   ```
3. Run idempotent seeding:
   ```bash
   make seed
   ```

## Step 1: Run the Seeded Traffic & Fault Demo

```bash
make demo
```

This executes:
1. Healthchecks across `api`, `sim-gateway`, `sim-controller`, and `telemetry-adapter`.
2. A seeded demo run (`seed=42`) on `sim-controller`.
3. Healthy baseline checkouts against `sim-gateway` (`POST /checkout` -> `201 Created`).
4. `S01` payment availability fault injection (`POST /demo/runs/:id/faults`) and failing checkouts (`502 Bad Gateway` with order compensation).
5. Fault clearance (`DELETE /demo/runs/:id/faults/:faultId`) and healthy recovery checkouts (`201 Created`).

### Longer Demonstrations

```bash
make demo-dependency   # payment outage: a failing dependency with failing callers
make demo-release      # defective release, then an operator rollback in the simulation
make demo-external     # storage failure in the separate application in examples/reference-app
make demo-automation   # Ansible run that fails halfway and leaves the payment service stopped
make demo-database     # PostgreSQL table lock that spreads from inventory to checkout
make demo-kubernetes   # a release in a local cluster that passes its health check and still fails, then a rollback
```

Each one checks 15 steps, from healthy traffic to the exported report, and fails if the diagnosis is wrong. `demo-external` needs the telemetry adapter built once with `pnpm --filter @incidentiq/telemetry-adapter build`. `demo-automation` needs the observability profile, `ansible-playbook`, and `COLLECTOR_URL` and `COLLECTOR_INBOUND_TOKEN` of a collector that has an Ansible source key. `demo-database` needs `psql` and `DATABASE_URL_SIMULATION`. `demo-kubernetes` needs the [lab cluster](../infrastructure-lab.md) from `infrastructure/lab/lab.sh up k8s`.

Wait a few minutes between two demonstrations. They share one project, and a recent failure is evidence the engine will consider.

In the recorded run, five of the six named the right cause. `demo-kubernetes` completed every step, but the model named a failing dependency instead of the defective release, and the reviewer rejected it. Model answers can differ between runs.

### Recorded Results

`make demo-recorded` loads the real results of these runs into a read-only project, so they can be inspected without the lab. `python3 tests/e2e/recorded_demos.py verify` checks that the rows are still unchanged. Traces and logs are limited to those an investigation cited.

For a guided four-minute version, see the [Interview Demo Script](interview-script.md).

## Step 2: Run the Full Automated E2E Suite

```bash
make test-e2e
```

This exercises the full lifecycle:
- Real HTTP checkouts and OTLP telemetry ingestion via `telemetry-adapter`.
- Detector window evaluation (`30s` window + `10s` grace period) creating an incident in `platform.incidents`.
- Fixture-mode AI investigation (`POST /api/v1/incidents/:id/investigations`) with evidence registry grounding (`GET /api/v1/investigations/:id/evidence/:evidenceId`).
- Incident lead review (`POST /api/v1/incidents/:id/reviews`, `accept`).
- Fault clearance, recovery checkouts, and incident resolution (`REVIEW_REQUIRED` -> `MITIGATING` -> `RESOLVED`).
- JSON and Markdown report export (`GET /api/v1/incidents/:id/report?format=json|markdown`).

## Step 3: Inspect the Operations UI

Open `http://127.0.0.1:3000` or `http://localhost:3000` in your browser and sign in with a seeded account (e.g., `e2e-lead@incidentiq.local` or `lead@incidentiq.local`) to view:
- **Overview:** service health, traffic, active incidents and investigation activity.
- **Incidents:** filters, sorting, cited findings, correlated traces, chronology, review controls and Markdown/JSON export.
- **Telemetry:** log search, trace waterfalls and the service map.
- **Knowledge:** sources, revisions and indexed passages.
- **Evaluations:** recorded results by dataset and model.

To run a fault scenario from the console, sign in as `e2e-lead@incidentiq.local`, open **Simulator**, choose a scenario and start a run. The console records the run and injects the fault. Send the traffic from a terminal:

```bash
make traffic RPS=10 DURATION=120
```

Detection needs a full 30-second window plus a 10-second grace period, so expect the incident about a minute after the fault begins.

## Step 4: Run the Evaluation Harness

```bash
make eval
```

Runs `evaluations.runner` in `fixture` mode against `evaluations/datasets/dev.json` and writes the plumbing verification report to `evaluations/results/fixture-plumbing-dev.json`.
