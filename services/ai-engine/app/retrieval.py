"""Hybrid RAG retrieval combining Qdrant vector search and Postgres/API lexical FTS via RRF."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Protocol, Sequence

from langchain_openai import OpenAIEmbeddings

from app.auth import sign_internal_service_jwt
from app.config import Settings
from app.openai_http import shared_http
from app.security import redact_secrets

DEFAULT_EMBEDDING_DIM = 64
DEFAULT_OPENAI_EMBEDDING_DIM = 1536
DEFAULT_RRF_K = 60
_TOKEN_RE = re.compile(r"[a-z0-9_]+")
_COLLECTION_SANITIZE_RE = re.compile(r"[^a-z0-9]+")


def resolve_collection_name(
    base_collection: str = "knowledge_chunks",
    *,
    provider_mode: str = "fixture",
    embedding_model: str = "fixture-hash",
    embedding_dim: int | None = None,
) -> str:
    """Namespace Qdrant collections by provider, embedding model, and vector dimension.

    Ensures fixture and OpenAI vector indexes never mix.
    """
    mode = _COLLECTION_SANITIZE_RE.sub("_", (provider_mode or "fixture").lower()).strip("_") or "fixture"
    model = _COLLECTION_SANITIZE_RE.sub("_", (embedding_model or "default").lower()).strip("_") or "default"
    dim = embedding_dim if embedding_dim is not None else (
        DEFAULT_OPENAI_EMBEDDING_DIM if mode == "openai" else resolve_embedding_dim()
    )
    base = base_collection.strip() or "knowledge_chunks"
    return f"{base}__{mode}_{model}_dim{dim}"


def resolve_embedding_dim(dim: int | None = None) -> int:
    if dim is not None:
        if dim <= 0:
            raise ValueError(f"Invalid embedding dimension: {dim}")
        return dim
    raw = os.environ.get("AI_EMBEDDING_DIM", "").strip()
    if not raw:
        return DEFAULT_EMBEDDING_DIM
    parsed = int(raw)
    if parsed <= 0:
        raise ValueError(f"Invalid AI_EMBEDDING_DIM: {raw}")
    return parsed


def _tokenize(text: str) -> list[str]:
    words = _TOKEN_RE.findall(text.lower())
    features = list(words)
    for word in words:
        if len(word) >= 3:
            for idx in range(len(word) - 2):
                features.append(f"tg:{word[idx:idx + 3]}")
    return features


def compute_fixture_embedding(text: str, dim: int | None = None) -> list[float]:
    """Deterministic, zero-cost fixture embedding (AI_EMBEDDING_DIM=64 by default)."""
    size = resolve_embedding_dim(dim)
    vec = [0.0] * size
    features = _tokenize(text)
    if not features:
        vec[0] = 1.0
        return vec

    for feature in features:
        digest = hashlib.sha256(feature.encode("utf-8")).digest()
        bucket = int.from_bytes(digest[:4], "big") % size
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
    if len(a) != len(b) or not a:
        raise ValueError("Vectors must have the same non-zero length")
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def _format_line_range(line_start: int | None, line_end: int | None) -> str | None:
    if line_start is None:
        return None
    if line_end is None or line_end == line_start:
        return str(line_start)
    return f"{line_start}-{line_end}"


@dataclass(frozen=True)
class RetrievedChunk:
    chunk_id: str
    project_id: str
    source_id: str
    revision_id: str
    service_slug: str | None
    source_type: str
    path: str
    line_start: int | None
    line_end: int | None
    line_range: str | None
    symbol: str | None
    heading: str | None
    content_hash: str
    text: str
    score: float
    vector_rank: int | None = None
    lexical_rank: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "chunk_id": self.chunk_id,
            "project_id": self.project_id,
            "source_id": self.source_id,
            "revision_id": self.revision_id,
            "service_slug": self.service_slug,
            "source_type": self.source_type,
            "path": self.path,
            "line_start": self.line_start,
            "line_end": self.line_end,
            "line_range": self.line_range,
            "symbol": self.symbol,
            "heading": self.heading,
            "content_hash": self.content_hash,
            "text": self.text,
            "score": self.score,
            "vector_rank": self.vector_rank,
            "lexical_rank": self.lexical_rank,
        }


class EmbeddingProvider(Protocol):
    model_name: str
    dimension: int

    def embed_query(self, text: str) -> list[float]:
        ...


class FixtureEmbeddingProvider:
    """Deterministic zero-cost embedding provider for fixture/test mode."""

    def __init__(self, dim: int | None = None) -> None:
        self.dimension = resolve_embedding_dim(dim)
        self.model_name = "fixture-hash"

    def embed_query(self, text: str) -> list[float]:
        return compute_fixture_embedding(redact_secrets(text), dim=self.dimension)


class OpenAIEmbeddingProvider:
    """Configurable OpenAI embedding provider with pre-call secret/PII redaction."""

    def __init__(
        self,
        settings: Settings,
        *,
        embeddings_client: Any | None = None,
        dimension: int | None = None,
    ) -> None:
        self.settings = settings
        self.model_name = settings.openai_embedding_model
        self.dimension = dimension or DEFAULT_OPENAI_EMBEDDING_DIM
        self._client = embeddings_client

    def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        return OpenAIEmbeddings(
            model=self.model_name,
            api_key=self.settings.openai_api_key,
            timeout=float(self.settings.request_timeout_seconds),
            **shared_http(),
        )

    def embed_query(self, text: str) -> list[float]:
        redacted_query = redact_secrets(text)
        client = self._get_client()
        vector = client.embed_query(redacted_query)
        return [float(x) for x in vector]


class VectorSearcher(Protocol):
    def search(
        self,
        project_id: str,
        query_vector: Sequence[float],
        active_revision_ids: Sequence[str],
        limit: int = 20,
        service_slug: str | None = None,
        source_type: str | None = None,
    ) -> list[dict[str, Any]]:
        ...


class LexicalSearcher(Protocol):
    def search(
        self,
        project_id: str,
        query: str,
        active_revision_ids: Sequence[str],
        limit: int = 20,
        service_slug: str | None = None,
        source_type: str | None = None,
    ) -> list[dict[str, Any]]:
        ...


class QdrantVectorSearcher:
    """Qdrant REST searcher strictly scoped by project_id and active revision_ids."""

    def __init__(
        self,
        base_url: str | None = None,
        collection_name: str = "knowledge_chunks",
        timeout_seconds: float = 5.0,
        api_key: str | None = None,
    ) -> None:
        self.base_url = (base_url or os.environ.get("QDRANT_URL", "http://127.0.0.1:6333")).rstrip("/")
        self.collection_name = collection_name
        self.timeout_seconds = timeout_seconds
        self.api_key = api_key or os.environ.get("QDRANT_API_KEY", "").strip()

    def search(
        self,
        project_id: str,
        query_vector: Sequence[float],
        active_revision_ids: Sequence[str],
        limit: int = 20,
        service_slug: str | None = None,
        source_type: str | None = None,
    ) -> list[dict[str, Any]]:
        if not active_revision_ids:
            return []

        must_conditions: list[dict[str, Any]] = [
            {"key": "project_id", "match": {"value": project_id}},
            {"key": "revision_id", "match": {"any": list(active_revision_ids)}},
        ]
        if service_slug:
            must_conditions.append({"key": "service_slug", "match": {"value": service_slug}})
        if source_type:
            must_conditions.append({"key": "source_type", "match": {"value": source_type}})

        payload = {
            "vector": list(query_vector),
            "limit": limit,
            "with_payload": True,
            "filter": {"must": must_conditions},
        }
        url = f"{self.base_url}/collections/{urllib.parse.quote(self.collection_name)}/points/search"
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["api-key"] = self.api_key
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
            body = json.loads(resp.read().decode("utf-8"))

        hits: list[dict[str, Any]] = []
        for item in body.get("result", []):
            pl = dict(item.get("payload") or {})
            pl.setdefault("id", str(item.get("id", "")))
            pl["raw_score"] = float(item.get("score", 0.0))
            hits.append(pl)
        return hits


class PlatformApiLexicalSearcher:
    """Lexical FTS searcher backed by NestJS /internal/v1/projects/:id/chunks/search."""

    def __init__(
        self,
        base_url: str | None = None,
        bearer_token: str | None = None,
        timeout_seconds: float = 5.0,
        jwt_secret: str | None = None,
        use_internal_endpoint: bool = True,
    ) -> None:
        self.base_url = (base_url or os.environ.get("PLATFORM_API_URL", "http://127.0.0.1:4000")).rstrip("/")
        self.bearer_token = bearer_token
        self.timeout_seconds = timeout_seconds
        self.jwt_secret = jwt_secret
        self.use_internal_endpoint = use_internal_endpoint

    def search(
        self,
        project_id: str,
        query: str,
        active_revision_ids: Sequence[str],
        limit: int = 20,
        service_slug: str | None = None,
        source_type: str | None = None,
    ) -> list[dict[str, Any]]:
        if not active_revision_ids or not query.strip():
            return []

        params: dict[str, str] = {"q": redact_secrets(query), "limit": str(limit)}
        if service_slug:
            params["service_slug"] = service_slug
        if source_type:
            params["source_type"] = source_type
        if self.use_internal_endpoint:
            params["revision_ids"] = ",".join(active_revision_ids)

        qs = urllib.parse.urlencode(params)
        if self.use_internal_endpoint:
            url = f"{self.base_url}/internal/v1/projects/{urllib.parse.quote(project_id)}/chunks/search?{qs}"
        else:
            url = f"{self.base_url}/api/v1/projects/{urllib.parse.quote(project_id)}/knowledge/search?{qs}"

        headers = {"Accept": "application/json"}
        if self.jwt_secret:
            token = sign_internal_service_jwt(self.jwt_secret, scope="knowledge:search")
            headers["Authorization"] = f"Bearer {token}"
        elif self.bearer_token:
            headers["Authorization"] = f"Bearer {self.bearer_token}"

        req = urllib.request.Request(url, headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
            body = json.loads(resp.read().decode("utf-8"))

        allowed_revs = set(active_revision_ids)
        return [
            item
            for item in body.get("items", [])
            if item.get("project_id") == project_id and item.get("revision_id") in allowed_revs
        ]


def _normalize_hit(raw: dict[str, Any]) -> dict[str, Any]:
    chunk_id = str(raw.get("chunk_id") or raw.get("id") or "")
    content_hash = str(raw.get("content_hash") or raw.get("text_hash") or "")
    if not content_hash and raw.get("text"):
        content_hash = hashlib.sha256(str(raw["text"]).encode("utf-8")).hexdigest()
    return {
        "chunk_id": chunk_id,
        "project_id": str(raw.get("project_id") or ""),
        "source_id": str(raw.get("source_id") or ""),
        "revision_id": str(raw.get("revision_id") or ""),
        "service_slug": raw.get("service_slug"),
        "source_type": str(raw.get("source_type") or "runbook"),
        "path": str(raw.get("path") or ""),
        "line_start": raw.get("line_start"),
        "line_end": raw.get("line_end"),
        "symbol": raw.get("symbol"),
        "heading": raw.get("heading"),
        "content_hash": content_hash,
        "text": str(raw.get("text") or ""),
    }


def reciprocal_rank_fusion(
    vector_hits: Sequence[dict[str, Any]],
    lexical_hits: Sequence[dict[str, Any]],
    *,
    project_id: str,
    active_revision_ids: Sequence[str],
    k: int = DEFAULT_RRF_K,
    top_k: int = 10,
) -> list[RetrievedChunk]:
    """Merge vector and lexical ranked lists using Reciprocal Rank Fusion (k=60)."""
    if k <= 0:
        raise ValueError("RRF k must be positive")
    allowed_revs = set(active_revision_ids)
    if not allowed_revs:
        return []

    fused: dict[str, dict[str, Any]] = {}

    def _accumulate(hits: Sequence[dict[str, Any]], rank_field: str) -> None:
        rank = 0
        for raw in hits:
            norm = _normalize_hit(raw)
            if norm["project_id"] != project_id or norm["revision_id"] not in allowed_revs:
                continue
            cid = norm["chunk_id"] or f"{norm['revision_id']}:{norm['path']}:{norm['line_start']}:{norm['content_hash']}"
            rank += 1
            entry = fused.get(cid)
            if entry is None:
                entry = {
                    "doc": norm,
                    "score": 0.0,
                    "vector_rank": None,
                    "lexical_rank": None,
                }
                fused[cid] = entry
            if entry[rank_field] is None:
                entry[rank_field] = rank
                entry["score"] += 1.0 / (k + rank)

    _accumulate(vector_hits, "vector_rank")
    _accumulate(lexical_hits, "lexical_rank")

    ranked = sorted(
        fused.items(),
        key=lambda item: (-item[1]["score"], item[0]),
    )[:top_k]

    results: list[RetrievedChunk] = []
    for cid, info in ranked:
        doc = info["doc"]
        results.append(
            RetrievedChunk(
                chunk_id=cid,
                project_id=doc["project_id"],
                source_id=doc["source_id"],
                revision_id=doc["revision_id"],
                service_slug=doc["service_slug"],
                source_type=doc["source_type"],
                path=doc["path"],
                line_start=doc["line_start"],
                line_end=doc["line_end"],
                line_range=_format_line_range(doc["line_start"], doc["line_end"]),
                symbol=doc["symbol"],
                heading=doc["heading"],
                content_hash=doc["content_hash"],
                text=doc["text"],
                score=round(float(info["score"]), 8),
                vector_rank=info["vector_rank"],
                lexical_rank=info["lexical_rank"],
            )
        )
    return results


class HybridRetriever:
    """Combines Qdrant vector search + internal lexical FTS search with RRF (k=60)."""

    def __init__(
        self,
        vector_searcher: VectorSearcher,
        lexical_searcher: LexicalSearcher,
        *,
        rrf_k: int = DEFAULT_RRF_K,
        embedding_dim: int | None = None,
        embedding_provider: EmbeddingProvider | None = None,
        collection_name: str | None = None,
    ) -> None:
        self.vector_searcher = vector_searcher
        self.lexical_searcher = lexical_searcher
        self.rrf_k = rrf_k
        self.embedding_dim = embedding_dim
        self.embedding_provider = embedding_provider or FixtureEmbeddingProvider(dim=embedding_dim)
        self.collection_name = collection_name or getattr(vector_searcher, "collection_name", "knowledge_chunks")

    def retrieve(
        self,
        *,
        project_id: str,
        query: str,
        active_revision_ids: Sequence[str],
        top_k: int = 10,
        candidate_limit: int = 20,
        service_slug: str | None = None,
        source_type: str | None = None,
    ) -> list[RetrievedChunk]:
        if not query.strip() or not active_revision_ids:
            return []

        redacted_query = redact_secrets(query)
        query_vector = self.embedding_provider.embed_query(redacted_query)
        vector_hits = self.vector_searcher.search(
            project_id=project_id,
            query_vector=query_vector,
            active_revision_ids=active_revision_ids,
            limit=candidate_limit,
            service_slug=service_slug,
            source_type=source_type,
        )
        lexical_hits = self.lexical_searcher.search(
            project_id=project_id,
            query=redacted_query,
            active_revision_ids=active_revision_ids,
            limit=candidate_limit,
            service_slug=service_slug,
            source_type=source_type,
        )
        return reciprocal_rank_fusion(
            vector_hits,
            lexical_hits,
            project_id=project_id,
            active_revision_ids=active_revision_ids,
            k=self.rrf_k,
            top_k=top_k,
        )


def build_hybrid_retriever(
    settings: Settings,
    *,
    provider_mode: str | None = None,
) -> HybridRetriever:
    """Construct a HybridRetriever with isolated Qdrant collection per embedding model/dim."""
    mode = (provider_mode or settings.ai_provider or "fixture").lower()
    if mode == "openai" and settings.openai_api_key:
        emb_provider: EmbeddingProvider = OpenAIEmbeddingProvider(settings)
    else:
        emb_provider = FixtureEmbeddingProvider(dim=settings.ai_embedding_dim)
        mode = "fixture"

    collection_name = resolve_collection_name(
        settings.qdrant_collection_base,
        provider_mode=mode,
        embedding_model=emb_provider.model_name,
        embedding_dim=emb_provider.dimension,
    )
    vector_searcher = QdrantVectorSearcher(
        base_url=settings.qdrant_url,
        collection_name=collection_name,
        timeout_seconds=min(5.0, float(settings.request_timeout_seconds)),
        api_key=settings.qdrant_api_key,
    )
    lexical_searcher = PlatformApiLexicalSearcher(
        base_url=settings.platform_api_url or "http://127.0.0.1:4000",
        jwt_secret=settings.internal_service_jwt_secret or None,
        timeout_seconds=min(5.0, float(settings.request_timeout_seconds)),
        use_internal_endpoint=True,
    )
    return HybridRetriever(
        vector_searcher=vector_searcher,
        lexical_searcher=lexical_searcher,
        rrf_k=DEFAULT_RRF_K,
        embedding_dim=emb_provider.dimension,
        embedding_provider=emb_provider,
        collection_name=collection_name,
    )


def to_evidence_entries(
    chunks: Sequence[RetrievedChunk],
    start_index: int = 1,
) -> list[dict[str, Any]]:
    """Convert retrieved knowledge chunks into evidence_registry entries."""
    entries: list[dict[str, Any]] = []
    for offset, chunk in enumerate(chunks):
        loc = f"{chunk.path}:{chunk.line_range}" if chunk.line_range else chunk.path
        entries.append(
            {
                "local_id": f"E{start_index + offset}",
                "kind": "knowledge_chunk",
                "source_ref": loc,
                "source_revision": chunk.revision_id,
                "excerpt": chunk.text[:4096],
                "content_hash": chunk.content_hash,
            }
        )
    return entries
