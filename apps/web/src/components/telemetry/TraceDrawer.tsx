"use client";

import React from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api-client";
import { useResource } from "@/lib/use-resource";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { TraceWaterfall } from "@/components/telemetry/TraceWaterfall";
import { buttonClass } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { Drawer } from "@/components/ui/Overlay";

export function TraceDrawer({ projectId, traceId, onClose }: { projectId: string; traceId: string; onClose: () => void }) {
  const trace = useResource(`${projectId}:${traceId}`, () => apiClient.getTrace(projectId, traceId));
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
      ) : trace.data ? (
        <TraceWaterfall events={trace.data.events} />
      ) : (
        <LoadingState compact label="Loading trace" />
      )}
    </Drawer>
  );
}
