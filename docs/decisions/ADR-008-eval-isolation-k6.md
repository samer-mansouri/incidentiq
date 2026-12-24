# ADR-008: Isolated Evaluation Ground Truth and k6 Traffic Generator

- **Status:** Accepted
- **Date:** 2026-12-24

## Context
Benchmark credibility requires deterministic workloads and strict separation between private fault labels and operational investigation inputs.

## Decision
- Use **`k6`** (`simulation/traffic`) for reproducible seeded traffic runs with measured latency/status histograms and a configurable hard RPS cap.
- Write fault activations and expected labels exclusively to `benchmark.scenario_runs` and `benchmark.benchmark_labels` (`iq_bench` role).
- Exclude fault IDs and scenario labels from normal application logs and knowledge fixtures.
- Commit only redacted, versioned evaluation artifacts under `evaluations/results/`, reporting denominators, failures, and abstentions honestly.

## Consequences
Repeatable benchmarks without ground-truth leakage.
