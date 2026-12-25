# IncidentIQ Evaluation Report

> **Mode Notice:** Real model evaluation run.

## Run Metadata

- **Run ID:** `6398bc7a-2c5e-47b5-b92f-ac902973c084`
- **Dataset Version:** `dev-v2.0.0`
- **Provider Mode:** `openai` (`is_fixture_plumbing_only=False`)
- **Config Hash:** `f6279149665f8b77`
- **Started At:** `2026-12-25T03:33:58.348753Z`
- **Finished At:** `2026-12-25T03:51:58.455716Z`

## Detection & Timing Metrics

| Metric | Value | Notes / Sample Count |
| --- | --- | --- |
| Incident Detection Precision | 1.0000 | total=16 |
| Incident Detection Recall | 1.0000 | positives=10 |
| False-Positive Rate | 0.0000 | negatives=6 |
| Detection Time (p50 / p95) | 40485.045 ms / 40488.227 ms | samples=10 |
| Recovery Time (p50 / p95) | 8.229 ms / 19.017 ms | samples=10 |

## Root-Cause, Retrieval & Evidence Quality

| Metric | Value | Denominator |
| --- | --- | --- |
| Root-Cause Top-1 Accuracy | 0.2000 | 10 |
| Root-Cause Recall@3 | 0.2000 | 10 |
| Retrieval Recall@5 | 1.0000 | 14 |
| Retrieval Precision@5 | 0.3857 | 14 |
| Retrieval MRR | 0.7143 | 14 |
| Citation Validity Rate | 1.0000 | 226 citations |
| Substantive Evidence Support Rate | 1.0000 | 47 items |
| Independent Evidence Support Rate | 1.0000 | 47 items |
| Unsupported Hypothesis Rate | 0.0000 | 0/7 hypotheses |
| Abstention Rate | 0.3125 | 16 scenarios |
| Expected Abstention Accuracy | 1.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 9557.833 ms / 10128.000 ms / 16430.150 ms | samples=12 |
| Generation Input Tokens | 37347 | token_status=`unknown` |
| Generation Output Tokens | 4208 | token_status=`unknown` |
| Embedding Tokens | 0 | token_status=`unknown` |
| Total Tokens | 41555 | token_status=`unknown` |
| Generation Cost (USD) | 0.008 USD | cost_status=`unknown` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`unknown` |
| Total Cost (USD) | 0.008 USD | cost_status=`unknown` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 0.9643 | 0.7976 | 14 |
| Hybrid RRF (k=60) | 1.0000 | 0.7143 | 14 |
| Delta (Hybrid - Vector) | 0.0357 | -0.0833 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 1001 | False | False | pass | isolated openai eval (project=e0e42816) |
| S00 | 1002 | False | False | pass | isolated openai eval (project=9dd1af5e) |
| S01 | 1011 | True | True | abstained | isolated openai eval (project=a143cd7b inv=0c704094-234e-401c-8d05-0c7040ef8fc6) |
| S01 | 1012 | True | True | abstained | isolated openai eval (project=637147b5 inv=581d063c-19b7-4d48-b6e0-4d2f3ab4a1b1) |
| S02 | 1021 | True | True | pass | isolated openai eval (project=9145d06c inv=fb19a308-0b2c-445e-ad0a-9985df6a6bc4 top1=sim-order/latency_degradation) |
| S02 | 1022 | True | True | pass | isolated openai eval (project=2db482d8 inv=5a760f97-30fa-460b-9538-2f24ae677d49 top1=sim-gateway/latency_degradation) |
| S03 | 1031 | True | True | pass | isolated openai eval (project=a655e097 inv=9cab32e9-4385-4c1e-963a-1fc0eab9765d top1=sim-inventory/inventory_failure) |
| S03 | 1032 | True | True | pass | isolated openai eval (project=6f1ccf27 inv=1a192263-e4e5-4108-8b1e-b71df508fb49 top1=sim-order/database_query_failure) |
| S04 | 1041 | True | True | abstained | isolated openai eval (project=bd623b09 inv=da74e973-caf4-42b3-a80f-def01ff13d88) |
| S04 | 1042 | True | True | pass | isolated openai eval (project=df1b1142 inv=7493648f-0ce7-4816-a22f-feb2e157e2e7 top1=sim-order/connection_pool_timeout) |
| S05 | 1051 | True | True | pass | isolated openai eval (project=9d3dd309 inv=4dd3ff9a-6e40-446b-834c-fab4fcebb4a3 top1=sim-auth/service_failure) |
| S05 | 1052 | True | True | pass | isolated openai eval (project=a67781ea inv=a0acfcbd-6ed7-41d0-a347-755a8ad2d7ee top1=sim-auth/auth_cache_issue) |
| S09 | 1091 | False | False | pass | isolated openai eval (project=fde414e9) |
| S09 | 1092 | False | False | pass | isolated openai eval (project=9eaccd1b) |
| S10 | 1101 | False | False | abstained | isolated openai eval (project=63ee6b9f inv=2e0d5468-8ef9-4a27-bfd0-39ebcb22fc70) |
| S10 | 1102 | False | False | abstained | isolated openai eval (project=4458ab19 inv=ce0886a2-78d6-46d7-9b3a-e9fdee082f31) |

