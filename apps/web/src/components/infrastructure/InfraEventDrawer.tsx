"use client";

import React from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api-client";
import { formatNumber, humanize, shortId } from "@/lib/format";
import { useResource } from "@/lib/use-resource";
import type { InfraEventDetail } from "@/types/api";
import { EventLinks } from "@/components/infrastructure/EventLinks";
import { LogLevel } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { buttonClass } from "@/components/ui/Button";
import { Drawer } from "@/components/ui/Overlay";
import { Facts } from "@/components/ui/Panel";
import { Skeleton } from "@/components/ui/Skeleton";
import { Time } from "@/components/ui/Time";

function RelatedIncidents({ incidents }: { incidents: InfraEventDetail["incidents"] }) {
  return (
    <section>
      <h3 className="eyebrow mb-1">Related incidents</h3>
      {incidents.length === 0 ? (
        <p className="text-sm text-ink-3">No alert or investigation recorded a link to this event.</p>
      ) : (
        <ul className="space-y-3">
          {incidents.map((incident) => (
            <li key={incident.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-x-3 text-sm">
                <Link href={`/incidents/${incident.id}`} className="font-medium text-accent hover:underline">
                  {incident.title}
                </Link>
                <StatusBadge status={incident.state} />
              </div>
              <EventLinks incidentId={incident.id} links={incident.links} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** One event by its identifier, so that it stays reachable whatever time range the list shows. */
export function InfraEventDrawer({ projectId, eventId, onClose }: { projectId: string; eventId: string; onClose: () => void }) {
  const detail = useResource(`${projectId}:${eventId}`, () => apiClient.getInfraEvent(projectId, eventId));
  const event = detail.data?.event;
  return (
    <Drawer
      title="Infrastructure event"
      description={event ? `${humanize(event.source_type)} · ${event.category} / ${event.operation}` : undefined}
      onClose={onClose}
      footer={
        event?.trace_id ? (
          <Link href={`/evidence?trace=${encodeURIComponent(event.trace_id)}`} className={buttonClass()}>
            Open trace {shortId(event.trace_id, 12)}
          </Link>
        ) : undefined
      }
    >
      {detail.error ? (
        <p role="alert" className="text-sm text-critical">
          {detail.error.message}
        </p>
      ) : !event ? (
        <Skeleton className="h-60" />
      ) : (
        <div className="space-y-4">
          <pre className="whitespace-pre-wrap break-words rounded border border-line bg-sunken p-3 font-mono text-xs text-ink">{event.message}</pre>
          <RelatedIncidents incidents={detail.data!.incidents} />
          <Facts
            className="grid-cols-2"
            items={[
              { label: "Severity", value: <LogLevel level={event.severity.toUpperCase()} /> },
              { label: "Occurrences", value: formatNumber(event.occurrences) },
              { label: "First seen", value: <Time value={event.event_time} /> },
              { label: "Last seen", value: <Time value={event.last_seen_at} /> },
              { label: "Service", value: event.service_slug ?? "—", mono: true },
              { label: "Instance", value: event.source_instance, mono: true },
              { label: "Resource", value: event.resource_name ?? event.resource_kind ?? "—", mono: true },
              { label: "Host / container", value: [event.host, event.container].filter(Boolean).join(" / ") || "—", mono: true },
              { label: "Revision", value: event.revision ?? "—", mono: true },
              { label: "Previous revision", value: event.previous_revision ?? "—", mono: true },
            ]}
          />
          <div>
            <h3 className="eyebrow mb-1">Attributes</h3>
            <pre className="thin-scroll overflow-x-auto rounded border border-line bg-sunken p-3 font-mono text-xs text-ink">{JSON.stringify(event.attributes ?? {}, null, 2)}</pre>
          </div>
        </div>
      )}
    </Drawer>
  );
}
