# ADR-002: PostgreSQL as Canonical Store with Schema/Role Isolation

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Running separate PostgreSQL containers for platform, simulator, and benchmark data wastes RAM on a laptop, yet operational and AI components must never read private benchmark labels.

## Decision
- Use **one PostgreSQL 16 instance** with **three isolated schemas and distinct roles**:
  - `platform` (`iq_platform`) — product, telemetry, incidents, investigations, reviews, chunks, outbox, audit.
  - `simulation` (`iq_sim`) — synthetic e-commerce business data.
  - `benchmark` (`iq_bench`) — `scenario_runs`, `benchmark_labels`, `evaluation_runs`.
- Revoke cross-schema privileges explicitly so `iq_platform` and `iq_sim` receive `permission denied` on `benchmark.*`.
- **Redis** is transient infrastructure (BullMQ queues, bounded caches, rate limits, cancel flags) and may redeliver jobs.
- **Qdrant** is a rebuildable vector index, never the source of truth.

## Consequences
Low laptop memory footprint with database-enforced isolation between operational data and benchmark ground truth.
