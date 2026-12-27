# IncidentIQ

IncidentIQ investigates production incidents. It collects telemetry and infrastructure events, detects failures with deterministic rules, and lets a bounded agent look for the cause with read-only tools. Every conclusion cites the evidence it rests on, and a person reviews it.

It is built for local use with Docker Compose and includes a shop simulator with real, reversible faults, so that each claim about its accuracy can be measured.

## The Problem

When a service fails, its callers fail too. The loudest alert is often a symptom, and the most recent deployment is often blamed only because it is recent. An engineer has to join logs, traces, metrics, deployments, container events and runbooks before the origin is clear. A language model given a pile of logs repeats the same mistakes with more confidence.

IncidentIQ separates the two jobs. Code measures who called whom, what failed first and what changed. The model plans further checks and explains the result, and code verifies what it says.

## Capabilities

- **Telemetry:** OTLP/HTTP logs and traces, with redaction, revocable keys and limits per batch. A service map is built from the calls that were actually recorded.
- **Infrastructure events:** adapters for Docker, Kubernetes, Helm, Argo CD, Terraform, Ansible, Nginx, Linux, PostgreSQL, Redis and Prometheus alerts, each with its own key and an allowlist of fields.
- **Detection:** error rate, failing dependencies, latency compared with what is normal for the service, infrastructure failures and services that went silent. No language model is involved.
- **Investigation:** a LangGraph workflow with 31 read-only tools and limits on calls, tokens, time and cost. It weighs competing hypotheses, looks for contradictions and abstains when the evidence is missing.
- **Causal analysis:** follows failing and slow calls to their origin and links deployments or configuration changes only when they fit the failure that was measured.
- **Knowledge retrieval:** vector and full-text search over source code and runbooks, with grading and a second attempt when the first results are weak.
- **Human review:** accept, change or reject a finding, ask follow-up questions, write a postmortem, and keep validated findings as memory for later incidents. Nothing is changed in production automatically.
- **Reliability:** objectives, error budgets, burn rates and webhook notifications to allowed hosts.
- **Fault simulation and evaluation:** a five-service shop with bounded faults, an infrastructure lab, and a comparison of seven investigation strategies on the same incidents.

## Architecture

```mermaid
flowchart LR
  Apps[Applications] -->|OTLP| TA[Telemetry adapter]
  Infra[Infrastructure sources] --> IC[Infrastructure collector]
  TA --> API[Platform API<br/>NestJS]
  IC --> API
  Web[Web console<br/>Next.js] --> API
  API --> PG[(PostgreSQL)]
  API --> R[(Redis)]
  R --> W[Worker<br/>detection, queues]
  W --> PG
  W --> AI[AI engine<br/>Flask, LangGraph]
  AI -->|read-only tools| API
  AI --> Q[(Qdrant)]
  AI --> M[OpenAI or<br/>deterministic fixture]
```

| Read more | |
|---|---|
| [Architecture overview](docs/architecture/overview.md) | Services, data stores, isolation |
| [How an investigation works](docs/architecture/investigation.md) | Detection, tools, causal analysis, retrieval |
| [Security model](docs/architecture/security.md) | Boundaries, untrusted content, known advisories |
| [Connect your own application](docs/guides/connect-your-application.md) | From an empty project to objectives |
| [Infrastructure lab](docs/infrastructure-lab.md) | Kubernetes, Terraform, Ansible, Argo CD and others |
| [Evaluation method](docs/evaluation.md) and [results](docs/evaluation-results.md) | How accuracy is measured, and the numbers |
| [Web console guide](docs/architecture/web-ui.md), [runbook](docs/architecture/runbook.md) | Daily use and troubleshooting |

## Technology Stack

- **Web UI:** Next.js, TypeScript (`apps/web`)
- **Platform API & Background Processor:** NestJS, TypeScript, BullMQ (`apps/api`, `apps/worker`)
- **AI Engine:** Flask, Python `3.11.9`, LangChain, LangGraph (`services/ai-engine`)
- **Telemetry Adapter:** Node.js `22`, TypeScript, OTLP/HTTP JSON (`services/telemetry-adapter`)
- **Simulation Services:** Node.js `22`, TypeScript (`simulation/*`) and `k6` (`simulation/traffic`)
- **Data & Infrastructure:** PostgreSQL `16`, Redis `7`, Qdrant `1.12`, OpenTelemetry Collector
- **AI Provider & Observability:** OpenAI with deterministic `fixture` mode; optional Langfuse (disabled by default)
- **Tooling:** `pnpm`, Docker Compose, GitHub Actions

