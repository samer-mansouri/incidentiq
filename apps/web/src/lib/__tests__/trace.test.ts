import { describe, expect, it } from "vitest";
import { buildSpans, buildTopology, failureOrigins, topologyRanks } from "@/lib/trace";
import type { TelemetryEvent } from "@/types/api";

const TRACE = "a".repeat(32);

function request(service: string, endMs: number, duration: number, status: number, span: string, path = "/api/checkout"): TelemetryEvent {
  return {
    id: span,
    project_id: "p",
    batch_id: null,
    event_id: span,
    service_id: null,
    service_slug: service,
    environment: "simulation",
    service_version: "1",
    event_time: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, endMs)).toISOString(),
    observed_time: "2026-01-01T00:00:01Z",
    severity: "INFO",
    message: "Request completed",
    trace_id: TRACE,
    span_id: span,
    request_id: null,
    attributes: { path, method: "POST", duration_ms: duration, status_code: status },
    created_at: "2026-01-01T00:00:01Z",
  };
}

// A checkout that fails because payment returns 503. Timings match recorded telemetry.
const CHECKOUT = [
  request("inventory", 508, 1, 200, "s1"),
  request("payment", 509, 1, 503, "s2"),
  request("inventory", 511, 2, 200, "s3"),
  request("order", 512, 8, 502, "s4"),
  request("gateway", 512, 9, 502, "s5"),
];

describe("trace reconstruction", () => {
  it("nests calls under the request that contains them", () => {
    const spans = buildSpans(CHECKOUT);
    const byId = new Map(spans.map((s) => [s.id, s]));
    const parentOf = (id: string) => byId.get(byId.get(id)!.parentId ?? "")?.service ?? null;
    expect(spans[0]!.service).toBe("gateway");
    expect(parentOf("gateway:s5")).toBeNull();
    expect(parentOf("order:s4")).toBe("gateway");
    expect(parentOf("payment:s2")).toBe("order");
    expect(parentOf("inventory:s1")).toBe("order");
  });

  it("names the deepest failed request as the origin, not its callers", () => {
    expect([...failureOrigins(buildSpans(CHECKOUT))]).toEqual(["payment:s2"]);
  });

  it("derives edges, failures and ranks only from observed calls", () => {
    const topology = buildTopology(CHECKOUT);
    expect(topology.traces).toBe(1);
    expect(topology.edges).toContainEqual({ from: "order", to: "payment", calls: 1, failures: 1 });
    expect(topology.edges).toContainEqual({ from: "order", to: "inventory", calls: 2, failures: 0 });
    expect(topology.edges.some((e) => e.from === "gateway" && e.to === "payment")).toBe(false);
    expect(topology.nodes.find((n) => n.service === "payment")).toMatchObject({ failures: 1, origins: 1 });
    expect(topology.nodes.find((n) => n.service === "order")).toMatchObject({ failures: 1, origins: 0 });
    const ranks = topologyRanks(topology);
    expect([ranks.get("gateway"), ranks.get("order"), ranks.get("payment")]).toEqual([0, 1, 2]);
  });

  it("does not attribute a very short call to the neighbour that ran next to it", () => {
    // Payment took under a millisecond, right where the inventory release begins.
    const spans = buildSpans([
      request("payment", 509, 0, 503, "p"),
      request("inventory", 511, 3, 200, "release"),
      request("order", 512, 8, 502, "o"),
      request("gateway", 512, 9, 502, "g"),
    ]);
    expect(spans.find((s) => s.service === "payment")!.parentId).toBe("order:o");
  });

  it("links calls that round to the same length once their caller is known", () => {
    const other = (event: TelemetryEvent) => ({ ...event, trace_id: "b".repeat(32) });
    const topology = buildTopology([
      ...CHECKOUT.map((event) => (event.service_slug === "gateway" ? request("gateway", 514, 14, 502, "s5") : event)),
      other(request("order", 20, 5, 502, "x1")),
      other(request("gateway", 20, 5, 502, "x2")),
    ]);
    expect(topology.edges).toContainEqual({ from: "gateway", to: "order", calls: 2, failures: 2 });
    expect(topology.nodes.find((n) => n.service === "gateway")!.origins).toBe(0);
  });

  it("leaves internal calls and events without a trace out of the map", () => {
    const untraced = { ...request("auth", 10, 1, 200, "s6"), trace_id: null };
    expect(buildTopology([untraced, request("payment", 10, 1, 200, "s7", "/internal/faults")]).nodes).toEqual([]);
  });

  it("terminates when two services call each other", () => {
    const loop = {
      nodes: ["a", "b"].map((service) => ({ service, requests: 1, failures: 0, origins: 0, maxMs: null })),
      edges: [
        { from: "a", to: "b", calls: 1, failures: 0 },
        { from: "b", to: "a", calls: 1, failures: 0 },
      ],
      traces: 1,
    };
    expect(topologyRanks(loop).size).toBe(2);
  });
});
