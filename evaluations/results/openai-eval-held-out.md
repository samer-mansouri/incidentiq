# IncidentIQ Evaluation Report

> **Mode Notice:** Real model evaluation run.

## Run Metadata

- **Run ID:** `4eb2d087-021b-4cb2-8122-b03587b1981e`
- **Dataset Version:** `held-out-v2.0.0`
- **Provider Mode:** `openai` (`is_fixture_plumbing_only=False`)
- **Config Hash:** `c0fb8d1728f2deba`
- **Started At:** `2026-12-24T18:51:56.902535Z`
- **Finished At:** `2026-12-24T18:54:11.789041Z`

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
| Retrieval Recall@5 | 1.0000 | 14 |
| Retrieval Precision@5 | 0.4000 | 14 |
| Retrieval MRR | 0.8393 | 14 |
| Citation Validity Rate | n/a (unknown) | 0 citations |
| Substantive Evidence Support Rate | n/a (unknown) | 0 items |
| Unsupported Hypothesis Rate | n/a (unknown) | 0/0 hypotheses |
| Abstention Rate | 0.0000 | 16 scenarios |
| Expected Abstention Accuracy | 0.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 7753.438 ms / 7584.000 ms / 9133.250 ms | samples=16 |
| Generation Input Tokens | 66902 | token_status=`reported` |
| Generation Output Tokens | 6870 | token_status=`reported` |
| Embedding Tokens | 320 | token_status=`reported` |
| Total Tokens | 74092 | token_status=`reported` |
| Generation Cost (USD) | 0.014 USD | cost_status=`estimated` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`estimated` |
| Total Cost (USD) | 0.014 USD | cost_status=`estimated` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 1.0000 | 0.8274 | 14 |
| Hybrid RRF (k=60) | 1.0000 | 0.8393 | 14 |
| Delta (Hybrid - Vector) | 0.0000 | 0.0119 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 2001 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=6d91ecb4-c1a9-4fba-b06d-acf8baf50042) |
| S00 | 2002 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=2f121097-4a6e-49bd-84c8-0abe1a536857) |
| S01 | 2011 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=624c9a0f-c4c9-4b1e-853a-99461d80cacf) |
| S01 | 2012 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=982a1a2d-1ab1-4827-9a1d-ccc541d142eb) |
| S02 | 2021 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=8e92f6ad-1178-4c2e-9003-93de35a3a369) |
| S02 | 2022 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=9262fc5c-566f-4f43-9b87-9c1c77aedccc) |
| S03 | 2031 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=a4e8b280-b19c-45cb-8380-761f58146a56) |
| S03 | 2032 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=07b52b8d-1c51-48a2-8144-2113f97251d4) |
| S04 | 2041 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=484ba155-5273-40d3-aaa9-6598a01d652c) |
| S04 | 2042 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=d134dde9-7668-45e7-941f-ba28521975a3) |
| S05 | 2051 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=0ed663e0-1054-48a7-95f2-d41c7914e2b3) |
| S05 | 2052 | True | True | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=108e981f-289d-435e-9a22-04b597987f52) |
| S09 | 2091 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=d39e1f05-1964-4fc3-882c-df0e8c18cbe6) |
| S09 | 2092 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=88dce9ec-bd3b-4fc7-b020-cebb015d6747) |
| S10 | 2101 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=ae2ef4c8-e1e4-4ed2-a9aa-356d8951aeb5) |
| S10 | 2102 | False | False | pass | openai live worker/ai-engine eval (model=gpt-4o-mini, inv=cbc28567-e5ca-4475-a0da-11e29c5da8ca) |

