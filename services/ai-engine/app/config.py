"""Configuration for the AI Engine service.

Strictly excludes database credentials (ADR-001).
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def _default_schemas_dir() -> Path:
    # Support both repo layout (services/ai-engine/app/config.py -> ../../../packages/contracts/schemas)
    # and container layout (/app/contracts/schemas or AI_ENGINE_SCHEMAS_DIR).
    env_dir = os.environ.get("AI_ENGINE_SCHEMAS_DIR")
    if env_dir:
        return Path(env_dir)
    repo_candidate = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "schemas"
    if repo_candidate.is_dir():
        return repo_candidate
    return Path(__file__).resolve().parents[1] / "contracts" / "schemas"


def _parse_bool(value: str | None, default: bool = False) -> bool:
    if value is None:
        return default
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off", ""}:
        return False
    return default


@dataclass(frozen=True)
class Settings:
    ai_provider: str
    openai_api_key: str
    openai_model: str
    internal_service_jwt_secret: str
    request_timeout_seconds: int
    max_input_tokens: int
    max_output_tokens: int
    max_run_budget_usd: float
    schemas_dir: Path
    port: int
    openai_embedding_model: str = "text-embedding-3-small"
    ai_embedding_dim: int = 64
    platform_api_url: str = ""
    qdrant_url: str = "http://127.0.0.1:6333"
    qdrant_api_key: str = ""
    qdrant_collection_base: str = "knowledge_chunks"
    langfuse_enabled: bool = False
    langfuse_host: str = ""
    langfuse_public_key: str = ""
    langfuse_secret_key: str = ""

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            ai_provider=os.environ.get("AI_PROVIDER", "fixture").strip().lower() or "fixture",
            openai_api_key=os.environ.get("OPENAI_API_KEY", "").strip(),
            openai_model=os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini",
            internal_service_jwt_secret=os.environ.get("INTERNAL_SERVICE_JWT_SECRET", "").strip(),
            request_timeout_seconds=int(os.environ.get("AI_REQUEST_TIMEOUT_SECONDS", "75")),
            max_input_tokens=int(os.environ.get("AI_MAX_INPUT_TOKENS", "12000")),
            max_output_tokens=int(os.environ.get("AI_MAX_OUTPUT_TOKENS", "2000")),
            max_run_budget_usd=float(os.environ.get("AI_MAX_RUN_BUDGET_USD", "0.05")),
            schemas_dir=_default_schemas_dir(),
            port=int(os.environ.get("AI_ENGINE_PORT", os.environ.get("PORT", "5000"))),
            openai_embedding_model=(
                os.environ.get("OPENAI_EMBEDDING_MODEL", "text-embedding-3-small").strip()
                or "text-embedding-3-small"
            ),
            ai_embedding_dim=int(os.environ.get("AI_EMBEDDING_DIM", "64")),
            platform_api_url=os.environ.get("PLATFORM_API_URL", "").strip().rstrip("/"),
            qdrant_url=(os.environ.get("QDRANT_URL", "http://127.0.0.1:6333").strip() or "http://127.0.0.1:6333").rstrip("/"),
            qdrant_api_key=os.environ.get("QDRANT_API_KEY", "").strip(),
            qdrant_collection_base=os.environ.get("QDRANT_COLLECTION_BASE", "knowledge_chunks").strip() or "knowledge_chunks",
            langfuse_enabled=_parse_bool(os.environ.get("LANGFUSE_ENABLED"), default=False),
            langfuse_host=os.environ.get("LANGFUSE_HOST", "").strip().rstrip("/"),
            langfuse_public_key=os.environ.get("LANGFUSE_PUBLIC_KEY", "").strip(),
            langfuse_secret_key=os.environ.get("LANGFUSE_SECRET_KEY", "").strip(),
        )
