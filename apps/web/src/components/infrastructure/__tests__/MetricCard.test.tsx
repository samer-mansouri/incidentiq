import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MetricCard } from "@/components/infrastructure/MetricCard";
import type { MetricResult } from "@/types/api";

const result = (peaks: Record<string, number>): MetricResult =>
  ({
    metric: "container_cpu_cores",
    unit: "cores",
    available: true,
    series: Object.entries(peaks).map(([label, max]) => ({ label, last: max, max, min: 0, avg: max, points: [["2026-01-01T00:00:00Z", max], ["2026-01-01T00:01:00Z", max]] })),
  }) as unknown as MetricResult;

describe("MetricCard", () => {
  it("draws the busiest series and says how many are left out", () => {
    render(<MetricCard title="CPU usage" unit="cores" primary={result({ a: 0.1, b: 0.2, c: 0.3, d: 0.4, e: 0.5, idle: 0 })} />);
    expect(screen.getByText("e")).toBeInTheDocument();
    expect(screen.queryByText("idle")).not.toBeInTheDocument();
    expect(screen.queryByText("a")).not.toBeInTheDocument();
    expect(screen.getByText(/Showing the 4 highest of 6/)).toBeInTheDocument();
  });

  it("says why a metric is missing instead of drawing zero", () => {
    render(<MetricCard title="CPU usage" unit="cores" primary={{ ...result({}), available: false, reason: "No collector" } as MetricResult} />);
    expect(screen.getByText("No collector")).toBeInTheDocument();
  });
});
