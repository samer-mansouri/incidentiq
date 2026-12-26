"use client";

import React, { useMemo, useState } from "react";
import { AlertCircle, ChevronDown, ChevronRight } from "lucide-react";
import { formatDuration } from "@/lib/format";
import type { TraceSpan } from "@/types/api";
import { Facts } from "@/components/ui/Panel";
import { cx } from "@/components/ui/cx";

const SERVICE_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-serious)",
  "var(--chart-good)",
];

export function serviceColor(service: string): string {
  let hash = 0;
  for (let i = 0; i < service.length; i++) {
    hash = (hash * 31 + service.charCodeAt(i)) | 0;
  }
  return SERVICE_COLORS[Math.abs(hash) % SERVICE_COLORS.length]!;
}

export interface NestedSpan {
  span: TraceSpan;
  depth: number;
  startMs: number;
  endMs: number;
  isError: boolean;
}

/**
 * Orders spans depth-first using real `parent_span_id` relationships.
 * Orphan spans whose parent is missing are treated as roots; cycle protection
 * ensures every span is visited at most once.
 */
export function nestSpans(spans: TraceSpan[]): NestedSpan[] {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const children = new Map<string | null, TraceSpan[]>();

  for (const span of spans) {
    const parentId =
      span.parent_span_id &&
      span.parent_span_id !== span.span_id &&
      byId.has(span.parent_span_id)
        ? span.parent_span_id
        : null;
    const list = children.get(parentId) ?? [];
    list.push(span);
    children.set(parentId, list);
  }

  for (const list of children.values()) {
    list.sort(
      (a, b) =>
        Date.parse(a.start_time) - Date.parse(b.start_time) ||
        a.span_id.localeCompare(b.span_id)
    );
  }

  const ordered: NestedSpan[] = [];
  const visited = new Set<string>();

  const visit = (parentId: string | null, depth: number) => {
    for (const span of children.get(parentId) ?? []) {
      if (visited.has(span.span_id)) continue;
      visited.add(span.span_id);
      const startMs = Date.parse(span.start_time);
      const duration = Math.max(0, Number(span.duration_ms) || 0);
      const isError =
        span.status === "error" ||
        (span.http_status !== null && span.http_status >= 500);
      ordered.push({
        span,
        depth,
        startMs,
        endMs: startMs + duration,
        isError,
      });
      visit(span.span_id, depth + 1);
    }
  };

  visit(null, 0);

  // Visit any spans trapped in a parent cycle as top-level roots.
  for (const span of spans) {
    if (visited.has(span.span_id)) continue;
    visited.add(span.span_id);
    const startMs = Date.parse(span.start_time);
    const duration = Math.max(0, Number(span.duration_ms) || 0);
    ordered.push({
      span,
      depth: 0,
      startMs,
      endMs: startMs + duration,
      isError: span.status === "error" || (span.http_status !== null && span.http_status >= 500),
    });
    visit(span.span_id, 1);
  }

  return ordered;
}

