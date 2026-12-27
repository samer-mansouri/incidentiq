"""Deterministic causal analysis over observed calls, request statistics, logs and change records."""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, field
from typing import Any

CATEGORIES: dict[str, str] = {
    "dependency_outage": "the service itself answers with 5xx or cannot be reached, for most requests",
    "transient_error_rate": "the service itself fails for a minority of requests while the rest succeed",
    "latency_degradation": "the service itself became slow and no more specific cause is visible",
    "database_connectivity": "connections to the database are refused or fail",
    "pool_contention": "requests time out waiting for a free database connection",
    "slow_query": "database calls themselves take most of the request time",
    "database_deadlock": "transactions are aborted by deadlocks or lock waits",
    "cache_failure": "the cache is unreachable or failing, even when a fallback still answers",
    "retry_storm": "a caller multiplies its calls to a failing dependency through retries",
    "bad_release": "a deployment shortly before the incident changed the behaviour of the service",
    "config_regression": "a configuration change shortly before the incident caused the failure",
    "cpu_pressure": "the service is short of CPU or throttled",
    "memory_pressure": "the service is short of memory or was killed for it",
    "network_degradation": "calls between two services are slow or fail while the called service answers normally; the affected service is the caller",
    "infrastructure_failure": "a container, pod, node, proxy or provisioning operation failed",
    "auth_failure": "credentials or tokens are rejected",
    "telemetry_loss": "telemetry stopped, so health cannot be judged",
    "unknown": "the evidence does not identify a cause",
}

_STORE_KINDS = {"database", "cache", "queue"}
_LOG_RULES: list[tuple[str, float, re.Pattern[str]]] = [
    ("database_deadlock", 3.0, re.compile(r"deadlock|\b40P01\b", re.I)),
    ("database_deadlock", 2.5, re.compile(r"lock (wait )?timeout|lock wait|\b55P03\b", re.I)),
    ("pool_contention", 3.0, re.compile(r"pool\b.{0,40}(exhaust|timeout|timed out|full)|pool_acquire|too many (connections|clients)|\b53300\b", re.I)),
    ("slow_query", 3.0, re.compile(r"slow query|statement timeout|\b57014\b", re.I)),
    ("memory_pressure", 2.5, re.compile(r"out of memory|\boom\b|heap|memory (usage|pressure|limit)", re.I)),
    ("cpu_pressure", 2.5, re.compile(r"\bcpu\b|throttl|event loop (lag|delay|blocked)", re.I)),
    ("retry_storm", 1.0, re.compile(r"\bretry(ing)?\b|\bretries\b", re.I)),
    ("auth_failure", 1.0, re.compile(r"invalid (token|credential|signature)|token expired|unauthori[sz]ed", re.I)),
]
_REFUSED = re.compile(r"refused|unavailable|unreachable|ECONNREFUSED|ENOTFOUND|ECONNRESET|connection.{0,20}(fail|lost|terminat)|\b08[0-9A-Z]{3}\b|\b57P0[1-3]\b", re.I)
# What a changed setting can break. A match links a configuration change to the mechanism that the telemetry shows.
_SETTING_EFFECTS: list[tuple[re.Pattern[str], set[str]]] = [
    (re.compile(r"pool|max_?(conn|client)", re.I), {"pool_contention"}),
    (re.compile(r"retr(y|ies)|backoff", re.I), {"retry_storm"}),
    (re.compile(r"timeout|deadline", re.I), {"dependency_outage", "transient_error_rate", "latency_degradation", "slow_query"}),
    (re.compile(r"cache|redis", re.I), {"cache_failure"}),
    (re.compile(r"mem(ory)?_|_mem|heap", re.I), {"memory_pressure"}),
    (re.compile(r"cpu|worker|thread|concurren", re.I), {"cpu_pressure", "latency_degradation"}),
    (re.compile(r"database_url|(db|pg|postgres)_?(host|port|user|url|name)", re.I), {"database_connectivity"}),
    (re.compile(r"secret|token|credential|api_?key", re.I), {"auth_failure"}),
]
_CHANGE_WINDOW = dt.timedelta(minutes=30)
# The start of an incident is the start of a ten-second bucket, so its cause can lie up to that much later.
_ONSET_RESOLUTION = dt.timedelta(seconds=10)
# Messages that stopped earlier than this before the incident belong to an earlier problem.
_LOG_LEAD = dt.timedelta(minutes=1)
_SEVERITIES = ("critical", "error", "warning", "info")
_STOPS = {"kill", "die", "stop", "pause"}


