# ADR-010: Optional Langfuse Observability Disabled by Default

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Self-hosting Langfuse adds substantial backing service overhead, and remote trace outages must never break incident investigations.

## Decision
- Keep **Langfuse optional and disabled by default** (`LANGFUSE_ENABLED=false`).
- Persist local run metadata (run ID, model ID, prompt/config version, latency, token usage when available, stage timings) in PostgreSQL regardless of Langfuse status.
- When Langfuse is enabled via external credentials, export redacted traces/spans best-effort; upload failures are marked incomplete and never block the incident lifecycle or fabricate traces.

## Consequences
Lean local footprint with non-blocking AI observability.
