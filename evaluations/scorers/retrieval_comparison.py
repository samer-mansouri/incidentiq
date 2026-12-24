"""Vector-only vs Hybrid (Vector + Lexical RRF) retrieval comparison."""

from __future__ import annotations

import hashlib
import math
import re
from dataclasses import dataclass
from typing import Any, Sequence

_TOKEN_RE = re.compile(r"[a-z0-9_]+")
DEFAULT_EMBEDDING_DIM = 64
DEFAULT_RRF_K = 60


def _tokenize(text: str) -> list[str]:
    words = _TOKEN_RE.findall(text.lower())
    features = list(words)
    for word in words:
        if len(word) >= 3:
            for idx in range(len(word) - 2):
                features.append(f"tg:{word[idx:idx + 3]}")
    return features


def compute_fixture_embedding(text: str, dim: int = DEFAULT_EMBEDDING_DIM) -> list[float]:
    vec = [0.0] * dim
    features = _tokenize(text)
    if not features:
        vec[0] = 1.0
        return vec

    for feature in features:
        digest = hashlib.sha256(feature.encode("utf-8")).digest()
        bucket = int.from_bytes(digest[:4], "big") % dim
        sign = 1.0 if (digest[4] & 1) == 0 else -1.0
        weight = 0.5 if feature.startswith("tg:") else 1.0
        vec[bucket] += sign * weight

    norm_sq = sum(v * v for v in vec)
    if norm_sq == 0.0:
        vec[0] = 1.0
        return vec
    norm = math.sqrt(norm_sq)
    return [round(v / norm, 8) for v in vec]


def cosine_similarity(a: Sequence[float], b: Sequence[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def _lexical_score(query: str, text: str) -> float:
    q_words = set(_TOKEN_RE.findall(query.lower()))
    if not q_words:
        return 0.0
    doc_words = _TOKEN_RE.findall(text.lower())
    if not doc_words:
        return 0.0
    doc_set = set(doc_words)
    overlap = len(q_words.intersection(doc_set))
    tf_bonus = sum(doc_words.count(w) for w in q_words) * 0.1
    return overlap + tf_bonus


@dataclass(frozen=True)
class RetrievalEvalQuery:
    query_id: str
    query: str
    relevant_doc_ids: tuple[str, ...]


@dataclass(frozen=True)
class CorpusDocument:
    doc_id: str
    text: str
    service_slug: str | None = None


def rank_vector_only(
    query: str,
    corpus: Sequence[CorpusDocument],
    *,
    dim: int = DEFAULT_EMBEDDING_DIM,
    top_k: int = 5,
) -> list[str]:
    q_vec = compute_fixture_embedding(query, dim=dim)
    scored = []
    for doc in corpus:
        d_vec = compute_fixture_embedding(doc.text, dim=dim)
        scored.append((cosine_similarity(q_vec, d_vec), doc.doc_id))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [doc_id for _, doc_id in scored[:top_k]]


def rank_lexical_only(
    query: str,
    corpus: Sequence[CorpusDocument],
    *,
    top_k: int = 20,
) -> list[str]:
    scored = []
    for doc in corpus:
        score = _lexical_score(query, doc.text)
        if score > 0.0:
            scored.append((score, doc.doc_id))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [doc_id for _, doc_id in scored[:top_k]]


def rank_hybrid_rrf(
    query: str,
    corpus: Sequence[CorpusDocument],
    *,
    dim: int = DEFAULT_EMBEDDING_DIM,
    rrf_k: int = DEFAULT_RRF_K,
    top_k: int = 5,
    candidate_limit: int = 20,
) -> list[str]:
    vector_ranked = rank_vector_only(query, corpus, dim=dim, top_k=candidate_limit)
    lexical_ranked = rank_lexical_only(query, corpus, top_k=candidate_limit)

    scores: dict[str, float] = {}
    for rank, doc_id in enumerate(vector_ranked, start=1):
        scores[doc_id] = scores.get(doc_id, 0.0) + 1.0 / (rrf_k + rank)
    for rank, doc_id in enumerate(lexical_ranked, start=1):
        scores[doc_id] = scores.get(doc_id, 0.0) + 1.0 / (rrf_k + rank)

    ordered = sorted(scores.items(), key=lambda item: (-item[1], item[0]))
    return [doc_id for doc_id, _ in ordered[:top_k]]


def _recall_at_k(ranked: Sequence[str], relevant: set[str], k: int) -> float:
    if not relevant:
        return 0.0
    return len(set(ranked[:k]).intersection(relevant)) / len(relevant)


def _mrr(ranked: Sequence[str], relevant: set[str]) -> float:
    for idx, doc_id in enumerate(ranked, start=1):
        if doc_id in relevant:
            return 1.0 / idx
    return 0.0


def compare_vector_vs_hybrid(
    queries: Sequence[RetrievalEvalQuery],
    corpus: Sequence[CorpusDocument],
    *,
    k: int = 5,
    rrf_k: int = DEFAULT_RRF_K,
    dim: int = DEFAULT_EMBEDDING_DIM,
) -> dict[str, Any]:
    """Compare vector-only retrieval against hybrid RRF retrieval over a corpus."""
    if not queries:
        raise ValueError("queries must not be empty")

    vec_recalls: list[float] = []
    hyb_recalls: list[float] = []
    vec_mrrs: list[float] = []
    hyb_mrrs: list[float] = []
    per_query: list[dict[str, Any]] = []

    for q in queries:
        relevant = set(q.relevant_doc_ids)
        vec_hits = rank_vector_only(q.query, corpus, dim=dim, top_k=k)
        hyb_hits = rank_hybrid_rrf(q.query, corpus, dim=dim, rrf_k=rrf_k, top_k=k)

        v_rec = _recall_at_k(vec_hits, relevant, k)
        h_rec = _recall_at_k(hyb_hits, relevant, k)
        v_mrr = _mrr(vec_hits, relevant)
        h_mrr = _mrr(hyb_hits, relevant)

        vec_recalls.append(v_rec)
        hyb_recalls.append(h_rec)
        vec_mrrs.append(v_mrr)
        hyb_mrrs.append(h_mrr)

        per_query.append(
            {
                "query_id": q.query_id,
                "vector_hits": vec_hits,
                "hybrid_hits": hyb_hits,
                "vector_recall_at_k": round(v_rec, 6),
                "hybrid_recall_at_k": round(h_rec, 6),
                "vector_mrr": round(v_mrr, 6),
                "hybrid_mrr": round(h_mrr, 6),
            }
        )

    vec_rec_mean = round(sum(vec_recalls) / len(vec_recalls), 6)
    hyb_rec_mean = round(sum(hyb_recalls) / len(hyb_recalls), 6)
    vec_mrr_mean = round(sum(vec_mrrs) / len(vec_mrrs), 6)
    hyb_mrr_mean = round(sum(hyb_mrrs) / len(hyb_mrrs), 6)

    return {
        "k": k,
        "rrf_k": rrf_k,
        "query_count": len(queries),
        "vector_recall_at_k": vec_rec_mean,
        "hybrid_recall_at_k": hyb_rec_mean,
        "recall_delta": round(hyb_rec_mean - vec_rec_mean, 6),
        "vector_mrr": vec_mrr_mean,
        "hybrid_mrr": hyb_mrr_mean,
        "mrr_delta": round(hyb_mrr_mean - vec_mrr_mean, 6),
        "per_query": per_query,
    }
