"use client";

import React, { Suspense } from "react";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { useQueryState } from "@/lib/query";
import { useResource } from "@/lib/use-resource";
import type { TimeRange } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { TopologyView } from "@/components/telemetry/TopologyView";
import { Button } from "@/components/ui/Button";
import { Panel } from "@/components/ui/Panel";
import { Skeleton } from "@/components/ui/Skeleton";
import { Segmented } from "@/components/ui/Tabs";

const RANGE_OPTIONS: Array<{ value: TimeRange; label: string }> = [
  { value: "15m", label: "15m" },
  { value: "1h", label: "1h" },
  { value: "6h", label: "6h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
];

function TopologyContent() {
  const { status, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const range = (RANGE_OPTIONS.find((r) => r.value === params.get("range"))?.value ??
    "1h") as TimeRange;
  const project = status === "authenticated" ? selectedProjectId : null;

  const topology = useResource(
    project ? `${project}:${range}` : null,
    () => apiClient.getTopology(project!, { range })
  );

  return (
    <AppShell
      title="Topology"
      subtitle="Observed call dependencies from trace spans, with declared-only links marked dashed"
      actions={
        project ? (
          <>
            <Segmented
              label="Topology range"
              value={range}
              options={RANGE_OPTIONS}
              onChange={(next) => setParams({ range: next === "1h" ? null : next })}
            />
            <Button onClick={() => void topology.reload()} disabled={topology.refreshing}>
              Refresh
            </Button>
          </>
        ) : undefined
      }
    >
      {!project ? (
        <EmptyState
          title="No project selected"
          description="Select a project to inspect its topology."
        />
      ) : topology.error ? (
        <ErrorState
          title="Topology unavailable"
          {...topology.error}
          onRetry={() => void topology.reload()}
        />
      ) : topology.loading || !topology.data ? (
        <Skeleton className="h-72" />
      ) : topology.data.nodes.length === 0 ? (
        <Panel>
          <EmptyState
            title="No topology in this range"
            description="No trace spans or declared dependencies were found for this time window."
          />
        </Panel>
      ) : (
        <TopologyView topology={topology.data} />
      )}
    </AppShell>
  );
}

export default function TopologyPage() {
  return (
    <Suspense>
      <TopologyContent />
    </Suspense>
  );
}
