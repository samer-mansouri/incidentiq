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

## Canonical Cause Taxonomy

The investigation pipeline and evaluation scorers share a canonical cause taxonomy independent of evaluation splits:
- `dependency_outage`: Downstream service or external dependency returning 5xx/unavailable (including payment authorization 503s).
- `latency_degradation`: Sustained high latency or slow downstream responses.
- `database_connectivity`: Database connection errors, query failures, or DB unavailability.
- `pool_contention`: Bounded connection pool exhaustion or pool acquire timeouts.
- `cache_failure`: Cache/Redis unavailability, connection failures, or session cache errors.
- `auth_failure`: Authentication or token validation failures unrelated to cache or downstream 5xx outages.
- `gateway_error`: Gateway-originated routing or edge failures.
- `transient_fault`: Brief self-recovering spike.
- `unknown`: Insufficient evidence to classify.

## Measured Results Summary

- **Fixture Plumbing (`dev-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Retrieval Recall@5 `0.9643`, Citation Validity `1.0000` (`28` citations), Expected Abstention Accuracy `1.0000` (`2/2`), `$0.000`.
- **Isolated OpenAI Baseline (`gpt-4o-mini` + `text-embedding-3-small`, `held-out-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Root-Cause Top-1 `0.3000` (`3/10`), Citation Validity `1.0000` (`204` citations), Expected Abstention Accuracy `1.0000` (`2/2`), `41,554` tokens, `$0.008`.
- **Isolated OpenAI + Causal Trace Analysis (`gpt-4o-mini` + `text-embedding-3-small`, `dev-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Detection Time p50 `40487.923 ms` / p95 `40493.724 ms` (`samples=10`), Recovery Time p50 `19.223 ms` / p95 `23.492 ms` (`samples=8`), Root-Cause Top-1 `0.4000` (`4/10`), Retrieval Recall@5 `1.0000`, Citation Validity `1.0000` (`133` citations), Substantive Support `1.0000` / Independent Support `0.9556` (`45` items), Unsupported Hypotheses `0.0000` (`0/9`), Expected Abstention Accuracy `1.0000` (`2/2`), Investigation Latency p50 `7901.000 ms` / p95 `14131.150 ms` (`samples=12`), `61,013` tokens, estimated cost `$0.011`.
- **Isolated OpenAI + Causal Trace Analysis (`gpt-4.1-mini` + `text-embedding-3-small`, `dev-v2.0.0`, 16 scenarios):** Detection Precision `1.0000`, Recall `1.0000`, FPR `0.0000`, Detection Time p50 `40487.670 ms` / p95 `40493.730 ms` (`samples=10`), Recovery Time p50 `17.369 ms` / p95 `21.424 ms` (`samples=8`), Root-Cause Top-1 `0.8000` (`8/10`), Retrieval Recall@5 `1.0000`, Citation Validity `1.0000` (`430` citations), Substantive Support `1.0000` / Independent Support `0.9184` (`49` items), Unsupported Hypotheses `0.0000` (`0/9`), Expected Abstention Accuracy `1.0000` (`2/2`), Investigation Latency p50 `9888.500 ms` / p95 `13609.400 ms` (`samples=12`), `65,193` tokens, estimated cost `$0.036`.
- **Frozen Independent Test (`gpt-4.1-mini` + `text-embedding-3-small`, `independent-test-v1.0.0`, 16 disjoint scenarios, seeds `3001..3102`):** Detection Precision `1.0000`, Recall `0.8000` (`8/10`, `S05` auth traffic did not breach detector), FPR `0.0000`, Detection Time p50 `40487.783 ms` / p95 `40494.020 ms` (`samples=8`), Recovery Time p50 `18.035 ms` / p95 `57.585 ms` (`samples=8`), Root-Cause Top-1 `0.3000` (`3/10`, `4` abstentions on detected incidents), Retrieval Recall@5 `0.6562` (vs Vector-only `0.7500`), Citation Validity `1.0000` (`239` citations), Substantive Support `1.0000` / Independent Support `0.9524` (`21` items), Unsupported Hypotheses `0.0000` (`0/4`), Expected Abstention Accuracy `1.0000` (`2/2`), Investigation Latency p50 `10631.000 ms` / p95 `16901.000 ms` (`samples=10`), `30,260` tokens, estimated cost `$0.017`.
