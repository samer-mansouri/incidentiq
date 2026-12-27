# Matched-Comparison Evaluation Harness

The `evaluations/matched` package compares investigation strategies against the same incident and telemetry window so that differences in outcomes reflect strategy capabilities rather than run-to-run variance.

## Strategies

All strategies execute through `POST /internal/v1/investigations/execute` against the same `incident_id` and `input_window`:

- `rules`
- `causal`
- `llm_basic`
- `llm_rag`
- `llm_causal`
- `agent`
- `agent_memory`

## Datasets

Datasets live under `evaluations/datasets/matched/`:

- `dev.json`: 18 cases (seeds `4001-4018`). Only `dev` cases may be written into `platform.incident_memory` (`trust = 'validated'`).
- `validation.json`: 12 cases (seeds `5001-5012`).
- `independent.json`: 84 cases (seeds `6001-6084`), frozen by `independent.manifest.json`.

All three splits have disjoint case IDs, seeds, and fault/load parameter signatures. Each case defines:

- `case_id` (opaque; never sent to the platform)
- `seed`
- `workload` (`target_rps`, `mix`, `baseline_seconds`, `hold_seconds`)
- `faults[]` (`controller`, `container`, `toxiproxy`, `postgres`)
- `changes[]` (deployment/config records and unrelated distractor changes)
- `expected` (`incident`, `causes[{category, service, accepted?}]`, `abstain`)
- `relevant_docs`
- `label_note`
- `difficulty` (`easy`, `medium`, `hard`)

## CLI Usage

```bash
# List cases in a split
python -m evaluations.matched list --split dev

# Run fixture mode (zero cost)
python -m evaluations.matched run \
  --split dev \
  --provider fixture \
  --strategies rules,causal,llm_basic,llm_rag,llm_causal,agent,agent_memory \
  --cases mc-d01,mc-d03 \
  --out evaluations/results/matched/dev-fixture.jsonl

# Run paid evaluation with strict budget cap and overlap (max 2 engine calls at once)
python -m evaluations.matched run \
  --split dev \
  --provider openai \
  --max-usd 2.00 \
  --overlap \
  --out evaluations/results/matched/dev-openai.jsonl

# Resume an interrupted run without double payment
python -m evaluations.matched run \
  --split independent \
  --provider openai \
  --max-usd 5.00 \
  --resume \
  --out evaluations/results/matched/independent-openai.jsonl

# Freeze the independent split, prompts, and engine source files
python -m evaluations.matched freeze

# Score a JSONL results file into summary JSON + factual Markdown report
python -m evaluations.matched score \
  --results evaluations/results/matched/dev-fixture.jsonl \
  --dataset dev \
  --out evaluations/results/matched/dev-fixture.summary.json \
  --md evaluations/results/matched/dev-fixture.summary.md
```

## Environment Variables

All endpoints and credentials come from environment variables (never hard-coded):

| Variable | Purpose |
| --- | --- |
| `PLATFORM_API_URL` | Platform API base URL (default `http://127.0.0.1:4000`) |
| `AI_ENGINE_URL` | AI Engine base URL (default `http://127.0.0.1:5000`) |
| `SIM_CONTROLLER_URL` | Simulation controller URL (default `http://127.0.0.1:4200`) |
| `SIM_GATEWAY_URL` | Simulation gateway URL (default `http://127.0.0.1:4100`) |
| `DATABASE_URL_PLATFORM` | PostgreSQL DSN using the `iq_platform` role |
| `DATABASE_URL_SIMULATION` | PostgreSQL DSN using the `iq_sim` role (restocks the shop before each case, runs the `postgres` injector) |
| `INTERNAL_SERVICE_JWT_SECRET` | HS256 secret used to sign internal engine tokens |
| `JWT_ACCESS_SECRET` | HS256 secret used to sign demo-operator tokens for `sim-controller` |
| `SIM_CONTROLLER_TOKEN` | Optional pre-signed demo-operator bearer token |
| `EVAL_SOURCE_PROJECT_ID` | Template project UUID whose services and active knowledge are cloned per case |
| `EVAL_INGESTION_KEY_FILE` | File updated atomically with the active case project's ingestion key |
| `EVAL_METRICS_DIR` | Directory with the Prometheus target files; their project label follows the current case |
| `EVAL_SOURCE_KEYS_FILE` | File the infrastructure collector reads its source keys from |
| `QDRANT_URL`, `EVAL_QDRANT_COLLECTION` | Vector store and collection that hold the template project's knowledge; its vectors are copied to each case |
| `EVAL_COMPOSE_PROJECT` | Required compose project label checked before every `docker` action |
| `EVAL_CONTAINER_MAP` | JSON object mapping `sim-*` service names to container names |
| `EVAL_SERVICE_FAULT_URLS` | Optional JSON object mapping short service names to `/internal/fault` URLs |
| `TOXIPROXY_URL` | Toxiproxy HTTP API URL (for `order_payment` network fault cases) |

