# IncidentIQ Evaluation Report

> **Mode Notice:** Real model evaluation run.

## Run Metadata

- **Run ID:** `95827717-2a22-4710-b64e-6a88ca60564a`
- **Dataset Version:** `held-out-v2.0.0`
- **Provider Mode:** `openai` (`is_fixture_plumbing_only=False`)
- **Config Hash:** `e9f2324810972f22`
- **Started At:** `2026-12-25T03:51:58.847699Z`
- **Finished At:** `2026-12-25T04:09:22.016211Z`

## Detection & Timing Metrics

| Metric | Value | Notes / Sample Count |
| --- | --- | --- |
| Incident Detection Precision | 1.0000 | total=16 |
| Incident Detection Recall | 1.0000 | positives=10 |
| False-Positive Rate | 0.0000 | negatives=6 |
| Detection Time (p50 / p95) | 40486.625 ms / 40493.109 ms | samples=10 |
| Recovery Time (p50 / p95) | 6.011 ms / 42.676 ms | samples=10 |

## Root-Cause, Retrieval & Evidence Quality

| Metric | Value | Denominator |
| --- | --- | --- |
| Root-Cause Top-1 Accuracy | 0.3000 | 10 |
| Root-Cause Recall@3 | 0.3000 | 10 |
| Retrieval Recall@5 | 1.0000 | 14 |
| Retrieval Precision@5 | 0.3857 | 14 |
| Retrieval MRR | 0.6726 | 14 |
| Citation Validity Rate | 1.0000 | 204 citations |
| Substantive Evidence Support Rate | 1.0000 | 24 items |
| Independent Evidence Support Rate | 1.0000 | 24 items |
| Unsupported Hypothesis Rate | 0.0000 | 0/7 hypotheses |
| Abstention Rate | 0.3125 | 16 scenarios |
| Expected Abstention Accuracy | 1.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 9427.750 ms / 8925.500 ms / 17119.150 ms | samples=12 |
| Generation Input Tokens | 37867 | token_status=`unknown` |
| Generation Output Tokens | 3687 | token_status=`unknown` |
| Embedding Tokens | 0 | token_status=`unknown` |
| Total Tokens | 41554 | token_status=`unknown` |
| Generation Cost (USD) | 0.008 USD | cost_status=`unknown` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`unknown` |
| Total Cost (USD) | 0.008 USD | cost_status=`unknown` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 0.9643 | 0.7560 | 14 |
| Hybrid RRF (k=60) | 1.0000 | 0.6726 | 14 |
| Delta (Hybrid - Vector) | 0.0357 | -0.0833 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 2001 | False | False | pass | isolated openai eval (project=c3594265) |
| S00 | 2002 | False | False | pass | isolated openai eval (project=a4949d25) |
| S01 | 2011 | True | True | abstained | isolated openai eval (project=cbeee656 inv=2cd3b193-0d70-4f4e-b1b2-3523aca4cca7) |
| S01 | 2012 | True | True | abstained | isolated openai eval (project=5d161747 inv=47dcc7b6-48b8-4096-a174-e8b271059e34) |
| S02 | 2021 | True | True | pass | isolated openai eval (project=3887b67f inv=0a91c481-553c-46ac-ba59-1195d8b3c21a top1=sim-inventory/latency_degradation) |
| S02 | 2022 | True | True | pass | isolated openai eval (project=d02f96bf inv=7ec9892a-3f4a-445c-9e8c-716366cfcb90 top1=sim-gateway/latency_degradation) |
| S03 | 2031 | True | True | abstained | isolated openai eval (project=786546f2 inv=10a90111-fec4-463f-8bcb-f033a8051e63) |
| S03 | 2032 | True | True | pass | isolated openai eval (project=8adfef6b inv=1995f5d8-0037-4158-9ef7-84525857d2fc top1=sim-order/database_query_failure) |
| S04 | 2041 | True | True | pass | isolated openai eval (project=c52cbe08 inv=f4f41c9a-ed0e-40cb-917a-cebbf9cd9cf3 top1=sim-inventory/connection_pool_timeout) |
| S04 | 2042 | True | True | pass | isolated openai eval (project=d20684ab inv=ac765b3a-d375-48d1-86ce-f7694937dc65 top1=sim-order/connection_pool_timeout) |
| S05 | 2051 | True | True | pass | isolated openai eval (project=f6058c70 inv=c7ce5b54-679d-4ad1-8f7c-4afb653c54bf top1=sim-auth/service_failure) |
| S05 | 2052 | True | True | pass | isolated openai eval (project=4de126e4 inv=3357d2b0-6691-4f90-970f-02ee751c7a74 top1=sim-auth/service_failure) |
| S09 | 2091 | False | False | pass | isolated openai eval (project=1901ea7d) |
| S09 | 2092 | False | False | pass | isolated openai eval (project=8001c7f3) |
| S10 | 2101 | False | False | abstained | isolated openai eval (project=d345f9c7 inv=7bdad547-58d2-40be-ac7e-38398f81b620) |
| S10 | 2102 | False | False | abstained | isolated openai eval (project=b7e0e693 inv=72b3308d-7022-4d31-a2df-1e3e2749ee84) |

