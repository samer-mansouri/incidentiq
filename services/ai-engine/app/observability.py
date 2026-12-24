"""Optional, best-effort Langfuse observability exporter (disabled by default)."""

from __future__ import annotations

import base64
import datetime as dt
import json
import logging
import urllib.request
import uuid
from typing import Any, Callable

from app.config import Settings
from app.security import redact_structure

logger = logging.getLogger(__name__)

HttpPostFn = Callable[[str, dict[str, str], bytes, float], int]


def _default_http_post(url: str, headers: dict[str, str], body: bytes, timeout: float) -> int:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return int(getattr(resp, "status", 200))


class LangfuseExporter:
    """Best-effort Langfuse ingestion client with pre-export redaction."""

    def __init__(
        self,
        settings: Settings,
        *,
        timeout_seconds: float = 1.5,
        http_post: HttpPostFn | None = None,
    ) -> None:
        self.enabled = bool(
            settings.langfuse_enabled
            and settings.langfuse_host
            and settings.langfuse_public_key
            and settings.langfuse_secret_key
        )
        self.host = settings.langfuse_host.rstrip("/")
        self.public_key = settings.langfuse_public_key
        self.secret_key = settings.langfuse_secret_key
        self.timeout_seconds = timeout_seconds
        self._http_post = http_post or _default_http_post

    def export_investigation_trace(
        self,
        request_data: dict[str, Any],
        metadata: dict[str, Any],
        response_data: dict[str, Any],
    ) -> str | None:
        """Export redacted trace, stage spans, and generation metadata best-effort.

        Never raises and never blocks the investigation lifecycle if Langfuse is unavailable.
        """
        if not self.enabled:
            return None

        trace_id = f"lf-{request_data.get('run_id', uuid.uuid4().hex)}"
        now_iso = dt.datetime.now(dt.timezone.utc).isoformat()

        redacted_input = redact_structure(
            {
                "incident_id": request_data.get("incident_id"),
                "project_id": request_data.get("project_id"),
                "input_window": request_data.get("input_window"),
                "pinned_revisions": request_data.get("pinned_revisions"),
            }
        )
        redacted_output = redact_structure(
            {
                "status": response_data.get("status"),
                "observations_count": len(response_data.get("observations") or []),
                "hypotheses_count": len(response_data.get("hypotheses") or []),
                "limitations": response_data.get("limitations") or [],
            }
        )

        batch: list[dict[str, Any]] = [
            {
                "id": uuid.uuid4().hex,
                "type": "trace-create",
                "timestamp": now_iso,
                "body": {
                    "id": trace_id,
                    "name": "incident-investigation",
                    "userId": str(request_data.get("project_id", "")),
                    "sessionId": str(request_data.get("incident_id", "")),
                    "input": redacted_input,
                    "output": redacted_output,
                    "metadata": redact_structure(
                        {
                            "correlation_id": request_data.get("correlation_id"),
                            "provider_mode": metadata.get("provider_mode"),
                            "model_id": metadata.get("model_id"),
                            "prompt_version": metadata.get("prompt_version"),
                            "latency_ms": metadata.get("latency_ms"),
                            "token_usage": metadata.get("token_usage"),
                        }
                    ),
                },
            }
        ]

        for stage in metadata.get("stages") or []:
            batch.append(
                {
                    "id": uuid.uuid4().hex,
                    "type": "span-create",
                    "timestamp": now_iso,
                    "body": {
                        "id": uuid.uuid4().hex,
                        "traceId": trace_id,
                        "name": str(stage.get("stage", "unknown")),
                        "metadata": redact_structure(stage),
                    },
                }
            )

        token_usage = metadata.get("token_usage") or {}
        batch.append(
            {
                "id": uuid.uuid4().hex,
                "type": "generation-create",
                "timestamp": now_iso,
                "body": {
                    "id": uuid.uuid4().hex,
                    "traceId": trace_id,
                    "name": "root-cause-analysis",
                    "model": str(metadata.get("model_id", "unknown")),
                    "usage": {
                        "input": int(token_usage.get("input_tokens", 0)),
                        "output": int(token_usage.get("output_tokens", 0)),
                        "total": int(token_usage.get("total_tokens", 0)),
                    },
                    "metadata": redact_structure(
                        {
                            "prompt_version": metadata.get("prompt_version"),
                            "provider_mode": metadata.get("provider_mode"),
                            "usage_source": token_usage.get("source", "estimated"),
                        }
                    ),
                },
            }
        )

        auth_raw = f"{self.public_key}:{self.secret_key}".encode("utf-8")
        auth_b64 = base64.b64encode(auth_raw).decode("ascii")
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Basic {auth_b64}",
        }
        payload = json.dumps({"batch": batch}).encode("utf-8")
        url = f"{self.host}/api/public/ingestion"

        try:
            status = self._http_post(url, headers, payload, self.timeout_seconds)
            if 200 <= status < 300:
                return trace_id
            logger.warning("Langfuse ingestion returned HTTP %s; continuing without blocking", status)
            return None
        except Exception as exc:
            logger.warning("Langfuse export failed (%s); continuing without blocking", type(exc).__name__)
            return None
