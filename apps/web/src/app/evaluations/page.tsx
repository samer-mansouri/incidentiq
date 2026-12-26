"use client";

import React, { useMemo, useState } from "react";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatDateTime, formatDuration, formatNumber, formatPercent, formatUsd } from "@/lib/format";
import { useResource } from "@/lib/use-resource";
import type { EvaluationComparison, EvaluationScenarioOutcome, EvaluationSummaryItem } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { BarList } from "@/components/charts/Bars";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { SCENARIOS } from "@/components/simulator/scenarios";
import { Button } from "@/components/ui/Button";
import { SelectField } from "@/components/ui/Field";
import { Notice, Panel } from "@/components/ui/Panel";
import { Skeleton } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { cx } from "@/components/ui/cx";

const SEEN = "var(--chart-1)";
const UNSEEN = "var(--chart-2)";
const VECTOR = "var(--chart-3)";
const HYBRID = "var(--chart-4)";

type Split = "dev" | "held_out" | "independent_test";
const SPLITS: Record<Split, string> = { dev: "Development", held_out: "Held-out", independent_test: "Independent test" };

function splitOf(item: EvaluationSummaryItem): Split {
  const split = String(item.run.config.split ?? item.run.dataset_version);
  return split.startsWith("independent") ? "independent_test" : split.startsWith("held") ? "held_out" : "dev";
}
const isFixture = (item: EvaluationSummaryItem) => item.run.provider_mode === "fixture" || item.result?.is_fixture_plumbing_only === true;
const metric = (item: EvaluationSummaryItem, name: string): number | null => item.result?.metrics[name] ?? null;
const sample = (item: EvaluationSummaryItem, name: string): number | null => item.result?.denominators?.[name] ?? null;
const modelOf = (item: EvaluationSummaryItem) => (isFixture(item) ? "Fixture, no model" : (item.generation_model ?? "Model not recorded"));
const nameOf = (item: EvaluationSummaryItem) => `${SPLITS[splitOf(item)]}, ${modelOf(item)}`;

interface MetricRow {
  label: string;
  key: string;
  kind: "ratio" | "ms" | "count" | "usd" | "score";
  /** Denominator that gives the ratio its sample size. */
  of?: string;
  lowerIsBetter?: boolean;
}

const METRICS: Array<{ group: string; rows: MetricRow[] }> = [
  {
    group: "Detection",
    rows: [
      { label: "Precision", key: "incident_detection_precision", kind: "ratio" },
      { label: "Recall", key: "incident_detection_recall", kind: "ratio", of: "positive_scenarios" },
      { label: "False positive rate", key: "incident_detection_fpr", kind: "ratio", of: "negative_scenarios", lowerIsBetter: true },
      { label: "Time to detect, p50", key: "detection_time_ms_p50", kind: "ms", of: "detection_time_samples" },
    ],
  },
  {
    group: "Root cause",
    rows: [
      { label: "Top-1 accuracy", key: "root_cause_top1_accuracy", kind: "ratio", of: "root_cause_evaluated" },
      { label: "In first three", key: "root_cause_recall_at_3", kind: "ratio", of: "root_cause_evaluated" },
      { label: "Unsupported hypotheses", key: "unsupported_hypothesis_rate", kind: "ratio", of: "total_hypotheses", lowerIsBetter: true },
      { label: "Correct abstention", key: "expected_abstention_accuracy", kind: "ratio", of: "expected_abstention_scenarios" },
      { label: "Citation validity", key: "citation_validity_rate", kind: "ratio", of: "total_citations" },
    ],
  },
  {
    group: "Retrieval",
    rows: [
      { label: "Recall@5", key: "retrieval_recall_at_5", kind: "ratio", of: "retrieval_evaluated" },
      { label: "MRR", key: "retrieval_mrr", kind: "score", of: "retrieval_evaluated" },
    ],
  },
  {
    group: "Cost and speed",
    rows: [
      { label: "Investigation latency, p50", key: "latency_ms_p50", kind: "ms", of: "latency_samples" },
      { label: "Investigation latency, p95", key: "latency_ms_p95", kind: "ms", of: "latency_samples" },
      { label: "Total tokens", key: "total_tokens", kind: "count" },
      { label: "Estimated cost", key: "cost_usd_total", kind: "usd" },
    ],
  },
];

function show(value: number | null, kind: MetricRow["kind"]): string {
  if (value === null) return "Not measured";
  if (kind === "ratio") return formatPercent(value, 0);
  if (kind === "ms") return formatDuration(value);
  if (kind === "usd") return formatUsd(value);
  return kind === "score" ? value.toFixed(3) : formatNumber(value);
}

