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
