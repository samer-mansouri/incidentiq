"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api-client";
import { shortId } from "@/lib/format";
import { buildTopology } from "@/lib/trace";
import { useResource } from "@/lib/use-resource";
import type { Incident, InvestigationResponsePayload, TelemetryEvent } from "@/types/api";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { traceIdIn } from "@/components/incident/EvidenceDrawer";
import { InfraEvents } from "@/components/incident/InfraEvents";
import { LogTable } from "@/components/telemetry/LogTable";
import { ServiceGraph } from "@/components/telemetry/ServiceGraph";
import { TraceWaterfall } from "@/components/telemetry/TraceWaterfall";
import { buttonClass } from "@/components/ui/Button";
import { SelectField } from "@/components/ui/Field";
import { Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";

const TRACE_SAMPLE = 8;
const PADDING_MS = 5 * 60_000;

interface SignalData {
  services: string[];
  logs: TelemetryEvent[];
  traces: Array<{ id: string; events: TelemetryEvent[] }>;
}

const byTimeDesc = (a: TelemetryEvent, b: TelemetryEvent) => b.event_time.localeCompare(a.event_time);

/** Failing traces of the incident window, or its slowest ones when nothing failed. */
async function notableTraces(incident: Incident): Promise<string[]> {
  const range = { from: incident.opened_at, to: new Date(new Date(incident.last_seen_at).getTime() + 60_000).toISOString(), limit: 100 };
  const failing = await apiClient.searchTraces(incident.project_id, { ...range, outcome: "error" });
  const found = failing.length > 0 ? failing : await apiClient.searchTraces(incident.project_id, range);
  return [...found].sort((x, y) => (y.duration_ms ?? 0) - (x.duration_ms ?? 0)).map((t) => t.trace_id);
}

async function loadSignals(incident: Incident, cited: string[]): Promise<SignalData> {
  const search = async (names: Array<string | undefined>) => {
    const pages = await Promise.all(
      names.map((service) =>
        apiClient.searchLogs(incident.project_id, {
          service,
          severity: "WARN,ERROR,FATAL",
          from: new Date(new Date(incident.opened_at).getTime() - PADDING_MS).toISOString(),
          to: new Date(new Date(incident.last_seen_at).getTime() + PADDING_MS).toISOString(),
          limit: 50,
        })
      )
    );
    return pages.flatMap((page) => page.items).sort(byTimeDesc).slice(0, 50);
  };
  let services = incident.affected_services.slice(0, 6);
  let logs = await search(services.length > 0 ? services : [undefined]);
  // Reported incidents name the registered service; simulated ones log under a `sim-` prefix.
  if (logs.length === 0 && services.length > 0 && services.every((s) => !s.startsWith("sim-"))) {
    const prefixed = services.map((s) => `sim-${s}`);
    const found = await search(prefixed);
    if (found.length > 0) {
      services = prefixed;
      logs = found;
    }
  }
  const notable = await notableTraces(incident).catch(() => []);
  const logged = logs.map((e) => e.trace_id).filter((id): id is string => Boolean(id));
  const ids = [...new Set([...cited, ...notable.slice(0, TRACE_SAMPLE / 2), ...logged, ...notable])].slice(0, TRACE_SAMPLE);
  const settled = await Promise.allSettled(ids.map((id) => apiClient.getTrace(incident.project_id, id)));
  return {
    services,
    logs,
    traces: settled.flatMap((r) => (r.status === "fulfilled" && r.value.events.length > 0 ? [{ id: r.value.trace_id, events: r.value.events }] : [])),
  };
}

export function Signals({ incident, result, onTrace }: { incident: Incident; result: InvestigationResponsePayload | null; onTrace: (id: string) => void }) {
  const cited = useMemo(() => (result?.evidence_registry ?? []).map((e) => traceIdIn(e.excerpt)).filter((id): id is string => id !== null), [result]);
  const signals = useResource(`${incident.id}:${incident.version}:${cited.length}`, () => loadSignals(incident, cited));
  const [chosen, setChosen] = useState<string | null>(null);
  const topology = useMemo(() => buildTopology(signals.data?.traces.flatMap((t) => t.events) ?? []), [signals.data]);

  if (signals.error) return <ErrorState title="Telemetry unavailable" {...signals.error} onRetry={() => void signals.reload()} />;
  if (!signals.data) {
    return (
      <Panel flush>
        <SkeletonRows label="Loading correlated telemetry" />
      </Panel>
    );
  }

  const { services, logs, traces } = signals.data;
  const trace = traces.find((t) => t.id === chosen) ?? traces[0];
  return (
    <div className="space-y-4">
      <InfraEvents incident={incident} />
      <Panel title="Failure path" description={`How ${topology.traces} sampled ${topology.traces === 1 ? "trace" : "traces"} moved between services`}>
        {topology.nodes.length > 0 ? <ServiceGraph topology={topology} /> : <EmptyState title="No traces to map" description="No request traces were recorded for this incident's services and time window." />}
      </Panel>
      {trace && (
        <Panel
          title="Correlated trace"
          actions={
            <SelectField
              label="Trace"
              hideLabel
              className="w-44"
              value={trace.id}
              onChange={setChosen}
              options={traces.map((t) => ({ value: t.id, label: `${shortId(t.id, 12)}${cited.includes(t.id) ? " (cited)" : ""}` }))}
            />
          }
        >
          <TraceWaterfall key={trace.id} events={trace.events} />
        </Panel>
      )}
      <Panel
        title="Correlated warnings and errors"
        description={`${services.length > 0 ? services.join(", ") : "All services"}, within 5 minutes of the incident`}
        flush
        actions={
          <Link href={`/evidence?${new URLSearchParams({ ...(services.length === 1 ? { service: services[0]! } : {}), severity: "WARN,ERROR,FATAL" })}`} className={buttonClass("ghost", "sm")}>
            Open in Telemetry
          </Link>
        }
      >
        {logs.length > 0 ? <LogTable events={logs} onTrace={onTrace} /> : <EmptyState title="No matching log events" description="The affected services logged no warnings or errors in this window." />}
      </Panel>
    </div>
  );
}