function Headline({ label, item, name, of }: { label: string; item: EvaluationSummaryItem; name: string; of?: string }) {
  const value = metric(item, name);
  const n = of ? sample(item, of) : null;
  return (
    <div className="bg-surface px-4 py-3">
      <p className="eyebrow">{label}</p>
      <p className="num mt-0.5 text-2xl font-semibold tracking-tight text-ink">{value === null ? "—" : formatPercent(value, 0)}</p>
      <p className="num text-xs text-ink-3">{value === null ? "Not measured" : n !== null ? `${Math.round(value * n)} of ${n}` : "Across all alerts"}</p>
    </div>
  );
}

function Legend({ items }: { items: Array<[string, string]> }) {
  return (
    <p className="mb-3 flex flex-wrap gap-4 text-xs text-ink-3">
      {items.map(([label, color]) => (
        <span key={label} className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="h-2 w-2 rounded-sm" style={{ background: color }} />
          {label}
        </span>
      ))}
    </p>
  );
}

function Comparison({ items }: { items: EvaluationSummaryItem[] }) {
  return (
    <Table label="Metrics by evaluation run">
      <thead>
        <tr>
          <Th className="sticky left-0 z-10 min-w-40 bg-surface">Metric</Th>
          {items.map((item) => (
            <Th key={item.run.id} align="right" className="min-w-36 align-bottom">
              <span className="block text-ink">{SPLITS[splitOf(item)]}</span>
              <span className="block font-normal">{modelOf(item)}</span>
              {item.application_version && <span className="block font-normal">{item.application_version}</span>}
            </Th>
          ))}
        </tr>
      </thead>
      {METRICS.map((group) => (
        <tbody key={group.group}>
          <tr>
            <th scope="rowgroup" colSpan={items.length + 1} className="bg-sunken px-3 py-1 text-xs font-medium text-ink-2">
              <span className="sticky left-3">{group.group}</span>
            </th>
          </tr>
          {group.rows.map((row) => (
            <tr key={row.key}>
              <th scope="row" className="sticky left-0 z-10 border-b border-line bg-surface px-3 py-1.5 text-sm font-normal text-ink-2">
                {row.label}
                {row.lowerIsBetter && <span className="ml-1.5 text-2xs text-ink-3">lower is better</span>}
              </th>
              {items.map((item) => {
                const value = metric(item, row.key);
                const n = row.of ? sample(item, row.of) : null;
                return (
                  <Td key={item.run.id} align="right" className="py-1.5">
                    <span className={value === null ? "text-ink-3" : "font-medium text-ink"}>{show(value, row.kind)}</span>
                    {n !== null && value !== null && <span className="ml-1.5 text-2xs text-ink-3">n={formatNumber(n)}</span>}
                  </Td>
                );
              })}
            </tr>
          ))}
        </tbody>
      ))}
    </Table>
  );
}

/**
 * The harness records "pass" when detection matched the expectation, whatever
 * cause was then named, so the wording must not suggest a correct diagnosis.
 */
function describeOutcome({ outcome, expected_incident, detected_incident }: EvaluationScenarioOutcome): [label: string, tone: string] {
  if (outcome === "abstained") return ["abstained", "text-warning"];
  if (expected_incident === detected_incident) return expected_incident ? ["detected", "text-ok"] : ["no alert", "text-ok"];
  return expected_incident ? ["missed", "text-critical"] : ["false alarm", "text-critical"];
}

function Outcomes({ list }: { list: EvaluationScenarioOutcome[] }) {
  if (list.length === 0) return <span className="text-ink-3">Not run</span>;
  const counts = new Map<string, { count: number; tone: string }>();
  for (const [label, tone] of list.map(describeOutcome)) counts.set(label, { count: (counts.get(label)?.count ?? 0) + 1, tone });
  return (
    <span className="flex flex-col">
      {[...counts].map(([label, { count, tone }]) => (
        <span key={label} className={cx("num whitespace-nowrap", tone)}>
          {count} {label}
        </span>
      ))}
    </span>
  );
}

