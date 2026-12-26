import React from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Signals } from "@/components/incident/Signals";
import { apiClient } from "@/lib/api-client";
import type { Incident, TelemetryEvent } from "@/types/api";

const incident = {
  id: "inc-1",
  project_id: "proj-1",
  version: 1,
  affected_services: ["payment"],
  opened_at: "2026-01-01T10:00:00Z",
  last_seen_at: "2026-01-01T10:01:00Z",
} as Incident;

const event = {
  event_id: "evt-1",
  service_slug: "sim-payment",
  severity: "ERROR",
  message: "Authorization failed",
  event_time: "2026-01-01T10:00:30Z",
  attributes: {},
} as unknown as TelemetryEvent;

describe("incident signals", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("finds logs recorded under the simulator name of a registered service", async () => {
    const search = vi
      .spyOn(apiClient, "searchLogs")
      .mockImplementation(async (_project, filters) => ({ items: filters?.service === "sim-payment" ? [event] : [], next_cursor: null, has_more: false }));
    render(<Signals incident={incident} result={null} onTrace={vi.fn()} />);
    expect(await screen.findByText("Authorization failed")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open in Telemetry/ })).toHaveAttribute("href", expect.stringContaining("service=sim-payment"));
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("keeps the recorded service when neither name has logs", async () => {
    vi.spyOn(apiClient, "searchLogs").mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    render(<Signals incident={incident} result={null} onTrace={vi.fn()} />);
    expect(await screen.findByText("No matching log events")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open in Telemetry/ })).toHaveAttribute("href", expect.stringContaining("service=payment"));
  });
});
