import React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import EvidencePage from "@/app/evidence/page";
import EvaluationsPage from "@/app/evaluations/page";
import KnowledgePage from "@/app/knowledge/page";
import OverviewPage from "@/app/page";
import SimulatorPage from "@/app/simulator/page";
import { apiClient } from "@/lib/api-client";
import type { ProjectInsights } from "@/types/api";

const search = vi.hoisted(() => ({ params: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => search.params,
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    status: "authenticated",
    user: { id: "u-1", email: "ops@incidentiq.local", role: "admin" },
    projects: [{ id: "proj-1", name: "Checkout Platform", environment: "simulation", role: "admin" }],
    selectedProjectId: "proj-1",
    selectedProject: { id: "proj-1", name: "Checkout Platform", environment: "simulation", role: "admin" },
    setSelectedProjectId: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    refreshSession: vi.fn(),
  }),
}));

const INSIGHTS: ProjectInsights = {
  range: "24h",
  from: "2026-01-01T00:00:00Z",
  to: "2026-01-02T00:00:00Z",
  bucket_seconds: 1800,
  totals: { requests: 200, errors_5xx: 10, p95_ms: 480, events: 200, warn_events: 0, error_events: 10 },
  previous: { requests: 0, errors_5xx: 0, p95_ms: null },
  series: [],
  services: [
    { slug: "payment", requests: 40, errors_5xx: 10, p95_ms: null, last_event_at: null, detector_result: "breached", detector_at: null },
  ],
  incidents: { by_state: { REVIEW_REQUIRED: 3 }, active_by_severity: { critical: 1, high: 4 }, opened_in_range: 2 },
  detection: { windows: 6, breached: 1, healthy: 2, insufficient_sample: 3, series: [] },
  investigations: [],
};

