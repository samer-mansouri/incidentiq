# ADR-003: Transactional Outbox and Scoped Idempotency

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Redis/BullMQ provides at-least-once delivery. Crashes between database commit and job enqueue (or redeliveries) must not lose events or double-count telemetry/incidents.

## Decision
- Commit accepted ingestion batches, incidents, and investigation dispatches together with an `outbox` row inside one PostgreSQL transaction.
- Return `202 Accepted` only after the PostgreSQL commit succeeds.
- Use stable idempotency keys (`(project_id, event_id)`, active-incident fingerprint partial unique index, `(incident_id, attempt)`, and scoped `Idempotency-Key` headers).
- Outbox publisher dispatches BullMQ jobs using deterministic `jobId`s; workers remain idempotent on replay.

## Consequences
Durable acceptance semantics and safe replay/recovery across worker restarts.
