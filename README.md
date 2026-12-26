# IncidentIQ

IncidentIQ is an AI-powered incident investigation and DevOps observability platform designed as a modular monorepo. It combines OpenTelemetry ingestion, deterministic window-based incident detection, revisioned hybrid knowledge retrieval, evidence-grounded AI investigations, human lead review workflows, and a multi-service e-commerce fault simulator.

## Capabilities

- **Telemetry Ingestion & Redaction:** Accepts OTLP/HTTP JSON logs through the OpenTelemetry Collector and Telemetry Adapter (`services/telemetry-adapter`), redacting sensitive fields and enforcing revocable `X-Ingestion-Key` authentication and batch size limits.
- **Incident Detection:** Evaluates 30-second tumbling windows (`error_rate_5xx` and `dependency_unavailable`) with late-event grace periods, deduplicating alerts into incidents with optimistic concurrency control.
- **Evidence-Grounded AI Investigation:** Executes bounded LangGraph workflows (`services/ai-engine`) in deterministic `fixture` mode (default for local tests and CI) or OpenAI mode (`gpt-4o-mini`, `text-embedding-3-small`) with strict citation grounding against an immutable evidence registry and safe `insufficient_evidence` abstention.
- **Human-in-the-Loop Review & Reporting:** Supports `admin`, `incident_lead`, and `engineer` RBAC roles, review decisions (`accept`, `modify`, `reject`), lifecycle transitions (`OPEN` -> `INVESTIGATING` -> `REVIEW_REQUIRED` -> `MITIGATING` -> `RESOLVED`), and JSON/Markdown report exports.
- **Web Console:** Covers service health, incident triage, cited investigations, logs and traces, knowledge sources, recorded evaluations and a guided fault simulator, with light and dark themes, keyboard navigation and layouts for desktop and mobile.
- **Multi-Tenant & Schema Isolation:** Enforces `project_id` scoping across API, PostgreSQL, Redis, and Qdrant, alongside three isolated PostgreSQL schemas (`platform`, `simulation`, `benchmark`).
- **Fault Simulation & Evaluation:** Provides a five-service e-commerce simulator (`gateway`, `auth`, `inventory`, `payment`, `order`) with bounded fault injection (`sim-controller`) and a reproducible evaluation harness (`evaluations/`).

## Architecture

```text
Web UI (Next.js, :3000)
  -> Platform API (NestJS, :4000, /api/v1)
       -> PostgreSQL 16 (:5432, schemas: platform, simulation, benchmark)
       -> Redis 7 + BullMQ (:6379) -> Background Processor (:4050)
                                         -> AI Engine (Flask + LangGraph, :5000)
                                              -> Qdrant (:6333, revision-scoped vectors)
                                              -> Read-only internal evidence API (/internal/v1)
                                              -> OpenAI or deterministic fixture mode
                                              -> Langfuse (optional, disabled by default)

OpenTelemetry Collector (OTLP/HTTP :4318, gRPC :4317)
  -> Telemetry Adapter (Node.js, :4319)
       -> Platform API ingestion endpoint (/api/v1/telemetry/logs)
```

For detailed topology and operational procedures, see [Architecture Overview](docs/architecture/overview.md), [Web Console Guide](docs/architecture/web-ui.md) and [Operational Troubleshooting Runbook](docs/architecture/runbook.md).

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
simulation/
  gateway|auth|inventory|payment|order/  # E-commerce simulator services
  controller/        # Bounded fault injection & demo run controller
  fixtures/          # Idempotent SQL/JSON fixtures and runbooks
evaluations/         # Datasets, scorers, runner CLI, and pytest suite
packages/
  contracts/         # 18 JSON Schemas (Draft 2020-12) & 3 state machines
  config/            # Shared TypeScript presets
infrastructure/
  compose/           # Lightweight, full, and CI Compose overlays
  migrations/        # Role bootstrap & schema migrations
  otel/              # OpenTelemetry Collector configuration
  scripts/           # Repository hygiene checks
tests/
  e2e/               # Idempotent seed & fixture-mode E2E suite
  integration/       # Security & reliability integration tests
  performance/       # Bounded API, telemetry, and Docker benchmark
docs/
  architecture/      # Architecture overview, web console guide & troubleshooting runbook
  demo/              # Demo walkthrough & release notes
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
- `DATABASE_URL_PLATFORM`, `DATABASE_URL_SIMULATION`, `DATABASE_URL_BENCHMARK`: Role-isolated PostgreSQL connection strings.

## Local Development and Usage

Start the full local stack (including the `telemetry` profile for `otel-collector`) and seed demo data:

```bash
docker compose -p incidentiq -f compose.yaml --profile telemetry up -d --wait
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

Open `http://127.0.0.1:3000` or `http://localhost:3000` and sign in with a seeded account.

## Demo Instructions

Run a reproducible seeded traffic and `S01` payment outage/recovery demo:

```bash
make demo
```

Three longer demonstrations follow an incident from healthy traffic to the exported report and check each of the 15 steps in between:

```bash
make demo-dependency   # a payment outage
make demo-release      # a release that breaks order handling, then an operator rollback in the simulation
make demo-external     # a storage failure in the separate application in examples/reference-app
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

## Evaluation Methodology

The `evaluations/` harness benchmarks incident detection, root-cause accuracy, retrieval Recall@5, citation validity, `insufficient_evidence` abstention rate, and token/cost accounting across labeled `dev.json` and `held_out.json` datasets. Ground-truth labels reside exclusively in `benchmark` (`iq_bench`) and are inaccessible to the AI engine.

Run fixture-mode plumbing verification (zero paid calls):

```bash
make eval
pytest evaluations/tests
```

## Troubleshooting

- **Service readiness or DB errors:** Run `make ps`, `make test-migrations`, and `make seed`.
- **No telemetry in platform logs:** Ensure the `telemetry` Compose profile is active (`otel-collector` running) and `INGESTION_KEY` matches an active key in `platform.ingestion_keys`.
- **Stuck simulation fault:** Faults expire automatically via bounded watchdog (`5..300s`), or clear immediately with `curl -X DELETE http://127.0.0.1:4103/internal/fault`.

For full diagnostics, consult [Operational Troubleshooting Runbook](docs/architecture/runbook.md).
