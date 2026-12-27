"""JSON completions with token accounting and a hard cost ceiling per investigation."""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass
from typing import Any

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI

from app.config import Settings
from app.openai_http import shared_http

# USD per million tokens (input, output). Longest matching prefix wins.
PRICES: dict[str, tuple[float, float]] = {
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4o": (2.50, 10.00),
    "gpt-4.1-nano": (0.10, 0.40),
    "gpt-4.1-mini": (0.40, 1.60),
    "gpt-4.1": (2.00, 8.00),
}


def price_of(model_id: str) -> tuple[float, float] | None:
    match = max((p for p in PRICES if model_id.startswith(p)), key=len, default=None)
    return PRICES[match] if match else None


class BudgetExceeded(Exception):
    pass


class ModelFailed(Exception):
    pass


@dataclass
class Completion:
    data: dict[str, Any]
    input_tokens: int
    output_tokens: int
    cost_usd: float
    duration_ms: int


class JsonModel:
    """One model for one investigation; refuses a call that could pass the limits instead of discovering it afterwards."""

    def __init__(self, settings: Settings, model_id: str, *, max_generations: int, max_cost_usd: float, max_output_tokens: int, chat: Any | None = None) -> None:
        self.settings, self.model_id, self._chat = settings, model_id, chat
        self.max_generations, self.max_cost, self.max_output = max_generations, max_cost_usd, max_output_tokens
        self.generations = self.input_tokens = self.output_tokens = 0
        self.cost = 0.0
        self.source = "reported"

    def can_generate(self) -> bool:
        return self.generations < self.max_generations

    def complete(self, system: str, user: str, timeout: float) -> Completion:
        if not self.can_generate():
            raise BudgetExceeded("generation limit reached")
        price = price_of(self.model_id)
        if price is None and self._chat is None:
            raise BudgetExceeded(f"no known price for model {self.model_id}")
        rate_in, rate_out = price or (0.0, 0.0)
        worst = ((len(system) + len(user)) / 3 * rate_in + self.max_output * rate_out) / 1e6
        if self.cost + worst > self.max_cost:
            raise BudgetExceeded("cost limit reached")
        if timeout < 2:
            raise BudgetExceeded("deadline reached")
        chat = self._chat or ChatOpenAI(
            model=self.model_id, api_key=self.settings.openai_api_key, timeout=min(timeout, float(self.settings.request_timeout_seconds)),
            max_tokens=self.max_output, temperature=0, max_retries=0, model_kwargs={"response_format": {"type": "json_object"}},
            **shared_http(),
        )
        started = time.monotonic()
        self.generations += 1
        try:
            message = chat.invoke([SystemMessage(content=system), HumanMessage(content=user)])
        except Exception as exc:
            # The request may have been billed even though no answer came back, so the estimate is counted.
            self.cost += worst
            self.source = "estimated"
            raise ModelFailed(type(exc).__name__) from exc
        text = message.content if isinstance(message.content, str) else json.dumps(message.content)
        usage = getattr(message, "usage_metadata", None) or {}
        tokens_in, tokens_out = int(usage.get("input_tokens") or 0), int(usage.get("output_tokens") or 0)
        if not tokens_in:
            tokens_in, tokens_out, self.source = (len(system) + len(user)) // 4, len(text) // 4, "estimated"
        cost = (tokens_in * rate_in + tokens_out * rate_out) / 1e6
        self.input_tokens += tokens_in
        self.output_tokens += tokens_out
        self.cost += cost
        try:
            data = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip()))
        except ValueError as exc:
            cut = (getattr(message, "response_metadata", None) or {}).get("finish_reason") == "length"
            raise ModelFailed("answer cut at the output limit" if cut else "answer was not valid JSON") from exc
        if not isinstance(data, dict):
            raise ModelFailed("answer was not a JSON object")
        return Completion(data, tokens_in, tokens_out, cost, round((time.monotonic() - started) * 1000))
