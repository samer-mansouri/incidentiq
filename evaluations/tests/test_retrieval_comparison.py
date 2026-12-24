"""Tests for vector-only vs hybrid RRF retrieval comparison."""

from __future__ import annotations

from evaluations.runner.cli import load_knowledge_corpus
from evaluations.scorers.retrieval_comparison import (
    CorpusDocument,
    RetrievalEvalQuery,
    compare_vector_vs_hybrid,
)


def test_vector_vs_hybrid_comparison_on_knowledge_corpus() -> None:
    corpus = load_knowledge_corpus()
    assert len(corpus) >= 5

    queries = [
        RetrievalEvalQuery(
            query_id="q-payment-503",
            query="POST /payments/authorize 503 checkout failures sim-payment",
            relevant_doc_ids=(
                "simulation/fixtures/knowledge/payment-runbook.md",
                "simulation/fixtures/knowledge/order-runbook.md",
            ),
        ),
        RetrievalEvalQuery(
            query_id="q-arch",
            query="sim-gateway routes /checkout to sim-order and sim-inventory",
            relevant_doc_ids=("simulation/fixtures/knowledge/architecture-overview.md",),
        ),
    ]

    result = compare_vector_vs_hybrid(queries, corpus, k=5, rrf_k=60)
    assert result["k"] == 5
    assert result["rrf_k"] == 60
    assert result["query_count"] == 2
    assert 0.0 <= result["vector_recall_at_k"] <= 1.0
    assert 0.0 <= result["hybrid_recall_at_k"] <= 1.0
    assert result["hybrid_recall_at_k"] >= result["vector_recall_at_k"]
    assert len(result["per_query"]) == 2


def test_hybrid_rrf_is_deterministic() -> None:
    corpus = [
        CorpusDocument(doc_id="d1", text="payment authorize 503 timeout error"),
        CorpusDocument(doc_id="d2", text="inventory stock reservation release"),
        CorpusDocument(doc_id="d3", text="auth login session verification"),
    ]
    queries = [
        RetrievalEvalQuery(
            query_id="q1",
            query="payment authorize 503",
            relevant_doc_ids=("d1",),
        )
    ]
    r1 = compare_vector_vs_hybrid(queries, corpus, k=3)
    r2 = compare_vector_vs_hybrid(queries, corpus, k=3)
    assert r1 == r2
    assert r1["hybrid_recall_at_k"] == 1.0
