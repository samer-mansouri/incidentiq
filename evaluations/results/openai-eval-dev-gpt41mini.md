# IncidentIQ Evaluation Report

> **Mode Notice:** Real model evaluation run.

## Run Metadata

- **Run ID:** `3d43bcc6-0fbd-42a9-adb5-e36cf11e737e`
- **Dataset Version:** `dev-v2.0.0`
- **Provider Mode:** `openai` (`is_fixture_plumbing_only=False`)
- **Config Hash:** `f6279149665f8b77`
- **Started At:** `2026-12-25T14:26:45.758879Z`
- **Finished At:** `2026-12-25T14:44:10.276844Z`

## Detection & Timing Metrics

| Metric | Value | Notes / Sample Count |
| --- | --- | --- |
| Incident Detection Precision | 1.0000 | total=16 |
| Incident Detection Recall | 1.0000 | positives=10 |
| False-Positive Rate | 0.0000 | negatives=6 |
| Detection Time (p50 / p95) | 40487.670 ms / 40493.730 ms | samples=10 |
| Recovery Time (p50 / p95) | 17.369 ms / 21.424 ms | samples=8 |

## Root-Cause, Retrieval & Evidence Quality

| Metric | Value | Denominator |
| --- | --- | --- |
| Root-Cause Top-1 Accuracy | 0.8000 | 10 |
| Root-Cause Recall@3 | 0.8000 | 10 |
| Retrieval Recall@5 | 1.0000 | 14 |
| Retrieval Precision@5 | 0.3857 | 14 |
| Retrieval MRR | 0.7143 | 14 |
| Citation Validity Rate | 1.0000 | 430 citations |
| Substantive Evidence Support Rate | 1.0000 | 49 items |
| Independent Evidence Support Rate | 0.9184 | 49 items |
| Unsupported Hypothesis Rate | 0.0000 | 0/9 hypotheses |
| Abstention Rate | 0.1875 | 16 scenarios |
| Expected Abstention Accuracy | 1.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 8882.000 ms / 9888.500 ms / 13609.400 ms | samples=12 |
| Generation Input Tokens | 57218 | token_status=`unknown` |
| Generation Output Tokens | 7975 | token_status=`unknown` |
| Embedding Tokens | 0 | token_status=`unknown` |
| Total Tokens | 65193 | token_status=`unknown` |
| Generation Cost (USD) | 0.036 USD | cost_status=`unknown` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`unknown` |
| Total Cost (USD) | 0.036 USD | cost_status=`unknown` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 0.9643 | 0.7976 | 14 |
| Hybrid RRF (k=60) | 1.0000 | 0.7143 | 14 |
| Delta (Hybrid - Vector) | 0.0357 | -0.0833 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 1001 | False | False | pass | isolated openai eval (project=3e888847) |
| S00 | 1002 | False | False | pass | isolated openai eval (project=b539aee9) |
| S01 | 1011 | True | True | pass | isolated openai eval (project=be32a021 inv=ed1b3ff6-6e4a-4777-9f64-944f4ef99d08 top1=sim-payment/dependency_outage) |
| S01 | 1012 | True | True | pass | isolated openai eval (project=7d8b0dca inv=d33de732-8063-41b9-8fde-0112192119e5 top1=sim-payment/dependency_outage) |
| S02 | 1021 | True | True | pass | isolated openai eval (project=595353a8 inv=a91aa394-40f0-448d-a87b-c63e30aed7c9 top1=sim-inventory/latency_degradation) |
| S02 | 1022 | True | True | pass | isolated openai eval (project=45707e05 inv=29f57fa0-b646-478b-8c45-a0e8b481d118 top1=sim-inventory/latency_degradation) |
| S03 | 1031 | True | True | pass | isolated openai eval (project=123a07d7 inv=45f9a343-d9da-4579-9c65-ab5e7f6614ee top1=sim-inventory/database_connectivity) |
| S03 | 1032 | True | True | pass | isolated openai eval (project=f57b1c3c inv=ca44c442-3bec-4b8d-9446-1798d2abb534 top1=sim-order/database_connectivity) |
| S04 | 1041 | True | True | pass | isolated openai eval (project=067d8abf inv=fb7dcc38-ead4-4c1b-a768-a0e6aada2ebb top1=sim-inventory/pool_contention) |
| S04 | 1042 | True | True | pass | isolated openai eval (project=db26bd93 inv=86103cad-ebee-48bd-9603-1b0ab8903820 top1=sim-order/pool_contention) |
| S05 | 1051 | True | True | abstained | isolated openai eval (project=ad287813 inv=d47156e2-2544-4f63-8262-f6a8b872be37) |
| S05 | 1052 | True | True | pass | isolated openai eval (project=f624a1f3 inv=fe9ba865-9a1f-4f10-8f91-e39343c83a1c top1=sim-auth/dependency_outage) |
| S09 | 1091 | False | False | pass | isolated openai eval (project=135b9e33) |
| S09 | 1092 | False | False | pass | isolated openai eval (project=67a3bbcb) |
| S10 | 1101 | False | False | abstained | isolated openai eval (project=d5b68573 inv=9cad9496-5055-4977-9b47-48556383b24c) |
| S10 | 1102 | False | False | abstained | isolated openai eval (project=1fdb5154 inv=f1bc5c4f-a96e-419c-9273-5471d327897a) |

