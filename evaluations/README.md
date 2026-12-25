# IncidentIQ Evaluation & Benchmarking Harness

Reproducible evaluation harness for incident detection, root-cause analysis, hybrid RAG retrieval, abstention behavior, latency/token/cost reporting, and fixture-mode plumbing verification.

## Structure

- `datasets/`: Strictly disjoint `dev.json` (16 cases) and `held_out.json` (16 cases) covering all 8 MVP scenarios (`S00`, `S01`, `S02`, `S03`, `S04`, `S05`, `S09`, `S10`) with multiple seeds per scenario.
- `runner/`: Reproducible scenario runner CLI (`python -m evaluations.runner`) with strict `DATABASE_URL_BENCHMARK` (`iq_bench`) ground-truth isolation.
- `scorers/`: Incident detection (precision, recall, FPR, detection/recovery time), root-cause accuracy (Top-1, Recall@3), retrieval Recall@5/Precision@5/MRR, citation validity, substantive evidence support, unsupported hypothesis detection, abstention rate, latency/token/cost accounting (reported vs estimated vs unknown), and vector-vs-hybrid RRF retrieval comparison scorers.
- `results/`: Schema-validated JSON + Markdown report exporter and fixture-mode plumbing verification artifacts (`is_fixture_plumbing_only: true`).
- `paid_eval_plan.json` / `paid_eval_plan.md`: Budgeted paid OpenAI evaluation plan (`gpt-4o-mini` + `text-embedding-3-small`) within the USD 5.00 cap.
- `tests/`: Automated `pytest` suite.

## Usage

Run fixture-mode plumbing verification (zero paid calls) and export JSON + Markdown reports:

```bash
AI_PROVIDER=fixture python3 -m evaluations.runner \
  --dataset dev \
  --provider-mode fixture \
  --output evaluations/results/fixture-plumbing-dev.json \
  --markdown-output evaluations/results/fixture-plumbing-dev.md
```

Run tests:

```bash
pytest evaluations/tests -v
```

Recover and re-score persisted live investigations without repeating paid LLM calls:

```bash
python3 -m evaluations.runner \
  --recover-from evaluations/results/openai-eval-dev.json \
  --dataset dev \
  --output evaluations/results/openai-eval-dev.json \
  --markdown-output evaluations/results/openai-eval-dev.md
```

## Measured Results Summary

- **Fixture Plumbing (`dev-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Retrieval Recall@5 `0.9643`, Citation Validity `1.0000` (`28` citations), Expected Abstention Accuracy `1.0000` (`2/2`), `$0.000`.
- **Isolated OpenAI (`gpt-4o-mini` + `text-embedding-3-small`, `dev-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Detection Time p50 `40485.045 ms` / p95 `40488.227 ms` (`samples=10`), Recovery Time p50 `8.229 ms` / p95 `19.017 ms` (`samples=10`), Root-Cause Top-1 `0.2000` (`2/10`), Retrieval Recall@5 `1.0000` (vs Vector-only `0.9643`), Citation Validity `1.0000` (`226` citations), Substantive & Independent Support `1.0000` (`47` items), Unsupported Hypotheses `0.0000` (`0/7`), Expected Abstention Accuracy `1.0000` (`2/2`), Investigation Latency p50 `10128.000 ms` / p95 `16430.150 ms` (`samples=12`), `41,555` tokens, estimated cost `$0.008`.
- **Isolated OpenAI (`gpt-4o-mini` + `text-embedding-3-small`, `held-out-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Detection Time p50 `40486.625 ms` / p95 `40493.109 ms` (`samples=10`), Recovery Time p50 `6.011 ms` / p95 `42.676 ms` (`samples=10`), Root-Cause Top-1 `0.3000` (`3/10`), Retrieval Recall@5 `1.0000` (vs Vector-only `0.9643`), Citation Validity `1.0000` (`204` citations), Substantive & Independent Support `1.0000` (`24` items), Unsupported Hypotheses `0.0000` (`0/7`), Expected Abstention Accuracy `1.0000` (`2/2`), Investigation Latency p50 `8925.500 ms` / p95 `17119.150 ms` (`samples=12`), `41,554` tokens, estimated cost `$0.008`.
