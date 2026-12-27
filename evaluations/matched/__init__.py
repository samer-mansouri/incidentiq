"""Matched-comparison evaluation harness for IncidentIQ."""

from __future__ import annotations

STRATEGIES: tuple[str, ...] = (
    "rules",
    "causal",
    "llm_basic",
    "llm_rag",
    "llm_causal",
    "agent",
    "agent_memory",
)

CATEGORIES: frozenset[str] = frozenset(
    {
        "dependency_outage",
        "transient_error_rate",
        "latency_degradation",
        "database_connectivity",
        "pool_contention",
        "slow_query",
        "database_deadlock",
        "cache_failure",
        "retry_storm",
        "bad_release",
        "config_regression",
        "cpu_pressure",
        "memory_pressure",
        "network_degradation",
        "infrastructure_failure",
    }
)

SERVICES: frozenset[str] = frozenset(
    {
        "sim-payment",
        "sim-order",
        "sim-inventory",
        "sim-auth",
        "sim-gateway",
    }
)

SERVICE_SHORT_TO_CANON: dict[str, str] = {
    "payment": "sim-payment",
    "order": "sim-order",
    "inventory": "sim-inventory",
    "auth": "sim-auth",
    "gateway": "sim-gateway",
    "sim-payment": "sim-payment",
    "sim-order": "sim-order",
    "sim-inventory": "sim-inventory",
    "sim-auth": "sim-auth",
    "sim-gateway": "sim-gateway",
}

DIFFICULTIES: frozenset[str] = frozenset({"easy", "medium", "hard"})

WINDOW_DURATION_SECONDS = 30
DEFAULT_FAULT_HOLD_SECONDS = 65
DEFAULT_MAX_COST_PER_RUN_USD = 0.05
MAX_CONCURRENT_ENGINE_CALLS = 2

__all__ = [
    "CATEGORIES",
    "DEFAULT_FAULT_HOLD_SECONDS",
    "DEFAULT_MAX_COST_PER_RUN_USD",
    "DIFFICULTIES",
    "MAX_CONCURRENT_ENGINE_CALLS",
    "SERVICES",
    "SERVICE_SHORT_TO_CANON",
    "STRATEGIES",
    "WINDOW_DURATION_SECONDS",
]
