"use client";

import React from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api-client";
import { humanize } from "@/lib/format";
import { useResource } from "@/lib/use-resource";
import type { Incident } from "@/types/api";
import { StatusBadge } from "@/components/StatusBadge";
import { Panel } from "@/components/ui/Panel";
import { Time } from "@/components/ui/Time";

/** Shows previously recorded incidents matching affected services, keeping validated vs unverified clear. */
export function SimilarIncidents({ incident }: { incident: Incident }) {
  const memory = useResource(
    `${incident.project_id}:memory:${incident.id}`,
    () => apiClient.listProjectMemory(incident.project_id, { limit: 25 })
  );

  if (memory.loading || memory.error || !memory.data) return null;

  const affected = new Set(incident.affected_services);
  const related = memory.data
    .filter((entry) => entry.incident_id !== incident.id && entry.trust !== "superseded")
    .filter(
      (entry) =>
        affected.size === 0 ||
        affected.has(entry.origin_service) ||
        entry.affected_services.some((s) => affected.has(s))
    )
    .slice(0, 5);

  if (related.length === 0) return null;

  return (
    <Panel
      title="Similar earlier incidents"
      description="Recorded incident memory matching affected services. Check trust before relying on a past diagnosis."
    >
      <ul className="divide-y divide-line">
        {related.map((entry) => (
          <li key={entry.id} className="space-y-1 py-2.5 first:pt-0 last:pb-0 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={entry.trust} />
                <span className="font-mono text-xs text-ink-3">{entry.origin_service}</span>
                <span className="font-mono text-xs text-ink-3">{humanize(entry.cause_category)}</span>
              </div>
              <span className="text-xs text-ink-3">
                <Time value={entry.occurred_at} format="relative" />
              </span>
            </div>
            <p className="text-ink">{entry.summary}</p>
            {entry.resolution && (
              <p className="text-xs text-ink-2">Resolution: {entry.resolution}</p>
            )}
            <Link
              href={`/incidents/${entry.incident_id}`}
              className="inline-block rounded text-xs text-accent hover:underline"
            >
              Open incident
            </Link>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
