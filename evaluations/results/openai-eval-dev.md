# IncidentIQ Evaluation Report

> **Mode Notice:** Real model evaluation run.

## Run Metadata

- **Run ID:** `f9011012-6062-42d7-b85b-92e9e36235c3`
- **Dataset Version:** `dev-v2.0.0`
- **Provider Mode:** `openai` (`is_fixture_plumbing_only=False`)
- **Config Hash:** `ce56c97c3261bddb`
- **Started At:** `2026-12-24T18:49:07.094111Z`
- **Finished At:** `2026-12-24T18:51:56.692408Z`

## Detection & Timing Metrics

| Metric | Value | Notes / Sample Count |
| --- | --- | --- |
| Incident Detection Precision | 1.0000 | total=16 |
| Incident Detection Recall | 1.0000 | positives=10 |
| False-Positive Rate | 0.0000 | negatives=6 |
| Detection Time (p50 / p95) | n/a (unknown) / n/a (unknown) | samples=0 |
| Recovery Time (p50 / p95) | n/a (unknown) / n/a (unknown) | samples=0 |

## Root-Cause, Retrieval & Evidence Quality

| Metric | Value | Denominator |
| --- | --- | --- |
| Root-Cause Top-1 Accuracy | 0.0000 | 10 |
| Root-Cause Recall@3 | 0.0000 | 10 |
| Retrieval Recall@5 | 0.9643 | 14 |
| Retrieval Precision@5 | 0.4143 | 14 |
| Retrieval MRR | 0.8571 | 14 |
| Citation Validity Rate | n/a (unknown) | 0 citations |
| Substantive Evidence Support Rate | n/a (unknown) | 0 items |
| Unsupported Hypothesis Rate | n/a (unknown) | 0/0 hypotheses |
| Abstention Rate | 0.0000 | 16 scenarios |
| Expected Abstention Accuracy | 0.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 9848.250 ms / 10089.500 ms / 13669.000 ms | samples=16 |
| Generation Input Tokens | 82591 | token_status=`reported` |
| Generation Output Tokens | 8304 | token_status=`reported` |
| Embedding Tokens | 324 | token_status=`reported` |
| Total Tokens | 91219 | token_status=`reported` |
| Generation Cost (USD) | 0.017 USD | cost_status=`estimated` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`estimated` |
| Total Cost (USD) | 0.017 USD | cost_status=`estimated` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 0.9405 | 0.8214 | 14 |
| Hybrid RRF (k=60) | 0.9643 | 0.8571 | 14 |
| Delta (Hybrid - Vector) | 0.0238 | 0.0357 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 1001 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=17a75443-54ed-4839-8f0b-158564b1f103) |
| S00 | 1002 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=406ec9bd-6aec-4563-8306-25ef9b65b336) |
| S01 | 1011 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=add24cd0-31f4-4595-92a0-6217a6b0f903) |
| S01 | 1012 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=f7cf334d-d28f-4f24-acac-e46eafdd5bbf) |
| S02 | 1021 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=14a49120-bcc1-48bc-bb60-bda1dfd1f58a) |
| S02 | 1022 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=d09e02f3-d1b0-434f-8bdc-d50e97e287dc) |
| S03 | 1031 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=787f843f-0d3e-4c8e-99f3-7de8491b784c) |
| S03 | 1032 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=709e753e-3c46-412d-a7c6-6d161319512b) |
| S04 | 1041 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=7622ae8a-4219-4b01-aaaf-42061ecb7092) |
| S04 | 1042 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=bd144374-6349-4b87-9a31-93753e3a03a0) |
| S05 | 1051 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=22d117a3-1274-4d58-810e-88b75c32f505) |
| S05 | 1052 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=1e9ad14c-3e8a-496c-bebd-fa18531b3699) |
| S09 | 1091 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=5e3a0f45-19cb-4d45-8d71-bd9bd5dd1633) |
| S09 | 1092 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=5e4b9988-2087-48b1-9e67-b9c97874bd91) |
| S10 | 1101 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=af4152f8-136b-480b-b3a3-221b07e1db38) |
| S10 | 1102 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=ce9f19e2-4fca-4ad7-a6ee-e24ea842848d) |

