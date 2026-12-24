"use client";

import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ApiClientError, apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type { EvaluationSummaryItem } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";

function formatMetricValue(key: string, value: number | null): string {
  if (value === null || value === undefined) return "N/A";
  if (key.includes("rate") || key.includes("recall") || key.includes("accuracy")) {
    if (value >= 0 && value <= 1) {
      return `${(value * 100).toFixed(1)}%`;
    }
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(3);
}

export default function EvaluationsPage() {
  const { status: authStatus } = useAuth();
  const [items, setItems] = useState<EvaluationSummaryItem[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  const loadEvaluations = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiClient.listEvaluations();
      setItems(data);
      if (data.length > 0) {
        setSelectedRunId((prev) =>
          prev && data.some((d) => d.run.id === prev) ? prev : data[0]!.run.id
        );
      } else {
        setSelectedRunId(null);
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.status === 404) {
          setItems([]);
          setSelectedRunId(null);
        } else {
          setError({
            message: err.message,
            code: err.code,
            correlationId: err.correlationId,
          });
        }
      } else {
        setError({
          message: err instanceof Error ? err.message : "Failed to load evaluation runs.",
        });
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authStatus === "authenticated") {
      void loadEvaluations();
    }
  }, [authStatus, loadEvaluations]);

  const active = items.find((i) => i.run.id === selectedRunId) ?? items[0] ?? null;

  return (
    <AppShell
      title="Evaluation Results"
      subtitle="Benchmark run configurations, aggregate scores, and per-scenario outcomes."
    >
      {loading ? (
        <LoadingState
          label="Loading evaluation results"
          description="Fetching benchmark runs and scenario outcomes from /api/v1/evaluations."
        />
      ) : error ? (
        <ErrorState
          title="Failed to load evaluations"
          message={error.message}
          code={error.code}
          correlationId={error.correlationId}
          onRetry={() => void loadEvaluations()}
        />
      ) : items.length === 0 ? (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => void loadEvaluations()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </button>
          </div>
          <EmptyState
            title="No evaluation runs recorded"
            description="Run the evaluation harness to generate benchmark results. No fabricated or placeholder scores are shown."
          />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Run selector & refresh */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center gap-3">
              <label htmlFor="eval-run-select" className="text-xs font-medium text-slate-700">
                Evaluation Run
              </label>
              <select
                id="eval-run-select"
                value={active?.run.id ?? ""}
                onChange={(e) => setSelectedRunId(e.target.value)}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
              >
                {items.map((item) => (
                  <option key={item.run.id} value={item.run.id}>
                    {item.run.id} ({item.run.dataset_version} • {item.run.provider_mode})
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={() => void loadEvaluations()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </button>
          </div>

          {active && (
            <>
              {/* Plumbing-only notice when fixture mode */}
              {(active.run.provider_mode === "fixture" ||
                active.result?.is_fixture_plumbing_only) && (
                <div
                  role="note"
                  className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950"
                >
                  <p className="font-semibold">
                    Fixture Plumbing Verification Only (provider_mode: fixture)
                  </p>
                  <p className="mt-1">
                    These metrics verify end-to-end evaluation pipeline plumbing using deterministic
                    fixtures and do not represent real LLM model accuracy.
                  </p>
                </div>
              )}

              {/* Run Config & Metadata */}
              <section
                aria-labelledby="eval-config-heading"
                className="rounded-lg border border-slate-200 bg-white p-5"
              >
                <h2 id="eval-config-heading" className="text-base font-semibold text-slate-950">
                  Run Configuration
                </h2>
                <dl className="mt-3 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt className="text-slate-600">Run ID</dt>
                    <dd className="mt-0.5 font-mono font-medium text-slate-950">{active.run.id}</dd>
                  </div>
                  <div>
                    <dt className="text-slate-600">Dataset Version</dt>
                    <dd className="mt-0.5 font-mono font-medium text-slate-950">
                      {active.run.dataset_version}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-600">Config Hash</dt>
                    <dd className="mt-0.5 font-mono font-medium text-slate-950">
                      {active.run.config_hash}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-600">Provider Mode</dt>
                    <dd className="mt-0.5 font-mono font-medium text-slate-950">
                      {active.run.provider_mode}
                    </dd>
                  </div>
                </dl>
                <details className="mt-3">
                  <summary className="cursor-pointer text-xs font-medium text-slate-700 hover:text-slate-950">
                    Raw configuration JSON
                  </summary>
                  <pre className="mt-2 overflow-x-auto rounded border border-slate-200 bg-slate-50 p-3 font-mono text-[11px] text-slate-900">
                    {JSON.stringify(active.run.config ?? {}, null, 2)}
                  </pre>
                </details>
              </section>

              {/* Aggregate Scores */}
              {active.result ? (
                <>
                  <section aria-labelledby="eval-scores-heading" className="space-y-3">
                    <h2
                      id="eval-scores-heading"
                      className="text-base font-semibold text-slate-950"
                    >
                      Aggregate Scores
                    </h2>
                    {Object.keys(active.result.metrics).length === 0 ? (
                      <EmptyState
                        title="No metrics computed"
                        description="This evaluation run did not emit aggregate metrics."
                      />
                    ) : (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        {Object.entries(active.result.metrics).map(([key, value]) => {
                          const denom = active.result?.denominators?.[key];
                          return (
                            <div
                              key={key}
                              className="rounded-lg border border-slate-200 bg-white p-4"
                            >
                              <p className="font-mono text-xs text-slate-600">{key}</p>
                              <p className="mt-1 font-mono text-xl font-semibold text-slate-950">
                                {formatMetricValue(key, value)}
                              </p>
                              {typeof denom === "number" && (
                                <p className="mt-0.5 text-xs text-slate-500">n = {denom}</p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Per-Scenario Outcomes */}
                  <section aria-labelledby="eval-scenarios-heading" className="space-y-3">
                    <h2
                      id="eval-scenarios-heading"
                      className="text-base font-semibold text-slate-950"
                    >
                      Per-Scenario Outcomes
                    </h2>
                    {active.result.scenario_outcomes.length === 0 ? (
                      <EmptyState
                        title="No scenario outcomes"
                        description="No individual scenario outcomes were recorded for this run."
                      />
                    ) : (
                      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                        <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                          <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-600">
                            <tr>
                              <th scope="col" className="px-4 py-3">
                                Scenario
                              </th>
                              <th scope="col" className="px-4 py-3">
                                Seed
                              </th>
                              <th scope="col" className="px-4 py-3">
                                Expected
                              </th>
                              <th scope="col" className="px-4 py-3">
                                Detected
                              </th>
                              <th scope="col" className="px-4 py-3">
                                Outcome
                              </th>
                              <th scope="col" className="px-4 py-3">
                                Notes
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200 text-xs">
                            {active.result.scenario_outcomes.map((row, idx) => (
                              <tr key={`${row.scenario_id}-${row.seed}-${idx}`}>
                                <td className="whitespace-nowrap px-4 py-3 font-mono font-semibold text-slate-950">
                                  {row.scenario_id}
                                </td>
                                <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-700">
                                  {row.seed}
                                </td>
                                <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-700">
                                  {row.expected_incident ? "incident" : "no incident"}
                                </td>
                                <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-700">
                                  {row.detected_incident ? "incident" : "no incident"}
                                </td>
                                <td className="whitespace-nowrap px-4 py-3 font-mono font-semibold text-slate-900">
                                  {row.outcome}
                                </td>
                                <td className="px-4 py-3 text-slate-600">{row.notes ?? "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </>
              ) : (
                <EmptyState
                  title="Result pending"
                  description="This evaluation run has not finished or no result payload was attached."
                />
              )}
            </>
          )}
        </div>
      )}
    </AppShell>
  );
}
