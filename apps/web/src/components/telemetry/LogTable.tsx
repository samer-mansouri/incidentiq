"use client";

import React, { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatDateTime, shortId } from "@/lib/format";
import type { TelemetryEvent } from "@/types/api";
import { LogLevel } from "@/components/SeverityBadge";
import { CopyButton } from "@/components/ui/CopyButton";
import { Table, Td, Th } from "@/components/ui/Table";
import { Time } from "@/components/ui/Time";

const RAIL: Record<string, string> = {
  FATAL: "var(--chart-critical)",
  ERROR: "var(--chart-critical)",
  WARN: "var(--chart-warning)",
};

function EventDetail({ event, onTrace }: { event: TelemetryEvent; onTrace: (traceId: string) => void }) {
  const attributes = JSON.stringify(event.attributes, null, 2);
  const ids: Array<[string, string | null]> = [
    ["Trace", event.trace_id],
    ["Span", event.span_id],
    ["Request", event.request_id],
    ["Event", event.event_id],
  ];
  return (
    <div className="grid gap-4 bg-sunken px-4 py-3 lg:grid-cols-2">
      <dl className="grid content-start gap-x-3 gap-y-1 text-xs [grid-template-columns:5.5rem_minmax(0,1fr)]">
        {ids.map(([label, value]) => (
          <React.Fragment key={label}>
            <dt className="text-ink-3">{label}</dt>
            <dd className="flex items-center gap-1 font-mono text-ink">
              {label === "Trace" && value ? (
                <button type="button" onClick={() => onTrace(value)} className="break-all rounded text-left text-accent hover:underline">
                  {value}
                </button>
              ) : (
                <span className="break-all">{value ?? "not recorded"}</span>
              )}
              {value && <CopyButton value={value} label={`Copy ${label.toLowerCase()} ID`} />}
            </dd>
          </React.Fragment>
        ))}
        <dt className="text-ink-3">Occurred</dt>
        <dd className="num font-mono text-ink">{event.event_time}</dd>
        <dt className="text-ink-3">Received</dt>
        <dd className="num font-mono text-ink">{event.observed_time}</dd>
        <dt className="text-ink-3">Version</dt>
        <dd className="font-mono text-ink">{event.service_version ?? "not recorded"}</dd>
      </dl>
      <div className="min-w-0">
        <div className="mb-1 flex items-center justify-between text-xs text-ink-3">
          Attributes
          <CopyButton value={attributes} label="Copy attributes as JSON" />
        </div>
        <pre className="thin-scroll max-h-64 overflow-auto rounded border border-line bg-surface p-2.5 font-mono text-xs leading-5 text-ink">{attributes}</pre>
      </div>
    </div>
  );
}

/** Log events with expandable raw values and links into their trace. */
export function LogTable({ events, onTrace }: { events: TelemetryEvent[]; onTrace: (traceId: string) => void }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <Table label="Log events">
      <thead>
        <tr>
          <Th className="w-8">
            <span className="sr-only">Expand</span>
          </Th>
          <Th>Time</Th>
          <Th>Level</Th>
          <Th className="hidden sm:table-cell">Service</Th>
          <Th>Message</Th>
          <Th className="hidden md:table-cell">Trace</Th>
        </tr>
      </thead>
      <tbody>
        {events.map((event) => {
          const expanded = open.has(event.id);
          const Chevron = expanded ? ChevronDown : ChevronRight;
          return (
            <React.Fragment key={event.id}>
              <tr className="hover:bg-sunken">
                <Td className="w-8 py-1 pr-0" style={{ boxShadow: RAIL[event.severity] ? `inset 2px 0 0 ${RAIL[event.severity]}` : undefined }}>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={`${expanded ? "Collapse" : "Expand"} raw values for ${event.event_id}`}
                    onClick={() => toggle(event.id)}
                    className="flex h-6 w-6 items-center justify-center rounded text-ink-3 hover:text-ink"
                  >
                    <Chevron className="h-4 w-4" aria-hidden="true" />
                  </button>
                </Td>
                <Td className="whitespace-nowrap py-1.5 font-mono text-xs">
                  <span className="hidden sm:inline">
                    <span title={event.event_time}>{formatDateTime(event.event_time)}</span>
                  </span>
                  <span className="sm:hidden">
                    <Time value={event.event_time} format="clock" />
                  </span>
                </Td>
                <Td className="py-1.5">
                  <LogLevel level={event.severity} />
                </Td>
                <Td className="hidden whitespace-nowrap py-1.5 text-xs sm:table-cell">{event.service_slug}</Td>
                <Td className="min-w-44 break-words py-1.5 text-ink">
                  <span className="mr-1.5 text-xs text-ink-3 sm:hidden">{event.service_slug}</span>
                  <span>{event.message}</span>
                </Td>
                <Td className="hidden py-1.5 font-mono text-xs md:table-cell">
                  {event.trace_id ? (
                    <button type="button" onClick={() => onTrace(event.trace_id!)} className="rounded text-accent hover:underline" aria-label={`Open trace ${event.trace_id}`}>
                      {shortId(event.trace_id)}
                    </button>
                  ) : (
                    <span className="text-ink-3">—</span>
                  )}
                </Td>
              </tr>
              {expanded && (
                <tr>
                  <td colSpan={6} className="border-b border-line p-0">
                    <EventDetail event={event} onTrace={onTrace} />
                  </td>
                </tr>
              )}
            </React.Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}
