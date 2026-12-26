# IncidentIQ Evaluation Report

> **Mode Notice:** Real model evaluation run.

## Run Metadata

- **Run ID:** `ff9690dd-67da-4030-8548-b8acfc05cd5e`
- **Dataset Version:** `independent-test-v1.0.0`
- **Provider Mode:** `openai` (`is_fixture_plumbing_only=False`)
- **Config Hash:** `30939cc29c847d4d`
- **Started At:** `2026-12-25T14:44:20.065651Z`
- **Finished At:** `2026-12-25T15:01:57.780381Z`

## Detection & Timing Metrics

| Metric | Value | Notes / Sample Count |
| --- | --- | --- |
| Incident Detection Precision | 1.0000 | total=16 |
| Incident Detection Recall | 0.8000 | positives=10 |
| False-Positive Rate | 0.0000 | negatives=6 |
| Detection Time (p50 / p95) | 40487.783 ms / 40494.020 ms | samples=8 |
| Recovery Time (p50 / p95) | 18.035 ms / 57.585 ms | samples=8 |

## Root-Cause, Retrieval & Evidence Quality

| Metric | Value | Denominator |
| --- | --- | --- |
| Root-Cause Top-1 Accuracy | 0.3000 | 10 |
| Root-Cause Recall@3 | 0.3000 | 10 |
| Retrieval Recall@5 | 0.6562 | 16 |
| Retrieval Precision@5 | 0.2125 | 16 |
| Retrieval MRR | 0.6406 | 16 |
| Citation Validity Rate | 1.0000 | 239 citations |
| Substantive Evidence Support Rate | 1.0000 | 21 items |
| Independent Evidence Support Rate | 0.9524 | 21 items |
| Unsupported Hypothesis Rate | 0.0000 | 0/4 hypotheses |
| Abstention Rate | 0.3750 | 16 scenarios |
| Expected Abstention Accuracy | 1.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 9733.800 ms / 10631.000 ms / 16901.000 ms | samples=10 |
| Generation Input Tokens | 26508 | token_status=`unknown` |
| Generation Output Tokens | 3752 | token_status=`unknown` |
| Embedding Tokens | 0 | token_status=`unknown` |
| Total Tokens | 30260 | token_status=`unknown` |
| Generation Cost (USD) | 0.017 USD | cost_status=`unknown` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`unknown` |
| Total Cost (USD) | 0.017 USD | cost_status=`unknown` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 0.7500 | 0.7125 | 16 |
| Hybrid RRF (k=60) | 0.6562 | 0.6406 | 16 |
| Delta (Hybrid - Vector) | -0.0938 | -0.0719 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 3001 | False | False | pass | isolated openai eval (project=16f1fa6e) |
| S00 | 3002 | False | False | pass | isolated openai eval (project=824a4977) |
| S01 | 3011 | True | True | abstained | isolated openai eval (project=3abd0083 inv=fc0b36fb-aa7d-47f7-972b-7bdd613d4f16) |
| S01 | 3012 | True | True | pass | isolated openai eval (project=ea02a024 inv=5f201ef5-7ad9-4f9e-b01f-5b2a194a6117 top1=sim-payment/dependency_outage) |
| S02 | 3021 | True | True | pass | isolated openai eval (project=a44ba7fb inv=991e3d6f-3925-4993-b124-e2ec84aef963 top1=sim-inventory/latency_degradation) |
| S02 | 3022 | True | True | pass | isolated openai eval (project=24c68143 inv=84dee027-3cfe-49a2-83b5-f6b4b3a6f7f7 top1=sim-inventory/latency_degradation) |
| S03 | 3031 | True | True | abstained | isolated openai eval (project=dffe82ac inv=6b49f18c-4b5d-491a-8704-8ea069fd0cc4) |
| S03 | 3032 | True | True | abstained | isolated openai eval (project=2ab6ef64 inv=2391e46d-6a5f-4e7d-ba2d-8b7b3cc2b2b6) |
| S04 | 3041 | True | True | pass | isolated openai eval (project=121f9886 inv=f62b8c34-dc4c-42dc-b825-5d966e957602 top1=sim-inventory/dependency_outage) |
| S04 | 3042 | True | True | abstained | isolated openai eval (project=fc01dceb inv=c723d802-2933-4c90-9422-0fdddf9a120a) |
| S05 | 3051 | True | False | mismatch | isolated openai eval (project=a5f9a9e0) |
| S05 | 3052 | True | False | mismatch | isolated openai eval (project=98921337) |
| S09 | 3091 | False | False | pass | isolated openai eval (project=20d34618) |
| S09 | 3092 | False | False | pass | isolated openai eval (project=dd50d920) |
| S10 | 3101 | False | False | abstained | isolated openai eval (project=ed555a45 inv=6d0699dc-7715-4db3-a657-cbfa21b4f51e) |
| S10 | 3102 | False | False | abstained | isolated openai eval (project=1c7feb2d inv=d2dbeb39-4eda-4ccc-b61e-e75ccb0fdf47) |