@dataclass
class Facts:
    """Structured tool results, each kept with the evidence id that cites it."""

    edges: dict[tuple[str, str], dict[str, Any]] = field(default_factory=dict)
    stats: dict[str, dict[str, Any]] = field(default_factory=dict)
    logs: dict[str, dict[str, Any]] = field(default_factory=dict)
    infra: dict[str, dict[str, Any]] = field(default_factory=dict)
    changes: dict[str, dict[str, Any]] = field(default_factory=dict)
    metrics: dict[str, dict[str, Any]] = field(default_factory=dict)
    windows: dict[str, dict[str, Any]] = field(default_factory=dict)
    onset: str | None = None

    def ingest(self, item: dict[str, Any], evidence_id: str) -> None:
        data = item.get("data") or {}
        record = {"id": evidence_id, "service": item.get("service"), "time": item.get("time"), **data, "excerpt": item.get("excerpt", "")}
        kind, ref = item.get("kind"), str(item.get("source_ref", ""))
        if kind == "service_dependency" and data.get("from") and data.get("to"):
            self.edges[(data["from"], data["to"])] = record
        elif ref.startswith(("requests:", "affected:")) and item.get("service"):
            self.stats[item["service"]] = record
            self.onset = item.get("time") or self.onset
        elif kind == "metric_series":
            self.metrics[ref] = record
        elif kind == "log_event":
            self.logs[ref] = record
        elif kind == "detector_window":
            self.windows[ref] = record
        elif ref.startswith("deployment:"):
            self.changes[ref] = record
        elif kind in {"infra_event", "config_change"}:
            self.infra[ref] = record


def _parse_time(value: Any) -> dt.datetime | None:
    try:
        return dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


class _Candidate:
    def __init__(self, service: str, category: str) -> None:
        self.service, self.category = service, category
        self.score = 0.0
        self.reasons: list[str] = []
        self.evidence: list[str] = []

    def add(self, points: float, reason: str, *evidence: str | None) -> None:
        self.score += points
        if reason not in self.reasons:
            self.reasons.append(reason)
        self.evidence.extend(e for e in evidence if e and e not in self.evidence)


def _rate(errors: Any, total: Any) -> float:
    return float(errors or 0) / float(total) if total else 0.0


def _is_slow(stat: dict[str, Any]) -> bool:
    now, before = stat.get("during") or {}, stat.get("before") or {}
    p95 = now.get("p95")
    if not p95 or p95 < 100:
        return False
    if before.get("p95") and before.get("requests", 0) >= 5:
        # The median also counts: a few slow requests before the incident raise the earlier p95 but not the earlier median.
        median, earlier = now.get("p50"), before.get("p50")
        return p95 >= 3 * before["p95"] or bool(median and earlier is not None and median >= 100 and median >= 3 * earlier)
    return p95 >= 1000


def _received(stat: dict[str, Any], edge: dict[str, Any]) -> bool:
    """Whether most of the failed calls reached the called service."""
    return ((stat.get("during") or {}).get("requests") or 0) >= edge["calls"] - 0.5 * edge["errors"]


