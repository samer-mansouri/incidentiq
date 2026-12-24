import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, DEFAULT_SIMULATOR_URL, clearStoredTokens, getSimulatorBaseUrl } from "@/lib/api-client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ApiClient extended operations endpoints", () => {
  beforeEach(() => {
    clearStoredTokens();
    delete process.env.NEXT_PUBLIC_SIMULATOR_URL;
  });

  it("uses http://127.0.0.1:4200 as the default simulator base URL", () => {
    expect(getSimulatorBaseUrl()).toBe(DEFAULT_SIMULATOR_URL);
  });

  it("creates manual incident with Idempotency-Key and transitions state", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: "inc-1", title: "Payment 503", version: 1 }, 201))
      .mockResolvedValueOnce(jsonResponse({ id: "inc-1", state: "RESOLVED", version: 2 }, 200));

    const client = new ApiClient({ baseUrl: "http://127.0.0.1:4000/api/v1", fetchImpl: fetchMock });

    const created = await client.createIncident(
      "proj-1",
      { title: "Payment 503", severity: "critical", affected_services: ["payment"], origin: "manual" },
      "idem-123"
    );
    expect(created.id).toBe("inc-1");
    const createHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(createHeaders.get("Idempotency-Key")).toBe("idem-123");

    const updated = await client.transitionIncidentState("inc-1", {
      state: "RESOLVED",
      expected_version: 1,
      reason: "Recovered",
    });
    expect(updated.state).toBe("RESOLVED");
  });

  it("triggers, cancels, retries investigations and exports reports", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: "run-1", status: "QUEUED" }, 202))
      .mockResolvedValueOnce(jsonResponse({ id: "run-1", status: "CANCELLED" }, 200))
      .mockResolvedValueOnce(jsonResponse({ id: "run-2", status: "QUEUED" }, 202))
      .mockResolvedValueOnce(new Response("# Incident Report", { status: 200 }));

    const client = new ApiClient({ baseUrl: "http://127.0.0.1:4000/api/v1", fetchImpl: fetchMock });

    const run = await client.triggerInvestigation("inc-1");
    expect(run.status).toBe("QUEUED");

    const cancelled = await client.cancelInvestigation("run-1");
    expect(cancelled.status).toBe("CANCELLED");

    const retried = await client.retryInvestigation("run-1");
    expect(retried.id).toBe("run-2");

    const md = await client.exportIncidentReport("inc-1", "markdown");
    expect(md).toBe("# Incident Report");
  });

  it("queries logs, traces, knowledge sources, evaluations, and simulator runs", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ items: [{ event_id: "ev-1" }], next_cursor: null, has_more: false }))
      .mockResolvedValueOnce(jsonResponse({ trace_id: "a".repeat(32), project_id: "proj-1", events: [], services: ["payment"] }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: "src-1", display_name: "Runbook" }] }))
      .mockResolvedValueOnce(jsonResponse({ items: [] }))
      .mockResolvedValueOnce(jsonResponse({ id: "sim-1", state: "RUNNING" }, 201))
      .mockResolvedValueOnce(jsonResponse({ fault_id: "flt-1", run_id: "sim-1", active: true, expires_at: null, duration_seconds: 60 }, 201));

    const client = new ApiClient({
      baseUrl: "http://127.0.0.1:4000/api/v1",
      simulatorBaseUrl: "http://127.0.0.1:4200",
      fetchImpl: fetchMock,
    });

    const logs = await client.searchLogs("proj-1", { service: "payment", severity: "ERROR" });
    expect(logs.items).toHaveLength(1);

    const trace = await client.getTrace("proj-1", "a".repeat(32));
    expect(trace.services).toEqual(["payment"]);

    const sources = await client.listKnowledgeSources("proj-1");
    expect(sources[0]?.display_name).toBe("Runbook");

    const evals = await client.listEvaluations();
    expect(evals).toEqual([]);

    const simRun = await client.createDemoRun({ demo_project_id: "proj-1", seed: 42 });
    expect(simRun.id).toBe("sim-1");
    expect(fetchMock.mock.calls[4]?.[0]).toBe("http://127.0.0.1:4200/demo/runs");

    const fault = await client.injectDemoFault("sim-1", {
      scenario_id: "S01",
      service: "payment",
      duration_seconds: 60,
    });
    expect(fault.active).toBe(true);
  });
});