function ScenarioMatrix({ items }: { items: EvaluationSummaryItem[] }) {
  const scenarios = [...new Set(items.flatMap((item) => item.result?.scenario_outcomes.map((o) => o.scenario_id) ?? []))].sort();
  return (
    <Table label="Outcomes by scenario">
      <thead>
        <tr>
          <Th>Scenario</Th>
          <Th>Incident expected</Th>
          {items.map((item) => (
            <Th key={item.run.id} className="min-w-32">
              <span className="block text-ink">{SPLITS[splitOf(item)]}</span>
              <span className="block font-normal">{modelOf(item)}</span>
            </Th>
          ))}
        </tr>
      </thead>
      <tbody>
        {scenarios.map((id) => {
          const any = items.flatMap((item) => item.result?.scenario_outcomes ?? []).find((o) => o.scenario_id === id);
          return (
            <tr key={id}>
              <Td>
                <span className="font-medium text-ink">{SCENARIOS.find((s) => s.id === id)?.name ?? id}</span> <span className="font-mono text-2xs text-ink-3">{id}</span>
              </Td>
              <Td>{any?.expected_incident ? "Yes" : "No"}</Td>
              {items.map((item) => (
                <Td key={item.run.id} className="text-xs">
                  <Outcomes list={item.result?.scenario_outcomes.filter((o) => o.scenario_id === id) ?? []} />
                </Td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

function Results({ items }: { items: EvaluationSummaryItem[] }) {
  const [split, setSplit] = useState("");
  const [mode, setMode] = useState("real");
  const visible = useMemo(
    () => items.filter((item) => (!split || splitOf(item) === split) && (mode === "all" || isFixture(item) === (mode === "fixture"))),
    [items, split, mode]
  );
  const independent = items.find((item) => splitOf(item) === "independent_test" && !isFixture(item));
  const compared = visible.filter((item) => item.retrieval_comparison);

  return (
    <div className="space-y-4">
      {independent && (
        <section aria-label="Independent test result">
          <p className="mb-2 max-w-3xl text-sm text-ink-2">
            <span className="font-medium text-ink">Independent test, {modelOf(independent)}.</span> These {formatNumber(sample(independent, "total_scenarios"))} scenarios were never used during development, so this is the closest
            estimate of real performance.
          </p>
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line lg:grid-cols-5">
            <Headline label="Root cause, first guess" item={independent} name="root_cause_top1_accuracy" of="root_cause_evaluated" />
            <Headline label="Incidents detected" item={independent} name="incident_detection_recall" of="positive_scenarios" />
            <Headline label="False alarms" item={independent} name="incident_detection_fpr" of="negative_scenarios" />
            <Headline label="Valid citations" item={independent} name="citation_validity_rate" of="total_citations" />
            <Headline label="Correct abstentions" item={independent} name="expected_abstention_accuracy" of="expected_abstention_scenarios" />
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <SelectField label="Dataset" className="w-44" value={split} onChange={setSplit} options={[{ value: "", label: "All datasets" }, ...Object.entries(SPLITS).map(([value, label]) => ({ value, label }))]} />
        <SelectField
          label="Results from"
          className="w-52"
          value={mode}
          onChange={setMode}
          options={[
            { value: "real", label: "Real models" },
            { value: "fixture", label: "Fixture pipeline checks" },
            { value: "all", label: "Both" },
          ]}
        />
      </div>

      {visible.length === 0 ? (
        <Panel>
          <EmptyState title="No runs match" description="Choose another dataset or result type." />
        </Panel>
      ) : (
        <>
          {visible.some(isFixture) && (
            <Notice tone="warning" title="Fixture results are not model performance">
              Fixture runs replay prepared answers to check that the pipeline and scoring work. Their scores say nothing about investigation quality.
            </Notice>
          )}
          <div className="grid items-start gap-4 lg:grid-cols-3">
            <Panel title="Root cause accuracy" description="Share of incidents where the first hypothesis was right">
              <Legend items={[["Used in development", SEEN], ["Unseen scenarios", UNSEEN]]} />
              <BarList
                labelWidth="11rem"
                max={1}
                format={(v) => formatPercent(v, 0)}
                rows={visible.map((item) => ({ key: item.run.id, label: nameOf(item), note: nameOf(item), value: metric(item, "root_cause_top1_accuracy"), color: splitOf(item) === "dev" ? SEEN : UNSEEN }))}
              />
            </Panel>
            <Panel title="Vector and hybrid retrieval" description="Recall@5: how often the right passage was found">
              {compared.length === 0 ? (
                <p className="text-sm text-ink-3">These runs did not compare retrieval methods.</p>
              ) : (
                <>
                  <Legend items={[["Vector only", VECTOR], ["Hybrid", HYBRID]]} />
                  <div className="space-y-3">
                    {compared.map((item) => (
                      <div key={item.run.id}>
                        <p className="mb-1 truncate text-xs text-ink-2">{nameOf(item)}</p>
                        <BarList
                          labelWidth="4rem"
                          max={1}
                          format={(v) => formatPercent(v, 0)}
                          rows={[
                            { key: "vector", label: "Vector", value: item.retrieval_comparison!.vector_recall_at_k, color: VECTOR },
                            { key: "hybrid", label: "Hybrid", value: item.retrieval_comparison!.hybrid_recall_at_k, color: HYBRID },
                          ]}
                        />
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Panel>
            <Panel title="Investigation latency" description="Median and 95th percentile. Individual timings are not published.">
              <div className="space-y-3">
                {visible.map((item) => (
                  <div key={item.run.id}>
                    <p className="mb-1 truncate text-xs text-ink-2">{nameOf(item)}</p>
                    <BarList
                      labelWidth="4rem"
                      max={Math.max(1, ...visible.map((v) => metric(v, "latency_ms_p95") ?? 0))}
                      format={formatDuration}
                      rows={[
                        { key: "p50", label: "p50", value: metric(item, "latency_ms_p50") },
                        { key: "p95", label: "p95", value: metric(item, "latency_ms_p95") },
                      ]}
                    />
                  </div>
                ))}
              </div>
            </Panel>
          </div>

          <Panel title="All metrics" description="n is the number of cases behind each figure" flush>
            <Comparison items={visible} />
          </Panel>

          <Panel title="Outcomes by scenario" description="Whether each fault was detected as expected, and where the investigation abstained. Detected does not mean the cause was right." flush>
            <ScenarioMatrix items={visible} />
          </Panel>

          <div className="grid items-start gap-4 lg:grid-cols-2">
            <Panel title="Run history" flush>
              <Table label="Run history">
                <thead>
                  <tr>
                    <Th>Run</Th>
                    <Th>Dataset</Th>
                    <Th className="hidden sm:table-cell">Embedding model</Th>
                    <Th align="right">Started</Th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((item) => (
                    <tr key={item.run.id}>
                      <Td>
                        <span className="block text-ink">{modelOf(item)}</span>
                        <span className="font-mono text-2xs text-ink-3">config {item.run.config_hash.slice(0, 8)}</span>
                      </Td>
                      <Td className="font-mono text-xs">{item.run.dataset_version}</Td>
                      <Td className="hidden font-mono text-xs sm:table-cell">{item.embedding_model ?? "Not recorded"}</Td>
                      <Td align="right" className="whitespace-nowrap">
                        {formatDateTime(item.run.started_at)}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Panel>
            <Panel title="Reading these results">
              <ul className="list-disc space-y-1.5 pl-4 text-sm text-ink-2 marker:text-ink-3">
                <li>Samples are small. With 10 incidents, one more correct answer moves accuracy by 10 points.</li>
                <li>Development scenarios shaped the prompts and rules, so their scores run higher than unseen ones.</li>
                <li>Scenarios are simulated faults in one demo system, not production incidents.</li>
                <li>Costs are estimated from token counts and published rates. The billed amount was not recorded.</li>
                <li>“Not measured” means the run did not produce that figure. It does not mean zero.</li>
              </ul>
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}

function fmtRatioWithN(value: number | null, cases: number): React.ReactNode {
  if (value === null) return <span className="text-ink-3">Not measured</span>;
  const count = Math.round(value * cases);
  return (
    <>
      <span className="font-medium text-ink">{formatPercent(value, 0)}</span>
      <span className="ml-1 text-2xs text-ink-3">({count}/{cases})</span>
    </>
  );
}

function StrategyComparisons({ items, loading, error, onRetry }: { items: EvaluationComparison[] | null; loading: boolean; error: { message: string; code?: string; correlationId?: string } | null; onRetry: () => void }) {
  if (error) {
    return <ErrorState title="Strategy comparisons unavailable" {...error} onRetry={onRetry} />;
  }
  if (loading) {
    return <Skeleton className="h-44" />;
  }
  if (!items || items.length === 0) {
    return (
      <Panel title="Strategy comparison" description="Side-by-side accuracy, abstention, latency, and cost">
        <EmptyState
          title="No strategy comparisons recorded"
          description="Run the comparison benchmark suite to publish side-by-side strategy results for this project."
        />
      </Panel>
    );
  }

  return (
    <div className="space-y-4">
      {items.map((comp) => (
        <Panel
          key={comp.id}
          title={comp.name}
          description={
            <span className="num">
              {comp.dataset} · {comp.split} · n={formatNumber(comp.case_count)} cases · {formatDateTime(comp.created_at)}
            </span>
          }
          flush
        >
          <div className="grid gap-4 border-b border-line p-4 lg:grid-cols-2">
            <div>
              <p className="eyebrow mb-2">Top-1 accuracy (n={formatNumber(comp.case_count)})</p>
              <BarList
                max={1}
                format={(v) => formatPercent(v, 0)}
                rows={comp.strategies.map((s) => ({
                  key: `${s.strategy}-top1`,
                  label: `${s.strategy} (n=${s.cases})`,
                  value: s.top1_accuracy,
                  color: "var(--chart-1)",
                }))}
              />
            </div>
            <div>
              <p className="eyebrow mb-2">Recall@5 (n={formatNumber(comp.case_count)})</p>
              <BarList
                max={1}
                format={(v) => formatPercent(v, 0)}
                rows={comp.strategies.map((s) => ({
                  key: `${s.strategy}-r5`,
                  label: `${s.strategy} (n=${s.cases})`,
                  value: s.recall_at_5,
                  color: "var(--chart-3)",
                }))}
              />
            </div>
          </div>
          <Table label={`Strategy comparison ${comp.name}`}>
            <thead>
              <tr>
                <Th>Strategy</Th>
                <Th align="right">Cases</Th>
                <Th align="right">Top-1</Th>
                <Th align="right">Recall@5</Th>
                <Th align="right">Service acc.</Th>
                <Th align="right">Abst. ok / bad</Th>
                <Th align="right">Citations</Th>
                <Th align="right">Median latency</Th>
                <Th align="right">Cost</Th>
                <Th align="right">Tokens</Th>
              </tr>
            </thead>
            <tbody>
              {comp.strategies.map((s) => (
                <tr key={s.strategy}>
                  <Td className="font-mono text-xs font-medium text-ink">{s.strategy}</Td>
                  <Td align="right">n={formatNumber(s.cases)}</Td>
                  <Td align="right">{fmtRatioWithN(s.top1_accuracy, s.cases)}</Td>
                  <Td align="right">{fmtRatioWithN(s.recall_at_5, s.cases)}</Td>
                  <Td align="right">{fmtRatioWithN(s.service_accuracy, s.cases)}</Td>
                  <Td align="right" className="whitespace-nowrap">
                    {s.abstention_correct ?? "—"} / {s.abstention_incorrect ?? "—"}
                  </Td>
                  <Td align="right">
                    {s.citation_validity === null ? "—" : formatPercent(s.citation_validity, 0)}
                  </Td>
                  <Td align="right">{formatDuration(s.median_latency_ms)}</Td>
                  <Td align="right">{formatUsd(s.total_cost_usd)}</Td>
                  <Td align="right">{formatNumber(s.tokens)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {comp.notes && <p className="px-4 py-2.5 text-xs text-ink-3">{comp.notes}</p>}
        </Panel>
      ))}
    </div>
  );
}

export default function EvaluationsPage() {
  const { status, selectedProjectId } = useAuth();
  const evaluations = useResource(status === "authenticated" ? "evaluations" : null, () => apiClient.listEvaluations());
  const comparisons = useResource<EvaluationComparison[]>(
    status === "authenticated" && selectedProjectId ? `eval-comparisons:${selectedProjectId}` : null,
    () => apiClient.listEvaluationComparisons(selectedProjectId!)
  );
  return (
    <AppShell
      title="Evaluations"
      subtitle="How well detection, retrieval and investigation perform on known faults"
      actions={
        <Button
          onClick={() => {
            void evaluations.reload();
            void comparisons.reload();
          }}
          disabled={evaluations.refreshing || comparisons.refreshing}
        >
          Refresh
        </Button>
      }
    >
      <div className="space-y-6">
        <StrategyComparisons
          items={comparisons.data}
          loading={comparisons.loading}
          error={comparisons.error}
          onRetry={() => void comparisons.reload()}
        />
        {evaluations.error ? (
          <ErrorState title="Evaluations unavailable" {...evaluations.error} onRetry={() => void evaluations.reload()} />
        ) : !evaluations.data ? (
          <div role="status" className="space-y-4">
            <span className="sr-only">Loading evaluations</span>
            <Skeleton className="h-24" />
            <Skeleton className="h-64" />
          </div>
        ) : evaluations.data.length === 0 ? (
          <Panel>
            <EmptyState title="No evaluation runs recorded" description="Run the evaluation harness to publish results here." />
          </Panel>
        ) : (
          <Results items={evaluations.data} />
        )}
      </div>
    </AppShell>
  );
}
