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
  service: string | undefined;
  logs: TelemetryEvent[];
  traces: Array<{ id: string; events: TelemetryEvent[] }>;
}

async function loadSignals(incident: Incident, cited: string[]): Promise<SignalData> {
  const search = (service?: string) =>
    apiClient.searchLogs(incident.project_id, {
      service,
      severity: "WARN,ERROR,FATAL",
      from: new Date(new Date(incident.opened_at).getTime() - PADDING_MS).toISOString(),
      to: new Date(new Date(incident.last_seen_at).getTime() + PADDING_MS).toISOString(),
      limit: 50,
    });
  let service: string | undefined = incident.affected_services[0];
  let logs = await search(service);
  // Reported incidents name the registered service; simulated ones log under a `sim-` prefix.
  if (service && logs.items.length === 0 && !service.startsWith("sim-")) {
    const prefixed = await search(`sim-${service}`);
    if (prefixed.items.length > 0) {
      service = `sim-${service}`;
      logs = prefixed;
    }
  }
  const ids = [...new Set([...cited, ...logs.items.map((e) => e.trace_id).filter((id): id is string => Boolean(id))])].slice(0, TRACE_SAMPLE);
  const settled = await Promise.allSettled(ids.map((id) => apiClient.getTrace(incident.project_id, id)));
  return {
    service,
    logs: logs.items,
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

  const { service, logs, traces } = signals.data;
  const trace = traces.find((t) => t.id === chosen) ?? traces[0];
  return (
    <div className="space-y-4">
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
        description={`${service ?? "All services"}, within 5 minutes of the incident`}
        flush
        actions={
          <Link href={`/evidence?${new URLSearchParams({ ...(service ? { service } : {}), severity: "WARN,ERROR,FATAL" })}`} className={buttonClass("ghost", "sm")}>
            Open in Telemetry
          </Link>
        }
      >
        {logs.length > 0 ? <LogTable events={logs} onTrace={onTrace} /> : <EmptyState title="No matching log events" description="The affected service logged no warnings or errors in this window." />}
      </Panel>
    </div>
  );
}
