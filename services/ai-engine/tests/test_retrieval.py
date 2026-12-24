"""Tests for Hybrid RAG retrieval, deterministic fixture embeddings, RRF, and tenant isolation."""

from __future__ import annotations

import hashlib
from typing import Any, Sequence

from app.retrieval import (
    DEFAULT_EMBEDDING_DIM,
    DEFAULT_RRF_K,
    HybridRetriever,
    compute_fixture_embedding,
    cosine_similarity,
    reciprocal_rank_fusion,
    to_evidence_entries,
)


class InMemoryVectorSearcher:
    def __init__(self, docs: list[dict[str, Any]]) -> None:
        self.docs = docs

    def search(
        self,
        project_id: str,
        query_vector: Sequence[float],
        active_revision_ids: Sequence[str],
        limit: int = 20,
        service_slug: str | None = None,
        source_type: str | None = None,
    ) -> list[dict[str, Any]]:
        allowed_revs = set(active_revision_ids)
        scored: list[tuple[float, dict[str, Any]]] = []
        for doc in self.docs:
            if doc["project_id"] != project_id:
                continue
            if doc["revision_id"] not in allowed_revs:
                continue
            if service_slug and doc.get("service_slug") != service_slug:
                continue
            if source_type and doc.get("source_type") != source_type:
                continue
            sim = cosine_similarity(query_vector, doc["vector"])
            scored.append((sim, doc))
        scored.sort(key=lambda pair: -pair[0])
        return [doc for _, doc in scored[:limit]]


class InMemoryLexicalSearcher:
    def __init__(self, docs: list[dict[str, Any]]) -> None:
        self.docs = docs

    def search(
        self,
        project_id: str,
        query: str,
        active_revision_ids: Sequence[str],
        limit: int = 20,
        service_slug: str | None = None,
        source_type: str | None = None,
    ) -> list[dict[str, Any]]:
        allowed_revs = set(active_revision_ids)
        terms = [t for t in query.lower().split() if t]
        scored: list[tuple[int, dict[str, Any]]] = []
        for doc in self.docs:
            if doc["project_id"] != project_id:
                continue
            if doc["revision_id"] not in allowed_revs:
                continue
            if service_slug and doc.get("service_slug") != service_slug:
                continue
            if source_type and doc.get("source_type") != source_type:
                continue
            haystack = f"{doc.get('heading') or ''} {doc.get('symbol') or ''} {doc['text']}".lower()
            hits = sum(haystack.count(term) for term in terms)
            if hits > 0:
                scored.append((hits, doc))
        scored.sort(key=lambda pair: -pair[0])
        return [doc for _, doc in scored[:limit]]


def _make_doc(
    chunk_id: str,
    project_id: str,
    revision_id: str,
    path: str,
    line_start: int,
    line_end: int,
    text: str,
    *,
    service_slug: str = "payment",
    source_type: str = "runbook",
    heading: str | None = "Triage",
) -> dict[str, Any]:
    return {
        "id": chunk_id,
        "project_id": project_id,
        "source_id": "src_1",
        "revision_id": revision_id,
        "service_slug": service_slug,
        "source_type": source_type,
        "path": path,
        "line_start": line_start,
        "line_end": line_end,
        "symbol": None,
        "heading": heading,
        "text_hash": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "text": text,
        "vector": compute_fixture_embedding(text),
    }


def test_fixture_embedding_is_deterministic_and_64_dim() -> None:
    v1 = compute_fixture_embedding("payment authorization 503 timeout")
    v2 = compute_fixture_embedding("payment authorization 503 timeout")
    v_other = compute_fixture_embedding("database migration schema users")

    assert len(v1) == DEFAULT_EMBEDDING_DIM == 64
    assert v1 == v2
    assert cosine_similarity(v1, v2) > 0.999
    assert cosine_similarity(v1, compute_fixture_embedding("payment 503 error")) > cosine_similarity(v1, v_other)


