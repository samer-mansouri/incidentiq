"""One set of HTTP connections for every OpenAI call of a process.

The client library keeps a connection pool for each distinct timeout. Every call here has its own timeout, the time left
until the deadline, so those pools were never used again and piled up until the process ran out of memory.
"""

from __future__ import annotations

from functools import lru_cache
from typing import Any

import httpx

LIMITS = httpx.Limits(max_connections=20, max_keepalive_connections=5, keepalive_expiry=30)


@lru_cache(maxsize=1)
def shared_http() -> dict[str, Any]:
    """Arguments for a model or embedding client. The timeout of each call still applies."""
    return {
        "http_client": httpx.Client(limits=LIMITS, timeout=60, follow_redirects=True),
        "http_async_client": httpx.AsyncClient(limits=LIMITS, timeout=60, follow_redirects=True),
    }
