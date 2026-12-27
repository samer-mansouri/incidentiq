"use client";

import React, { useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api-client";
import { formatNumber, humanize } from "@/lib/format";
import { useResource } from "@/lib/use-resource";
import type { Incident } from "@/types/api";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { EventLinks } from "@/components/infrastructure/EventLinks";
import { InfraEventDrawer } from "@/components/infrastructure/InfraEventDrawer";
import { LogLevel } from "@/components/SeverityBadge";
import { Button, buttonClass } from "@/components/ui/Button";
import { Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { Time } from "@/components/ui/Time";

/** Events that an alert or an investigation of this incident recorded. Nothing is added because its time or service matches. */
export function InfraEvents({ incident }: { incident: Incident }) {
  const events = useResource(`${incident.id}:${incident.version}`, () => apiClient.listIncidentInfraEvents(incident.id));
  const [selected, setSelected] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const all = events.data?.items ?? [];
  // An event that raised an alert or that a hypothesis cites says more than one that was only read.
  const relevant = all.filter(({ links }) => links.some((l) => l.type === "alert" || l.use !== "collected"));
  const others = all.filter((item) => !relevant.includes(item));
  const items = showAll ? [...relevant, ...others] : relevant;
  const older = events.data?.alerts_without_events ?? 0;
  const service = incident.affected_services[0];
  return (
    <Panel
      title="Infrastructure events"
      description="Recorded by an alert or read by an investigation of this incident"
      flush
      actions={
        <Link href={`/infrastructure?${new URLSearchParams({ view: "events", range: "all", ...(service ? { service } : {}) })}`} className={buttonClass("ghost", "sm")}>
          {service ? `All events of ${service}` : "All events"}
        </Link>
      }
    >
      {events.error ? (
        <ErrorState title="Infrastructure events unavailable" {...events.error} onRetry={() => void events.reload()} />
      ) : !events.data ? (
        <SkeletonRows label="Loading infrastructure events" />
      ) : (
        <>
          {all.length === 0 ? (
            <EmptyState title="No linked infrastructure events" description="No alert or investigation of this incident recorded one." />
          ) : items.length === 0 ? (
            <p className="p-3 text-sm text-ink-3">No event raised an alert or is cited by a hypothesis.</p>
          ) : (
            <Table label="Infrastructure events of this incident">
              <thead>
                <tr>
                  <Th>Time</Th>
                  <Th>Severity</Th>
                  <Th>Event</Th>
                  <Th className="hidden md:table-cell">Link to this incident</Th>
                  <Th align="right" className="hidden lg:table-cell">
                    Count
                  </Th>
                </tr>
              </thead>
              <tbody>
                {items.map(({ event, links }) => (
                  <tr key={event.id} className="align-top hover:bg-sunken">
                    <Td className="whitespace-nowrap font-mono text-xs">
                      <Time value={event.event_time} />
                    </Td>
                    <Td>
                      <LogLevel level={event.severity.toUpperCase()} />
                    </Td>
                    <Td>
                      <button type="button" onClick={() => setSelected(event.id)} className="line-clamp-2 max-w-md rounded text-left text-ink hover:underline">
                        {event.message}
                      </button>
                      <span className="block text-2xs text-ink-3">
                        {humanize(event.source_type)}
                        {event.service_slug ? ` · ${event.service_slug}` : ""}
                      </span>
                    </Td>
                    <Td className="hidden md:table-cell">
                      <EventLinks incidentId={incident.id} links={links} />
                    </Td>
                    <Td align="right" className="hidden lg:table-cell">
                      {formatNumber(event.occurrences)}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {others.length > 0 && (
            <div className="px-3 py-2">
              <Button variant="ghost" size="sm" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
                {showAll ? "Hide events that were only read" : `Show ${formatNumber(others.length)} more that were read but not cited`}
              </Button>
            </div>
          )}
          {older > 0 && (
            <p className="px-3 py-2 text-xs text-ink-3">
              {older === 1 ? "One infrastructure alert" : `${formatNumber(older)} infrastructure alerts`} of this incident did not record which events triggered {older === 1 ? "it" : "them"}, so those links are unknown.
            </p>
          )}
        </>
      )}
      {selected && <InfraEventDrawer projectId={incident.project_id} eventId={selected} onClose={() => setSelected(null)} />}
    </Panel>
  );
}
