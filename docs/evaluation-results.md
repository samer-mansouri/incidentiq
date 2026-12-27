# Evaluation Results

Seven strategies investigated the same incidents in a running simulated shop. This page reports what was measured, including where a strategy did worse. [Evaluation](evaluation.md) explains how to run it yourself.

## Setup

The set has 84 cases: 16 healthy ones, some with harmless changes, and 68 with a real failure in 15 categories. That makes 588 investigations with `gpt-4.1-mini` and `text-embedding-3-small`, run on 26 and 27 December 2026. The measured model cost was USD 1.48. All cases are counted; none was removed or repeated.

- **Same incident for all.** Each case broke a running service once. Every strategy then investigated that one incident with the same evidence limits.
- **Frozen first.** Cases, labels, code of the engine, the tools, the detector and the simulator were fixed by checksum before the run. Nothing was tuned on these cases.
- **Correct** means that the first answer names both the right cause category and the right service.
- **Labels stay private.** They are stored apart from operational data, and no name, log or identifier the engine reads contains them.

| Strategy | What it uses |
|---|---|
| `rules` | Fixed rules on metrics and errors, close to the first release |
| `causal` | Deterministic causal analysis of calls, logs, changes and infrastructure events |
| `llm_basic` | Language model with metrics, alerts and logs |
| `llm_rag` | The same, plus documentation, runbooks and code |
| `llm_causal` | Language model that receives the causal analysis |
| `agent` | Model that plans extra tool calls and checks its findings |
| `agent_memory` | The agent, plus reviewed earlier incidents |

## Detection

Detection uses fixed rules and no model.

| Measure | Result | 95% interval |
|---|---:|---:|
| Alerts that were real incidents | 63 of 63 (100%) | 94% to 100% |
| Failures detected | 63 of 68 (93%) | 84% to 97% |
| Healthy cases with a false alert | 0 of 16 (0%) | 0% to 19% |

The median detection time was 30 seconds and the 95th percentile 60 seconds. Detection works in windows of 30 seconds, so the times are multiples of that.

Five failures raised no alert: a small memory load, an error rate of 11% close to the 10% threshold, two containers with little CPU time and one with little memory. Their incidents were opened by hand, so that every strategy could still be measured on them.

## Finding the cause

| Strategy | Correct first answer | 95% interval | In the first 3 | Median time | 95th percentile | Model cost, all cases |
|---|---:|---:|---:|---:|---:|---:|
| `rules` | 11 of 68 (16%) | 9% to 27% | 29% | 119 ms | 217 ms | none |
| `causal` | 59 of 68 (87%) | 77% to 93% | 88% | 231 ms | 367 ms | none |
| `llm_basic` | 34 of 68 (50%) | 38% to 62% | 63% | 8.9 s | 12.5 s | USD 0.15 |
| `llm_rag` | 33 of 68 (49%) | 37% to 60% | 56% | 11.0 s | 14.4 s | USD 0.18 |
| `llm_causal` | 59 of 68 (87%) | 77% to 93% | 88% | 9.3 s | 12.6 s | USD 0.18 |
| `agent` | 59 of 68 (87%) | 77% to 93% | 88% | 19.6 s | 29.0 s | USD 0.48 |
| `agent_memory` | 56 of 68 (82%) | 72% to 90% | 88% | 20.6 s | 38.4 s | USD 0.55 |

Times cover the investigations of failures that reached the strategy's analysis. All 16 healthy cases ended without a named cause, for every strategy. Every citation pointed to evidence that exists.

One `agent_memory` run ended without an answer and counts as wrong. The engine opened a new set of connections for every model call and never closed them. Its memory grew during the run, and the operating system stopped a worker process three times, once in the middle of that investigation. The defect was fixed after the run, with a regression test. It affected at least one more case: the collector reported the engine's own memory use, and the causal analysis and the agent blamed that instead of the stopped service. Both cases are still counted as wrong. In the second one, `mc-i069`, 54 seconds of telemetry are also missing. No other case has a gap of more than 7 seconds, and none of the five undetected failures has one.

## What the model adds

**The model did not find more causes than the causal analysis.** `causal`, `llm_causal` and `agent` gave the correct first answer in the same 59 cases, and were wrong in the same 9. The causal analysis took a fraction of a second and cost nothing.

- **Causal evidence made the difference.** With it, the model was right in 59 cases, without it in 34. It gained 26 cases and lost 1 (exact McNemar test, p < 0.001).
- **Adding documents alone did not help.** `llm_rag` had 33 correct answers against 34 for `llm_basic`.
- **The value of memory was not measured.** `agent_memory` had 56 correct answers against 59 for `agent`, a difference small enough to be chance (p = 0.38). But memory was only available to it: the model plans up to six checks, and it looked up earlier incidents in 1 of 84 cases. The two rows compare nearly the same agent twice, and say nothing about whether memory helps.
- **The agent found more relevant documents** than fixed retrieval: 60% of the expected documents in its first five results, against 43%.