describe("Operations UI pages", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    search.params = new URLSearchParams();
  });

  it("renders Overview with real service, incident, and request counts", async () => {
    vi.spyOn(apiClient, "listProjectServices").mockResolvedValue([
      { id: "svc-1", project_id: "proj-1", slug: "payment", display_name: "Payment Service", status: "healthy" },
    ]);
    vi.spyOn(apiClient, "listProjectIncidents").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
    });
    vi.spyOn(apiClient, "searchLogs").mockResolvedValue({
      items: [
        {
          id: "1",
          project_id: "proj-1",
          batch_id: null,
          event_id: "ev-1",
          service_id: "svc-1",
          service_slug: "payment",
          environment: "simulation",
          service_version: "1.0.0",
          event_time: "2026-01-01T00:00:00Z",
          observed_time: "2026-01-01T00:00:01Z",
          severity: "ERROR",
          message: "Payment timeout",
          trace_id: null,
          span_id: null,
          request_id: null,
          attributes: {},
          created_at: "2026-01-01T00:00:01Z",
        },
      ],
      next_cursor: null,
      has_more: false,
    });

    const insights = vi.spyOn(apiClient, "getProjectInsights").mockResolvedValue(INSIGHTS);

    render(<OverviewPage />);

    const row = (await screen.findByText("Payment Service")).closest("tr")!;
    expect(insights).toHaveBeenCalledWith("proj-1", "24h");
    // 10 of 40 requests failed, and the detector has breached.
    expect(await within(row).findByText("25.0%")).toBeInTheDocument();
    expect(within(row).getByText("Breaching")).toBeInTheDocument();
    // An unmeasured p95 is shown as missing, never as zero.
    expect(within(row).queryByText(/^0 ?ms$/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Active incidents/ })).toHaveTextContent("5");
    expect(screen.getByRole("link", { name: /Critical and active/ })).toHaveTextContent("1");
    expect(screen.getByText("5.0%")).toBeInTheDocument();
    expect(screen.getAllByText("No earlier 24h to compare")).toHaveLength(3);
    expect(screen.getByText("Payment timeout")).toBeInTheDocument();
    expect(screen.getAllByText("No incidents recorded").length).toBeGreaterThan(0);
  });

  it("renders Evidence explorer and expands raw normalized values", async () => {
    const user = userEvent.setup();
    vi.spyOn(apiClient, "listProjectServices").mockResolvedValue([]);
    vi.spyOn(apiClient, "searchLogs").mockResolvedValue({
      items: [
        {
          id: "1",
          project_id: "proj-1",
          batch_id: null,
          event_id: "ev-raw-1",
          service_id: null,
          service_slug: "payment",
          environment: "simulation",
          service_version: "1.0.0",
          event_time: "2026-01-01T00:00:00Z",
          observed_time: "2026-01-01T00:00:01Z",
          severity: "ERROR",
          message: "Upstream 503",
          trace_id: "a".repeat(32),
          span_id: "span-1",
          request_id: "req-1",
          attributes: { http_status: 503 },
          created_at: "2026-01-01T00:00:01Z",
        },
      ],
      next_cursor: null,
      has_more: false,
    });

    render(<EvidencePage />);
    expect(await screen.findByText("Upstream 503")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Expand raw values for ev-raw-1" }));
    expect(screen.getByText(/"http_status": 503/)).toBeInTheDocument();
  });

  it("renders Simulator control panel with observed telemetry", async () => {
    vi.spyOn(apiClient, "searchLogs").mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    vi.spyOn(apiClient, "listProjectIncidents").mockResolvedValue({ items: [], next_cursor: null, has_more: false });

    render(<SimulatorPage />);
    expect(await screen.findByText("Start Bounded Run")).toBeInTheDocument();
    expect(screen.getByText("No observed telemetry yet")).toBeInTheDocument();
  });

  it("renders Knowledge sources and search", async () => {
    vi.spyOn(apiClient, "listKnowledgeSources").mockResolvedValue([
      {
        id: "src-1",
        project_id: "proj-1",
        type: "runbook",
        uri: "simulation/fixtures/knowledge/payment-runbook.md",
        display_name: "Payment Runbook",
        status: "active",
        active_revision_id: "rev-1",
        chunk_count: 12,
      },
    ]);

    render(<KnowledgePage />);
    expect(await screen.findByText("Payment Runbook")).toBeInTheDocument();
    expect(screen.getByText("rev-1")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
  });

  it("renders Evaluations honest empty state and fixture plumbing notice", async () => {
    const spy = vi.spyOn(apiClient, "listEvaluations").mockResolvedValueOnce([]);
    const { rerender } = render(<EvaluationsPage />);
    expect(await screen.findByText("No evaluation runs recorded")).toBeInTheDocument();

    spy.mockResolvedValueOnce([
      {
        run: {
          id: "eval-1",
          dataset_version: "v1",
          config_hash: "abcdef12",
          provider_mode: "fixture",
          config: { mode: "plumbing" },
          started_at: "2026-01-01T00:00:00Z",
        },
        result: {
          run_id: "eval-1",
          dataset_version: "v1",
          provider_mode: "fixture",
          is_fixture_plumbing_only: true,
          metrics: { detection_recall: 1.0 },
          scenario_outcomes: [
            {
              scenario_id: "S01",
              seed: 42,
              expected_incident: true,
              detected_incident: true,
              outcome: "pass",
            },
          ],
        },
      },
    ]);

    rerender(<EvaluationsPage />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Refresh" }));
    // Fixture runs are held back from the default view and labelled when shown.
    expect(await screen.findByText("No runs match")).toBeInTheDocument();
    await userEvent.setup().selectOptions(screen.getByLabelText("Results from"), "fixture");
    expect(screen.getByText("Fixture results are not model performance")).toBeInTheDocument();
    expect(screen.getAllByText("Not measured").length).toBeGreaterThan(0);
  });

  it("applies telemetry filters from the address and opens the service map", async () => {
    search.params = new URLSearchParams("service=sim-payment&severity=ERROR,FATAL");
    vi.spyOn(apiClient, "listProjectServices").mockResolvedValue([]);
    vi.spyOn(apiClient, "getProjectInsights").mockResolvedValue(INSIGHTS);
    const logs = vi.spyOn(apiClient, "searchLogs").mockResolvedValue({ items: [], next_cursor: null, has_more: false });

    const { unmount } = render(<EvidencePage />);
    expect(await screen.findByText("No events match these filters")).toBeInTheDocument();
    expect(logs).toHaveBeenCalledWith("proj-1", expect.objectContaining({ service: "sim-payment", severity: "ERROR,FATAL" }));
    unmount();

    search.params = new URLSearchParams("view=map");
    render(<EvidencePage />);
    expect(await screen.findByText("No traces in this window")).toBeInTheDocument();
  });

  it("starts a simulator run and injects the chosen scenario through the project gateway", async () => {
    const user = userEvent.setup();
    const run = {
      id: "run-12345678",
      demo_project_id: "proj-1",
      seed: 42,
      workload_config: {
        target_rps: 10,
        duration_seconds: 300,
        warmup_seconds: 5,
        mix: { browse: 0.55, auth: 0.15, checkout: 0.25, order_lookup: 0.05 },
      },
      state: "RUNNING" as const,
      started_at: "2026-01-01T00:00:00Z",
      finished_at: null,
    };
    vi.spyOn(apiClient, "searchLogs").mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    vi.spyOn(apiClient, "listProjectIncidents").mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    vi.spyOn(apiClient, "getProjectInsights").mockResolvedValue(INSIGHTS);
    vi.spyOn(apiClient, "getDemoRun").mockResolvedValue(run);
    const create = vi.spyOn(apiClient, "createDemoRun").mockResolvedValue(run);
    const inject = vi
      .spyOn(apiClient, "injectDemoFault")
      .mockResolvedValue({ fault_id: "f-1", run_id: run.id, active: true, expires_at: null, duration_seconds: 120 });

    render(<SimulatorPage />);
    expect(screen.getByRole("button", { name: "Inject payment outage" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Start Bounded Run" }));
    expect(create).toHaveBeenCalledWith("proj-1", expect.objectContaining({ seed: 42 }));
    expect(await screen.findByText("make traffic RPS=10 DURATION=300 SEED=42")).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: /Slow inventory/ }));
    const latency = screen.getByLabelText("Added latency (ms)");
    await user.clear(latency);
    await user.type(latency, "20000");
    expect(screen.getByRole("button", { name: "Inject slow inventory" })).toBeDisabled();
    await user.clear(latency);
    await user.type(latency, "900");
    await user.click(screen.getByRole("button", { name: "Inject slow inventory" }));
    expect(inject).toHaveBeenCalledWith("proj-1", run.id, {
      scenario_id: "S02",
      service: "inventory",
      duration_seconds: 120,
      parameters: { latency_ms: 900 },
    });
  });
});
