# Paid OpenAI Evaluation Plan (Budgeted Cap: USD 5.00)

This plan governs real-model evaluation runs (`AI_PROVIDER=openai`) across all 8 MVP scenarios (`S00`, `S01`, `S02`, `S03`, `S04`, `S05`, `S09`, `S10`). Machine-readable budget parameters live in [paid_eval_plan.json](paid_eval_plan.json).

## 1. Dataset & Scenario Coverage

- **Scenarios (8):** `S00`, `S01`, `S02`, `S03`, `S04`, `S05`, `S09`, `S10`
- **Dev split (`dev.json`):** 16 cases (2 seeds per scenario: `1001..1102`)
- **Held-out split (`held_out.json`):** 16 cases (2 seeds per scenario: `2001..2102`, strictly disjoint from `dev`)
- **Total scenarios:** 32

## 2. Models & Request Budget

- **Generation model:** `gpt-4o-mini` (`$0.15 / 1M` input tokens, `$0.60 / 1M` output tokens)
- **Embedding model:** `text-embedding-3-small` (`$0.02 / 1M` input tokens, 1536 dims)
- **Generation requests:** 32 primary + 8 retry reserve = **40 max requests**
- **Embedding requests:** 1 corpus index batch + 32 query embeddings = **33 max requests**

## 3. Expected Tokens & Estimated Cost

| Component | Expected Tokens | Estimated Cost (USD) |
| --- | --- | --- |
| Generation Input (`gpt-4o-mini`) | 180,000 | $0.0270 |
| Generation Output (`gpt-4o-mini`) | 36,000 | $0.0216 |
| Embeddings (`text-embedding-3-small`) | 25,000 | $0.0005 |
| **Expected Total (with retry reserve)** | **241,000** | **$0.0491** |
| **Worst-Case at Max Token Limits** | **585,000** | **$0.1445** |

Total expected spend (`$0.0491`) and worst-case spend (`$0.1445`) remain well below the **USD 5.00** hard cap.

## 4. Per-Investigation Limits

- `max_input_tokens`: `12,000`
- `max_output_tokens`: `2,000`
- `max_retries`: `2`
- `timeout_seconds`: `30`
- `max_cost_per_investigation_usd`: `$0.05`

## 5. Stopping Conditions

1. **Hard spend cap:** Abort immediately if cumulative spend reaches **USD 5.00**.
2. **Soft alert:** Pause and notify operator if cumulative spend reaches **USD 3.50**.
3. **Consecutive failures:** Abort if 3 consecutive OpenAI API, schema validation, or timeout errors occur.
4. **Provider pinning:** Abort if `AI_PROVIDER` is not pinned to `openai` for paid execution.
5. **Held-out hygiene:** Run `dev` first for prompt/retrieval verification; run `held_out` once after freezing prompts and never tune against `held_out`.
