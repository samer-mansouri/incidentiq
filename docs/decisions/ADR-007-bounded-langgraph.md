# ADR-007: Bounded LangGraph Workflow and Human-in-the-Loop Control

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Unconstrained autonomous agents can hallucinate root causes, ignore missing evidence, loop excessively, or execute unsafe actions.

## Decision
- Implement investigations as a **bounded, typed LangGraph state machine (`N1`–`N9`)** with strict node/time/token budgets (at most 2 query rewrites, 1 hypothesis generation, 1 bounded repair).
- Expose only narrow, read-only internal evidence tools.
- Validate every cited evidence ID against the run's evidence registry; reject invalid IDs and abstain explicitly (`insufficient_evidence`) when context is inadequate.
- Use **HTTP polling** for MVP progress updates (2s while `QUEUED`/`RUNNING`), abstracted behind a hook for future SSE.
- No autonomous production remediation; human lead review is required for acceptance and resolution.

## Consequences
Auditable, cost-bounded investigations with explicit uncertainty.
