"""Client for the platform's investigation tools and the registry of collected evidence."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Protocol

import jwt

from app.causal import Facts
from app.security import delimit_untrusted_evidence, redact_secrets

logger = logging.getLogger(__name__)
_WORD = re.compile(r"[a-z0-9_]{3,}")


class ToolError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class ToolClient(Protocol):
    def catalog(self) -> list[dict[str, Any]]: ...

    def call(self, tool: str, args: dict[str, Any], stage: str) -> dict[str, Any]: ...

    def report(self, steps: list[dict[str, Any]]) -> None: ...


class HttpToolClient:
    """Calls /internal/v1/sessions; every token is bound to one project and one session."""

    def __init__(self, base_url: str, secret: str, project_id: str, session_id: str, kind: str = "investigation", timeout: float = 10.0) -> None:
        self._base = f"{base_url.rstrip('/')}/internal/v1/sessions/{kind}/{urllib.parse.quote(session_id)}"
        self._secret, self._project, self._session, self._timeout = secret, project_id, session_id, timeout

    def _token(self) -> str:
        now = dt.datetime.now(dt.timezone.utc)
        claims = {
            "sub": "ai-engine", "iss": "incidentiq-ai-engine", "aud": "platform-api", "scope": "investigation:tools",
            "project_id": self._project, "session_id": self._session, "iat": now, "exp": now + dt.timedelta(seconds=60),
        }
        return jwt.encode(claims, self._secret, algorithm="HS256")

    def _request(self, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        req = urllib.request.Request(
            f"{self._base}/{path}",
            data=None if body is None else json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {self._token()}", "Content-Type": "application/json", "Accept": "application/json"},
            method="GET" if body is None else "POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self._timeout) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as exc:
            try:
                error = json.loads(exc.read().decode())
            except (ValueError, OSError):
                error = {}
            raise ToolError(str(error.get("code") or f"HTTP_{exc.code}"), str(error.get("message") or "The request was refused")) from exc
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            raise ToolError("UNREACHABLE", f"The platform did not answer ({type(exc).__name__})") from exc

    def catalog(self) -> list[dict[str, Any]]:
        return self._request("tools").get("tools", [])

    def call(self, tool: str, args: dict[str, Any], stage: str) -> dict[str, Any]:
        return self._request(f"tools/{urllib.parse.quote(tool)}", {"args": args, "stage": stage})

    def report(self, steps: list[dict[str, Any]]) -> None:
        try:
            self._request("steps", {"steps": steps[:20]})
        except ToolError as exc:
            logger.warning("Investigation steps were not recorded: %s", exc.code)


def compress(text: str, terms: set[str], max_chars: int) -> str:
    """Keeps the lines that mention the question's terms, with their neighbours, in the original order."""
    if len(text) <= max_chars:
        return text
    lines = text.splitlines()
    scores = [len(terms & set(_WORD.findall(line.lower()))) for line in lines]
    keep: set[int] = {0}
    size = len(lines[0]) if lines else 0
    for idx in sorted(range(len(lines)), key=lambda i: (-scores[i], i)):
        for n in (idx, idx + 1, idx - 1):
            if 0 <= n < len(lines) and n not in keep and size + len(lines[n]) + 1 <= max_chars:
                keep.add(n)
                size += len(lines[n]) + 1
    out, last = [], -1
    for n in sorted(keep):
        if n > last + 1:
            out.append("…")
        out.append(lines[n])
        last = n
    return "\n".join(out)[:max_chars]


class EvidenceRegistry:
    """Deduplicated evidence with stable ids, bounded by the number of characters a prompt may hold."""

    MAX_ENTRIES = 80
    _LIMITS = {"knowledge_chunk": 1400, "trace": 1800, "causal_analysis": 2400}

    def __init__(self, max_chars: int) -> None:
        self.max_chars = max_chars
        self.used = 0
        self.entries: list[dict[str, Any]] = []
        self.dropped = 0
        self.facts = Facts()
        self._by_key: dict[str, str] = {}

    def add(self, item: dict[str, Any], terms: set[str] | None = None) -> str | None:
        excerpt = redact_secrets(str(item.get("excerpt") or "")).strip()
        ref = redact_secrets(str(item.get("source_ref") or "unknown"))
        if not excerpt:
            return None
        excerpt = compress(excerpt, terms or set(), self._LIMITS.get(str(item.get("kind")), 900))
        digest = hashlib.sha256(excerpt.encode()).hexdigest()
        # The same record reached through two tools is one piece of evidence, not two.
        key = digest if item.get("kind") == "knowledge_chunk" else f"{item.get('kind')}:{ref.split(':', 1)[1] if ref.startswith(('requests:', 'affected:')) else ref}"
        if key in self._by_key:
            known = self._by_key[key]
            self.facts.ingest(item, known)
            return known
        cost = len(excerpt) + len(ref) + 80
        if len(self.entries) >= self.MAX_ENTRIES or self.used + cost > self.max_chars:
            self.dropped += 1
            return None
        eid = f"E{len(self.entries) + 1}"
        revision = item.get("source_revision")
        self.entries.append({
            "local_id": eid, "kind": item["kind"], "source_ref": ref, "source_revision": str(revision) if revision else None,
            "excerpt": excerpt, "content_hash": digest,
        })
        self.used += cost
        self._by_key[key] = eid
        self.facts.ingest(item, eid)
        return eid

    def ids(self) -> set[str]:
        return {e["local_id"] for e in self.entries}

    def kinds(self, evidence_ids: list[str]) -> set[str]:
        wanted = set(evidence_ids)
        return {e["kind"] for e in self.entries if e["local_id"] in wanted}

    def excerpt(self, evidence_id: str) -> str:
        return next((e["excerpt"] for e in self.entries if e["local_id"] == evidence_id), "")

    def render(self, exclude_kinds: frozenset[str] = frozenset()) -> str:
        return "\n".join(
            delimit_untrusted_evidence(e["local_id"], e["kind"], e["source_ref"], e["excerpt"])
            for e in self.entries if e["kind"] not in exclude_kinds
        )
