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
        )