export function SpanWaterfall({ spans }: { spans: TraceSpan[] }) {
  const ordered = useMemo(() => nestSpans(spans), [spans]);
  const [expanded, setExpanded] = useState<string | null>(null);

  if (ordered.length === 0) {
    return <p className="text-sm text-ink-3">This trace has no recorded spans.</p>;
  }

  const traceStart = Math.min(...ordered.map((n) => n.startMs));
  const traceEnd = Math.max(...ordered.map((n) => n.endMs));
  const totalMs = Math.max(1, traceEnd - traceStart);
  const services = [...new Set(ordered.map((n) => n.span.service_slug))].sort();
  const errorCount = ordered.filter((n) => n.isError).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3">
        <span className="num">
          {ordered.length} {ordered.length === 1 ? "span" : "spans"} over {formatDuration(totalMs)}
          {errorCount > 0 ? ` · ${errorCount} error` : ""}
        </span>
        <div className="flex flex-wrap items-center gap-3">
          {services.map((svc) => (
            <span key={svc} className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-sm"
                style={{ background: serviceColor(svc) }}
              />
              <span className="font-mono text-2xs">{svc}</span>
            </span>
          ))}
        </div>
      </div>

      <ol className="divide-y divide-line border-y border-line" aria-label="Trace spans">
        {ordered.map((item) => {
          const { span, depth, startMs, endMs, isError } = item;
          const left = ((startMs - traceStart) / totalMs) * 100;
          const width = Math.max(0.8, ((endMs - startMs) / totalMs) * 100);
          const isOpen = expanded === span.span_id;
          const color = isError ? "var(--chart-critical)" : serviceColor(span.service_slug);
          const attrs = Object.entries(span.attributes ?? {});

          return (
            <li key={span.span_id} data-depth={depth} data-span-id={span.span_id}>
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setExpanded(isOpen ? null : span.span_id)}
                className="grid w-full grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-x-3 gap-y-1 px-1 py-1.5 text-left -outline-offset-2 hover:bg-sunken sm:grid-cols-[minmax(0,2.2fr)_minmax(0,2.5fr)_4.5rem]"
              >
                <span
                  className="flex min-w-0 items-start gap-1"
                  style={{ paddingLeft: Math.min(depth, 8) * 14 }}
                >
                  {isOpen ? (
                    <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-medium text-ink">
                      <span
                        aria-hidden="true"
                        className="h-2 w-2 shrink-0 rounded-sm"
                        style={{ background: color }}
                      />
                      <span className="truncate font-mono text-xs">{span.service_slug}</span>
                      {span.http_status !== null && (
                        <span
                          className={cx(
                            "num font-mono text-2xs",
                            isError ? "text-critical" : span.http_status >= 400 ? "text-warning" : "text-ink-3"
                          )}
                        >
                          {span.http_status}
                        </span>
                      )}
                      {isError && (
                        <span className="inline-flex items-center gap-0.5 rounded-sm bg-critical-soft px-1 text-2xs font-medium text-critical">
                          <AlertCircle className="h-3 w-3" aria-hidden="true" />
                          Error
                        </span>
                      )}
                    </span>
                    <span className="block truncate font-mono text-2xs text-ink-3">
                      {span.operation}
                      {span.peer_service ? ` → ${span.peer_service}` : ""}
                    </span>
                  </span>
                </span>

                <span className="relative order-last col-span-2 h-3 rounded-sm bg-sunken sm:order-none sm:col-span-1">
                  <span
                    className="absolute inset-y-0 rounded-sm"
                    style={{
                      left: `${Math.min(left, 99)}%`,
                      width: `${Math.min(width, 100 - Math.min(left, 99))}%`,
                      background: color,
                    }}
                  />
                </span>

                <span className="num text-right text-xs text-ink-2">
                  {span.duration_ms > 0 && span.duration_ms < 1
                    ? "<1 ms"
                    : formatDuration(span.duration_ms)}
                </span>
              </button>

              {isOpen && (
                <div className="space-y-3 border-t border-line bg-sunken/60 px-3 py-3 text-xs">
                  <Facts
                    className="grid-cols-2 sm:grid-cols-3"
                    items={[
                      { label: "Span ID", value: span.span_id, mono: true },
                      { label: "Parent span", value: span.parent_span_id ?? "Root", mono: true },
                      { label: "Kind", value: span.kind },
                      { label: "Status", value: span.status },
                      { label: "Environment", value: span.environment },
                      { label: "Version", value: span.service_version ?? "—", mono: true },
                      ...(span.peer_service
                        ? [{ label: "Peer", value: `${span.peer_service}${span.peer_kind ? ` (${span.peer_kind})` : ""}`, mono: true }]
                        : []),
                    ]}
                  />
                  {attrs.length > 0 && (
                    <div>
                      <p className="eyebrow mb-1">Attributes</p>
                      <dl className="grid grid-cols-1 gap-1 rounded border border-line bg-surface p-2 font-mono sm:grid-cols-2">
                        {attrs.map(([k, v]) => (
                          <div key={k} className="min-w-0 break-all">
                            <dt className="inline text-ink-3">{k}: </dt>
                            <dd className="inline text-ink">
                              {typeof v === "string" ? v : JSON.stringify(v)}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