def analyse(facts: Facts) -> dict[str, Any]:
    """Rank origins by following failing and slow calls to the deepest service that explains them."""
    traced = {k: e for k, e in facts.edges.items() if e.get("basis") == "trace" and e.get("calls")}
    kinds = {to: e.get("to_kind") or "service" for (_, to), e in facts.edges.items()}
    services = {s for s in facts.stats} | {f for f, _ in facts.edges} | {t for t in kinds if kinds[t] == "service"}

    failing: dict[str, float] = {}
    slow: set[str] = set()
    silent: set[str] = set()
    for name, stat in facts.stats.items():
        now, before = stat.get("during") or {}, stat.get("before") or {}
        rate = _rate(now.get("errors"), now.get("requests"))
        if now.get("errors", 0) >= 2 and rate >= 0.03:
            failing[name] = rate
        if _is_slow(stat):
            slow.add(name)
        if before.get("requests", 0) >= 5 and not now.get("requests"):
            silent.add(name)

    def bad_edge(edge: dict[str, Any]) -> bool:
        return edge.get("errors", 0) >= 2 and _rate(edge["errors"], edge["calls"]) >= 0.03

    candidates: dict[tuple[str, str], _Candidate] = {}

    def candidate(service: str, category: str) -> _Candidate:
        return candidates.setdefault((service, category), _Candidate(service, category))

    explained: dict[str, set[str]] = {}
    unanswered: set[str] = set()
    reported_down: dict[str, list[str]] = {}
    gave_up: dict[str, list[tuple[str, str, str]]] = {}
    for (src, dst), edge in traced.items():
        src_stat = (facts.stats.get(src) or {}).get("during") or {}
        carries_errors = bad_edge(edge) and edge["errors"] >= 0.5 * max(1, src_stat.get("errors") or 0)
        carries_delay = src in slow and (edge.get("p95_ms") or 0) >= 0.6 * (src_stat.get("p95") or float("inf"))
        if not (carries_errors or carries_delay or bad_edge(edge)):
            continue
        what = f"{edge['errors']} of {edge['calls']} calls from {src} to {dst} failed" if bad_edge(edge) else f"calls from {src} to {dst} take {round(edge.get('p95_ms') or 0)} ms at p95"
        if kinds.get(dst) in _STORE_KINDS:
            if kinds[dst] == "cache":
                candidate(src, "cache_failure").add(2.5, what, edge["id"])
            elif bad_edge(edge):
                # Failed queries that account for the errors of the service explain them better than the service itself.
                candidate(src, "database_connectivity").add(2.3 if carries_errors else 1.0, what, edge["id"])
            else:
                candidate(src, "slow_query").add(2.0, what, edge["id"])
            continue
        if dst in failing or dst in slow or dst in silent or dst not in facts.stats:
            if carries_errors or carries_delay:
                explained.setdefault(src, set()).add(dst)
            if dst not in facts.stats:
                candidate(dst, "dependency_outage").add(1.5, f"{what}, and {dst} recorded no request", edge["id"])
        elif carries_errors and not carries_delay and (edge.get("p95_ms") or 0) < 100 and _received(facts.stats[dst], edge):
            # The called service got the calls and answered in time. A caller that fails them quickly gave up by itself.
            note = f"{what} within {max(1, round(edge.get('p95_ms') or 0))} ms, although {dst} received them and answered normally, so {src} itself gave up"
            gave_up.setdefault(src, []).append((note, edge["id"], facts.stats[dst]["id"]))
        elif carries_errors or carries_delay:
            explained.setdefault(src, set()).add(dst)
            if carries_errors:
                unanswered.add(dst)
            # The called service is healthy, so the problem belongs to the caller and its link.
            candidate(src, "network_degradation").add(1.5, f"{what}, while {dst} itself answered normally", edge["id"], facts.stats[dst]["id"])

    origins = [s for s in sorted(set(failing) | slow | silent) if s not in explained]
    own_failure: dict[str, _Candidate] = {}
    for name in origins:
        stat = facts.stats[name]
        if name in failing:
            rate = failing[name]
            category = "dependency_outage" if rate >= 0.5 else "transient_error_rate"
            own_failure[name] = candidate(name, category)
            callers = [e["id"] for (_, to), e in traced.items() if to == name and bad_edge(e)]
            own_failure[name].add(1.0 + rate, f"{name} failed {rate:.0%} of its requests and no failing downstream service explains it", stat["id"], *callers[:2])
            for note, *ids in gave_up.get(name, []):
                own_failure[name].add(0.3, note, *ids)
        elif name in slow:
            candidate(name, "latency_degradation").add(1.5, f"{name} became slow and no slow downstream service explains it", stat["id"])
        else:
            called = [e for (_, to), e in traced.items() if to == name and bad_edge(e)]
            category = "dependency_outage" if called else "telemetry_loss"
            candidate(name, category).add(1.0, f"{name} stopped reporting requests", stat["id"], *(e["id"] for e in called))

    # A signal names the mechanism; it counts fully only at an origin or at a store that the service itself calls.
    def weight(service: str) -> float:
        return 1.0 if service in origins or service not in explained else 0.4

    began = _parse_time(facts.onset)
    for log in facts.logs.values():
        service = log.get("service")
        if not service or str(log.get("severity")) not in {"WARN", "ERROR", "FATAL"}:
            continue
        ended = _parse_time(log.get("last_seen"))
        if began and ended and began - ended > _LOG_LEAD:
            continue
        text = " ".join(str(log.get(k) or "") for k in ("message", "error_code", "error_message"))
        dependency = str(log.get("dependency") or "")
        note = f"{service} logged: {str(log.get('message') or '')[:120]} ({log.get('count', 1)} times)"
        matched = False
        for category, points, pattern in _LOG_RULES:
            if pattern.search(text):
                matched = True
                candidate(service, category).add(points * weight(service), note, log["id"])
                break
        if (log.get("cpu_share") or 0) >= 0.7:
            candidate(service, "cpu_pressure").add(2.5 * weight(service), f"Slow requests of {service} spent {log['cpu_share']:.0%} of their time computing", log["id"])
        if kinds.get(dependency) == "cache" or "cache" in dependency or log.get("cache_status") in {"unavailable", "error"}:
            candidate(service, "cache_failure").add(3.0 * weight(service), note, log["id"])
        elif not matched and _REFUSED.search(text) and (kinds.get(dependency) == "database" or "database" in f"{dependency} {text}".lower()):
            candidate(service, "database_connectivity").add(3.0 * weight(service), note, log["id"])
        elif not matched and service in own_failure and len(own_failure[service].reasons) < 3:
            # An error that names no known mechanism still shows that the service failed by itself.
            own_failure[service].add(0.1, note, log["id"])

    for (src, dst), edge in traced.items():
        requests = ((facts.stats.get(src) or {}).get("during") or {}).get("requests") or 0
        if kinds.get(dst) == "service" and bad_edge(edge) and requests and edge["calls"] >= 2 * requests:
            candidate(src, "retry_storm").add(2.0, f"{src} made {edge['calls']} calls to {dst} for {requests} requests", edge["id"], facts.stats[src]["id"])

    for metric in facts.metrics.values():
        points = [v for _, v in metric.get("points") or [] if isinstance(v, (int, float))]
        service, name = metric.get("service"), str(metric.get("metric") or "")
        if service and points and "throttl" in name and max(points) >= 0.2:
            candidate(service, "cpu_pressure").add(2.0, f"{service} was CPU-throttled up to {max(points):.0%}", metric["id"])
        if service and points and "memory_limit_ratio" in name and (max(points) >= 0.85 or max(points) - min(points) >= 0.25):
            candidate(service, "memory_pressure").add(2.0 + max(points) - min(points), f"{service} memory went from {min(points):.0%} to {max(points):.0%} of its limit", metric["id"])

    impaired = set(failing) | slow | silent
    related, queue = set(impaired), list(impaired)
    while queue:
        current = queue.pop()
        for called in {dst for src, dst in facts.edges if src == current} - related:
            related.add(called)
            queue.append(called)
    reported: set[tuple[str, str]] = set()
    # The most severe event of a service speaks for it; the others only add a little.
    for event in sorted(facts.infra.values(), key=lambda e: _SEVERITIES.index(e["severity"]) if e.get("severity") in _SEVERITIES else 9):
        service = event.get("service")
        if not service or event.get("severity") not in {"warning", "error", "critical"}:
            continue
        last = _parse_time(event.get("last_seen") or event.get("time"))
        if began and last and began - last > _CHANGE_WINDOW:
            continue
        text = f"{event.get('operation')} {event.get('excerpt')}"
        category = "memory_pressure" if re.search(r"\boom|out.of.memory|memory_high", text, re.I) else "cpu_pressure" if "throttl" in text.lower() else "infrastructure_failure"
        # Several events of one restart are one fact, and an event on a service that no impaired service
        # calls explains nothing by itself.
        if (service, category) in reported:
            points = 0.25 if service in related else 0.0
        elif service in unanswered and (event.get("severity") != "warning" or event.get("operation") in _STOPS):
            # Requests can wait in a stopped process and succeed later, so its own numbers look normal.
            reported_down.setdefault(service, []).append(event["id"])
            points = 2.5
        else:
            points = 2.0 if service in impaired else 1.0 if service in related or not impaired else 0.5
            if not impaired and event.get("severity") != "warning":
                # No request failed yet: the reported failure is all there is to explain.
                points = 2.0
                reported_down.setdefault(service, []).append(event["id"])
        reported.add((service, category))
        candidate(service, category).add(points, f"{event.get('source_type')} reported {event.get('operation')} for {event.get('resource')}", event["id"])

    onset = _parse_time(facts.onset)
    involved = set(origins) | {c.service for c in candidates.values()}
    released: dict[Any, dt.datetime] = {}
    for change in facts.changes.values():
        at = _parse_time(change.get("time"))
        if onset and at and at <= onset + _ONSET_RESOLUTION and change.get("kind") in {"deploy", "rollback"}:
            released[change.get("service")] = max(at, released.get(change.get("service"), at))
    for change in facts.changes.values():
        service, at = change.get("service"), _parse_time(change.get("time"))
        if service not in involved or not onset or not at or not -_ONSET_RESOLUTION <= onset - at <= _CHANGE_WINDOW:
            continue
        configured = change.get("kind") not in {"deploy", "rollback"}
        if not configured and (at < released[service] or change.get("kind") == "rollback"):
            # Another release replaced it before the incident, or it returned to a version that had already run.
            continue
        minutes = max(0, round((onset - at).total_seconds() / 60))
        # Timing alone is weak: a change ranks first only when the changed service is also where the failure starts.
        candidate(str(service), "config_regression" if configured else "bad_release").add(
            2.5 if service in origins else 1.5,
            f"{service} changed to {change.get('revision')} {minutes} min before the incident; this is timing, not proof",
            change["id"],
        )
        for setting in change.get("config_changes") or [] if configured else []:
            key = str(setting.get("key") or "")
            effects = {c for pattern, found in _SETTING_EFFECTS if pattern.search(key) for c in found}
            shown = max((c for (s, category), c in candidates.items() if s == service and category in effects), key=lambda c: c.score, default=None)
            if shown:
                # The mechanism is still visible as its own candidate; the change explains why it appeared.
                candidate(str(service), "config_regression").add(
                    shown.score, f"{key[:80]} was changed, which fits the observed {shown.category.replace('_', ' ')}", *shown.evidence[:3]
                )
                break

    ranked = sorted(candidates.values(), key=lambda c: (-c.score, c.service, c.category))
    return {
        "candidates": [
            {"service": c.service, "category": c.category, "score": round(c.score, 2), "reasons": c.reasons[:6], "evidence": c.evidence[:8]}
            for c in ranked[:8]
        ],
        "graph": _graph(facts, kinds, services, ranked, failing, slow, silent, explained, traced),
        "affected": sorted(set(failing) | slow | silent),
        "reported_down": reported_down,
        "explained": {k: sorted(v) for k, v in explained.items()},
    }