## Repository Structure

```text
apps/
  api/               # NestJS control-plane API (/api/v1, /internal/v1)
  web/               # Next.js web console
  worker/            # BullMQ background processor & detector
services/
  ai-engine/         # Flask + LangGraph investigation service
  telemetry-adapter/ # OTLP/HTTP JSON normalizer & redactor
  infra-collector/   # Infrastructure event adapters and read-only pollers
examples/
  reference-app/     # Separate application that shows the integration steps
simulation/
  gateway|auth|inventory|payment|order/  # E-commerce simulator services
  controller/        # Bounded fault injection & demo run controller
  fixtures/          # Idempotent SQL/JSON fixtures and runbooks
evaluations/         # Datasets, matched comparison of strategies, scoring, pytest suite
packages/
  contracts/         # 24 JSON Schemas (Draft 2020-12) & 3 state machines
  config/            # Shared TypeScript presets
infrastructure/
  compose/           # Base stack and overlays for observability, lab, evaluation and CI
  observability/     # Prometheus, Loki and Tempo configuration
  lab/               # Disposable infrastructure experiments
  migrations/        # Role bootstrap & schema migrations
  otel/              # OpenTelemetry Collector configuration
  scripts/           # Repository hygiene checks
tests/
  e2e/               # Idempotent seed & fixture-mode E2E suite
  integration/       # Security & reliability integration tests
  performance/       # Latency, ingestion, tool and storage measurements
docs/
  architecture/      # Overview, investigation workflow, security, console, runbook
  guides/            # Connecting an application
  demo/              # Walkthrough, interview script, release notes
```

## Installation and Environment Configuration

### Prerequisites

- Node.js `22.22.2` (pinned in [`.nvmrc`](.nvmrc))
- Python `3.11.9` (pinned in [`.python-version`](.python-version))
- `pnpm` `9.15.4` (pinned in [`package.json`](package.json))
- Docker Engine and Docker Compose v2

### Clean-Clone Setup

```bash
cp .env.example .env
nvm use
make bootstrap
make verify-setup
```

Key environment variables in [`.env.example`](.env.example):
- `APP_ENV=simulation`: Enables the simulation fault controller (`sim-controller`).
- `AI_PROVIDER=fixture`: Default offline deterministic mode (zero paid API calls). Set `AI_PROVIDER=openai` and `OPENAI_API_KEY` only for controlled real-model runs.
- `AI_MAX_RUN_BUDGET_USD=0.05` / `AI_TOTAL_DEMO_BUDGET_USD=2.00`: Hard USD spend caps.
- `INVESTIGATION_DAILY_BUDGET_USD=0.25`: Daily limit for investigations that start automatically.
- `NOTIFICATION_ALLOWED_HOSTS`: Hosts that may receive webhook notifications.
- `DATABASE_URL_PLATFORM`, `DATABASE_URL_SIMULATION`, `DATABASE_URL_BENCHMARK`: Role-isolated PostgreSQL connection strings.

## Local Development and Usage

Start the full local stack (including the `telemetry` profile for `otel-collector`) and seed demo data:

```bash
docker compose -p incidentiq -f compose.yaml --profile telemetry up -d --wait
make migrate
make seed
```

Inspect running containers and logs:

```bash
make ps
make logs
```

Stop containers while preserving persistent volumes:

```bash
make down
```

Add Prometheus, Loki, Tempo, cAdvisor and the exporters when you want resource metrics (about 1.4 GB more memory at most):

```bash
./infrastructure/observability/configure.sh <project-id>
make up-full
```

Open `http://127.0.0.1:3000` or `http://localhost:3000` and sign in with a seeded account.

## Demo Instructions

Run a reproducible seeded traffic and `S01` payment outage/recovery demo:

```bash
make demo
```

Six longer demonstrations follow an incident from healthy traffic to the exported report and check each of the 15 steps in between:

