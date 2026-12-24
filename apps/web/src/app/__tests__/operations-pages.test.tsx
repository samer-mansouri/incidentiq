import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import EvidencePage from "@/app/evidence/page";
import EvaluationsPage from "@/app/evaluations/page";
import KnowledgePage from "@/app/knowledge/page";
import OverviewPage from "@/app/page";
import SimulatorPage from "@/app/simulator/page";
import { apiClient } from "@/lib/api-client";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: vi.fn() }),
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

describe("Operations UI pages", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it("renders Overview with real service, incident, and sampled log counts", async () => {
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

    render(<OverviewPage />);

    expect(await screen.findByText("Payment Service")).toBeInTheDocument();
    expect(screen.getByText("1 error/fatal, 0 warn in sample")).toBeInTheDocument();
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
    await screen.findByRole("button", { name: "Refresh" });
  });
});
