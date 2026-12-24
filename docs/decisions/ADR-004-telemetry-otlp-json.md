# ADR-004: Canonical Telemetry Schema and OTLP/HTTP JSON Adapter

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
OpenTelemetry Collector exports OTLP payloads, which must be validated, redacted, and mapped into IncidentIQ's canonical schema before ingestion.

## Decision
- Standardize Collector-to-adapter transport on **OTLP/HTTP JSON** (`encoding: json`) for MVP transparency and debuggability.
- Implement `services/telemetry-adapter` to decode OTLP/HTTP JSON, normalize into `telemetry-event.schema.json` (v1), and forward canonical batches to `POST /api/v1/telemetry/logs`.
- Enforce batch limits (500 events or 1 MiB) and derive `project_id` strictly from the authenticated ingestion credential.

## Consequences
Explicit protocol agreement verified by live integration tests (`T05`); protobuf can be added later without changing canonical schemas.
