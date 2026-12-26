"use client";

import React from "react";
import Link from "next/link";
import { GitCommitHorizontal } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { formatChangeTiming, humanize, shortId } from "@/lib/format";
import { useResource } from "@/lib/use-resource";
import type { Incident } from "@/types/api";
import { StatusBadge } from "@/components/StatusBadge";
import { Time } from "@/components/ui/Time";

const WINDOW_MS = 60 * 60_000;

/**
 * Shows recorded deployments around the incident start using strictly neutral
 * timing ("changed 6 min before") so the strip never implies causation.
 */
export function DeploymentsStrip({ incident }: { incident: Incident }) {
  const openedMs = Date.parse(incident.opened_at);
  const from = new Date(openedMs - WINDOW_MS).toISOString();
  const to = new Date(openedMs + WINDOW_MS).toISOString();

  const deployments = useResource(
    `${incident.project_id}:${incident.id}:${incident.opened_at}`,
    () => apiClient.listDeployments(incident.project_id, { from, to })
  );

  if (deployments.loading || deployments.error || !deployments.data || deployments.data.length === 0) {
    return null;
  }

  const affected = new Set(incident.affected_services);
  const items = [...deployments.data]
    .sort((a, b) => {
      const aMatch = affected.has(a.service_slug) ? 0 : 1;
      const bMatch = affected.has(b.service_slug) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return Math.abs(Date.parse(a.started_at) - openedMs) - Math.abs(Date.parse(b.started_at) - openedMs);
    })
    .slice(0, 6);

  return (
    <section
      aria-label="Deployments around incident start"
      className="rounded-md border border-line bg-surface px-3 py-2.5"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink-2">
          <GitCommitHorizontal className="h-3.5 w-3.5 text-ink-3" aria-hidden="true" />
          Changes within 1 hour of incident start
        </h2>
        <Link href="/deployments" className="rounded text-xs text-accent hover:underline">
          All deployments
        </Link>
      </div>
      <ul className="flex flex-wrap gap-2">
        {items.map((dep) => {
          const timing = formatChangeTiming(dep.started_at, incident.opened_at);
          return (
            <li
              key={dep.id}
              className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded border border-line bg-sunken px-2.5 py-1 text-xs"
            >
              <span className="font-mono font-medium text-ink">{dep.service_slug}</span>
              <span className="font-mono text-2xs text-ink-3">{shortId(dep.revision, 8)}</span>
              <span className="text-ink-2">{timing}</span>
              <span className="sr-only">
                {humanize(dep.kind)} at <Time value={dep.started_at} />
              </span>
              <StatusBadge status={dep.status} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
