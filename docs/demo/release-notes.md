# IncidentIQ v1.2.0 Release Notes

## Overview

IncidentIQ v1.2.0 redesigns the web console and adds the read endpoints it needs. No database migration is required, and existing API responses keep their fields.

## What's New

- **Console:** collapsible navigation, a command palette (Ctrl+K), light and dark themes that persist, and layouts from 390 to 1920 pixels.
- **Overview:** service health, traffic, error rate, latency and investigation activity, measured from stored telemetry.
- **Incidents:** filters and sorting held in the address, and a detail view with cited findings, correlated traces, chronology and review.
- **Telemetry:** log explorer, trace waterfall and a service map derived from recorded calls.
- **Knowledge:** revision history and indexed passages for each source.
- **Evaluations:** recorded results by dataset and model, with sample sizes, separating development from unseen scenarios.
- **Simulator:** a guided flow from run to recovery, reached through the Platform API and limited to administrators.
- **API:** project insights, evaluation results, simulator gateway and knowledge source detail endpoints; time range, active state and sort options for incident lists.

## Fixes

- The console works from both `http://127.0.0.1:3000` and `http://localhost:3000`.
- Follow-up questions, retry actions, knowledge registration and sign-out call the correct endpoints.
- The traffic image includes the fixtures it needs. `make traffic` runs it with bounded rate and duration.

## Known Limitations

- Trace nesting and service map edges are inferred from request timing, because events do not record a parent span.
- A knowledge source whose path cannot be read stays pending until it is reindexed with a valid path.
- The console records simulator runs and injects faults. Traffic is started from a terminal.
- Recent simulator runs are remembered per browser.

## Key Capabilities

- **Control Plane & Operations UI (`apps/api`, `apps/web`)**:
  - Multi-tenant workspace and project isolation (`project_id` scoping across API, PostgreSQL, Redis, and Qdrant).
  - `scrypt` password hashing, rotating refresh tokens, login rate limiting, and RBAC (`admin`, `incident_lead`, `engineer`).
  - Incident lifecycle state machine (`OPEN` -> `INVESTIGATING` -> `REVIEW_REQUIRED` -> `MITIGATING` -> `RESOLVED`) with optimistic concurrency (`expected_version`) and `Idempotency-Key` support.
  - Markdown and JSON incident report exports.
- **Telemetry & Detection Pipeline (`otel-collector`, `telemetry-adapter`, `apps/worker`)**:
  - OTLP/HTTP JSON ingestion with revocable `X-Ingestion-Key` authentication, secret/PII redaction, and bounded batch limits.
  - 30-second tumbling detector windows (`error_rate_5xx`, `dependency_unavailable`) with late-event grace periods and automatic incident creation.
- **AI Investigation Engine (`services/ai-engine`)**:
  - LangGraph investigation workflow with deterministic `fixture` mode (default for tests/CI) and optional OpenAI mode (`gpt-4o-mini`, `text-embedding-3-small`) with per-run and demo USD budget caps.
  - Read-only internal evidence API (`/internal/v1/*`) authenticated via short-lived HS256 JWTs.
  - Strict citation grounding against the investigation evidence registry and safe `insufficient_evidence` abstention.
- **Simulation & Evaluation (`simulation/*`, `evaluations/*`)**:
  - Five-service e-commerce simulator (`gateway`, `auth`, `inventory`, `payment`, `order`) plus `sim-controller` with bounded fault watchdogs (`5..300s`).
  - Three-schema PostgreSQL role isolation (`platform`, `simulation`, `benchmark`) keeping ground-truth labels inaccessible to operational evidence queries.
  - Reproducible `evaluations` harness and `Makefile` targets (`seed`, `demo`, `eval`, `test-e2e`, `test-perf`).

## Operational Notes

- `AI_PROVIDER=fixture` is the default mode for local verification and CI; it validates pipeline plumbing deterministically without incurring OpenAI costs.
- Real-model quality requires configuring `AI_PROVIDER=openai` and a valid `OPENAI_API_KEY` in `.env` along with matching Qdrant embedding dimensions (`1536` for `text-embedding-3-small`).
