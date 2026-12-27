# IncidentIQ

**Finds the likely cause of a production incident, and shows the evidence for it.**

[![CI](https://github.com/samer-mansouri/incidentiq/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/samer-mansouri/incidentiq/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/samer-mansouri/incidentiq)](https://github.com/samer-mansouri/incidentiq/releases/latest)

IncidentIQ collects logs, traces and infrastructure events, detects failures with fixed rules, and works out where they started. A tool-using agent with strict limits checks competing explanations and cites its evidence. A person makes the final decision.

It runs on one computer with Docker Compose. A simulated shop with real, reversible faults is included, so its accuracy can be measured.

![An investigation of a database lock that spread from inventory to checkout, with its causal path](docs/images/investigation.png)

[Screenshots](#a-look-at-the-console) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Results](#evaluation) · [Demonstrations](#demonstrations) · [Documentation](#documentation)

## Why

When a service fails, its callers fail too. The loudest alert is often only a symptom, and the latest deployment gets blamed because it is recent. A language model given a pile of logs can make the same mistakes and sound more certain.

IncidentIQ splits the work. **Code measures** who called whom, what failed first and what changed. **The model** plans further checks and explains the result. **Code then verifies** that each claim points to evidence that was really collected.

## Results in short

Measured on 84 cases that were frozen before the run: 68 failures and 16 healthy cases.

| | Result |
|---|---:|
| Failures detected | 63 of 68 |
| False alerts in healthy cases | 0 of 16 |
| Right cause and service named first | 59 of 68 |
| The same, by a model without the causal analysis | 34 of 68 |

The causal analysis reaches 59 of 68 without any model. The model did not find more causes; it adds explanations and answers to questions. [Evaluation](#evaluation) compares all seven strategies.

## A look at the console

All screens show recorded runs of the simulated shop and the infrastructure lab.

### Competing explanations, each one checked

The agent gives more than one possible cause, with what supports it, what is missing and how to verify it. Code runs the support checks at the bottom.

![Leading hypothesis with its evidence, uncertainties and support checks](docs/images/hypotheses.png)

### Every claim leads to its source

Selecting an evidence number opens the stored log line, measurement or event, and lists the statements that rely on it.

![Evidence drawer with a lock timeout log and the hypothesis it supports](docs/images/evidence.png)

### Infrastructure events tied to incidents

Here an Ansible run stopped halfway and left the payment service down. Each event says how it relates to the incident: it raised the alert, or the investigation cited it.

![Infrastructure events of an incident with links to the evidence](docs/images/linked-events.png)

### The path of a failing request

A payment outage reaches the customer as a failed checkout. The trace shows the first service that failed, not the one that complained.

![Failure path and trace of a checkout that failed in the payment service](docs/images/failure-path.png)

### More screens

| Overview | Service map |
|---|---|
| [![Overview with traffic, error rate and service health](docs/images/overview.png)](docs/images/overview.png) | [![Service map with failing calls in red](docs/images/topology.png)](docs/images/topology.png) |
| Service health and recent incidents | Built from recorded calls, with failing ones in red |

## Quick start

You need Docker with Compose v2, Node.js `22.22.2`, Python `3.11.9` and `pnpm` `9.15.4`. No OpenAI key is required: the default `fixture` mode is deterministic and makes no paid calls.

```bash
git clone https://github.com/samer-mansouri/incidentiq.git
cd incidentiq
cp .env.example .env
nvm use
make bootstrap
make verify-setup
docker compose -p incidentiq -f compose.yaml --profile telemetry up -d --wait
make migrate
make demo-recorded
```

The last command creates the sample accounts and loads 15 real incidents, so there is something to explore at once. Open `http://localhost:3000`, sign in with an account from [`tests/e2e/seed.py`](tests/e2e/seed.py), and choose **Recorded demonstrations** at the top.

`make ps` and `make logs` show the containers. `make down` stops them and keeps the data.

<details>
<summary><b>Settings and optional services</b></summary>

Key environment variables in [`.env.example`](.env.example):
- `APP_ENV=simulation`: Enables the simulation fault controller (`sim-controller`).
- `AI_PROVIDER=fixture`: Default offline deterministic mode (zero paid API calls). Set `AI_PROVIDER=openai` and `OPENAI_API_KEY` only for controlled real-model runs.
- `AI_MAX_RUN_BUDGET_USD=0.05` / `AI_TOTAL_DEMO_BUDGET_USD=2.00`: Hard USD spend caps.
- `INVESTIGATION_DAILY_BUDGET_USD=0.25`: Daily limit for investigations that start automatically.
- `NOTIFICATION_ALLOWED_HOSTS`: Hosts that may receive webhook notifications.
- `DATABASE_URL_PLATFORM`, `DATABASE_URL_SIMULATION`, `DATABASE_URL_BENCHMARK`: Role-isolated PostgreSQL connection strings.

To add Prometheus, Loki, Tempo, cAdvisor and the exporters (about 1.4 GB more memory at most):

```bash
./infrastructure/observability/configure.sh <project-id>
make up-full
```

</details>

## What it does

- **Telemetry:** receives OpenTelemetry logs and traces, removes secrets, and builds a service map from recorded calls.
- **Infrastructure events:** reads Docker, Kubernetes, Helm, Argo CD, Terraform, Ansible, Nginx, Linux, PostgreSQL, Redis and Prometheus alerts. Each source has its own key and a list of allowed fields.
- **Detection:** finds high error rates, failing dependencies, unusual latency and infrastructure failures without a language model. It also records services that go silent.
- **Investigation:** uses 31 read-only tools, with limits on calls, tokens, time and cost. It abstains when evidence is missing.
- **Knowledge search:** looks through runbooks and source code by meaning and by keyword, and searches again when the first results are weak.
- **Human review:** accept, change or reject a finding, ask questions, and write a postmortem. Nothing is changed in production automatically.
- **Reliability:** service objectives, error budgets, burn rates and signed webhooks to allowed hosts.

## How it works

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

1. The adapter and the collector clean incoming data and store it under one project.
2. The worker checks each 30-second window and opens an incident when a rule is broken.
3. The AI engine follows failing calls to their origin, asks for more evidence through read-only tools, and compares explanations.
4. Citations are checked against the collected evidence. Unknown ones are removed.
5. A person reviews the finding. Accepted ones can be saved as memory for later incidents.

The AI engine has no database access and cannot change an incident. Logs, documents and model answers are treated as untrusted. The [security model](docs/architecture/security.md) explains these boundaries.

## Evaluation

Seven strategies investigated the same incidents with the same telemetry. Cases, prompts and code were frozen before the run, and the expected causes are stored where neither the platform nor the AI engine can read them. The model was `gpt-4.1-mini`.

| Strategy | Correct cause named first | Median time |
|---|---:|---:|
| Fixed rules | 11 of 68 (16%) | 119 ms |
| Causal analysis, no model | 59 of 68 (87%) | 231 ms |
| Model, basic telemetry | 34 of 68 (50%) | 8.9 s |
| Model with documents | 33 of 68 (49%) | 11.0 s |
| Model with causal analysis | 59 of 68 (87%) | 9.3 s |
| Tool-using agent | 59 of 68 (87%) | 19.6 s |
| Agent with memory | 56 of 68 (82%) | 20.6 s |

The table counts the 68 failures. The console, shown below, counts all 84 cases, so its numbers differ slightly.

![Comparison of the seven strategies in the console](docs/images/evaluations.png)

The model hardly used incident memory, so its value is not measured. [Evaluation results](docs/evaluation-results.md) lists the intervals, the misses and the limits.

To check the pipeline for free, without judging a model:

```bash
make eval
pytest evaluations/tests
```

## Demonstrations

`make demo-recorded` needs no lab. It loads 15 real results into a read-only project, including Kubernetes and Ansible failures and one wrong diagnosis. Choose **All time** under **Infrastructure > Events** to see their events.

`make demo` runs a short payment outage and its recovery.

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

## Technology Stack

- **Web UI:** Next.js, TypeScript (`apps/web`)
- **Platform API & Background Processor:** NestJS, TypeScript, BullMQ (`apps/api`, `apps/worker`)
- **AI Engine:** Flask, Python `3.11.9`, LangChain, LangGraph (`services/ai-engine`)
- **Telemetry Adapter:** Node.js `22`, TypeScript, OTLP/HTTP JSON (`services/telemetry-adapter`)
- **Simulation Services:** Node.js `22`, TypeScript (`simulation/*`) and `k6` (`simulation/traffic`)
- **Data & Infrastructure:** PostgreSQL `16`, Redis `7`, Qdrant `1.12`, OpenTelemetry Collector
- **AI Provider & Observability:** OpenAI with deterministic `fixture` mode; optional Langfuse (disabled by default)
- **Tooling:** `pnpm`, Docker Compose, GitHub Actions

<details>
<summary><b>Repository structure</b></summary>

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

</details>

## Documentation

| Topic | |
|---|---|
| [Architecture overview](docs/architecture/overview.md) | Services, data stores, isolation |
| [How an investigation works](docs/architecture/investigation.md) | Detection, tools, causal analysis, retrieval |
| [Security model](docs/architecture/security.md) | Boundaries, untrusted content, known advisories |
| [Connect your own application](docs/guides/connect-your-application.md) | From an empty project to objectives |
| [Infrastructure lab](docs/infrastructure-lab.md) | Kubernetes, Terraform, Ansible, Argo CD and others |
| [Evaluation method](docs/evaluation.md) and [results](docs/evaluation-results.md) | How accuracy is measured, and the numbers |
| [Case study](docs/case-study.md) | The problem, the decisions and what was learned |
| [Web console guide](docs/architecture/web-ui.md) and [runbook](docs/architecture/runbook.md) | Daily use and troubleshooting |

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