## Reviewed History

`datasets/matched/history.json` holds 14 past incidents, all taken from the dev split and written before any run. Every case project receives them, and only the `agent_memory` strategy can read them. A dev case never receives its own entry. The history covers the same kinds of failure as the evaluated cases, so `agent_memory` measures the benefit of having seen that kind of failure before. The other strategies measure diagnosis without it.

## Freeze, Budget, and Resume Guarantees

- **Freeze manifest:** `evaluations/matched/freeze.py` hashes `independent.json`, knowledge markdown files, and `services/ai-engine/app/**/*.py`. Running `--split independent` fails if any hashed file is missing or modified.
- **Single paid independent run:** A second `openai` run against the same frozen manifest hash is refused unless `--resume` targets the exact same `--out` file.
- **Budget ledger:** `--max-usd` is required when `--provider openai`. Each `(case, strategy)` reserves `max_cost_usd` before dispatch and settles with reported cost (or the full reservation when the outcome is `unknown`). Execution stops cleanly before exceeding the cap.
- **Unknown outcomes:** Timeouts, connection resets, and retryable `5xx`/`408`/`429` responses after dispatch are recorded as `outcome = "unknown"`, kept in denominators, charged their full reservation, and never retried on `--resume`.

## Label Hygiene

Project names, project slugs, source names, external deployment keys, manual incident titles, fingerprints, and change summaries contain no scenario IDs (`S00`-`S17`), fault modes, category names, or case IDs. `evaluations/matched/hygiene.py` scans outgoing payloads before dispatch.

## Fault Injectors and Safety

Every injector implements `start`, `clear`, and `verify_cleared`, registered with `FaultWatchdog` (which clears active handles on case timeout, `SIGTERM`, `SIGINT`, and process exit):

- `controller`: allowlisted `S00`-`S17` scenarios and per-scenario services.
- `container`: invokes `docker` with fixed argument lists (never a shell string), verifies `com.docker.compose.project == EVAL_COMPOSE_PROJECT` before every action, and restores original CPU/memory limits on clear.
- `toxiproxy`: adds/deletes `latency` or `timeout` toxics on allowlisted proxies (`order_payment`, `order_inventory`, `gateway_order`).
- `postgres`: acquires bounded locks or runs bounded slow queries on allowlisted `simulation.*` tables using `DATABASE_URL_SIMULATION` with `statement_timeout`, terminating backends by `application_name` on clear.
- `change records`: validates records against `packages/contracts/schemas/deployment-record.schema.json` and posts to `POST /api/v1/infrastructure/deployments` with `X-Source-Key`.

## Scoring and Statistics

`evaluations/matched/score.py` computes metrics purely from the JSONL results file:

- Top-1 accuracy (category AND service, honoring pre-declared `accepted` alternatives), Top-1 service accuracy, Top-1 category accuracy, Recall@3, Recall@5, and compound coverage.
- Detection precision, recall, false-positive rate, and detection latency (median/p95).
- Abstention correct and incorrect rates.
- Citation validity and share of leading hypotheses whose cited evidence mentions the named service and includes telemetry.
- Retrieval Recall@5 and MRR over `relevant_docs` among `knowledge_chunk` entries.
- Completion rate, tool calls, generations, input/output/embedding/total tokens, total cost, and median/p95 investigation latency.
- Wilson 95% confidence intervals on every `k/n` rate and two-sided exact McNemar tests for paired top-1 comparisons.
- Failed, unknown, and undetected cases remain in denominators and are explicitly listed in both JSON and Markdown outputs.
