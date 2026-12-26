# IncidentIQ Evaluation Report

> **Mode Notice:** Real model evaluation run.

## Run Metadata

- **Run ID:** `a957059c-71bb-4f13-9b90-8e7aa972ae1d`
- **Dataset Version:** `dev-v2.0.0`
- **Provider Mode:** `openai` (`is_fixture_plumbing_only=False`)
- **Config Hash:** `f6279149665f8b77`
- **Started At:** `2026-12-25T14:07:11.501406Z`
- **Finished At:** `2026-12-25T14:25:56.469336Z`

## Detection & Timing Metrics

| Metric | Value | Notes / Sample Count |
| --- | --- | --- |
| Incident Detection Precision | 1.0000 | total=16 |
| Incident Detection Recall | 1.0000 | positives=10 |
| False-Positive Rate | 0.0000 | negatives=6 |
| Detection Time (p50 / p95) | 40487.923 ms / 40493.724 ms | samples=10 |
| Recovery Time (p50 / p95) | 19.223 ms / 23.492 ms | samples=8 |

## Root-Cause, Retrieval & Evidence Quality

| Metric | Value | Denominator |
| --- | --- | --- |
| Root-Cause Top-1 Accuracy | 0.4000 | 10 |
| Root-Cause Recall@3 | 0.4000 | 10 |
| Retrieval Recall@5 | 1.0000 | 14 |
| Retrieval Precision@5 | 0.3857 | 14 |
| Retrieval MRR | 0.7143 | 14 |
| Citation Validity Rate | 1.0000 | 133 citations |
| Substantive Evidence Support Rate | 1.0000 | 45 items |
| Independent Evidence Support Rate | 0.9556 | 45 items |
| Unsupported Hypothesis Rate | 0.0000 | 0/9 hypotheses |
| Abstention Rate | 0.1875 | 16 scenarios |
| Expected Abstention Accuracy | 1.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 7599.750 ms / 7901.000 ms / 14131.150 ms | samples=12 |
| Generation Input Tokens | 57163 | token_status=`unknown` |
| Generation Output Tokens | 3850 | token_status=`unknown` |
| Embedding Tokens | 0 | token_status=`unknown` |
| Total Tokens | 61013 | token_status=`unknown` |
| Generation Cost (USD) | 0.011 USD | cost_status=`unknown` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`unknown` |
| Total Cost (USD) | 0.011 USD | cost_status=`unknown` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 0.9643 | 0.7976 | 14 |
| Hybrid RRF (k=60) | 1.0000 | 0.7143 | 14 |
| Delta (Hybrid - Vector) | 0.0357 | -0.0833 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 1001 | False | False | pass | isolated openai eval (project=5b2cf094) |
| S00 | 1002 | False | False | pass | isolated openai eval (project=ec891698) |
| S01 | 1011 | True | True | pass | isolated openai eval (project=31a428bd inv=74e2bd19-6166-4198-aa43-a6a7196cd4eb top1=sim-payment/auth_failure) |
| S01 | 1012 | True | True | abstained | isolated openai eval (project=7bc4bb0d inv=4f09d2c7-3117-44e5-9246-a8e52f9b1558) |
| S02 | 1021 | True | True | pass | isolated openai eval (project=779a64ff inv=d671f3f5-8f84-4e79-ac78-08d3ed6a504f top1=sim-inventory/latency_degradation) |
| S02 | 1022 | True | True | pass | isolated openai eval (project=bb70770f inv=714148fb-e134-44a9-8357-0df2d7530dba top1=sim-inventory/latency_degradation) |
| S03 | 1031 | True | True | pass | isolated openai eval (project=b0ce21e3 inv=eca39a9f-f38d-4f86-9985-ac418936e6b7 top1=sim-inventory/database_connectivity) |
| S03 | 1032 | True | True | pass | isolated openai eval (project=c3168e98 inv=7b29b868-e8c9-4299-b597-ebce579cf9fd top1=sim-order/dependency_outage) |
| S04 | 1041 | True | True | pass | isolated openai eval (project=0c5df3ad inv=f30a7c83-89ac-4a5d-8f06-668575a46db0 top1=sim-inventory/dependency_outage) |
| S04 | 1042 | True | True | pass | isolated openai eval (project=66d3bd37 inv=7db52f74-9c8e-4955-8b49-37de9d582b04 top1=sim-order/pool_contention) |
| S05 | 1051 | True | True | pass | isolated openai eval (project=05669026 inv=ede2ba95-4b2b-4b99-8f4f-116f736d143a top1=sim-auth/dependency_outage) |
| S05 | 1052 | True | True | pass | isolated openai eval (project=5783d90f inv=ef572d2a-f08d-406b-b14a-e17861c729a1 top1=sim-auth/dependency_outage) |
| S09 | 1091 | False | False | pass | isolated openai eval (project=a8a4f6c6) |
| S09 | 1092 | False | False | pass | isolated openai eval (project=3ddeefc6) |
| S10 | 1101 | False | False | abstained | isolated openai eval (project=3be8b2bf inv=2644169c-e1c3-4334-bb0e-ae3fb51438bf) |
| S10 | 1102 | False | False | abstained | isolated openai eval (project=47217066 inv=ed6d9e2a-a7e3-4b96-84c5-a42033294718) |

