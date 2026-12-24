# IncidentIQ

AI-powered incident investigation and DevOps observability platform (monorepo).

> **Status:** Initial infrastructure and contracts baseline (JSON Schemas, database migrations with role isolation, Docker Compose setup, CI workflows, and architecture decision records). Application services (`apps/*`, `services/*`, `simulation/*`) are planned next.

## Stack
- **Web UI:** Next.js + TypeScript (`apps/web`)
- **Platform API:** NestJS + TypeScript (`apps/api`)
- **Worker:** NestJS + BullMQ (`apps/worker`)
- **AI Engine:** Flask + Python 3.11.9 + LangChain + LangGraph (`services/ai-engine`)
- **Telemetry Adapter:** TypeScript / Node 22 OTLP/HTTP JSON receiver (`services/telemetry-adapter`)
- **Simulator:** 5 TypeScript / Node 22 HTTP services + `k6` traffic runner (`simulation/*`)
- **Storage & Infra:** PostgreSQL (3 isolated schemas/roles), Redis, Qdrant, OpenTelemetry Collector
- **AI Provider:** OpenAI (configurable) with deterministic `fixture` mode for tests/CI
- **AI Observability:** Langfuse (optional, disabled by default)

## Local Prerequisites
- Node.js `22.22.2` (pinned in [`.nvmrc`](.nvmrc))
- Python `3.11.9` (pinned in [`.python-version`](.python-version))
- `pnpm` (pinned in [`package.json`](package.json))
- Docker Engine & Docker Compose v2

## Quick Start (Local Infrastructure)
```bash
cp .env.example .env
make bootstrap
make up
make test
```

All containers run under the dedicated Compose project `incidentiq`, bind host ports to `127.0.0.1`, and avoid privileged mode. To stop without deleting volumes:
```bash
make down
```

## Documentation
- Architecture Decision Records: [`docs/decisions/`](docs/decisions/)
- Cross-language JSON Schemas & state machines: [`packages/contracts/`](packages/contracts/)
