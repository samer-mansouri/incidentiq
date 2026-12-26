"use client";

import React, { useMemo, useState } from "react";
import { formatClock, formatDuration } from "@/lib/format";
import { type Span, buildSpans, failureOrigins } from "@/lib/trace";
import type { TelemetryEvent } from "@/types/api";
import { LogLevel } from "@/components/SeverityBadge";
import { cx } from "@/components/ui/cx";

function SpanEvents({ span }: { span: Span }) {
  return (
    <ul className="space-y-1 border-l-2 border-line py-1 pl-3">
      {span.events.map((event) => (
        <li key={event.id} className="grid grid-cols-[5.5rem_3rem_minmax(0,1fr)] gap-2 text-xs">
          <span className="num font-mono text-ink-3">{formatClock(event.event_time, true)}</span>
          <LogLevel level={event.severity} />
          <span className="break-words text-ink">{event.message}</span>
        </li>
      ))}
    </ul>
  );
}

/** Timeline of one trace. Nesting is reconstructed from timing; see `buildSpans`. */
export function TraceWaterfall({ events }: { events: TelemetryEvent[] }) {
  const spans = useMemo(() => buildSpans(events), [events]);
  const origins = useMemo(() => failureOrigins(spans), [spans]);
  const [open, setOpen] = useState<string | null>(null);
  if (spans.length === 0) return <p className="text-sm text-ink-3">This trace has no recorded events.</p>;

  const start = Math.min(...spans.map((s) => s.start));
  const total = Math.max(1, Math.max(...spans.map((s) => s.end)) - start);

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3">
        <span className="num">
          {spans.length} {spans.length === 1 ? "request" : "requests"} over {formatDuration(total)}
        </span>
        <span>Nesting inferred from timing</span>
      </div>
      <ol className="divide-y divide-line border-y border-line">
        {spans.map((span) => {
          const left = ((span.start - start) / total) * 100;
          const width = Math.max(0.8, ((span.end - span.start) / total) * 100);
          const expanded = open === span.id;
          return (
            <li key={span.id}>
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setOpen(expanded ? null : span.id)}
                className="grid w-full grid-cols-[minmax(0,1fr)_4rem] items-center gap-x-3 gap-y-1 px-1 py-1.5 text-left -outline-offset-2 hover:bg-sunken sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_4rem]"
              >
                <span className="min-w-0" style={{ paddingLeft: span.depth * 14 }}>
                  <span className="flex items-center gap-2 text-sm font-medium text-ink">
                    <span className="truncate">{span.service}</span>
                    {span.status !== null && (
                      <span className={cx("num font-mono text-xs", span.failed ? "text-critical" : span.status >= 400 ? "text-warning" : "text-ink-3")}>{span.status}</span>
                    )}
                    {origins.has(span.id) && <span className="whitespace-nowrap rounded-sm bg-critical-soft px-1 text-2xs font-medium text-critical">Failure origin</span>}
                  </span>
                  <span className="block truncate font-mono text-2xs text-ink-3">{span.label}</span>
                </span>
                <span className="relative order-last col-span-2 h-3 rounded-sm bg-sunken sm:order-none sm:col-span-1">
                  <span
                    className="absolute inset-y-0 rounded-sm"
                    style={{
                      left: `${Math.min(left, 99)}%`,
                      width: `${Math.min(width, 100 - Math.min(left, 99))}%`,
                      background: span.failed ? "var(--chart-critical)" : "var(--chart-1)",
                    }}
                  />
                </span>
                <span className="num text-right text-xs text-ink-2">{span.durationMs === 0 ? "<1 ms" : formatDuration(span.durationMs)}</span>
              </button>
              {expanded && (
                <div className="px-2 pb-2">
                  <SpanEvents span={span} />
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