def _graph(facts, kinds, services, ranked, failing, slow, silent, explained, traced) -> dict[str, Any]:
    top = ranked[0] if ranked else None
    origin_ids = {top.service} if top else set()
    if top:
        origin_ids |= {c.service for c in ranked if c.score >= 0.8 * top.score}
    upstream: set[str] = set()
    queue = list(origin_ids)
    while queue:
        current = queue.pop()
        for src, dst in traced:
            if dst == current and src not in upstream | origin_ids:
                upstream.add(src)
                queue.append(src)
    symptomatic = set(failing) | slow | silent
    nodes = []
    for name in sorted(services | set(kinds)):
        if name in origin_ids:
            role = "origin"
        elif name in upstream and name in symptomatic:
            role = "upstream_symptom"
        elif any(dst == name and src in origin_ids and e.get("errors") for (src, dst), e in traced.items()):
            role = "downstream_failure"
        elif name in symptomatic:
            role = "secondary"
        else:
            role = "unrelated"
        own = [c for c in ranked if c.service == name]
        nodes.append({
            "id": name[:128], "kind": kinds.get(name, "service"), "role": role,
            "score": round(own[0].score, 2) if own else 0,
            "reasons": [r[:300] for r in own[0].reasons[:8]] if own else [],
        })
    edges = [
        {"from": src[:128], "to": dst[:128], "basis": e.get("basis", "declared"), "calls": int(e.get("calls") or 0), "errors": int(e.get("errors") or 0), "p95_ms": e.get("p95_ms")}
        for (src, dst), e in sorted(facts.edges.items())
    ]
    return {"nodes": nodes[:60], "edges": edges[:120]}


def describe(analysis: dict[str, Any]) -> str:
    """Plain statement of the analysis, stored as evidence so that a finding can cite it."""
    lines = [f"Affected services: {', '.join(analysis['affected']) or 'none'}."]
    for n, c in enumerate(analysis["candidates"][:5], start=1):
        lines.append(f"{n}. {c['service']} / {c['category']} (score {c['score']}): {'; '.join(c['reasons'][:3])} [{', '.join(c['evidence'])}]")
    if not analysis["candidates"]:
        lines.append("No failing or slow service was found in the observed calls.")
    return "\n".join(lines)
