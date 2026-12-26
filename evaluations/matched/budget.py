"""Thread-safe budget reservation and settlement ledger for paid evaluation runs."""

from __future__ import annotations

import threading
from dataclasses import dataclass
from typing import Any


class BudgetExhausted(RuntimeError):
    """Raised before dispatching a run whose reservation would exceed --max-usd."""


@dataclass
class BudgetLedger:
    max_usd: float | None
    provider: str
    spent_usd: float = 0.0
    unknown_cost_count: int = 0
    settled_count: int = 0

    def __post_init__(self) -> None:
        if self.provider == "openai":
            if self.max_usd is None or self.max_usd <= 0:
                raise ValueError("--max-usd (> 0) is required for provider 'openai'")
        self._lock = threading.Lock()
        self._reservations: dict[str, float] = {}

    @property
    def reserved_usd(self) -> float:
        with self._lock:
            return round(sum(self._reservations.values()), 8)

    @property
    def committed_usd(self) -> float:
        with self._lock:
            return round(self.spent_usd + sum(self._reservations.values()), 8)

    @property
    def remaining_usd(self) -> float | None:
        if self.max_usd is None:
            return None
        with self._lock:
            return round(max(0.0, self.max_usd - self.spent_usd - sum(self._reservations.values())), 8)

    def seed_prior_usage(self, spent_usd: float, unknown_count: int = 0) -> None:
        """Seed previously committed spend when resuming an interrupted run."""
        with self._lock:
            self.spent_usd = round(self.spent_usd + max(0.0, float(spent_usd)), 8)
            self.unknown_cost_count += max(0, int(unknown_count))

    def reserve(self, run_key: str, max_cost_usd: float) -> float:
        """Reserve max_cost_usd prior to dispatch; raises BudgetExhausted if cap would be exceeded."""
        if self.provider != "openai":
            return 0.0
        amount = max(0.0, float(max_cost_usd))
        with self._lock:
            committed = self.spent_usd + sum(self._reservations.values())
            if self.max_usd is not None and committed + amount > self.max_usd + 1e-12:
                raise BudgetExhausted(
                    f"Budget cap ${self.max_usd:.4f} reached: committed=${committed:.4f}, "
                    f"requested=${amount:.4f} for {run_key}"
                )
            self._reservations[run_key] = amount
            return amount

    def settle(self, run_key: str, actual_cost_usd: float | None) -> float:
        """Settle a reservation with reported cost, or the full reservation when unknown."""
        if self.provider != "openai":
            with self._lock:
                self._reservations.pop(run_key, None)
                self.settled_count += 1
            return 0.0
        with self._lock:
            reserved = self._reservations.pop(run_key, 0.0)
            if actual_cost_usd is None:
                charged = reserved
                self.unknown_cost_count += 1
            else:
                charged = max(0.0, float(actual_cost_usd))
            self.spent_usd = round(self.spent_usd + charged, 8)
            self.settled_count += 1
            return charged

    def refund(self, run_key: str) -> None:
        """Release a reservation when a request was guaranteed never sent."""
        with self._lock:
            self._reservations.pop(run_key, None)

    def summary(self) -> dict[str, Any]:
        with self._lock:
            reserved = round(sum(self._reservations.values()), 8)
            remaining = (
                round(max(0.0, self.max_usd - self.spent_usd - reserved), 8)
                if self.max_usd is not None
                else None
            )
            return {
                "provider": self.provider,
                "max_usd": self.max_usd,
                "spent_usd": round(self.spent_usd, 8),
                "reserved_usd": reserved,
                "remaining_usd": remaining,
                "settled_count": self.settled_count,
                "unknown_cost_count": self.unknown_cost_count,
            }