```bash
make demo-dependency   # a payment outage
make demo-release      # a release that breaks order handling, then an operator rollback in the simulation
make demo-external     # a storage failure in the separate application in examples/reference-app
make demo-automation   # an Ansible run that fails halfway and leaves the payment service stopped
make demo-database     # a PostgreSQL table lock that spreads from inventory to checkout
make demo-kubernetes   # a release in a local cluster that passes its health check and still fails, then a rollback
```

`demo-external` creates its own project through the API and needs the telemetry adapter built once with `pnpm --filter @incidentiq/telemetry-adapter build`.

To look at real results without running anything, load the recorded demonstrations:

```bash
make demo-recorded
```

This adds a read-only project with 15 incidents from earlier runs, including Kubernetes and Ansible failures and one wrong diagnosis. Choose **All time** under **Infrastructure > Events** to see their events.

To drive a scenario from the console instead, sign in as an administrator, open **Simulator**, start a run, and send traffic from a terminal:

```bash
make traffic RPS=10 DURATION=120
```

With `AI_PROVIDER=openai`, a detected incident starts a paid investigation. Use `fixture` mode for free practice runs.

See the full step-by-step guide in [Demo Walkthrough](docs/demo/walkthrough.md) and [Release Notes](docs/demo/release-notes.md).

## Testing and Verification

```bash
# Repository hygiene (blocks tracked/staged .env files and private keys)
make check-hygiene

# Cross-language JSON Schema contract validation (TypeScript and Python)
make test-contracts

# PostgreSQL migrations, idempotency, and role-isolation checks
make test-migrations

# TypeScript typecheck and unit/integration suites
pnpm typecheck
pnpm test

# Automated fixture-mode end-to-end suite (checkout -> OTLP -> detector -> investigation -> review -> resolution -> reports)
make test-e2e

# Bounded local performance and resource benchmark
make test-perf
```

## Evaluation

Seven strategies investigate the same incident with the same telemetry: fixed rules, causal analysis without a model, a model with basic telemetry, a model with document retrieval, a model with causal evidence, the tool-using agent, and the agent with validated memory. The independent set has 84 cases that were frozen, together with the prompts and code, before the run. Expected causes live in a separate database schema that the platform and the AI engine cannot read.

| Strategy | Correct cause named first | Median time |
|---|---:|---:|
| Fixed rules | 11 of 68 (16%) | 119 ms |
| Causal analysis, no model | 59 of 68 (87%) | 231 ms |
| Model, basic telemetry | 34 of 68 (50%) | 8.9 s |
| Model with documents | 33 of 68 (49%) | 11.0 s |
| Model with causal analysis | 59 of 68 (87%) | 9.3 s |
| Tool-using agent | 59 of 68 (87%) | 19.6 s |
| Agent with memory | 56 of 68 (82%) | 20.6 s |

Detection raised 63 alerts for 68 failures and none for the 16 healthy cases. The causal analysis did the work: the model and the agent matched it and did not beat it, and the model hardly used memory, so its value is not measured. [Evaluation results](docs/evaluation-results.md) lists the intervals, the misses and the limits.

The free fixture run checks the plumbing, not the quality of a model:

```bash
make eval
pytest evaluations/tests
```

## Troubleshooting

- **Service readiness or DB errors:** Run `make ps`, `make test-migrations`, and `make seed`.
- **No telemetry in platform logs:** Ensure the `telemetry` Compose profile is active (`otel-collector` running) and `INGESTION_KEY` matches an active key in `platform.ingestion_keys`.
- **Stuck simulation fault:** Faults expire automatically via bounded watchdog (`5..300s`), or clear immediately with `curl -X DELETE http://127.0.0.1:4103/internal/fault`.

For full diagnostics, consult [Operational Troubleshooting Runbook](docs/architecture/runbook.md).

## Limitations

- Accuracy was measured on a simulated shop with injected faults, not on production incidents.
- Detection needs traffic. A service with fewer than 20 requests in 30 seconds cannot raise an error rate alert.
- The local setup uses example credentials and plain HTTP on `127.0.0.1`. It has not been tested at production scale.
- Terraform, Ansible, Kubernetes, Helm and Argo CD are connected through a disposable lab on one machine.
