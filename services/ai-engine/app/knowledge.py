"""Corrective knowledge retrieval: grade each result set and reformulate instead of repeating a weak query."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from typing import Any, Callable

logger = logging.getLogger(__name__)
_WORD = re.compile(r"[a-z][a-z0-9_]{2,}")
_STOP = set("the and for with from that this was were are has have not but into during after before when which what how why service services incident calls call failed failing request requests error errors time times".split())
MIN_COVERAGE = 0.35

# Vocabulary that operators use for a failure, which differs from the words in its log lines.
_SYNONYMS = {
    "cache": "redis cache session fallback eviction", "pool": "connection pool exhausted acquire max_connections",
    "deadlock": "deadlock lock transaction ordering retry", "database": "postgres connection refused query",
    "slow": "latency timeout slow query index", "timeout": "timeout deadline latency upstream",
    "payment": "payment provider authorization unavailable", "deploy": "release rollback deployment revision",
    "config": "configuration change setting rollback", "cpu": "cpu throttling limit saturation", "memory": "memory limit oom restart",
}


def terms(text: str) -> set[str]:
    return {w for w in _WORD.findall(text.lower()) if w not in _STOP}


@dataclass
class Round:
    objective: str
    query: str
    found: int
    added: int
    coverage: float
    verdict: str


@dataclass
class KnowledgeSearch:
    """`search(query, service)` returns tool-shaped items, best first."""

    search: Callable[[str, str | None], list[dict[str, Any]]]
    add: Callable[[dict[str, Any], set[str]], str | None]
    max_rounds: int = 4
    rounds: list[Round] = field(default_factory=list)
    _asked: set[frozenset[str]] = field(default_factory=set)

    def run(self, objective: str, query: str, service: str | None) -> list[str]:
        """Retrieves for one objective; a weak answer is widened once with other words and without the service filter."""
        ids = self._round(objective, query, service)
        if ids is not None and self.rounds[-1].verdict == "sufficient":
            return ids
        wider = " ".join(sorted(terms(query) | {w for key, extra in _SYNONYMS.items() if key in query.lower() for w in extra.split()}))
        return (ids or []) + (self._round(objective, wider, None) or [])

    def _round(self, objective: str, query: str, service: str | None) -> list[str] | None:
        wanted = terms(query)
        signature = frozenset(wanted | {f"@{service}"})
        if not wanted or signature in self._asked or len(self.rounds) >= self.max_rounds:
            return None
        self._asked.add(signature)
        try:
            items = self.search(query, service)
        except Exception as exc:
            logger.warning("Knowledge search failed: %s", type(exc).__name__)
            self.rounds.append(Round(objective, query[:200], 0, 0, 0.0, "unavailable"))
            return None
        ranked = rerank(items, wanted, service)
        found = set().union(*(terms(str(i.get("excerpt"))) for i in ranked)) if ranked else set()
        coverage = len(wanted & found) / len(wanted)
        ids = [i for i in (self.add(item, wanted) for item in ranked) if i]
        verdict = "sufficient" if ids and coverage >= MIN_COVERAGE else "weak" if ids else "nothing found"
        self.rounds.append(Round(objective, query[:200], len(items), len(ids), round(coverage, 2), verdict))
        return ids


def rerank(items: list[dict[str, Any]], wanted: set[str], service: str | None, keep: int = 4) -> list[dict[str, Any]]:
    """Fused rank adjusted by term overlap and service, with at most two passages from one file."""

    def score(pos: int, item: dict[str, Any]) -> float:
        overlap = len(wanted & terms(str(item.get("excerpt")))) / max(1, len(wanted))
        slug = str(item.get("service") or "")
        same = bool(service and slug and service.removeprefix("sim-") == slug.removeprefix("sim-"))
        return 1 / (pos + 2) + overlap + (0.2 if same else 0.0)

    order = sorted(enumerate(items), key=lambda p: -score(*p))
    out: list[dict[str, Any]] = []
    per_file: dict[str, int] = {}
    seen: set[str] = set()
    for _, item in order:
        path = str(item.get("source_ref", "")).split(":")[0]
        body = " ".join(str(item.get("excerpt")).split())
        if body in seen or per_file.get(path, 0) >= 2:
            continue
        seen.add(body)
        per_file[path] = per_file.get(path, 0) + 1
        out.append(item)
        if len(out) == keep:
            break
    return out
