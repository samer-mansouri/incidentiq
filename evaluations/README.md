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
- **OpenAI (`gpt-4o-mini` + `text-embedding-3-small`, `dev-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Detection/Recovery Time `n/a (unknown)` (`samples=0`), Root-Cause Top-1 `0.2000` (`2/10`), Retrieval Recall@5 `0.9643` (vs Vector-only `0.9405`), Citation Validity `1.0000` (`362` citations), Substantive Support `1.0000` (`55` items), Unsupported Hypotheses `0.0000` (`0/16`), Latency p50 `10089.500 ms` / p95 `13669.000 ms`, `91,219` reported tokens, estimated cost `$0.017`.
- **OpenAI (`gpt-4o-mini` + `text-embedding-3-small`, `held-out-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Detection/Recovery Time `n/a (unknown)` (`samples=0`), Root-Cause Top-1 `0.2000` (`2/10`), Retrieval Recall@5 `1.0000` (vs Vector-only `1.0000`), Citation Validity `1.0000` (`228` citations), Substantive Support `1.0000` (`50` items), Unsupported Hypotheses `0.0000` (`0/16`), Latency p50 `7584.000 ms` / p95 `9133.250 ms`, `74,092` reported tokens, estimated cost `$0.014`.
