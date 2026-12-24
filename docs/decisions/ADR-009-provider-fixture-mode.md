# ADR-009: OpenAI Provider with Deterministic Fixture Mode for CI

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Running paid LLM API calls on every commit or automated test creates cost, nondeterminism, and secret-exposure risks.

## Decision
- Support **OpenAI** as the configured real provider (`OPENAI_API_KEY`, configurable model & embedding IDs, server-side only).
- Default `AI_PROVIDER=fixture` for local development bootstrap, unit/integration/E2E tests, and CI.
- Enforce per-run and total demo budget caps when real provider mode is enabled.
- Clearly label fixture-mode results as plumbing tests, never model accuracy benchmarks.

## Consequences
Zero-cost deterministic CI and safe opt-in real-provider evaluation.
