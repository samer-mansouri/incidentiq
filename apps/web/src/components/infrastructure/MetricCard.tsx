"use client";

import React from "react";
import { AlertCircle } from "lucide-react";
import { formatBytes, formatNumber, formatPercent } from "@/lib/format";
import type { MetricResult, MetricSeries } from "@/types/api";
import { TimeChart, type TimeSeries } from "@/components/charts/TimeChart";
import { Skeleton } from "@/components/ui/Skeleton";

const COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"];

export function formatMetricValue(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (unit === "bytes") return formatBytes(value);
  if (unit === "ratio") return formatPercent(value, 1);
  if (unit === "per_second") return `${value.toFixed(value < 1 ? 2 : 1)}/s`;
  if (unit === "cores") return `${value.toFixed(value < 1 ? 3 : 2)} cores`;
  if (unit === "seconds") return `${value.toFixed(1)} s`;
  if (unit === "count" || unit === "connections" || unit === "locks") return formatNumber(Math.round(value));
  return value.toFixed(2);
}

/** Shows the series with the highest peaks, one color each, so no two lines look the same. */
function alignSeries(
  primary: MetricResult,
  limit: MetricResult | null,
  limitLabel: string,
): { times: string[]; series: TimeSeries[]; hidden: number } {
  const ranked = [...primary.series].sort((a, b) => b.max - a.max || a.label.localeCompare(b.label));
  const shown = ranked.slice(0, COLORS.length);
  const rows = [
    ...shown.map((s, i) => ({ key: `value:${s.label}`, label: s.label, color: COLORS[i]!, points: s.points })),
    // A limit is only readable next to the one line it applies to.
    ...(limit?.available && shown.length === 1
      ? limit.series.slice(0, 1).map((s) => ({ key: `limit:${s.label}`, label: limitLabel, color: "var(--chart-neutral)", points: s.points }))
      : []),
  ];
  const times = [...new Set(rows.flatMap((row) => row.points.map(([t]) => t)))].sort();
  return {
    times,
    hidden: ranked.length - shown.length,
    series: rows.map(({ points, ...row }) => {
      const values = new Map(points);
      return { ...row, values: times.map((t) => values.get(t) ?? null) };
    }),
  };
}

function latestSummary(series: MetricSeries[], unit: string): string | null {
  if (series.length === 0) return null;
  if (series.length === 1) {
    const s = series[0]!;
    return `last ${formatMetricValue(s.last, unit)} · max ${formatMetricValue(s.max, unit)}`;
  }
  const peak = Math.max(...series.map((s) => s.max));
  return `${series.length} series · peak ${formatMetricValue(peak, unit)}`;
}

export interface MetricCardProps {
  title: string;
  unit: string;
  primary: MetricResult | null;
  limit?: MetricResult | null;
  limitLabel?: string;
  loading?: boolean;
}

/**
 * Renders a metric chart only when Prometheus returned samples (`available: true`).
 * When unavailable, displays the explicit reason — never an empty chart or zero.
 */
export function MetricCard({ title, unit, primary, limit, limitLabel = "limit", loading }: MetricCardProps) {
  if (loading && !primary) {
    return (
      <div className="rounded-md border border-line bg-surface p-4">
        <p className="mb-2 text-xs font-medium text-ink-2">{title}</p>
        <Skeleton className="h-[140px]" />
      </div>
    );
  }

  if (!primary || !primary.available) {
    const reason = primary?.reason ?? "Metric data is unavailable.";
    return (
      <section aria-label={title} className="rounded-md border border-line bg-surface p-4">
        <h3 className="text-xs font-medium text-ink-2">{title}</h3>
        <div className="mt-2 flex items-start gap-2 rounded border border-dashed border-line-strong bg-sunken px-3 py-4 text-sm text-ink-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" aria-hidden="true" />
          <div>
            <p className="font-medium text-ink">Unavailable</p>
            <p className="mt-0.5 text-xs text-ink-3">{reason}</p>
          </div>
        </div>
      </section>
    );
  }

  const combined = alignSeries(primary, limit ?? null, limitLabel);
  const summary = latestSummary(primary.series, unit);

  return (
    <section aria-label={title} className="rounded-md border border-line bg-surface p-4">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium text-ink-2">{title}</h3>
        {summary && <span className="num text-2xs text-ink-3">{summary}</span>}
      </div>
      <TimeChart
        title={title}
        hideTitle
        times={combined.times}
        series={combined.series}
        format={(v) => formatMetricValue(v, unit)}
        height={148}
      />
      {combined.hidden > 0 && (
        <p className="mt-2 text-2xs text-ink-3">
          Showing the {combined.series.length} highest of {primary.series.length}. Filter by service to see others.
        </p>
      )}
      {limit && !limit.available && limit.reason && (
        <p className="mt-2 text-2xs text-ink-3">
          {limitLabel.charAt(0).toUpperCase() + limitLabel.slice(1)} unavailable: {limit.reason}
        </p>
      )}
    </section>
  );
}
