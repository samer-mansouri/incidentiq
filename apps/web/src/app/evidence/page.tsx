"use client";

import React, { Suspense, useMemo, useState } from "react";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatDateTime, formatDuration, formatNumber } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { buildTopology } from "@/lib/trace";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type { CursorPage, LogSearchParams, TelemetryEvent } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { TimeChart } from "@/components/charts/TimeChart";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LogTable } from "@/components/telemetry/LogTable";
import { ServiceGraph } from "@/components/telemetry/ServiceGraph";
import { TraceDrawer } from "@/components/telemetry/TraceDrawer";
import { Button } from "@/components/ui/Button";
import { SearchField, SelectField, TextField } from "@/components/ui/Field";
import { Notice, Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { TabPanel, Tabs } from "@/components/ui/Tabs";
import { Time } from "@/components/ui/Time";

const PAGE_SIZE = 100;
const MAP_PAGES = 5;

const WINDOWS: Record<string, { label: string; minutes: number }> = {
  "15m": { label: "Last 15 minutes", minutes: 15 },
  "1h": { label: "Last hour", minutes: 60 },
  "24h": { label: "Last 24 hours", minutes: 1440 },
  "7d": { label: "Last 7 days", minutes: 10_080 },
};
const WINDOW_OPTIONS = [{ value: "", label: "Any time" }, ...Object.entries(WINDOWS).map(([value, { label }]) => ({ value, label }))];

const LEVEL_OPTIONS = [
  { value: "", label: "All levels" },
  { value: "WARN,ERROR,FATAL", label: "Warnings and errors" },
  { value: "ERROR,FATAL", label: "Errors only" },
  { value: "WARN", label: "Warnings" },
  { value: "INFO", label: "Info" },
  { value: "DEBUG,TRACE", label: "Debug and trace" },
];

type View = "logs" | "traces" | "map";
const TABS: Array<{ id: View; label: string }> = [
  { id: "logs", label: "Logs" },
  { id: "traces", label: "Traces" },
  { id: "map", label: "Service map" },
];

const windowStart = (window_: string) => (WINDOWS[window_] ? new Date(Date.now() - WINDOWS[window_].minutes * 60_000).toISOString() : undefined);

/** Counts the loaded events per time slice; it does not claim to cover events that are not loaded. */
function volume(events: TelemetryEvent[]) {
  const stamps = events.map((e) => new Date(e.event_time).getTime());
  const first = Math.min(...stamps);
  const step = Math.max(1000, Math.ceil((Math.max(...stamps) - first + 1) / 48));
  const count = Math.floor((Math.max(...stamps) - first) / step) + 1;
  const buckets = Array.from({ length: count }, () => ({ error: 0, warn: 0, other: 0 }));
  events.forEach((event, i) => {
    const bucket = buckets[Math.floor((stamps[i]! - first) / step)]!;
    if (event.severity === "ERROR" || event.severity === "FATAL") bucket.error += 1;
    else if (event.severity === "WARN") bucket.warn += 1;
    else bucket.other += 1;
  });
  return { times: buckets.map((_, i) => new Date(first + i * step).toISOString()), buckets };
}

function LogExplorer({ projectId, onTrace }: { projectId: string; onTrace: (id: string) => void }) {
  const [params, setParams] = useQueryState();
  const q = params.get("q") ?? "";
  const service = params.get("service") ?? "";
  const severity = params.get("severity") ?? "";
  const window_ = params.get("window") ?? "";
  const traceId = params.get("trace_id") ?? "";
  const filtered = Boolean(q || service || severity || window_ || traceId);

  const key = JSON.stringify([projectId, q, service, severity, window_, traceId]);
  const query: LogSearchParams = useMemo(
    () => ({ q: q || undefined, service: service || undefined, severity: severity || undefined, trace_id: traceId || undefined, from: windowStart(window_), limit: PAGE_SIZE }),
    [q, service, severity, window_, traceId]
  );
  const logs = useResource<CursorPage<TelemetryEvent>>(key, () => apiClient.searchLogs(projectId, query));
  const known = useResource(projectId, async () => {
    // Measured names come first because logs are stored under them.
    const [insights, registered] = await Promise.allSettled([apiClient.getProjectInsights(projectId, "7d"), apiClient.listProjectServices(projectId)]);
    const measured = insights.status === "fulfilled" ? insights.value.services.map((s) => s.slug) : [];
    const declared = registered.status === "fulfilled" ? registered.value.map((s) => s.slug ?? "") : [];
    return measured.length > 0 ? measured : declared.filter(Boolean);
  });
  const [more, setMore] = useState<{ busy: boolean; error: ResourceError | null }>({ busy: false, error: null });

  const services = [...new Set([...(known.data ?? []), ...(service ? [service] : [])])].sort();
  const events = logs.data?.items ?? [];
  const chart = events.length > 1 ? volume(events) : null;

  const loadMore = async () => {
    const page = logs.data;
    if (!page?.next_cursor) return;
    setMore({ busy: true, error: null });
    try {
      const next = await apiClient.searchLogs(projectId, { ...query, cursor: page.next_cursor });
      logs.setData({ ...next, items: [...page.items, ...next.items] });
      setMore({ busy: false, error: null });
    } catch (err) {
      setMore({ busy: false, error: toResourceError(err) });
    }
  };
  const clear = () => setParams({ q: null, service: null, severity: null, window: null, trace_id: null });

  return (
    <Panel flush>
      <div className="grid grid-cols-2 gap-2 border-b border-line p-3 lg:grid-cols-[minmax(12rem,1fr)_repeat(3,minmax(0,11rem))_auto_auto]">
        <SearchField label="Search messages" placeholder="Search log messages" value={q} onCommit={(value) => setParams({ q: value })} className="col-span-2 lg:col-span-1" />
        <SelectField label="Service" hideLabel value={service} onChange={(value) => setParams({ service: value })} options={[{ value: "", label: "All services" }, ...services.map((s) => ({ value: s, label: s }))]} />
        <SelectField
          label="Level"
          hideLabel
          value={severity}
          onChange={(value) => setParams({ severity: value })}
          options={LEVEL_OPTIONS.some((o) => o.value === severity) ? LEVEL_OPTIONS : [...LEVEL_OPTIONS, { value: severity, label: severity }]}
        />
        <SelectField label="Time" hideLabel value={window_} onChange={(value) => setParams({ window: value })} options={WINDOW_OPTIONS} />
        <Button variant="ghost" onClick={clear} disabled={!filtered}>
          Clear filters
        </Button>
        <Button onClick={() => void logs.reload()} disabled={logs.refreshing} className="col-span-2 lg:col-span-1">
          Refresh
        </Button>
      </div>
      {traceId && (
        <div className="border-b border-line p-3">
          <Notice
            actions={
              <>
                <Button size="sm" onClick={() => onTrace(traceId)}>
                  Open waterfall
                </Button>
                <Button size="sm" onClick={() => setParams({ trace_id: null })}>
                  Remove filter
                </Button>
              </>
            }
          >
            Only events in trace <span className="break-all font-mono text-xs">{traceId}</span>
          </Notice>
        </div>
      )}
      {logs.error && (
        <div className="p-3">
          <ErrorState title="Logs unavailable" {...logs.error} onRetry={() => void logs.reload()} />
        </div>
      )}
      {logs.loading ? (
        <SkeletonRows rows={12} label="Loading log events" />
      ) : events.length === 0 && !logs.error ? (
        <EmptyState
          title={filtered ? "No events match these filters" : "No telemetry received yet"}
          description={filtered ? "Try a longer time window or a different search term." : "Create an ingestion key in Settings and point a collector at this project."}
          action={filtered ? <Button onClick={clear}>Clear filters</Button> : undefined}
        />
      ) : events.length > 0 ? (
        <>
          {chart && (
            <div className="border-b border-line px-4 py-3">
              <TimeChart
                title={`Volume of the ${formatNumber(events.length)} loaded events`}
                kind="columns"
                height={92}
                times={chart.times}
                format={(v) => formatNumber(v === null ? null : Math.round(v))}
                series={[
                  { key: "other", label: "Info and below", color: "var(--chart-neutral)", values: chart.buckets.map((b) => b.other) },
                  { key: "warn", label: "Warning", color: "var(--chart-warning)", values: chart.buckets.map((b) => b.warn) },
                  { key: "error", label: "Error", color: "var(--chart-critical)", values: chart.buckets.map((b) => b.error) },
                ]}
              />
            </div>
          )}
          <LogTable events={events} onTrace={onTrace} />
          <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs text-ink-3">
            <span className="num">
              {formatNumber(events.length)} events, {formatDateTime(events[events.length - 1]!.event_time)} to {formatDateTime(events[0]!.event_time)}
            </span>
            {more.error && <span className="text-critical">{more.error.message}</span>}
            {logs.data?.next_cursor && (
              <Button size="sm" onClick={() => void loadMore()} disabled={more.busy}>
                {more.busy ? "Loading…" : "Load older events"}
              </Button>
            )}
          </div>
        </>
      ) : null}
    </Panel>
  );
}

function ServiceMap({ projectId, onTrace }: { projectId: string; onTrace: (id: string) => void }) {
  const [params, setParams] = useQueryState();
  const window_ = params.get("window") ?? "";
  const selected = params.get("service");
  const sample = useResource(JSON.stringify([projectId, window_]), async () => {
    const from = windowStart(window_);
    const events: TelemetryEvent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAP_PAGES; page++) {
      const result = await apiClient.searchLogs(projectId, { from, limit: 200, cursor });
      events.push(...result.items);
      if (!result.next_cursor) return events;
      cursor = result.next_cursor;
    }
    // The oldest trace may be cut off by the sample limit, which would misplace its failure origin.
    const cut = events[events.length - 1]?.trace_id;
    return events.filter((e) => e.trace_id !== cut);
  });
  const topology = useMemo(() => buildTopology(sample.data ?? []), [sample.data]);

  const traces = useMemo(() => {
    const seen = new Map<string, { id: string; at: string; failed: boolean; label: string; longest: number }>();
    for (const event of sample.data ?? []) {
      if (!event.trace_id || (selected && event.service_slug !== selected)) continue;
      const code = Number(event.attributes.status_code ?? NaN);
      const entry = seen.get(event.trace_id) ?? { id: event.trace_id, at: event.event_time, failed: false, label: event.message, longest: -1 };
      entry.failed ||= code >= 500;
      // The longest request in a trace is the one the user made.
      const duration = Number(event.attributes.duration_ms ?? NaN);
      if (typeof event.attributes.path === "string" && duration > entry.longest) {
        entry.longest = duration;
        entry.label = `${event.attributes.method ?? ""} ${event.attributes.path}`.trim();
      }
      seen.set(event.trace_id, entry);
    }
    return [...seen.values()].filter((t) => !/\/(internal|health)/.test(t.label)).sort((a, b) => Number(b.failed) - Number(a.failed)).slice(0, 12);
  }, [sample.data, selected]);

  return (
    <div className="space-y-4">
      <Panel
        title="Service map"
        description="Built only from calls seen in recorded traces. Callers are inferred from request timing."
        actions={<SelectField label="Time" hideLabel className="w-40" value={window_} onChange={(value) => setParams({ window: value })} options={WINDOW_OPTIONS} />}
      >
        {sample.error ? (
          <ErrorState title="Traces unavailable" {...sample.error} onRetry={() => void sample.reload()} />
        ) : sample.loading ? (
          <SkeletonRows label="Loading traces" />
        ) : topology.nodes.length === 0 ? (
          <EmptyState title="No traces in this window" description="The map appears once services report requests that carry a trace ID." />
        ) : (
          <>
            <ServiceGraph topology={topology} selected={selected} onSelect={(service) => setParams({ service: service === selected ? null : service })} />
            <p className="num mt-3 text-xs text-ink-3">
              {formatNumber(topology.traces)} traces from the {formatNumber(sample.data?.length)} most recent events. Red marks calls that returned a server error.
            </p>
          </>
        )}
      </Panel>
      {traces.length > 0 && (
        <Panel title={selected ? `Traces through ${selected}` : "Sampled traces"} description="Failed traces first" flush>
          <Table label="Sampled traces">
            <thead>
              <tr>
                <Th>Trace</Th>
                <Th>Request</Th>
                <Th>Outcome</Th>
                <Th align="right">Time</Th>
              </tr>
            </thead>
            <tbody>
              {traces.map((trace) => (
                <tr key={trace.id} className="hover:bg-sunken">
                  <Td>
                    <button type="button" onClick={() => onTrace(trace.id)} className="rounded font-mono text-xs text-accent hover:underline">
                      {trace.id.slice(0, 12)}
                    </button>
                  </Td>
                  <Td className="font-mono text-xs">{trace.label}</Td>
                  <Td className={trace.failed ? "text-critical" : undefined}>{trace.failed ? "Server error" : "Completed"}</Td>
                  <Td align="right">
                    <Time value={trace.at} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Panel>
      )}
    </div>
  );
}

function TraceExplorer({ projectId, onTrace }: { projectId: string; onTrace: (id: string) => void }) {
  const [params, setParams] = useQueryState();
  const service = params.get("service") ?? "";
  const outcome = params.get("outcome") === "error" ? "error" : "all";
  const minDuration = params.get("min_duration_ms") ?? "";
  const window_ = params.get("window") ?? "1h";
  const filtered = Boolean(service || outcome === "error" || minDuration);

  const key = JSON.stringify([projectId, service, outcome, minDuration, window_]);
  const traces = useResource(key, () =>
    apiClient.searchTraces(projectId, {
      from: windowStart(window_),
      service: service || undefined,
      outcome,
      min_duration_ms: Number(minDuration) > 0 ? Number(minDuration) : undefined,
      limit: 50,
    })
  );
  const services = useResource(projectId, () => apiClient.listProjectServices(projectId));
  const serviceOptions = [
    { value: "", label: "All services" },
    ...[
      ...new Set([
        ...(services.data?.map((s) => s.slug ?? "").filter(Boolean) ?? []),
        ...(traces.data?.flatMap((t) => t.services) ?? []),
        ...(service ? [service] : []),
      ]),
    ]
      .sort()
      .map((s) => ({ value: s, label: s })),
  ];
  const clear = () => setParams({ service: null, outcome: null, min_duration_ms: null, window: null });

  return (
    <Panel flush>
      <div className="grid grid-cols-2 gap-2 border-b border-line p-3 lg:grid-cols-[repeat(4,minmax(0,12rem))_auto_auto]">
        <SelectField
          label="Service"
          hideLabel
          value={service}
          onChange={(v) => setParams({ service: v || null })}
          options={serviceOptions}
        />
        <SelectField
          label="Outcome"
          hideLabel
          value={outcome}
          onChange={(v) => setParams({ outcome: v === "error" ? "error" : null })}
          options={[
            { value: "all", label: "All outcomes" },
            { value: "error", label: "Errors only" },
          ]}
        />
        <TextField
          label="Min duration (ms)"
          hideLabel
          inputMode="numeric"
          placeholder="Min duration (ms)"
          value={minDuration}
          onChange={(v) => setParams({ min_duration_ms: v || null })}
        />
        <SelectField
          label="Time"
          hideLabel
          value={window_}
          onChange={(v) => setParams({ window: v === "1h" ? null : v })}
          options={WINDOW_OPTIONS.filter((o) => o.value !== "")}
        />
        <Button variant="ghost" onClick={clear} disabled={!filtered}>
          Clear filters
        </Button>
        <Button onClick={() => void traces.reload()} disabled={traces.refreshing} className="col-span-2 lg:col-span-1">
          Refresh
        </Button>
      </div>
      {traces.error && (
        <div className="p-3">
          <ErrorState title="Traces unavailable" {...traces.error} onRetry={() => void traces.reload()} />
        </div>
      )}
      {traces.loading ? (
        <SkeletonRows rows={8} label="Searching traces" />
      ) : !traces.data || traces.data.length === 0 ? (
        <EmptyState
          title={filtered ? "No traces match these filters" : "No traces recorded in this window"}
          description={filtered ? "Try a lower minimum duration or wider window." : "Traces appear once services send span batches."}
          action={filtered ? <Button onClick={clear}>Clear filters</Button> : undefined}
        />
      ) : (
        <Table label="Recorded traces">
          <thead>
            <tr>
              <Th>Trace</Th>
              <Th>Operation</Th>
              <Th className="hidden md:table-cell">Services</Th>
              <Th>Outcome</Th>
              <Th align="right">Spans</Th>
              <Th align="right">Duration</Th>
              <Th align="right" className="hidden sm:table-cell">Started</Th>
            </tr>
          </thead>
          <tbody>
            {traces.data.map((trace) => (
              <tr key={trace.trace_id} className="hover:bg-sunken">
                <Td>
                  <button
                    type="button"
                    onClick={() => onTrace(trace.trace_id)}
                    className="rounded font-mono text-xs text-accent hover:underline"
                  >
                    {trace.trace_id.slice(0, 12)}
                  </button>
                </Td>
                <Td className="font-mono text-xs">{trace.operation}</Td>
                <Td className="hidden font-mono text-xs md:table-cell">{trace.services.join(", ")}</Td>
                <Td className={trace.error_spans > 0 ? "font-medium text-critical" : "text-ok"}>
                  {trace.error_spans > 0 ? `${trace.error_spans} error` : "OK"}
                </Td>
                <Td align="right">{formatNumber(trace.spans)}</Td>
                <Td align="right">{formatDuration(trace.duration_ms)}</Td>
                <Td align="right" className="hidden sm:table-cell">
                  <Time value={trace.started_at} format="clock" />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Panel>
  );
}

function Telemetry() {
  const { status, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const project = status === "authenticated" ? selectedProjectId : null;
  const viewParam = params.get("view");
  const view: View = viewParam === "map" ? "map" : viewParam === "traces" ? "traces" : "logs";
  const trace = params.get("trace");
  const openTrace = (id: string) => setParams({ trace: id });

  return (
    <AppShell title="Telemetry" subtitle="Logs, traces and the calls between services">
      {!project ? (
        <EmptyState title="No project selected" description="Select a project to explore its telemetry." />
      ) : (
        <>
          <Tabs label="Telemetry views" idBase="telemetry" items={TABS} value={view} onChange={(next) => setParams({ view: next === "logs" ? null : next })} />
          <TabPanel idBase="telemetry" id={view} key={view}>
            {view === "map" ? (
              <ServiceMap projectId={project} onTrace={openTrace} />
            ) : view === "traces" ? (
              <TraceExplorer projectId={project} onTrace={openTrace} />
            ) : (
              <LogExplorer projectId={project} onTrace={openTrace} />
            )}
          </TabPanel>
          {trace && /^[0-9a-f]{32}$/i.test(trace) && <TraceDrawer projectId={project} traceId={trace} onClose={() => setParams({ trace: null })} />}
        </>
      )}
    </AppShell>
  );
}

export default function EvidencePage() {
  return (
    <Suspense>
      <Telemetry />
    </Suspense>
  );
}
