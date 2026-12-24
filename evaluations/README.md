# IncidentIQ Evaluation & Benchmarking Harness

Reproducible evaluation harness for incident detection, root-cause analysis, hybrid RAG retrieval, abstention behavior, latency/cost reporting, and fixture-mode plumbing verification.

## Structure

- `datasets/`: Labeled `dev.json` and `held_out.json` datasets covering `S00` (healthy baseline), `S01` (payment outage), `S09` (brief transient), and `S10` (insufficient evidence).
- `runner/`: Reproducible scenario runner CLI (`python -m evaluations.runner`) with strict `DATABASE_URL_BENCHMARK` (`iq_bench`) ground-truth isolation.
- `scorers/`: Incident detection, root-cause accuracy, retrieval Recall@5, citation validity, abstention rate, latency/token-cost, and vector-vs-hybrid retrieval comparison scorers.
- `results/`: Schema-validated report exporter and fixture-mode plumbing verification artifact (`is_fixture_plumbing_only: true`).
- `tests/`: Automated `pytest` suite.

## Usage

Run fixture-mode plumbing verification (zero paid calls):

```bash
AI_PROVIDER=fixture python3 -m evaluations.runner \
  --dataset dev \
  --provider-mode fixture \
  --output evaluations/results/fixture-plumbing-dev.json
```

Run tests:

```bash
pytest evaluations/tests
```
