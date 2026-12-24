# ADR-005: Lightweight PostgreSQL Search First; OpenSearch Optional Profile

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Local development machines have tight RAM budgets (OpenSearch alone often consumes 1–2+ GiB).

## Decision
- Use **PostgreSQL** (`platform.telemetry_events` + GIN `tsvector` on `platform.chunks`) for the default **lightweight** Compose profile.
- Keep **OpenSearch** in `infrastructure/compose/full.yaml` as an optional post-MVP profile once the vertical slice and RAM measurements (`T15`) are complete.

## Consequences
Predictable local startup and lower memory footprint without blocking full-text lexical retrieval.
