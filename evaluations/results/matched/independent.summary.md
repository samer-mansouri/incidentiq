# Matched Evaluation Report: matched-independent

- **Dataset:** `matched-independent-v1.0.0` (split `independent`, cases `84`)
- **Created at:** `2026-12-27T03:07:11.137372Z`

## Detection

- Precision: 63/63 (1.000, 95% CI [0.943, 1.000])
- Recall: 63/68 (0.926, 95% CI [0.839, 0.968])
- False-positive rate: 0/16 (0.000, 95% CI [0.000, 0.194])
- Detection latency median / p95: 29999.936 ms / 59999.923 ms (samples=63)
- Undetected positive cases: mc-i055, mc-i058, mc-i072, mc-i073, mc-i074

## Strategy Comparison

| Strategy | Cases | Top-1 (cat+svc) | Top-1 Service | Top-1 Category | R@3 | R@5 | Compound Cov | Abstain OK | Abstain Err | Citation Valid | Lead Telemetry | Ret R@5 / MRR | Complete | Cost USD | Latency p50/p95 ms |
| --- | ---: | --- | --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | --- | ---: | --- |
| `rules` | 84 | 11/68 (0.162, 95% CI [0.093, 0.267]) | 41/68 (0.603, 95% CI [0.484, 0.711]) | 23/68 (0.338, 95% CI [0.237, 0.457]) | 20/68 (0.294, 95% CI [0.199, 0.411]) | 20/68 (0.294, 95% CI [0.199, 0.411]) | 0.000 | 16/16 (1.000, 95% CI [0.806, 1.000]) | 5/68 (0.074, 95% CI [0.032, 0.161]) | 450/450 (1.000, 95% CI [0.992, 1.000]) | 63/63 (1.000, 95% CI [0.943, 1.000]) | 0.000 / 0.000 | 84/84 (1.000, 95% CI [0.956, 1.000]) | $0.0000 | 105.893 / 189.901 |
| `causal` | 84 | 59/68 (0.868, 95% CI [0.767, 0.929]) | 62/68 (0.912, 95% CI [0.821, 0.959]) | 61/68 (0.897, 95% CI [0.802, 0.949]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 1.000 | 16/16 (1.000, 95% CI [0.806, 1.000]) | 3/68 (0.044, 95% CI [0.015, 0.122]) | 646/646 (1.000, 95% CI [0.994, 1.000]) | 49/65 (0.754, 95% CI [0.637, 0.842]) | 0.000 / 0.000 | 84/84 (1.000, 95% CI [0.956, 1.000]) | $0.0000 | 204.029 / 353.448 |
| `llm_basic` | 84 | 34/68 (0.500, 95% CI [0.384, 0.616]) | 46/68 (0.676, 95% CI [0.558, 0.776]) | 46/68 (0.676, 95% CI [0.558, 0.776]) | 43/68 (0.632, 95% CI [0.514, 0.737]) | 43/68 (0.632, 95% CI [0.514, 0.737]) | 0.333 | 16/16 (1.000, 95% CI [0.806, 1.000]) | 4/68 (0.059, 95% CI [0.023, 0.142]) | 1311/1311 (1.000, 95% CI [0.997, 1.000]) | 57/64 (0.891, 95% CI [0.791, 0.946]) | 0.000 / 0.000 | 84/84 (1.000, 95% CI [0.956, 1.000]) | $0.1459 | 8206.058 / 12330.202 |
| `llm_rag` | 84 | 33/68 (0.485, 95% CI [0.371, 0.602]) | 51/68 (0.750, 95% CI [0.636, 0.838]) | 44/68 (0.647, 95% CI [0.528, 0.750]) | 38/68 (0.559, 95% CI [0.441, 0.671]) | 38/68 (0.559, 95% CI [0.441, 0.671]) | 0.000 | 16/16 (1.000, 95% CI [0.806, 1.000]) | 4/68 (0.059, 95% CI [0.023, 0.142]) | 1590/1590 (1.000, 95% CI [0.998, 1.000]) | 58/64 (0.906, 95% CI [0.810, 0.956]) | 0.427 / 0.458 | 84/84 (1.000, 95% CI [0.956, 1.000]) | $0.1787 | 10052.079 / 13991.926 |
| `llm_causal` | 84 | 59/68 (0.868, 95% CI [0.767, 0.929]) | 62/68 (0.912, 95% CI [0.821, 0.959]) | 61/68 (0.897, 95% CI [0.802, 0.949]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 1.000 | 16/16 (1.000, 95% CI [0.806, 1.000]) | 3/68 (0.044, 95% CI [0.015, 0.122]) | 1534/1534 (1.000, 95% CI [0.998, 1.000]) | 63/65 (0.969, 95% CI [0.895, 0.992]) | 0.000 / 0.000 | 84/84 (1.000, 95% CI [0.956, 1.000]) | $0.1754 | 8656.340 / 12433.353 |
| `agent` | 84 | 59/68 (0.868, 95% CI [0.767, 0.929]) | 62/68 (0.912, 95% CI [0.821, 0.959]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 1.000 | 16/16 (1.000, 95% CI [0.806, 1.000]) | 4/68 (0.059, 95% CI [0.023, 0.142]) | 2101/2101 (1.000, 95% CI [0.998, 1.000]) | 64/64 (1.000, 95% CI [0.943, 1.000]) | 0.601 / 0.700 | 84/84 (1.000, 95% CI [0.956, 1.000]) | $0.4778 | 17822.167 / 28791.707 |
| `agent_memory` | 84 | 56/68 (0.824, 95% CI [0.716, 0.896]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 57/68 (0.838, 95% CI [0.733, 0.907]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 60/68 (0.882, 95% CI [0.785, 0.939]) | 1.000 | 16/16 (1.000, 95% CI [0.806, 1.000]) | 4/68 (0.059, 95% CI [0.023, 0.142]) | 2211/2211 (1.000, 95% CI [0.998, 1.000]) | 63/63 (1.000, 95% CI [0.943, 1.000]) | 0.548 / 0.684 | 83/84 (0.988, 95% CI [0.936, 0.998]) | $0.5538 | 19207.010 / 36031.495 |

## Resource Usage

| Strategy | Tool Calls | Generations | Input Tokens | Output Tokens | Embedding Tokens | Total Tokens | Cost Complete |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `rules` | 252 | 0 | 0 | 0 | 0 | 0 | True |
| `causal` | 588 | 0 | 0 | 0 | 0 | 0 | True |
| `llm_basic` | 252 | 64 | 145478 | 54790 | 0 | 200268 | True |
| `llm_rag` | 252 | 64 | 192296 | 63579 | 1557 | 255875 | True |
| `llm_causal` | 588 | 65 | 212400 | 56555 | 0 | 268955 | True |
| `agent` | 1005 | 140 | 743504 | 112730 | 2441 | 856234 | True |
| `agent_memory` | 1002 | 143 | 748354 | 124051 | 1892 | 872405 | False |

## Paired Top-1 Comparisons (Exact McNemar)

| Strategy A | Strategy B | Paired | A only (b) | B only (c) | Exact p | Observed direction |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `rules` | `causal` | 68 | 1 | 49 | 0.0000 | causal ahead (49 vs 1); rules worse (1 vs 49) |
| `rules` | `llm_basic` | 68 | 3 | 26 | 0.0000 | llm_basic ahead (26 vs 3); rules worse (3 vs 26) |
| `rules` | `llm_rag` | 68 | 2 | 24 | 0.0000 | llm_rag ahead (24 vs 2); rules worse (2 vs 24) |
| `rules` | `llm_causal` | 68 | 1 | 49 | 0.0000 | llm_causal ahead (49 vs 1); rules worse (1 vs 49) |
| `rules` | `agent` | 68 | 1 | 49 | 0.0000 | agent ahead (49 vs 1); rules worse (1 vs 49) |
| `rules` | `agent_memory` | 68 | 1 | 46 | 0.0000 | agent_memory ahead (46 vs 1); rules worse (1 vs 46) |
| `causal` | `llm_basic` | 68 | 26 | 1 | 0.0000 | causal ahead (26 vs 1); llm_basic worse (1 vs 26) |
| `causal` | `llm_rag` | 68 | 27 | 1 | 0.0000 | causal ahead (27 vs 1); llm_rag worse (1 vs 27) |
| `causal` | `llm_causal` | 68 | 0 | 0 | 1.0000 | tied (0 vs 0) |
| `causal` | `agent` | 68 | 0 | 0 | 1.0000 | tied (0 vs 0) |
| `causal` | `agent_memory` | 68 | 4 | 1 | 0.3750 | causal ahead (4 vs 1); agent_memory worse (1 vs 4) |
| `llm_basic` | `llm_rag` | 68 | 2 | 1 | 1.0000 | llm_basic ahead (2 vs 1); llm_rag worse (1 vs 2) |
| `llm_basic` | `llm_causal` | 68 | 1 | 26 | 0.0000 | llm_causal ahead (26 vs 1); llm_basic worse (1 vs 26) |
| `llm_basic` | `agent` | 68 | 1 | 26 | 0.0000 | agent ahead (26 vs 1); llm_basic worse (1 vs 26) |
| `llm_basic` | `agent_memory` | 68 | 2 | 24 | 0.0000 | agent_memory ahead (24 vs 2); llm_basic worse (2 vs 24) |
| `llm_rag` | `llm_causal` | 68 | 1 | 27 | 0.0000 | llm_causal ahead (27 vs 1); llm_rag worse (1 vs 27) |
| `llm_rag` | `agent` | 68 | 1 | 27 | 0.0000 | agent ahead (27 vs 1); llm_rag worse (1 vs 27) |
| `llm_rag` | `agent_memory` | 68 | 1 | 24 | 0.0000 | agent_memory ahead (24 vs 1); llm_rag worse (1 vs 24) |
| `llm_causal` | `agent` | 68 | 0 | 0 | 1.0000 | tied (0 vs 0) |
| `llm_causal` | `agent_memory` | 68 | 4 | 1 | 0.3750 | llm_causal ahead (4 vs 1); agent_memory worse (1 vs 4) |
| `agent` | `agent_memory` | 68 | 4 | 1 | 0.3750 | agent ahead (4 vs 1); agent_memory worse (1 vs 4) |

## Failed, Unknown, and Undetected Cases

- `rules`: failed=none, unknown=none, undetected=['mc-i055', 'mc-i058', 'mc-i072', 'mc-i073', 'mc-i074']
- `causal`: failed=none, unknown=none, undetected=['mc-i055', 'mc-i058', 'mc-i072', 'mc-i073', 'mc-i074']
- `llm_basic`: failed=none, unknown=none, undetected=['mc-i055', 'mc-i058', 'mc-i072', 'mc-i073', 'mc-i074']
- `llm_rag`: failed=none, unknown=none, undetected=['mc-i055', 'mc-i058', 'mc-i072', 'mc-i073', 'mc-i074']
- `llm_causal`: failed=none, unknown=none, undetected=['mc-i055', 'mc-i058', 'mc-i072', 'mc-i073', 'mc-i074']
- `agent`: failed=none, unknown=none, undetected=['mc-i055', 'mc-i058', 'mc-i072', 'mc-i073', 'mc-i074']
- `agent_memory`: failed=none, unknown=['mc-i070'], undetected=['mc-i055', 'mc-i058', 'mc-i072', 'mc-i073', 'mc-i074']

## Breakdown by Difficulty

- `rules`: easy=1/10 (0.100, 95% CI [0.018, 0.404]); hard=10/34 (0.294, 95% CI [0.168, 0.462]); medium=0/24 (0.000, 95% CI [0.000, 0.138])
- `causal`: easy=10/10 (1.000, 95% CI [0.722, 1.000]); hard=28/34 (0.824, 95% CI [0.665, 0.917]); medium=21/24 (0.875, 95% CI [0.690, 0.957])
- `llm_basic`: easy=8/10 (0.800, 95% CI [0.490, 0.943]); hard=16/34 (0.471, 95% CI [0.315, 0.633]); medium=10/24 (0.417, 95% CI [0.245, 0.612])
- `llm_rag`: easy=8/10 (0.800, 95% CI [0.490, 0.943]); hard=15/34 (0.441, 95% CI [0.289, 0.605]); medium=10/24 (0.417, 95% CI [0.245, 0.612])
- `llm_causal`: easy=10/10 (1.000, 95% CI [0.722, 1.000]); hard=28/34 (0.824, 95% CI [0.665, 0.917]); medium=21/24 (0.875, 95% CI [0.690, 0.957])
- `agent`: easy=10/10 (1.000, 95% CI [0.722, 1.000]); hard=28/34 (0.824, 95% CI [0.665, 0.917]); medium=21/24 (0.875, 95% CI [0.690, 0.957])
- `agent_memory`: easy=10/10 (1.000, 95% CI [0.722, 1.000]); hard=27/34 (0.794, 95% CI [0.632, 0.897]); medium=19/24 (0.792, 95% CI [0.595, 0.908])

## Breakdown by Category

- `rules`: bad_release=0/3 (0.000, 95% CI [0.000, 0.561]); cache_failure=0/4 (0.000, 95% CI [0.000, 0.490]); config_regression=0/3 (0.000, 95% CI [0.000, 0.561]); cpu_pressure=0/5 (0.000, 95% CI [0.000, 0.434]); database_connectivity=0/5 (0.000, 95% CI [0.000, 0.434]); database_deadlock=0/5 (0.000, 95% CI [0.000, 0.434]); dependency_outage=2/6 (0.333, 95% CI [0.097, 0.700]); infrastructure_failure=0/4 (0.000, 95% CI [0.000, 0.490]); latency_degradation=2/5 (0.400, 95% CI [0.118, 0.769]); memory_pressure=0/4 (0.000, 95% CI [0.000, 0.490]); network_degradation=1/3 (0.333, 95% CI [0.061, 0.792]); pool_contention=0/4 (0.000, 95% CI [0.000, 0.490]); retry_storm=3/3 (1.000, 95% CI [0.439, 1.000]); slow_query=3/7 (0.429, 95% CI [0.158, 0.750]); transient_error_rate=0/7 (0.000, 95% CI [0.000, 0.354])
- `causal`: bad_release=3/3 (1.000, 95% CI [0.439, 1.000]); cache_failure=4/4 (1.000, 95% CI [0.510, 1.000]); config_regression=3/3 (1.000, 95% CI [0.439, 1.000]); cpu_pressure=3/5 (0.600, 95% CI [0.231, 0.882]); database_connectivity=5/5 (1.000, 95% CI [0.566, 1.000]); database_deadlock=4/5 (0.800, 95% CI [0.376, 0.964]); dependency_outage=6/6 (1.000, 95% CI [0.610, 1.000]); infrastructure_failure=3/4 (0.750, 95% CI [0.301, 0.954]); latency_degradation=5/5 (1.000, 95% CI [0.566, 1.000]); memory_pressure=0/4 (0.000, 95% CI [0.000, 0.490]); network_degradation=3/3 (1.000, 95% CI [0.439, 1.000]); pool_contention=4/4 (1.000, 95% CI [0.510, 1.000]); retry_storm=3/3 (1.000, 95% CI [0.439, 1.000]); slow_query=6/7 (0.857, 95% CI [0.487, 0.974]); transient_error_rate=7/7 (1.000, 95% CI [0.646, 1.000])
- `llm_basic`: bad_release=0/3 (0.000, 95% CI [0.000, 0.561]); cache_failure=1/4 (0.250, 95% CI [0.046, 0.699]); config_regression=3/3 (1.000, 95% CI [0.439, 1.000]); cpu_pressure=0/5 (0.000, 95% CI [0.000, 0.434]); database_connectivity=5/5 (1.000, 95% CI [0.566, 1.000]); database_deadlock=4/5 (0.800, 95% CI [0.376, 0.964]); dependency_outage=6/6 (1.000, 95% CI [0.610, 1.000]); infrastructure_failure=1/4 (0.250, 95% CI [0.046, 0.699]); latency_degradation=0/5 (0.000, 95% CI [0.000, 0.434]); memory_pressure=0/4 (0.000, 95% CI [0.000, 0.490]); network_degradation=0/3 (0.000, 95% CI [0.000, 0.561]); pool_contention=4/4 (1.000, 95% CI [0.510, 1.000]); retry_storm=3/3 (1.000, 95% CI [0.439, 1.000]); slow_query=7/7 (1.000, 95% CI [0.646, 1.000]); transient_error_rate=0/7 (0.000, 95% CI [0.000, 0.354])
- `llm_rag`: bad_release=0/3 (0.000, 95% CI [0.000, 0.561]); cache_failure=0/4 (0.000, 95% CI [0.000, 0.490]); config_regression=3/3 (1.000, 95% CI [0.439, 1.000]); cpu_pressure=0/5 (0.000, 95% CI [0.000, 0.434]); database_connectivity=5/5 (1.000, 95% CI [0.566, 1.000]); database_deadlock=4/5 (0.800, 95% CI [0.376, 0.964]); dependency_outage=6/6 (1.000, 95% CI [0.610, 1.000]); infrastructure_failure=0/4 (0.000, 95% CI [0.000, 0.490]); latency_degradation=1/5 (0.200, 95% CI [0.036, 0.624]); memory_pressure=0/4 (0.000, 95% CI [0.000, 0.490]); network_degradation=0/3 (0.000, 95% CI [0.000, 0.561]); pool_contention=4/4 (1.000, 95% CI [0.510, 1.000]); retry_storm=3/3 (1.000, 95% CI [0.439, 1.000]); slow_query=7/7 (1.000, 95% CI [0.646, 1.000]); transient_error_rate=0/7 (0.000, 95% CI [0.000, 0.354])
- `llm_causal`: bad_release=3/3 (1.000, 95% CI [0.439, 1.000]); cache_failure=4/4 (1.000, 95% CI [0.510, 1.000]); config_regression=3/3 (1.000, 95% CI [0.439, 1.000]); cpu_pressure=3/5 (0.600, 95% CI [0.231, 0.882]); database_connectivity=5/5 (1.000, 95% CI [0.566, 1.000]); database_deadlock=4/5 (0.800, 95% CI [0.376, 0.964]); dependency_outage=6/6 (1.000, 95% CI [0.610, 1.000]); infrastructure_failure=3/4 (0.750, 95% CI [0.301, 0.954]); latency_degradation=5/5 (1.000, 95% CI [0.566, 1.000]); memory_pressure=0/4 (0.000, 95% CI [0.000, 0.490]); network_degradation=3/3 (1.000, 95% CI [0.439, 1.000]); pool_contention=4/4 (1.000, 95% CI [0.510, 1.000]); retry_storm=3/3 (1.000, 95% CI [0.439, 1.000]); slow_query=6/7 (0.857, 95% CI [0.487, 0.974]); transient_error_rate=7/7 (1.000, 95% CI [0.646, 1.000])
- `agent`: bad_release=3/3 (1.000, 95% CI [0.439, 1.000]); cache_failure=4/4 (1.000, 95% CI [0.510, 1.000]); config_regression=3/3 (1.000, 95% CI [0.439, 1.000]); cpu_pressure=3/5 (0.600, 95% CI [0.231, 0.882]); database_connectivity=5/5 (1.000, 95% CI [0.566, 1.000]); database_deadlock=4/5 (0.800, 95% CI [0.376, 0.964]); dependency_outage=6/6 (1.000, 95% CI [0.610, 1.000]); infrastructure_failure=3/4 (0.750, 95% CI [0.301, 0.954]); latency_degradation=5/5 (1.000, 95% CI [0.566, 1.000]); memory_pressure=0/4 (0.000, 95% CI [0.000, 0.490]); network_degradation=3/3 (1.000, 95% CI [0.439, 1.000]); pool_contention=4/4 (1.000, 95% CI [0.510, 1.000]); retry_storm=3/3 (1.000, 95% CI [0.439, 1.000]); slow_query=6/7 (0.857, 95% CI [0.487, 0.974]); transient_error_rate=7/7 (1.000, 95% CI [0.646, 1.000])
- `agent_memory`: bad_release=1/3 (0.333, 95% CI [0.061, 0.792]); cache_failure=4/4 (1.000, 95% CI [0.510, 1.000]); config_regression=3/3 (1.000, 95% CI [0.439, 1.000]); cpu_pressure=2/5 (0.400, 95% CI [0.118, 0.769]); database_connectivity=5/5 (1.000, 95% CI [0.566, 1.000]); database_deadlock=4/5 (0.800, 95% CI [0.376, 0.964]); dependency_outage=6/6 (1.000, 95% CI [0.610, 1.000]); infrastructure_failure=2/4 (0.500, 95% CI [0.150, 0.850]); latency_degradation=5/5 (1.000, 95% CI [0.566, 1.000]); memory_pressure=1/4 (0.250, 95% CI [0.046, 0.699]); network_degradation=3/3 (1.000, 95% CI [0.439, 1.000]); pool_contention=4/4 (1.000, 95% CI [0.510, 1.000]); retry_storm=3/3 (1.000, 95% CI [0.439, 1.000]); slow_query=6/7 (0.857, 95% CI [0.487, 0.974]); transient_error_rate=7/7 (1.000, 95% CI [0.646, 1.000])

