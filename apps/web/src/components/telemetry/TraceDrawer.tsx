"use client";

import React from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api-client";
import { useResource } from "@/lib/use-resource";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { SpanWaterfall } from "@/components/telemetry/SpanWaterfall";
import { TraceWaterfall } from "@/components/telemetry/TraceWaterfall";
import { buttonClass } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { Drawer } from "@/components/ui/Overlay";

export function TraceDrawer({
  projectId,
  traceId,
  onClose,
}: {
  projectId: string;
  traceId: string;
  onClose: () => void;
}) {
  const trace = useResource(`${projectId}:${traceId}`, async () => {
    const spansRes = await apiClient.getTraceSpans(projectId, traceId).catch(() => null);
    if (spansRes && spansRes.spans.length > 0) {
      return { mode: "spans" as const, spans: spansRes.spans };
    }
    const logTrace = await apiClient.getTrace(projectId, traceId);
    return { mode: "logs" as const, events: logTrace.events };
  });

  return (
    <Drawer
      title="Trace"
      description={
        <span className="flex items-center gap-1 font-mono">
          <span className="break-all">{traceId}</span>
          <CopyButton value={traceId} label="Copy trace ID" />
        </span>
      }
      onClose={onClose}
      footer={
        <Link href={`/evidence?trace_id=${traceId}`} onClick={onClose} className={buttonClass()}>
          Show all logs in this trace
        </Link>
      }
    >
      {trace.error ? (
        <ErrorState title="Trace unavailable" {...trace.error} onRetry={() => void trace.reload()} />
      ) : trace.data?.mode === "spans" ? (
        <SpanWaterfall spans={trace.data.spans} />
      ) : trace.data?.mode === "logs" ? (
        <TraceWaterfall events={trace.data.events} />
      ) : (
        <LoadingState compact label="Loading trace" />
      )}
    </Drawer>
  );
}
