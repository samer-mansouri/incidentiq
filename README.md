# IncidentIQ

IncidentIQ is an AI-powered incident investigation and DevOps observability platform designed as a modular monorepo. It combines structured telemetry, correlation, revisioned knowledge retrieval, and bounded human-reviewed investigation workflows.

## Architecture

IncidentIQ separates control-plane ownership, background processing, AI investigation, and isolated storage:

```text
Web UI (Next.js)
  -> Platform API (NestJS, /api/v1)
       -> PostgreSQL (platform, simulation, benchmark schemas with role isolation)
       -> Redis + BullMQ -> Background Worker (NestJS)
                              -> AI Engine (Flask, LangChain, LangGraph)
                                   -> Qdrant (revision-scoped vector index)
                                   -> Read-only internal evidence API (NestJS)
                                   -> OpenAI (or deterministic fixture mode)
                                   -> Langfuse (optional, disabled by default)

OpenTelemetry Collector (OTLP/HTTP JSON)
  -> Telemetry Adapter (Node.js)
       -> Platform API ingestion endpoint
```

- **PostgreSQL** serves as the canonical store using a single instance with three role-isolated schemas (`platform`, `simulation`, `benchmark`).
- **Redis** handles transient queues, caching, and rate limiting.
- **Qdrant** stores rebuildable, revision-scoped vector embeddings.
- **Flask AI Engine** accesses bounded operational evidence through short-lived-token internal API endpoints rather than direct database credentials.

## Technology Stack

- **Web UI:** Next.js, TypeScript (`apps/web`)
- **Platform API:** NestJS, TypeScript (`apps/api`)
- **Background Worker:** NestJS, BullMQ (`apps/worker`)
- **AI Engine:** Flask, Python `3.11.9`, LangChain, LangGraph (`services/ai-engine`)
- **Telemetry Adapter:** Node.js `22`, TypeScript, OTLP/HTTP JSON (`services/telemetry-adapter`)
- **Simulation Services:** Node.js `22`, TypeScript (`simulation/*`) and `k6` (`simulation/traffic`)
- **Data & Infrastructure:** PostgreSQL `16`, Redis `7`, Qdrant `1.12`, OpenTelemetry Collector
- **AI Provider & Observability:** OpenAI with deterministic `fixture` mode for tests and CI; optional Langfuse (disabled by default)
- **Tooling:** `pnpm`, Docker Compose, GitHub Actions

## Implemented Components

- **Cross-language contracts (`packages/contracts/`):**
  - 18 JSON Schemas (Draft 2020-12) covering telemetry, incidents, alerts, detector windows, investigations, evidence registry entries, reviews, queue envelopes, knowledge sources/chunks, simulator controls, evaluations, errors, and pagination.
  - 3 state machine definitions (`incident`, `investigation`, `scenario_run`).
  - Shared valid/invalid contract fixtures with TypeScript (`ajv`) and Python (`jsonschema`) validators.
- **Shared configuration (`packages/config/`):** Base TypeScript configuration presets for Node.js and Next.js packages.
- **Database schema & isolation (`infrastructure/migrations/`):**
  - Role and schema bootstrap (`iq_platform`, `iq_sim`, `iq_bench`).
  - Initial migrations for `platform` (26 tables), `simulation` (7 tables), and `benchmark` (4 tables).
  - Live migration idempotency and cross-role isolation verification script.
- **Local container & telemetry setup (`compose.yaml`, `infrastructure/`):**
  - Lightweight Docker Compose profile for PostgreSQL, Redis, and Qdrant with non-privileged containers, memory limits, and `127.0.0.1`-only bindings.
  - Optional full-profile overlay (`infrastructure/compose/full.yaml`) and ephemeral CI overlay (`infrastructure/compose/ci.yaml`).
  - OpenTelemetry Collector OTLP/HTTP JSON configuration (`infrastructure/otel/otel-collector.yaml`, under the `telemetry` profile).
- **CI & repository hygiene (`.github/workflows/`, `infrastructure/scripts/`):**
  - Automated checks for repository hygiene, TypeScript and Python contract validation, Docker Compose configuration, and PostgreSQL migrations with role isolation.

## Installation and Usage

### Prerequisites

- Node.js `22.22.2` (pinned in [`.nvmrc`](.nvmrc))
- Python `3.11.9` (pinned in [`.python-version`](.python-version))
- `pnpm` `9.15.4` (pinned in [`package.json`](package.json))
- Docker Engine and Docker Compose v2

### Local Setup

```bash
cp .env.example .env
nvm use
make bootstrap
make up
```

All services run under the dedicated Compose project `incidentiq`, bind host ports to `127.0.0.1`, and use non-privileged containers.

Stop containers without removing persistent volumes:

```bash
make down
```

## Testing

Run the available checks:

```bash
# Repository hygiene (blocks tracked/staged .env files and private keys)
make check-hygiene

# Cross-language JSON Schema contract validation (TypeScript and Python)
pnpm --filter @incidentiq/contracts validate:ts
.venv/bin/python packages/contracts/python/validate_contracts.py

# Docker Compose configuration validation
docker compose -p incidentiq -f compose.yaml config --quiet

# PostgreSQL migrations, idempotency, and role-isolation checks
make test-migrations
```

## Technical Documentation

- Cross-language JSON Schemas and state machines: [`packages/contracts/`](packages/contracts/)
- Database migrations and verification script: [`infrastructure/migrations/`](infrastructure/migrations/)
- Docker Compose profiles: [`infrastructure/compose/`](infrastructure/compose/)
- OpenTelemetry Collector configuration: [`infrastructure/otel/`](infrastructure/otel/)
