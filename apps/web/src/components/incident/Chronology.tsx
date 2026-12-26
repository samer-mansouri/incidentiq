"use client";

import React, { useState } from "react";
import { apiClient } from "@/lib/api-client";
import { humanize } from "@/lib/format";
import { useResource } from "@/lib/use-resource";
import type { IncidentReport } from "@/types/api";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Time } from "@/components/ui/Time";
import { cx } from "@/components/ui/cx";

type Entry = IncidentReport["timeline"][number];

/** Collapses runs of the same event so repeated alerts do not bury decisions. */
export function groupTimeline(entries: Entry[]): Entry[][] {
  const groups: Entry[][] = [];
  for (const entry of [...entries].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
    const last = groups[groups.length - 1];
    if (last && last[0]!.event_type === entry.event_type) last.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

function dotTone(type: string): string {
  if (/failed|alert|opened/.test(type)) return "bg-critical";
  if (/resolved|succeeded/.test(type)) return "bg-ok";
  if (/review/.test(type)) return "bg-accent";
  return "bg-line-strong";
}

function Group({ entries }: { entries: Entry[] }) {
  const [open, setOpen] = useState(false);
  const shown = open ? entries : entries.slice(0, 1);
  const type = entries[0]!.event_type;
  return (
    <li className="relative pb-5 pl-6 last:pb-0">
      <span aria-hidden="true" className="absolute bottom-0 left-[3px] top-2 w-px bg-line" />
      <span aria-hidden="true" className={cx("absolute left-0 top-1.5 h-[7px] w-[7px] rounded-full", dotTone(type))} />
      <p className="text-xs text-ink-3">{humanize(type.replace(".", " "))}</p>
      <ul className="space-y-1.5">
        {shown.map((entry, i) => (
          <li key={i} className="grid gap-x-4 text-sm sm:grid-cols-[minmax(0,1fr)_auto]">
            <span className="break-words text-ink">{entry.summary}</span>
            <span className="text-xs text-ink-3">
              <Time value={entry.timestamp} />
            </span>
          </li>
        ))}
      </ul>
      {entries.length > 1 && (
        <button type="button" onClick={() => setOpen((prev) => !prev)} className="mt-1 rounded text-xs font-medium text-accent hover:underline">
          {open ? "Collapse" : `${entries.length - 1} more like this`}
        </button>
      )}
    </li>
  );
}

export function Chronology({ incidentId, version }: { incidentId: string; version: number }) {
  const report = useResource(`${incidentId}:${version}`, () => apiClient.getIncidentReport(incidentId));
  return (
    <Panel title="Chronology" description="Alerts, investigations and decisions in order">
      {report.error ? (
        <ErrorState title="Chronology unavailable" {...report.error} onRetry={() => void report.reload()} />
      ) : !report.data ? (
        <SkeletonRows label="Loading chronology" />
      ) : report.data.timeline.length === 0 ? (
        <EmptyState title="Nothing recorded yet" description="Events appear here as the incident develops." />
      ) : (
        <ol>
          {groupTimeline(report.data.timeline).map((entries, i) => (
            <Group key={i} entries={entries} />
          ))}
        </ol>
      )}
    </Panel>
  );
}
