import type { TelemetryEvent } from "@/types/api";

export interface Span {
  id: string;
  service: string;
  label: string;
  start: number;
  end: number;
  /** Null when the service reported no duration for the request. */
  durationMs: number | null;
  status: number | null;
  failed: boolean;
  parentId: string | null;
  depth: number;
  events: TelemetryEvent[];
}

export interface CallEdge {
  from: string;
  to: string;
  calls: number;
  failures: number;
}

export interface ServiceNode {
  service: string;
  requests: number;
  failures: number;
  /** Failures where no downstream call had failed: where an error starts. */
  origins: number;
  maxMs: number | null;
}

export interface ServiceTopology {
  nodes: ServiceNode[];
  edges: CallEdge[];
  traces: number;
}

function numeric(attributes: Record<string, unknown>, ...names: string[]): number | null {
  for (const name of names) {
    const value = Number(attributes[name] ?? NaN);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

const contains = (outer: Span, inner: Span, tolerance: number) =>
  outer.start - tolerance <= inner.start && outer.end + tolerance >= inner.end;

/** True when rounding alone could make two consecutive requests look nested. */
const mayBeSequential = (outer: Span, inner: Span) => inner.end <= outer.start + 1 || inner.start >= outer.end - 1;

/** Groups calls to the same endpoint, ignoring identifiers in the path. */
const endpoint = (span: Span) => `${span.service} ${span.label.replace(/\/[^/\s]*\d[^/\s]*/g, "/:id")}`;

/** Every request that could have made this call, closest in length first. */
function possibleCallers(spans: Span[], span: Span): Span[] {
  const length = (s: Span) => s.end - s.start;
  const larger = spans.filter((other) => other.service !== span.service && other.durationMs !== null && length(other) > length(span));
  const matches = [0, 1].map((tolerance) => larger.filter((other) => contains(other, span, tolerance))).find((list) => list.length > 0) ?? [];
  return matches.sort((a, b) => length(a) - length(b));
}

/** Caller service per endpoint, learned from the calls whose timing leaves no doubt. */
type KnownCallers = Map<string, string>;

/**
 * Rebuilds the call tree of one trace. Services do not report a parent span, so
 * the caller is taken to be the shortest request of another service whose time
 * range contains the call. Timestamps are rounded to the millisecond, so very
 * short calls can also appear inside a neighbour that merely ran before or
 * after them. Those cases are settled by callers known from other traces, then
 * by failure (a failed call rarely sits under a successful request), then by
 * preferring a request that clearly surrounds the call.
 */
export function buildSpans(events: TelemetryEvent[], known: KnownCallers = new Map()): Span[] {
  const groups = new Map<string, TelemetryEvent[]>();
  for (const event of events) {
    const key = `${event.service_slug}:${event.span_id ?? event.event_id}`;
    groups.set(key, [...(groups.get(key) ?? []), event]);
  }

  const spans: Span[] = [];
  for (const [id, group] of groups) {
    const sorted = [...group].sort((a, b) => a.event_time.localeCompare(b.event_time));
    const timed = sorted.find((e) => numeric(e.attributes, "duration_ms") !== null);
    const statuses = sorted.map((e) => numeric(e.attributes, "status_code", "http.status_code")).filter((v): v is number => v !== null);
    const durationMs = timed ? numeric(timed.attributes, "duration_ms") : null;
    const last = new Date(sorted[sorted.length - 1]!.event_time).getTime();
    const end = timed ? new Date(timed.event_time).getTime() : last;
    const start = durationMs !== null ? end - durationMs : new Date(sorted[0]!.event_time).getTime();
    const status = statuses.length > 0 ? Math.max(...statuses) : null;
    const described = sorted.find((e) => typeof e.attributes.path === "string") ?? sorted[0]!;
    const { method, path } = described.attributes;
    spans.push({
      id,
      service: sorted[0]!.service_slug,
      label: typeof path === "string" ? `${typeof method === "string" ? `${method} ` : ""}${path}` : described.message,
      start,
      end,
      durationMs,
      status,
      failed: status !== null ? status >= 500 : sorted.some((e) => e.severity === "ERROR" || e.severity === "FATAL"),
      parentId: null,
      depth: 0,
      events: sorted,
    });
  }

  const length = (span: Span) => span.end - span.start;
  for (const span of spans) {
    const callers = possibleCallers(spans, span);
    const clear = callers.filter((other) => !mayBeSequential(other, span));
    const parent =
      callers.find((other) => other.service === known.get(endpoint(span))) ??
      (span.failed ? callers.find((other) => other.failed) : undefined) ??
      clear[0] ??
      callers[0];
    span.parentId = parent?.id ?? null;
  }

  // A caller can round to the same length as its call. Link those only when the
  // caller is known, and never in a way that would close a loop.
  const byId = new Map(spans.map((span) => [span.id, span]));
  const isAbove = (ancestor: Span, span: Span) => {
    for (let at: Span | undefined = span; at; at = at.parentId ? byId.get(at.parentId) : undefined) if (at === ancestor) return true;
    return false;
  };
  for (const span of spans) {
    if (span.parentId) continue;
    const caller = known.get(endpoint(span));
    const match = spans.find((other) => other.service === caller && other.durationMs !== null && contains(other, span, 1) && !isAbove(span, other));
    span.parentId = match?.id ?? null;
  }

  const children = new Map<string | null, Span[]>();
  for (const span of spans) children.set(span.parentId, [...(children.get(span.parentId) ?? []), span]);
  const ordered: Span[] = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const span of (children.get(parentId) ?? []).sort((a, b) => a.start - b.start || length(b) - length(a))) {
      span.depth = depth;
      ordered.push(span);
      visit(span.id, depth + 1);
    }
  };
  visit(null, 0);
  return ordered;
}