What the model adds here is the written explanation, answers to follow-up questions and the choice of further evidence. Whether those help an engineer was not measured.

## By kind of failure

| Failure | Cases | `rules` | `llm_basic` | `causal` | `agent` | `agent_memory` |
|---|---:|---:|---:|---:|---:|---:|
| Bad release | 3 | 0 | 0 | 3 | 3 | 1 |
| Cache failure | 4 | 0 | 1 | 4 | 4 | 4 |
| Config regression | 3 | 0 | 3 | 3 | 3 | 3 |
| CPU pressure | 5 | 0 | 0 | 3 | 3 | 2 |
| Database connectivity | 5 | 0 | 5 | 5 | 5 | 5 |
| Database deadlock | 5 | 0 | 4 | 4 | 4 | 4 |
| Dependency outage | 6 | 2 | 6 | 6 | 6 | 6 |
| Infrastructure failure | 4 | 0 | 1 | 3 | 3 | 2 |
| Latency degradation | 5 | 2 | 0 | 5 | 5 | 5 |
| Memory pressure | 4 | 0 | 0 | 0 | 0 | 1 |
| Network degradation | 3 | 1 | 0 | 3 | 3 | 3 |
| Pool contention | 4 | 0 | 4 | 4 | 4 | 4 |
| Retry storm | 3 | 3 | 3 | 3 | 3 | 3 |
| Slow query | 7 | 3 | 7 | 6 | 6 | 6 |
| Transient error rate | 7 | 0 | 0 | 7 | 7 | 7 |

Groups are small, so one case changes a percentage a lot. Memory pressure is the clear weakness: the engine sees slow answers and names those instead. Three of the five undetected cases are also about CPU or memory limits that hardly slowed the shop down.

## Compared with the first release

The first release was evaluated on its own set of 16 scenarios, 10 of them with a failure. It reached 100% detection precision, 80% recall, 30% correct first answers, 65.6% retrieval recall at 5 and a median of 10.6 seconds. The cases, the services and the scoring differ, so the two results cannot be subtracted from each other. `rules` is the comparable baseline inside this evaluation.

## Corrections made before the run

The labels were not changed after they were written. Development and validation cases exposed faults in the test bench, which were fixed before freezing:

- Overlapping traffic is now sent as real users do. Before, one slow answer paused all requests.
- The shop's stock is reset before each case. Otherwise it ran out after many cases, and orders failed for a reason that no label mentions.
- Simulated services log measurements, and no longer the name of the injected fault. The first release's simulator did log it, so its results may be too favourable.
- The collector reports paused containers, and ignores the monitoring stack.

Two sets of independent parameters were displayed once while the test bench was checked: those of three scenario types, and the number of cases per injection method. They were not used to change the engine.

## Changes after the run

The demonstrations that followed the evaluation exposed four more defects. They are fixed, and the 84 cases were not run again, so **the table describes the engine before these changes**:

- Connections to the model provider are shared between calls, which removes the memory growth described above.
- The causal analysis knows the start of an incident only to within 10 seconds. It now accepts a release from inside those 10 seconds as an earlier one. Before, it could discard the release that caused the failure.
- A release that was already rolled back or replaced before the incident is no longer named as its cause.
- Error messages that stopped more than a minute before the incident no longer count as evidence for its cause.

## Which strategy really ran

The platform labelled every investigation in its database `agent`, whatever ran, because the column had a default that nothing replaced. The records were checked for an effect on these results:

- The evaluation does not use that label. It writes the strategy itself and stores the engine's full answer, which names the strategy it ran. The two agree in 587 of 588 runs. The other one is the run that ended without an answer.
- Evidence from memory appears only in `agent_memory` runs, in one case. No other strategy could read it.
- No number in this document changed.

The label was wrong for the demonstrations, which ran `agent_memory`. The worker now records what the engine reports. Older labels that nothing confirms were cleared, not replaced.

## Limits

- The cases were written within this project, by the same process that built the engine, and not by an outside party. Freezing them prevents tuning, but not shared blind spots.
- Cases come from one simulated shop with five services on one computer. Other systems will behave differently.
- For healthy cases every strategy stops at the same fixed check, without a model call. Their abstention therefore measures that check, not the model.
- The engine was improved on the development and validation cases, so results on those are not reported as measurements.
- Nobody timed engineers doing the same work, so there is no claim about time saved.
- Costs are estimates from reported token counts and the provider's list prices.
