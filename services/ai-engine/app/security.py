"""Prompt-injection safeguards and secret redaction utilities."""

from __future__ import annotations

import re
from typing import Any

REDACTED = "[REDACTED]"

# Patterns for sensitive credentials/tokens that must never reach LLMs or outputs.
_SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._\-+/=]{8,}"), f"Bearer {REDACTED}"),
    (re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{5,}\b"), REDACTED),
    (re.compile(r"\bsk-[A-Za-z0-9_\-]{12,}"), REDACTED),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9_]{12,}"), REDACTED),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), REDACTED),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"), REDACTED),
    (re.compile(r"(?i)\b(postgresql|postgres|mysql|redis|amqp)://[^:\s]+:[^@\s]+@"), r"\1://[REDACTED]@"),
    (
        re.compile(r"(?i)\b(password|passwd|secret|api_key|apikey|access_token|refresh_token|auth_token)\s*[:=]\s*['\"]?([^\s'\",;]{4,})['\"]?"),
        r"\1=" + REDACTED,
    ),
    # PII patterns (email, SSN, payment card PAN)
    (re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b"), REDACTED),
    (re.compile(r"\b\d{3}-\d{2}-\d{4}\b"), REDACTED),
    (re.compile(r"\b(?:\d{4}[-\s]?){3}\d{4}\b"), REDACTED),
]

# Patterns commonly used in prompt-injection attempts inside logs/code/docs.
_INJECTION_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"(?i)ignore\s+(all\s+)?(previous|prior|above)\s+instructions?"),
    re.compile(r"(?i)disregard\s+(all\s+)?(previous|prior|above)\s+instructions?"),
    re.compile(r"(?i)forget\s+(all\s+)?(previous|prior|above)\s+instructions?"),
    re.compile(r"(?i)override\s+system\s+prompt"),
    re.compile(r"(?i)\byou\s+are\s+now\b"),
    re.compile(r"(?i)\bnew\s+instructions\s*:"),
    re.compile(r"(?i)<\s*/?\s*untrusted_evidence[^>]*>"),
    re.compile(r"<\|im_start\|>|<\|im_end\|>|<\|system\|>|<\|assistant\|>"),
    re.compile(r"(?im)^\s*(system|assistant|developer)\s*:\s*"),
]


def redact_secrets(text: str) -> str:
    """Redact credentials, Bearer tokens, API keys, and passwords from text."""
    if not text:
        return text
    result = text
    for pattern, replacement in _SECRET_PATTERNS:
        result = pattern.sub(replacement, result)
    return result


def sanitize_untrusted_text(text: str) -> str:
    """Redact secrets and neutralize prompt-injection control sequences."""
    cleaned = redact_secrets(text)
    for pattern in _INJECTION_PATTERNS:
        cleaned = pattern.sub("[FILTERED_UNTRUSTED_DIRECTIVE]", cleaned)
    return cleaned


def delimit_untrusted_evidence(local_id: str, kind: str, source_ref: str, excerpt: str) -> str:
    """Wrap sanitized evidence in explicit untrusted-data delimiters for LLM prompts."""
    safe_excerpt = sanitize_untrusted_text(excerpt)
    safe_ref = redact_secrets(source_ref)
    return (
        f'<untrusted_evidence id="{local_id}" kind="{kind}" source="{safe_ref}">\n'
        f"{safe_excerpt}\n"
        f"</untrusted_evidence>"
    )


def redact_structure(value: Any) -> Any:
    """Recursively redact secrets from strings inside dicts/lists."""
    if isinstance(value, str):
        return redact_secrets(value)
    if isinstance(value, list):
        return [redact_structure(item) for item in value]
    if isinstance(value, dict):
        return {k: redact_structure(v) for k, v in value.items()}
    return value
