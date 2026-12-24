# ADR-006: Revisioned Knowledge Indexing and Scoped Hybrid RAG

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Vector-only search misses exact error codes and symbols; unversioned reindexing can mix stale and new chunks mid-investigation.

## Decision
- Index knowledge sources with immutable `source_revisions`, staging new chunks in PostgreSQL FTS and Qdrant before atomically flipping `active_revision_id`.
- Key Qdrant collection names by `{embedding_model_slug}_{dim}` (e.g., `iq_knowledge_fixture_64`) to prevent vector-dimension mismatches across providers.
- Run parallel Qdrant vector search + PostgreSQL lexical search fused with Reciprocal Rank Fusion (RRF, `k=60`), enforcing `project_id` and pinned `revision_id` filters before retrieval.
- Pin the active revision set at investigation start so citations remain reproducible.

## Consequences
Auditable citations and safe reindexing without tenant or revision leakage.