def test_hybrid_rrf_merges_vector_and_lexical_with_citations() -> None:
    doc_both = _make_doc(
        "chk_both",
        "proj_a",
        "rev_active",
        "simulation/fixtures/knowledge/payment-runbook.md",
        10,
        24,
        "sim-payment authorize 503 upstream errors cause checkout compensation",
    )
    doc_vec_only = _make_doc(
        "chk_vec",
        "proj_a",
        "rev_active",
        "simulation/fixtures/knowledge/order-runbook.md",
        15,
        30,
        "checkout saga releases reserved inventory when payment fails",
        service_slug="order",
    )
    doc_lex_only = _make_doc(
        "chk_lex",
        "proj_a",
        "rev_active",
        "simulation/fixtures/knowledge/gateway-runbook.md",
        18,
        29,
        "gateway returns 502 bad_gateway on checkout when upstream times out",
        service_slug="gateway",
    )

    retriever = HybridRetriever(
        vector_searcher=InMemoryVectorSearcher([doc_both, doc_vec_only]),
        lexical_searcher=InMemoryLexicalSearcher([doc_both, doc_lex_only]),
        rrf_k=DEFAULT_RRF_K,
    )

    results = retriever.retrieve(
        project_id="proj_a",
        query="payment 503 checkout",
        active_revision_ids=["rev_active"],
        top_k=5,
    )

    assert len(results) == 3
    top = results[0]
    assert top.chunk_id == "chk_both"
    assert top.vector_rank is not None
    assert top.lexical_rank is not None
    expected_score = round(1.0 / (60 + top.vector_rank) + 1.0 / (60 + top.lexical_rank), 8)
    assert top.score == expected_score
    assert top.path == "simulation/fixtures/knowledge/payment-runbook.md"
    assert top.line_range == "10-24"
    assert top.revision_id == "rev_active"
    assert len(top.content_hash) == 64

    evidence = to_evidence_entries(results[:2])
    assert evidence[0]["local_id"] == "E1"
    assert evidence[0]["kind"] == "knowledge_chunk"
    assert evidence[0]["source_ref"] == "simulation/fixtures/knowledge/payment-runbook.md:10-24"
    assert evidence[0]["source_revision"] == "rev_active"


def test_tenant_and_revision_isolation_in_retrieval_and_rrf() -> None:
    doc_proj_a_active = _make_doc(
        "chk_a_active",
        "proj_a",
        "rev_a_2",
        "runbooks/payment.md",
        1,
        12,
        "payment 503 active revision guidance",
    )
    doc_proj_a_stale = _make_doc(
        "chk_a_stale",
        "proj_a",
        "rev_a_1",
        "runbooks/payment.md",
        1,
        12,
        "payment 503 stale superseded revision",
    )
    doc_proj_b = _make_doc(
        "chk_b",
        "proj_b",
        "rev_b_1",
        "runbooks/payment.md",
        1,
        12,
        "payment 503 tenant b secret runbook",
    )

    docs = [doc_proj_a_active, doc_proj_a_stale, doc_proj_b]
    retriever = HybridRetriever(
        vector_searcher=InMemoryVectorSearcher(docs),
        lexical_searcher=InMemoryLexicalSearcher(docs),
    )

    results = retriever.retrieve(
        project_id="proj_a",
        query="payment 503",
        active_revision_ids=["rev_a_2"],
    )
    assert [r.chunk_id for r in results] == ["chk_a_active"]

    # Defensive isolation inside reciprocal_rank_fusion even if upstream leaks wrong tenant/rev
    leaked = reciprocal_rank_fusion(
        vector_hits=[doc_proj_b, doc_proj_a_stale, doc_proj_a_active],
        lexical_hits=[doc_proj_b, doc_proj_a_stale],
        project_id="proj_a",
        active_revision_ids=["rev_a_2"],
    )
    assert [r.chunk_id for r in leaked] == ["chk_a_active"]
    assert retriever.retrieve(project_id="proj_a", query="payment", active_revision_ids=[]) == []
