# IncidentIQ v1.0.2 Release Notes

## Overview

IncidentIQ v1.0.2 introduces per-scenario project isolation (`--mode isolated-live`), `latency_degradation` detection (`S02`), `S10` incomplete-telemetry abstention enforcement, independent substantive evidence support scoring, centralized OpenAI provider configuration (`gpt-4o-mini`, `text-embedding-3-small`, `1536` dims) for local operation while preserving `fixture` mode for CI/tests, and isolated `dev` + `held_out` OpenAI evaluation reports with end-to-end detection and recovery timing.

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