/**
 * Failed requests whose own downstream calls all succeeded. A request that
 * surrounds another service's unlinked failure is left out, because it may
 * only be passing that failure on.
 */
export function failureOrigins(spans: Span[]): Set<string> {
  const failed = spans.filter((s) => s.failed);
  const failedParents = new Set(failed.map((s) => s.parentId));
  const surroundsFailure = (span: Span) =>
    failed.some((other) => other.service !== span.service && other.id !== span.parentId && other.durationMs !== null && span.durationMs !== null && contains(span, other, 0));
  return new Set(failed.filter((s) => !failedParents.has(s.id) && !surroundsFailure(s)).map((s) => s.id));
}

const isInternal = (span: Span) =>
  span.events.some((e) => typeof e.attributes.path === "string" && /^\/(internal|health)/.test(e.attributes.path as string));

/** Counts unambiguous callers across traces and keeps the most frequent one per endpoint. */
function learnCallers(traces: Iterable<TelemetryEvent[]>): KnownCallers {
  const votes = new Map<string, Map<string, number>>();
  for (const events of traces) {
    const spans = buildSpans(events);
    for (const span of spans) {
      const callers = possibleCallers(spans, span);
      if (callers.length === 0 || callers.some((other) => mayBeSequential(other, span))) continue;
      const tally = votes.get(endpoint(span)) ?? new Map<string, number>();
      tally.set(callers[0]!.service, (tally.get(callers[0]!.service) ?? 0) + 1);
      votes.set(endpoint(span), tally);
    }
  }
  return new Map([...votes].map(([key, tally]) => [key, [...tally].sort((a, b) => b[1] - a[1])[0]![0]]));
}

/** Combines many traces into one caller-to-callee graph. */
export function buildTopology(events: TelemetryEvent[]): ServiceTopology {
  const byTrace = new Map<string, TelemetryEvent[]>();
  for (const event of events) {
    if (event.trace_id) byTrace.set(event.trace_id, [...(byTrace.get(event.trace_id) ?? []), event]);
  }

  const nodes = new Map<string, ServiceNode>();
  const edges = new Map<string, CallEdge>();
  const known = learnCallers(byTrace.values());
  let traces = 0;
  for (const group of byTrace.values()) {
    const spans = buildSpans(group, known).filter((span) => !isInternal(span));
    if (spans.length === 0) continue;
    traces += 1;
    const origins = failureOrigins(spans);
    const byId = new Map(spans.map((span) => [span.id, span]));
    for (const span of spans) {
      const node = nodes.get(span.service) ?? { service: span.service, requests: 0, failures: 0, origins: 0, maxMs: null };
      node.requests += 1;
      if (span.failed) node.failures += 1;
      if (origins.has(span.id)) node.origins += 1;
      if (span.durationMs !== null) node.maxMs = Math.max(node.maxMs ?? 0, span.durationMs);
      nodes.set(span.service, node);

      const parent = span.parentId ? byId.get(span.parentId) : undefined;
      if (parent) {
        const key = `${parent.service}>${span.service}`;
        const edge = edges.get(key) ?? { from: parent.service, to: span.service, calls: 0, failures: 0 };
        edge.calls += 1;
        if (span.failed) edge.failures += 1;
        edges.set(key, edge);
      }
    }
  }
  return {
    nodes: [...nodes.values()].sort((a, b) => a.service.localeCompare(b.service)),
    edges: [...edges.values()],
    traces,
  };
}

/** Longest caller chain above each service, used as its column in the graph. */
export function topologyRanks({ nodes, edges }: ServiceTopology): Map<string, number> {
  const ranks = new Map(nodes.map((node) => [node.service, 0]));
  // Bounded passes, so a call loop between services cannot run forever.
  for (let pass = 1; pass < nodes.length; pass++) {
    let changed = false;
    for (const edge of edges) {
      const next = (ranks.get(edge.from) ?? 0) + 1;
      if (next > (ranks.get(edge.to) ?? 0) && next < nodes.length) {
        ranks.set(edge.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return ranks;
}
