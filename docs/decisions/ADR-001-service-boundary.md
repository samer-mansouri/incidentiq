# ADR-001: Control-Plane and AI-Engine Service Boundary

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
IncidentIQ combines product API/RBAC/persistence responsibilities with Python-native AI orchestration (LangChain, LangGraph, RAG).

## Decision
- **NestJS (`apps/api`, `apps/worker`)** owns authentication, authorization, persistent product state, queue consumption, incident lifecycle, and report export.
- **Flask (`services/ai-engine`)** owns RAG retrieval, LangGraph investigation execution, citation validation, and model routing only.
- Flask has **no direct PostgreSQL credentials** and never mutates incident state. It reads bounded operational evidence and lexical chunks strictly through short-lived-token internal NestJS endpoints (`/internal/v1/*`) and queries Qdrant with a scoped server-only key.
- The 5 simulation microservices use **TypeScript / Node.js 22** (no second general-purpose Python backend).

## Consequences
Clear responsibility boundaries, smaller attack surface, and single source of truth for authorization and state transitions.
