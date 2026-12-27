# IncidentIQ Architecture Overview

IncidentIQ is an AI-powered incident investigation and observability platform built as a modular monorepo. It separates the operational control plane, telemetry ingestion pipeline, AI investigation engine, and fault-injection simulator into isolated services with strict database role boundaries.

## System Topology

```text
+-------------------+       HTTPS/REST       +---------------------------+
|   Web UI          | ---------------------> |   Platform API            |
|   Next.js (:3000) |                        |   NestJS (:4000, /api/v1) |
+-------------------+                        +---------------------------+
                                               |          |            ^
                                               v          v            |
                                     +------------+  +---------+       |
                                     | PostgreSQL |  |  Redis  |       |
                                     |   (:5432)  |  | (:6379) |       |
                                     +------------+  +---------+       |
                                           ^              |            |
                                           |              v            |
+-------------------+   OTLP/HTTP   +---------------+  +---------------+
|  OTel Collector   | ------------> | Telemetry     |  | Background    |
|  (:4317 / :4318)  |               | Adapter       |  | Worker        |
+-------------------+               | (:4319)       |  | (:4050)       |
        ^                           +---------------+  +---------------+
        |                                                     |
+-------------------+                                         v
|  Simulation       |                               +-------------------+
|  Services         |                               | AI Engine         |
|  (:4100 - :4200)  |                               | Flask + LangGraph |
+-------------------+                               | (:5000)           |
                                                    +-------------------+
                                                      |        |
                                                      v        v
                                              +--------+  +-------------+
                                              | Qdrant |  | OpenAI /    |
                                              |(:6333) |  | Fixture     |
                                              +--------+  +-------------+
```

## Core Planes

### 1. Control Plane (`apps/web`, `apps/api`)
- **Web UI (`apps/web`)**: Next.js App Router dashboard for incident triage, investigation timelines, evidence inspection, lead review decisions, and Markdown/JSON report exports.
- **Platform API (`apps/api`)**: NestJS service exposing `/api/v1/*` endpoints with JWT authentication (`scrypt` password hashing, rotating refresh tokens), project-scoped RBAC (`admin`, `incident_lead`, `engineer`), `Idempotency-Key` support, and `/internal/v1/*` read-only endpoints for the AI Engine.

### 2. Data & Storage Isolation (`PostgreSQL`, `Redis`, `Qdrant`)
- **PostgreSQL 16**: A single database instance (`incidentiq`) partitioned into three schemas with dedicated, non-overlapping database roles:
  - `platform` (`iq_platform`, 38 tables): Users, workspaces, memberships, projects, services, ingestion keys, telemetry events, detector windows, alerts, incidents, investigations and their steps, evidence, findings, reviews, traces, infrastructure events, deployments, incident memory, objectives, notifications, conversations, postmortems, knowledge sources/revisions/chunks, outbox, and audit events.
  - `simulation` (`iq_sim`, 7 tables): Synthetic e-commerce demo users, product catalog, inventory reservations, orders, and payment transactions.
  - `benchmark` (`iq_bench`, 4 tables): Scenario runs, injected fault labels, and evaluation ground truth. Neither the Platform API operational evidence endpoints nor the AI Engine have credentials to read `benchmark`.
- **Redis 7**: Transient BullMQ job queues, caching, and login rate-limiting.
- **Qdrant 1.12**: Rebuildable vector index storing revision-scoped knowledge chunks (`knowledge_chunks__*`) with project-level payload filtering.

### 3. Telemetry & Detection Pipeline (`otel-collector`, `telemetry-adapter`, `apps/worker`)
- **OpenTelemetry Collector**: Receives OTLP gRPC (`4317`) and HTTP (`4318`) signals from simulation services or external exporters.
- **Telemetry Adapter (`services/telemetry-adapter`)**: Normalizes OTLP/HTTP JSON logs and traces, redacts sensitive fields, and forwards bounded batches (`INGESTION_MAX_BATCH_EVENTS=500`, `INGESTION_MAX_BATCH_BYTES=1048576`) to `POST /api/v1/telemetry/logs` and `/spans`, authenticated with a revocable `X-Ingestion-Key`.
- **Infrastructure Collector (`services/infra-collector`)**: Receives or polls events from Docker, Kubernetes, Helm, Argo CD, Terraform, Ansible, Nginx, Linux, PostgreSQL, Redis and Prometheus alerts, keeps an allowlist of fields, and forwards them with one `X-Source-Key` per source.
- **Background Worker (`apps/worker`)**:
  - Persists validated telemetry into `platform.telemetry_events`.
  - Evaluates 30-second windows for error rate, failing dependencies, latency, infrastructure failures and silent services. See [How an Investigation Works](investigation.md).
  - Dispatches outbox events to run AI investigations and knowledge indexing jobs.

### 4. AI Investigation Plane (`services/ai-engine`)
- **Flask + LangGraph Workflow**: Executes bounded, deterministic-by-default (`AI_PROVIDER=fixture`) or OpenAI-backed (`gpt-4.1-mini` and `text-embedding-3-small` in the published evaluation) investigations.
- **Read-Only Evidence Access**: Reads telemetry, infrastructure and knowledge through 31 typed tools in `apps/api` `/internal/v1/*` using short-lived HS256 JWTs (`INTERNAL_SERVICE_JWT_SECRET`).
- **Grounding & Abstention**: Every claim and hypothesis must cite valid evidence IDs (`E1`..`En`) present in the investigation's evidence registry. When evidence is missing or ungrounded, the engine abstains with `insufficient_evidence`.

### 5. Simulation Plane (`simulation/*`)
- **E-Commerce Microservices**: `sim-gateway` (`4100`), `sim-auth` (`4101`), `sim-inventory` (`4102`), `sim-payment` (`4103`), and `sim-order` (`4104`) execute real HTTP checkout flows with W3C trace propagation and OTLP telemetry.
- **Fault Controller (`sim-controller`, `4200`)**: Guarded by `APP_ENV=simulation` and `demo-operator` HS256 JWT authentication. Manages seeded demo runs and bounded fault injections (`5..300s` automatic watchdog expiration).

## Cross-Language Contracts (`packages/contracts`)
All shared payloads and lifecycle transitions are governed by 24 JSON Schemas (Draft 2020-12) and 3 state machines (`incident`, `investigation`, `scenario_run`), validated in both TypeScript (`ajv`) and Python (`jsonschema`).
