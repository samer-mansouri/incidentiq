import React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import EvaluationsPage from "@/app/evaluations/page";
import InfrastructurePage from "@/app/infrastructure/page";
import ReliabilityPage from "@/app/reliability/page";
import { ConversationPanel } from "@/components/incident/ConversationPanel";
import { EvidenceDrawer } from "@/components/incident/EvidenceDrawer";
import { Findings } from "@/components/incident/Findings";
import { InfraEventDrawer } from "@/components/infrastructure/InfraEventDrawer";
import { InfraEvents } from "@/components/incident/InfraEvents";
import { MetricCard } from "@/components/infrastructure/MetricCard";
import { SpanWaterfall, nestSpans, serviceColor } from "@/components/telemetry/SpanWaterfall";
import { TopologyView } from "@/components/telemetry/TopologyView";
import { ApiClientError, apiClient } from "@/lib/api-client";
import type {
  EventLink,
  EventSource,
  Incident,
  InfraEvent,
  InvestigationResponsePayload,
  MetricResult,
  SloReportItem,
  Topology,
  TraceSpan,
} from "@/types/api";

const search = vi.hoisted(() => ({ params: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/infrastructure",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => search.params,
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    status: "authenticated",
    user: { id: "u-1", email: "admin@incidentiq.local", role: "admin" },
    projects: [{ id: "proj-1", name: "Checkout Platform", environment: "staging", role: "admin" }],
    selectedProjectId: "proj-1",
    selectedProject: { id: "proj-1", name: "Checkout Platform", environment: "staging", role: "admin" },
    setSelectedProjectId: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    refreshSession: vi.fn(),
  }),
}));

