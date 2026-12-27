import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import IncidentDetailPage from "@/app/incidents/[id]/page";
import { apiClient } from "@/lib/api-client";

let mockUserRole = "incident_lead";

const search = vi.hoisted(() => ({ params: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "inc-42" }),
  usePathname: () => "/incidents/inc-42",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => search.params,
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    status: "authenticated",
    user: { id: "u-1", email: "lead@incidentiq.local", role: mockUserRole },
    projects: [{ id: "proj-1", name: "Demo Project", role: mockUserRole }],
    selectedProjectId: "proj-1",
    selectedProject: { id: "proj-1", name: "Demo Project", role: mockUserRole },
    setSelectedProjectId: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    refreshSession: vi.fn(),
  }),
}));

describe("IncidentDetailPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(apiClient, "listIncidentReviews").mockResolvedValue([]);
    mockUserRole = "incident_lead";
  });

  it("renders ranked hypotheses, opens clickable evidence citations, and handles lead review + Q&A", async () => {
    const user = userEvent.setup();

    vi.spyOn(apiClient, "getIncident").mockResolvedValue({
      id: "inc-42",
      project_id: "proj-1",
      fingerprint: "fp-payment-503",
      title: "Payment 503 outage",
      state: "REVIEW_REQUIRED",
      severity: "critical",
      origin: "detector",
      affected_services: ["payment"],
      occurrence_count: 14,
      version: 2,
      opened_at: "2026-01-01T00:00:00Z",
      last_seen_at: "2026-01-01T00:05:00Z",
      resolved_at: null,
    });

    vi.spyOn(apiClient, "listIncidentInvestigations").mockResolvedValue([
      {
        id: "run-1",
        incident_id: "inc-42",
        status: "REVIEW_REQUIRED",
        result: {
          schema_version: 1,
          incident_id: "inc-42",
          run_id: "run-1",
          status: "review_required",
          observations: [
            { statement: "Payment service returned HTTP 503.", evidence_ids: ["E1"] },
          ],
          hypotheses: [
            {
              rank: 1,
              cause_category: "dependency_outage",
              affected_service: "payment",
              summary: "Downstream payment processor returning 503.",
              supporting_evidence: ["E1"],
              contradicting_evidence: [],
              confidence: "high",
              limitations: "Single region sample only.",
              verification_steps: ["Check payment gateway health endpoint."],
            },
          ],
          recommended_actions: [
            { action: "Clear fault injection on payment", requires_review: true },
          ],
          limitations: ["Fixture provider mode active."],
          model: { id: "fixture-v1", prompt_version: "1.0.0", provider_mode: "fixture" },
          evidence_registry: [
            {
              local_id: "E1",
              kind: "log_event",
              source_ref: "logs/ev-1",
              excerpt: "ERROR payment: upstream 503 Service Unavailable",
              content_hash: "abc12345",
            },
          ],
        },
      },
    ]);

    const qaSpy = vi.spyOn(apiClient, "askIncidentQuestion").mockResolvedValue({
      answer: "The 503 errors started at 00:00Z.",
      citations: ["E1"],
    });

    const reviewSpy = vi.spyOn(apiClient, "createIncidentReview").mockResolvedValue({
      decision: "accept",
      reason: "Verified against logs",
    });

    render(<IncidentDetailPage />);

    expect(await screen.findByText("Payment 503 outage")).toBeInTheDocument();
    expect(screen.getByText("dependency_outage")).toBeInTheDocument();
    expect(screen.getByText("High confidence")).toBeInTheDocument();
    expect(screen.getByText("Single region sample only.")).toBeInTheDocument();

    // Click citation E1
    const e1Buttons = screen.getAllByRole("button", { name: "E1" });
    await user.click(e1Buttons[0]!);
    expect(screen.getByText("ERROR payment: upstream 503 Service Unavailable")).toBeInTheDocument();

    // Submit lead review
    await user.type(screen.getByLabelText("Reason"), "Verified against logs");
    await user.click(screen.getByRole("button", { name: "Submit Review" }));
    await waitFor(() => {
      expect(reviewSpy).toHaveBeenCalledWith("inc-42", {
        decision: "accept",
        reason: "Verified against logs",
        revised_summary: undefined,
        expected_version: 2,
      });
    });

    // Submit follow-up Q&A
    await user.type(screen.getByLabelText("Ask a follow-up question"), "When did 503 start?");
    await user.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("The 503 errors started at 00:00Z.")).toBeInTheDocument();
    expect(qaSpy).toHaveBeenCalledWith("inc-42", "When did 503 start?");
  });

  it("shows 2s polling indicator while investigation is RUNNING and hides lead controls for viewer", async () => {
    mockUserRole = "viewer";

    vi.spyOn(apiClient, "getIncident").mockResolvedValue({
      id: "inc-42",
      project_id: "proj-1",
      fingerprint: "fp-payment-503",
      title: "Payment 503 outage",
      state: "INVESTIGATING",
      severity: "high",
      origin: "detector",
      affected_services: ["payment"],
      occurrence_count: 5,
      version: 1,
      opened_at: "2026-01-01T00:00:00Z",
      last_seen_at: "2026-01-01T00:01:00Z",
    });

    vi.spyOn(apiClient, "listIncidentInvestigations").mockResolvedValue([
      {
        id: "run-99",
        incident_id: "inc-42",
        status: "RUNNING",
        current_stage: "retrieve_knowledge",
      },
    ]);

    render(<IncidentDetailPage />);

    expect(await screen.findByText(/Investigation RUNNING — polling every 2s/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel Investigation" })).toBeInTheDocument();
    expect(screen.getByText(/role is required to submit review decisions/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit Review" })).not.toBeInTheDocument();
  });

  it("opens the evidence that a link names, in the run that collected it", async () => {
    vi.spyOn(apiClient, "getIncident").mockResolvedValue({ id: "inc-42", project_id: "proj-1", title: "OOMKilled on storefront", state: "RESOLVED", severity: "high", origin: "detector", affected_services: ["storefront"], occurrence_count: 1, version: 2, opened_at: "2026-01-01T00:00:00Z", last_seen_at: "2026-01-01T00:05:00Z" } as never);
    const run = (id: string, attempt: number, excerpt: string) =>
      ({ id, attempt, incident_id: "inc-42", status: "SUCCEEDED", strategy: "agent_memory", result: { observations: [], hypotheses: [], recommended_actions: [], limitations: [], model: { id: "m", prompt_version: "v" }, evidence_registry: [{ local_id: "E7", kind: "infra_event", source_ref: "infra:e2", excerpt, content_hash: "h" }] } }) as never;
    vi.spyOn(apiClient, "listIncidentInvestigations").mockResolvedValue([run("run-2", 2, "newer"), run("run-1", 1, "older")]);
    vi.spyOn(apiClient, "getInvestigation").mockResolvedValue(run("run-1", 1, "Container was OOMKilled"));
    vi.spyOn(apiClient, "getInvestigationSteps").mockResolvedValue([]);
    const { rerender } = render(<IncidentDetailPage />);
    await screen.findByText("Enabled, not looked up");
    search.params = new URLSearchParams("run=run-1&evidence=E7");
    try {
      rerender(<IncidentDetailPage />);
      expect(await screen.findByText("Container was OOMKilled")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open infrastructure event" })).toHaveAttribute("href", "/infrastructure?view=events&range=all&project=proj-1&event=e2");
    } finally {
      search.params = new URLSearchParams();
    }
  });
});
