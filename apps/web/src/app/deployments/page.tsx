"use client";

import React, { Suspense, useMemo, useState } from "react";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatBetween, humanize, shortId } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { useResource } from "@/lib/use-resource";
import type { DeploymentRecord } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { SelectField } from "@/components/ui/Field";
import { Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Time } from "@/components/ui/Time";

const WINDOWS = [
  { value: "1h", label: "Last 1h", minutes: 60 },
  { value: "6h", label: "Last 6h", minutes: 360 },
  { value: "24h", label: "Last 24h", minutes: 1440 },
  { value: "7d", label: "Last 7d", minutes: 10_080 },
  { value: "", label: "All recorded", minutes: 0 },
];

function DeploymentRow({ deployment }: { deployment: DeploymentRecord }) {
  const [open, setOpen] = useState(false);
  const hasChanges = deployment.config_changes && deployment.config_changes.length > 0;
  return (
    <li className="relative pb-5 pl-6 last:pb-0">
      <span aria-hidden="true" className="absolute bottom-0 left-[3px] top-2 w-px bg-line" />
      <span aria-hidden="true" className="absolute left-0 top-1.5 h-[7px] w-[7px] rounded-full bg-accent" />
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="min-w-0 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-mono text-sm font-semibold text-ink">{deployment.service_slug}</span>
          <span className="rounded-sm border border-line px-1.5 font-mono text-2xs text-ink-2">
            {deployment.previous_revision ? `${shortId(deployment.previous_revision, 10)} → ` : ""}
            {shortId(deployment.revision, 10)}
          </span>
          <span className="text-xs text-ink-3">{humanize(deployment.kind)}</span>
          <StatusBadge status={deployment.status} />
        </div>
        <span className="num text-xs text-ink-3">
          <Time value={deployment.started_at} />
          {deployment.finished_at && ` (${formatBetween(deployment.started_at, deployment.finished_at)})`}
        </span>
      </div>
      {deployment.change_summary && (
        <p className="mt-1 max-w-prose text-sm text-ink-2">{deployment.change_summary}</p>
      )}
      <p className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-2xs text-ink-3">
        <span>env {deployment.environment}</span>
        <span>source {deployment.source}</span>
        {deployment.commit_sha && <span>commit {shortId(deployment.commit_sha, 8)}</span>}
        {deployment.image_digest && <span>digest {shortId(deployment.image_digest, 16)}</span>}
      </p>
      {hasChanges && (
        <div className="mt-1.5">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
            className="rounded text-xs font-medium text-accent hover:underline"
          >
            {open
              ? "Hide configuration changes"
              : `${deployment.config_changes.length} configuration ${deployment.config_changes.length === 1 ? "change" : "changes"}`}
          </button>
          {open && (
            <ul className="mt-1.5 space-y-1 rounded border border-line bg-sunken p-2.5 font-mono text-xs">
              {deployment.config_changes.map((change) => (
                <li key={change.key} className="break-words text-ink">
                  <span className="text-ink-3">{change.key}:</span>{" "}
                  <span className="text-ink-2">{change.before ?? "unset"}</span> →{" "}
                  <span className="font-medium text-ink">{change.after ?? "unset"}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

function DeploymentsContent() {
  const { status, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const service = params.get("service") ?? "";
  const window_ = params.get("window") ?? "7d";
  const project = status === "authenticated" ? selectedProjectId : null;

  const from = useMemo(() => {
    const minutes = WINDOWS.find((w) => w.value === window_)?.minutes ?? 0;
    return minutes > 0 ? new Date(Date.now() - minutes * 60_000).toISOString() : undefined;
  }, [window_]);

  const deployments = useResource(
    project ? `${project}:${service}:${window_}` : null,
    () => apiClient.listDeployments(project!, { service: service || undefined, from })
  );
  const services = useResource(project, () => apiClient.listProjectServices(project!));

  const items = deployments.data ?? [];
  const serviceOptions = [
    { value: "", label: "All services" },
    ...[
      ...new Set([
        ...(services.data?.map((s) => s.slug ?? "").filter(Boolean) ?? []),
        ...items.map((d) => d.service_slug),
        ...(service ? [service] : []),
      ]),
    ]
      .sort()
      .map((s) => ({ value: s, label: s })),
  ];

  return (
    <AppShell
      title="Deployments"
      subtitle="Recorded releases and configuration changes across services"
      actions={
        project ? (
          <Button onClick={() => void deployments.reload()} disabled={deployments.refreshing}>
            Refresh
          </Button>
        ) : undefined
      }
    >
      {!project ? (
        <EmptyState
          title="No project selected"
          description="Select a project to view its deployment timeline."
        />
      ) : (
        <Panel flush>
          <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
            <SelectField
              label="Service"
              hideLabel
              className="w-44"
              value={service}
              onChange={(v) => setParams({ service: v || null })}
              options={serviceOptions}
            />
            <SelectField
              label="Time window"
              hideLabel
              className="w-40"
              value={window_}
              onChange={(v) => setParams({ window: v || null })}
              options={WINDOWS.map((w) => ({ value: w.value, label: w.label }))}
            />
          </div>

          {deployments.error ? (
            <div className="p-3">
              <ErrorState
                title="Deployments unavailable"
                {...deployments.error}
                onRetry={() => void deployments.reload()}
              />
            </div>
          ) : deployments.loading ? (
            <SkeletonRows rows={6} label="Loading deployments" />
          ) : items.length === 0 ? (
            <EmptyState
              title="No deployments in this window"
              description="Try a longer window or clear the service filter."
            />
          ) : (
            <div className="p-4">
              <ol aria-label="Deployment timeline">
                {items.map((deployment) => (
                  <DeploymentRow key={deployment.id} deployment={deployment} />
                ))}
              </ol>
            </div>
          )}
        </Panel>
      )}
    </AppShell>
  );
}

export default function DeploymentsPage() {
  return (
    <Suspense>
      <DeploymentsContent />
    </Suspense>
  );
}