describe("Console operations features", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    search.params = new URLSearchParams();
  });

  it("leads from an incident to its recorded events and from an event back to the incident and investigation", async () => {
    const event = { id: "e2", severity: "critical", message: "Container was OOMKilled", source_type: "kubernetes", category: "resource", operation: "OOMKilled", occurrences: 3, service_slug: "storefront", source_instance: "lab", event_time: "2026-05-01T09:58:00Z", last_seen_at: "2026-05-01T10:01:00Z", attributes: {} } as unknown as InfraEvent;
    const links: EventLink[] = [
      { type: "alert", alert_id: "a1", summary: "s", created_at: "2026-05-01T10:00:00Z" },
      { type: "investigation", investigation_id: "run-1", attempt: 1, created_at: "2026-05-01T10:02:00Z", evidence_id: "E7", use: "supports", hypothesis: { rank: 1, state: null, cause_category: "memory_pressure", affected_service: "storefront" } },
    ];
    vi.spyOn(apiClient, "listIncidentInfraEvents").mockResolvedValue({ items: [{ event, links }], alerts_without_events: 2 });
    const read = vi.spyOn(apiClient, "getInfraEvent").mockResolvedValue({ event, incidents: [{ id: "inc-1", title: "OOMKilled on storefront", state: "RESOLVED", severity: "high", opened_at: "2026-05-01T10:00:00Z", links }] });
    render(<InfraEvents incident={{ id: "inc-1", project_id: "proj-1", version: 1, affected_services: ["storefront"] } as Incident} />);
    expect(await screen.findByText(/2 infrastructure alerts of this incident did not record/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Container was OOMKilled" }));
    const drawer = within(await screen.findByRole("dialog"));
    expect(await drawer.findByRole("link", { name: "OOMKilled on storefront" })).toHaveAttribute("href", "/incidents/inc-1");
    expect(drawer.getByRole("link", { name: "Investigation 1, evidence E7" })).toHaveAttribute("href", "/incidents/inc-1?run=run-1&evidence=E7");
    expect(drawer.getByText(/Supports hypothesis 1, memory pressure/)).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith("proj-1", "e2");
  });

  it("claims no incident for an event without a recorded link", async () => {
    vi.spyOn(apiClient, "getInfraEvent").mockResolvedValue({ event: { id: "e3", severity: "info", message: "Created pod", source_type: "kubernetes", event_time: "2026-05-01T09:58:00Z", last_seen_at: "2026-05-01T09:58:00Z" } as unknown as InfraEvent, incidents: [] });
    render(<InfraEventDrawer projectId="proj-1" eventId="e3" onClose={() => undefined} />);
    expect(await screen.findByText("No alert or investigation recorded a link to this event.")).toBeInTheDocument();
  });

  it("filters infrastructure events by the severities that events are stored with", async () => {
    search.params = new URLSearchParams({ view: "events", severity: "critical" });
    vi.spyOn(apiClient, "listProjectServices").mockResolvedValue([]);
    const list = vi.spyOn(apiClient, "listInfraEvents").mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    render(<InfrastructurePage />);
    const filter = await screen.findByLabelText("Severity");
    expect(filter).toHaveValue("critical");
    expect(within(filter).getAllByRole("option").map((o) => (o as HTMLOptionElement).value)).toEqual(["", "critical", "error", "warning", "info"]);
    expect(list).toHaveBeenCalledWith("proj-1", expect.objectContaining({ severity: "critical" }));
  });

  it("shows explicit reason for unavailable metric instead of empty chart or zero", () => {
    const unavailable: MetricResult = {
      metric: "container_cpu_cores",
      unit: "cores",
      available: false,
      reason: "The metrics store is not configured",
      series: [],
    };
    render(<MetricCard title="CPU usage" unit="cores" primary={unavailable} />);
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.getByText("The metrics store is not configured")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.queryByText(/^0$/)).not.toBeInTheDocument();
  });

  it("highlights silent event sources with warning banner and status cue", async () => {
    const silentSource: EventSource = {
      id: "src-1",
      name: "node-1-docker",
      source_type: "docker",
      source_instance: "node-1",
      environment: "staging",
      cluster: null,
      key_prefix: "iqs_abcd1234",
      health: { dropped: 0, last_error: null },
      last_event_at: "2026-01-01T00:00:00Z",
      last_heartbeat_at: "2026-01-01T00:00:00Z",
      revoked_at: null,
      created_at: "2026-01-01T00:00:00Z",
      event_count: 14,
      state: "silent",
    };
    vi.spyOn(apiClient, "listEventSources").mockResolvedValue([silentSource]);

    render(<InfrastructurePage />);
    expect(await screen.findByText("1 silent source")).toBeInTheDocument();
    expect(screen.getByText("Silent")).toBeInTheDocument();
    expect(screen.getByText("No heartbeat received recently")).toBeInTheDocument();
  });

  it("shows one-time key with copy button and warning after registering a source", async () => {
    const user = userEvent.setup();
    vi.spyOn(apiClient, "listEventSources").mockResolvedValue([]);
    vi.spyOn(apiClient, "createEventSource").mockResolvedValue({
      id: "src-new",
      key: "iqs_secret_once_value_12345",
      key_prefix: "iqs_secret_o",
    });

    render(<InfrastructurePage />);
    const openButtons = await screen.findAllByRole("button", { name: "Register source" });
    await user.click(openButtons[0]!);
    const dialog = await screen.findByRole("dialog", { name: "Register event source" });
    await user.type(within(dialog).getByLabelText("Name"), "edge-nginx");
    await user.type(within(dialog).getByLabelText("Source instance"), "edge-01");
    await user.click(within(dialog).getByRole("button", { name: "Register source" }));

    expect(await screen.findByTestId("one-time-source-key")).toHaveTextContent(
      "iqs_secret_once_value_12345"
    );
    expect(screen.getByText(/will not be shown again/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy source key" })).toBeInTheDocument();
  });

  it("renders topology observed edges with error cues and declared-only edges dashed", () => {
    const topology: Topology = {
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-01T01:00:00Z",
      nodes: [
        { id: "gateway", kind: "service", requests: 100, errors: 10, p95_ms: 120 },
        { id: "payment", kind: "service", requests: 100, errors: 10, p95_ms: 80 },
        { id: "audit", kind: "service", requests: 0, errors: 0, p95_ms: null },
      ],
      edges: [
        { from: "gateway", to: "payment", to_kind: "service", basis: "trace", calls: 100, errors: 10, p95_ms: 80 },
        { from: "gateway", to: "audit", to_kind: "service", basis: "declared", calls: 0, errors: 0, p95_ms: null },
      ],
    };

    const { container } = render(<TopologyView topology={topology} />);
    const observed = container.querySelector('[data-edge="gateway>payment"]')!;
    const declared = container.querySelector('[data-edge="gateway>audit"]')!;
    expect(observed).toHaveAttribute("data-basis", "trace");
    expect(declared).toHaveAttribute("data-basis", "declared");
    expect(declared.querySelector('path[stroke-dasharray="5 4"]')).not.toBeNull();
    expect(observed.querySelector('path[stroke-dasharray]')).toBeNull();
    expect(screen.getAllByText(/10\.0% errors|! 10%/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Declared only \(dashed\)/)).toBeInTheDocument();
  });

  it("nests trace spans by parent_span_id with stable colors and error marking", async () => {
    const user = userEvent.setup();
    const spans: TraceSpan[] = [
      {
        trace_id: "a".repeat(32),
        span_id: "child-err",
        parent_span_id: "root",
        service_slug: "payment",
        environment: "staging",
        service_version: "1.2.0",
        operation: "POST /charge",
        kind: "server",
        start_time: "2026-01-01T00:00:00.050Z",
        duration_ms: 40,
        status: "error",
        http_status: 503,
        peer_service: "stripe",
        peer_kind: "external",
        attributes: { "error.type": "timeout" },
      },
      {
        trace_id: "a".repeat(32),
        span_id: "root",
        parent_span_id: null,
        service_slug: "gateway",
        environment: "staging",
        service_version: "2.0.0",
        operation: "POST /checkout",
        kind: "server",
        start_time: "2026-01-01T00:00:00.000Z",
        duration_ms: 100,
        status: "ok",
        http_status: 200,
        peer_service: null,
        peer_kind: null,
        attributes: {},
      },
    ];

    const nested = nestSpans(spans);
    expect(nested.map((n) => [n.span.span_id, n.depth])).toEqual([
      ["root", 0],
      ["child-err", 1],
    ]);
    expect(serviceColor("payment")).toBe(serviceColor("payment"));

    render(<SpanWaterfall spans={spans} />);
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveAttribute("data-depth", "0");
    expect(items[1]).toHaveAttribute("data-depth", "1");
    expect(within(items[1]!).getByText("Error")).toBeInTheDocument();

    await user.click(within(items[1]!).getByRole("button"));
    expect(screen.getByText("error.type:")).toBeInTheDocument();
    expect(screen.getByText("timeout")).toBeInTheDocument();
  });

  it("renders hypothesis states, contradicting/missing evidence, and jumps citations", async () => {
    const user = userEvent.setup();
    const result: InvestigationResponsePayload = {
      schema_version: 1,
      incident_id: "inc-1",
      run_id: "run-1",
      status: "review_required",
      observations: [{ statement: "Payment returned 503", evidence_ids: ["E1"] }],
      hypotheses: [
        {
          rank: 1,
          state: "leading",
          cause_category: "db_lock",
          affected_service: "payment",
          summary: "Lock contention on ledger table",
          supporting_evidence: ["E1"],
          contradicting_evidence: [],
          missing_evidence: ["pg_locks snapshot at 00:01Z"],
          confidence: "high",
          limitations: "Single region observed",
          verification_steps: ["Check pg_stat_activity"],
        },
        {
          rank: 2,
          state: "alternative",
          cause_category: "network",
          affected_service: "gateway",
          summary: "Transient ingress reset",
          supporting_evidence: ["E1"],
          contradicting_evidence: ["E2"],
          confidence: "low",
          limitations: "Incomplete ingress logs",
          verification_steps: [],
        },
        {
          rank: 3,
          state: "rejected",
          cause_category: "cache",
          affected_service: "redis",
          summary: "Redis eviction storm",
          supporting_evidence: [],
          contradicting_evidence: ["E2"],
          confidence: "low",
          limitations: "Evictions stayed at zero",
          verification_steps: [],
        },
      ],
      recommended_actions: [
        { action: "Kill idle-in-transaction session", requires_review: true, risk: "Low", rollback: "Reconnect client" },
      ],
      limitations: [],
      model: { id: "test-model", prompt_version: "v1" },
      evidence_registry: [
        {
          local_id: "E1",
          kind: "log_event",
          source_ref: "logs/payment/1",
          excerpt: "ERROR deadlock detected on ledger",
          content_hash: "abc",
        },
        {
          local_id: "E2",
          kind: "log_event",
          source_ref: "logs/redis/1",
          excerpt: "evicted_keys=0",
          content_hash: "def",
        },
      ],
    };

    const Harness = () => {
      const [openId, setOpenId] = React.useState<string | null>(null);
      return (
        <>
          <Findings result={result} onOpen={setOpenId} />
          {openId && (
            <EvidenceDrawer
              evidenceId={openId}
              result={result}
              onSelect={setOpenId}
              onTrace={vi.fn()}
              onClose={() => setOpenId(null)}
            />
          )}
        </>
      );
    };

    render(<Harness />);
    expect(screen.getByText("Leading")).toBeInTheDocument();
    expect(screen.getByText("Alternative")).toBeInTheDocument();
    expect(screen.getByText("Rejected")).toBeInTheDocument();
    expect(screen.getByText("pg_locks snapshot at 00:01Z")).toBeInTheDocument();
    expect(screen.getByText("Rollback")).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: "E2" })[0]!);
    expect(await screen.findByText("Evidence E2")).toBeInTheDocument();
    expect(screen.getByText("evicted_keys=0")).toBeInTheDocument();
  });

  it("shows conversation error state with retry when sending fails", async () => {
    const user = userEvent.setup();
    vi.spyOn(apiClient, "listIncidentConversations").mockResolvedValue([
      { id: "conv-1", incident_id: "inc-1", created_at: "2026-01-01T00:00:00Z" },
    ]);
    vi.spyOn(apiClient, "listConversationMessages").mockResolvedValue([]);
    vi.spyOn(apiClient, "sendConversationMessage").mockRejectedValue(
      new ApiClientError(504, {
        code: "TIMEOUT",
        message: "Assistant timed out after 60s",
        correlation_id: "corr-conv-1",
      })
    );

    render(<ConversationPanel incidentId="inc-1" onOpenEvidence={vi.fn()} />);
    await user.type(await screen.findByLabelText("Message"), "Why did payment fail?");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("Message not sent")).toBeInTheDocument();
    expect(screen.getByText("Assistant timed out after 60s")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("displays No data for SLO objectives with zero requests", async () => {
    const item: SloReportItem = {
      slo: {
        id: "slo-1",
        project_id: "proj-1",
        service_slug: "payment",
        name: "Payment availability",
        indicator: "availability",
        objective: 0.999,
        latency_threshold_ms: null,
        window_hours: 168,
        created_by: "u-1",
        created_at: "2026-01-01T00:00:00Z",
      },
      good: 0,
      total: 0,
      sli: null,
      objective: 0.999,
      error_budget_remaining: null,
      burn_rate: { "1h": null, "6h": null, "24h": null },
      alert: "no_data",
    };
    vi.spyOn(apiClient, "getSlosReport").mockResolvedValue([item]);

    render(<ReliabilityPage />);
    expect(await screen.findByText("Payment availability")).toBeInTheDocument();
    expect(screen.getAllByText("No data").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("0.00%")).not.toBeInTheDocument();
    expect(screen.queryByText("100.00%")).not.toBeInTheDocument();
  });

  it("shows denominators for strategy comparison metrics", async () => {
    vi.spyOn(apiClient, "listEvaluations").mockResolvedValue([]);
    vi.spyOn(apiClient, "listEvaluationComparisons").mockResolvedValue([
      {
        id: "cmp-1",
        name: "Q1 Strategy Benchmark",
        created_at: "2026-01-01T00:00:00Z",
        dataset: "incident-suite-v2",
        split: "held_out",
        case_count: 20,
        strategies: [
          {
            strategy: "agent_memory",
            cases: 20,
            top1_accuracy: 0.75,
            recall_at_5: 0.9,
            service_accuracy: 0.85,
            abstention_correct: 3,
            abstention_incorrect: 1,
            citation_validity: 0.95,
            median_latency_ms: 4200,
            total_cost_usd: 0.42,
            tokens: 18500,
          },
        ],
      },
    ]);

    render(<EvaluationsPage />);
    expect(await screen.findByText("Q1 Strategy Benchmark")).toBeInTheDocument();
    expect(screen.getByText(/n=20 cases/)).toBeInTheDocument();
    expect(screen.getByText("(15/20)")).toBeInTheDocument();
    expect(screen.getByText("(18/20)")).toBeInTheDocument();
    expect(screen.getByText("(17/20)")).toBeInTheDocument();
  });
});
