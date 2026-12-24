# IncidentIQ Evaluation Report

> **Mode Notice:** Fixture-mode plumbing verification only; NOT model accuracy.

## Run Metadata

- **Run ID:** `2a12c4c1-5bf6-495b-80ac-736e8a37c442`
- **Dataset Version:** `dev-v2.0.0`
- **Provider Mode:** `fixture` (`is_fixture_plumbing_only=True`)
- **Config Hash:** `347e5235f23b2121`
- **Started At:** `2026-12-24T18:30:38.137946Z`
- **Finished At:** `2026-12-24T18:30:38.358507Z`

## Detection & Timing Metrics

| Metric | Value | Notes / Sample Count |
| --- | --- | --- |
| Incident Detection Precision | 1.0000 | total=16 |
| Incident Detection Recall | 1.0000 | positives=10 |
| False-Positive Rate | 0.0000 | negatives=6 |
| Detection Time (p50 / p95) | 1200.000 ms / 1200.000 ms | samples=10 |
| Recovery Time (p50 / p95) | 60000.000 ms / 60000.000 ms | samples=10 |

## Root-Cause, Retrieval & Evidence Quality

| Metric | Value | Denominator |
| --- | --- | --- |
| Root-Cause Top-1 Accuracy | 0.0000 | 10 |
| Root-Cause Recall@3 | 0.0000 | 10 |
| Retrieval Recall@5 | 0.9643 | 14 |
| Retrieval Precision@5 | 0.4143 | 14 |
| Retrieval MRR | 0.8571 | 14 |
| Citation Validity Rate | 1.0000 | 28 citations |
| Substantive Evidence Support Rate | 1.0000 | 28 items |
| Unsupported Hypothesis Rate | 0.0000 | 0/14 hypotheses |
| Abstention Rate | 0.1250 | 16 scenarios |
| Expected Abstention Accuracy | 1.0000 | 2 expected |

## Latency, Token Usage & Cost Accounting

| Metric | Value | Status / Details |
| --- | --- | --- |
| Investigation Latency (mean / p50 / p95) | 0.126 ms / 0.124 ms / 0.164 ms | samples=16 |
| Generation Input Tokens | 0 | token_status=`fixture_zero_tokens` |
| Generation Output Tokens | 0 | token_status=`fixture_zero_tokens` |
| Embedding Tokens | 0 | token_status=`fixture_zero_tokens` |
| Total Tokens | 0 | token_status=`fixture_zero_tokens` |
| Generation Cost (USD) | 0.000 USD | cost_status=`fixture_zero_cost` |
| Embedding Cost (USD) | 0.000 USD | cost_status=`fixture_zero_cost` |
| Total Cost (USD) | 0.000 USD | cost_status=`fixture_zero_cost` |

## Vector-Only vs Hybrid RRF Retrieval Comparison

| Retriever | Recall@K | MRR | Queries |
| --- | --- | --- | --- |
| Vector-only | 0.9405 | 0.8214 | 14 |
| Hybrid RRF (k=60) | 0.9643 | 0.8571 | 14 |
| Delta (Hybrid - Vector) | 0.0238 | 0.0357 | - |

## Scenario Outcomes

| Scenario | Seed | Expected Incident | Detected Incident | Outcome | Notes |
| --- | --- | --- | --- | --- | --- |
| S00 | 1001 | False | False | pass | fixture-mode plumbing verification only (not model accuracy) |
| S00 | 1002 | False | False | pass | fixture-mode plumbing verification only (not model accuracy) |
| S01 | 1011 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S01 | 1012 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S02 | 1021 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S02 | 1022 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S03 | 1031 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S03 | 1032 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S04 | 1041 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S04 | 1042 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S05 | 1051 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S05 | 1052 | True | True | pass | fixture-mode plumbing verification only (not model accuracy) |
| S09 | 1091 | False | False | pass | fixture-mode plumbing verification only (not model accuracy) |
| S09 | 1092 | False | False | pass | fixture-mode plumbing verification only (not model accuracy) |
| S10 | 1101 | False | False | abstained | fixture-mode plumbing verification only (not model accuracy) |
| S10 | 1102 | False | False | abstained | fixture-mode plumbing verification only (not model accuracy) |

