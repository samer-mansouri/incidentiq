"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, GitBranch, RefreshCw, Search, X } from "lucide-react";
import { ApiClientError, apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type {
  ProjectService,
  TelemetryEvent,
  TelemetrySeverity,
  TraceCorrelationResult,
} from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";

const SEVERITIES: TelemetrySeverity[] = ["FATAL", "ERROR", "WARN", "INFO", "DEBUG", "TRACE"];

function severityClasses(severity: string): string {
  switch (severity.toUpperCase()) {
    case "FATAL":
    case "ERROR":
      return "border-red-300 bg-red-50 text-red-900";
    case "WARN":
      return "border-amber-300 bg-amber-50 text-amber-900";
    case "INFO":
      return "border-blue-300 bg-blue-50 text-blue-900";
    default:
      return "border-slate-300 bg-slate-100 text-slate-800";
  }
}

function formatTimestamp(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function toIsoOrUndefined(localValue: string): string | undefined {
  if (!localValue.trim()) return undefined;
  const date = new Date(localValue);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

export default function EvidencePage() {
  const { status: authStatus, selectedProjectId, selectedProject } = useAuth();

  const [services, setServices] = useState<ProjectService[]>([]);
  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const [serviceFilter, setServiceFilter] = useState("");
  const [severityFilter, setSeverityFilter] = useState("");
  const [traceFilter, setTraceFilter] = useState("");
  const [fromFilter, setFromFilter] = useState("");
  const [toFilter, setToFilter] = useState("");
  const [queryText, setQueryText] = useState("");

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  const [selectedTrace, setSelectedTrace] = useState<TraceCorrelationResult | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);

  useEffect(() => {
    if (authStatus !== "authenticated" || !selectedProjectId) {
      setServices([]);
      return;
    }
    void apiClient
      .listProjectServices(selectedProjectId)
      .then(setServices)
      .catch(() => setServices([]));
  }, [authStatus, selectedProjectId]);

  const loadLogs = useCallback(
    async (cursor?: string) => {
      if (!selectedProjectId) {
        setEvents([]);
        setNextCursor(null);
        setHasMore(false);
        return;
      }

      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const page = await apiClient.searchLogs(selectedProjectId, {
          service: serviceFilter || undefined,
          severity: severityFilter || undefined,
          trace_id: traceFilter.trim() || undefined,
          from: toIsoOrUndefined(fromFilter),
          to: toIsoOrUndefined(toFilter),
          q: queryText.trim() || undefined,
          cursor,
          limit: 50,
        });
        setEvents((prev) => (cursor ? [...prev, ...page.items] : page.items));
        setNextCursor(page.next_cursor);
        setHasMore(page.has_more);
      } catch (err) {
        if (err instanceof ApiClientError) {
          setError({
            message: err.message,
            code: err.code,
            correlationId: err.correlationId,
          });
        } else {
          setError({
            message: err instanceof Error ? err.message : "Failed to search telemetry logs.",
          });
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [
      selectedProjectId,
      serviceFilter,
      severityFilter,
      traceFilter,
      fromFilter,
      toFilter,
      queryText,
    ]
  );

  useEffect(() => {
    if (authStatus === "authenticated") {
      void loadLogs();
    }
  }, [authStatus, loadLogs]);

  const handleOpenTrace = async (traceId: string) => {
    if (!selectedProjectId) return;
    setTraceLoading(true);
    setTraceError(null);
    try {
      const result = await apiClient.getTrace(selectedProjectId, traceId);
      setSelectedTrace(result);
    } catch (err) {
      setTraceError(err instanceof Error ? err.message : "Failed to load trace correlation.");
    } finally {
      setTraceLoading(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const clearFilters = () => {
    setServiceFilter("");
    setSeverityFilter("");
    setTraceFilter("");
    setFromFilter("");
    setToFilter("");
    setQueryText("");
  };

  const serviceOptions = Array.from(
    new Set(
      services
        .map((s) => s.slug ?? s.name)
        .filter((v): v is string => typeof v === "string" && v.length > 0)
    )
  );

  return (
    <AppShell
      title="Evidence & Log Explorer"
      subtitle={
        selectedProject
          ? `Correlated telemetry logs and traces for ${selectedProject.name}`
          : "Select a project to explore telemetry evidence."
      }
    >
      {!selectedProjectId ? (
        <EmptyState
          title="No project selected"
          description="Select a project to search normalized telemetry logs and correlated traces."
        />
      ) : (
        <div className="space-y-4">
          {/* Filter Bar */}
          <section
            aria-label="Log filters"
            className="rounded-lg border border-slate-200 bg-white p-4"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label
                  htmlFor="evidence-search"
                  className="block text-xs font-medium text-slate-700"
                >
                  Message / Keyword
                </label>
                <div className="relative mt-1">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    id="evidence-search"
                    type="search"
                    value={queryText}
                    onChange={(e) => setQueryText(e.target.value)}
                    placeholder="Search log message..."
                    className="w-full rounded-md border border-slate-300 py-1.5 pl-8 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="evidence-service"
                  className="block text-xs font-medium text-slate-700"
                >
                  Service
                </label>
                <select
                  id="evidence-service"
                  value={serviceFilter}
                  onChange={(e) => setServiceFilter(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                >
                  <option value="">All services</option>
                  {serviceOptions.map((slug) => (
                    <option key={slug} value={slug}>
                      {slug}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="evidence-severity"
                  className="block text-xs font-medium text-slate-700"
                >
                  Severity
                </label>
                <select
                  id="evidence-severity"
                  value={severityFilter}
                  onChange={(e) => setSeverityFilter(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                >
                  <option value="">All severities</option>
                  {SEVERITIES.map((sev) => (
                    <option key={sev} value={sev}>
                      {sev}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="evidence-trace-id"
                  className="block text-xs font-medium text-slate-700"
                >
                  Trace ID
                </label>
                <input
                  id="evidence-trace-id"
                  type="text"
                  value={traceFilter}
                  onChange={(e) => setTraceFilter(e.target.value)}
                  placeholder="32-char hex trace ID"
                  className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                />
              </div>

              <div>
                <label
                  htmlFor="evidence-from"
                  className="block text-xs font-medium text-slate-700"
                >
                  From Time
                </label>
                <input
                  id="evidence-from"
                  type="datetime-local"
                  value={fromFilter}
                  onChange={(e) => setFromFilter(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                />
              </div>

              <div>
                <label htmlFor="evidence-to" className="block text-xs font-medium text-slate-700">
                  To Time
                </label>
                <input
                  id="evidence-to"
                  type="datetime-local"
                  value={toFilter}
                  onChange={(e) => setToFilter(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                />
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={clearFilters}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                Clear filters
              </button>
              <button
                type="button"
                onClick={() => void loadLogs()}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Refresh
              </button>
            </div>
          </section>

          {/* Correlated Trace Drawer / Panel */}
          {(traceLoading || traceError || selectedTrace) && (
            <section
              aria-label="Correlated trace timeline"
              className="rounded-lg border border-slate-300 bg-white p-4"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-950">
                    <GitBranch className="h-4 w-4 text-slate-700" aria-hidden="true" />
                    <span>Correlated Trace Timeline</span>
                  </h2>
                  {selectedTrace && (
                    <p className="mt-0.5 font-mono text-xs text-slate-600">
                      trace_id: {selectedTrace.trace_id} • services:{" "}
                      {selectedTrace.services.join(", ") || "—"}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedTrace(null);
                    setTraceError(null);
                  }}
                  aria-label="Close trace timeline"
                  className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {traceLoading ? (
                <div className="mt-3">
                  <LoadingState compact label="Loading correlated trace events" />
                </div>
              ) : traceError ? (
                <div className="mt-3">
                  <ErrorState title="Trace lookup failed" message={traceError} />
                </div>
              ) : selectedTrace && selectedTrace.events.length === 0 ? (
                <div className="mt-3">
                  <EmptyState
                    title="No events in trace"
                    description="No telemetry events matched this trace ID."
                  />
                </div>
              ) : selectedTrace ? (
                <ol className="mt-3 space-y-2 border-l-2 border-slate-200 pl-4">
                  {selectedTrace.events.map((ev) => (
                    <li key={ev.event_id} className="rounded border border-slate-200 bg-slate-50 p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className={`inline-flex rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${severityClasses(
                              ev.severity
                            )}`}
                          >
                            {ev.severity}
                          </span>
                          <span className="font-mono text-xs font-semibold text-slate-900">
                            {ev.service_slug}
                          </span>
                          {ev.span_id && (
                            <span className="font-mono text-[11px] text-slate-500">
                              span:{ev.span_id}
                            </span>
                          )}
                        </div>
                        <span className="font-mono text-[11px] text-slate-600">
                          {formatTimestamp(ev.event_time)}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-800">{ev.message}</p>
                    </li>
                  ))}
                </ol>
              ) : null}
            </section>
          )}

          {/* Log Results */}
          {loading ? (
            <LoadingState
              label="Searching telemetry logs"
              description="Querying normalized events from the Platform API."
            />
          ) : error ? (
            <ErrorState
              title="Failed to load telemetry logs"
              message={error.message}
              code={error.code}
              correlationId={error.correlationId}
              onRetry={() => void loadLogs()}
            />
          ) : events.length === 0 ? (
            <EmptyState
              title="No matching telemetry events"
              description="Adjust your filters or ingest telemetry events into this project."
            />
          ) : (
            <div className="space-y-3">
              <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                  <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-600">
                    <tr>
                      <th scope="col" className="w-8 px-3 py-3">
                        <span className="sr-only">Expand</span>
                      </th>
                      <th scope="col" className="px-3 py-3">
                        Timestamp
                      </th>
                      <th scope="col" className="px-3 py-3">
                        Severity
                      </th>
                      <th scope="col" className="px-3 py-3">
                        Service
                      </th>
                      <th scope="col" className="px-3 py-3">
                        Message
                      </th>
                      <th scope="col" className="px-3 py-3">
                        Trace ID
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {events.map((ev) => {
                      const expanded = Boolean(expandedIds[ev.event_id]);
                      return (
                        <React.Fragment key={ev.event_id}>
                          <tr className="hover:bg-slate-50">
                            <td className="px-3 py-2.5 align-top">
                              <button
                                type="button"
                                onClick={() => toggleExpand(ev.event_id)}
                                aria-expanded={expanded}
                                aria-label={
                                  expanded
                                    ? `Collapse raw values for ${ev.event_id}`
                                    : `Expand raw values for ${ev.event_id}`
                                }
                                className="rounded p-0.5 text-slate-600 hover:bg-slate-200 hover:text-slate-900"
                              >
                                {expanded ? (
                                  <ChevronDown className="h-4 w-4" />
                                ) : (
                                  <ChevronRight className="h-4 w-4" />
                                )}
                              </button>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono text-xs text-slate-600">
                              {formatTimestamp(ev.event_time)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 align-top">
                              <span
                                className={`inline-flex rounded border px-2 py-0.5 font-mono text-xs font-semibold ${severityClasses(
                                  ev.severity
                                )}`}
                              >
                                {ev.severity}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono text-xs font-medium text-slate-900">
                              {ev.service_slug}
                            </td>
                            <td className="max-w-md px-3 py-2.5 align-top text-xs text-slate-800">
                              <p className="break-words">{ev.message}</p>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono text-xs">
                              {ev.trace_id ? (
                                <button
                                  type="button"
                                  onClick={() => void handleOpenTrace(ev.trace_id!)}
                                  className="text-blue-700 underline-offset-2 hover:underline"
                                >
                                  {ev.trace_id.slice(0, 12)}...
                                </button>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>
                          </tr>
                          {expanded && (
                            <tr className="bg-slate-50">
                              <td colSpan={6} className="px-4 py-3">
                                <div className="space-y-2 text-xs">
                                  <div className="flex flex-wrap gap-x-6 gap-y-1 font-mono text-slate-700">
                                    <span>event_id: {ev.event_id}</span>
                                    <span>environment: {ev.environment}</span>
                                    <span>version: {ev.service_version ?? "—"}</span>
                                    <span>span_id: {ev.span_id ?? "—"}</span>
                                    <span>request_id: {ev.request_id ?? "—"}</span>
                                    <span>observed_time: {formatTimestamp(ev.observed_time)}</span>
                                  </div>
                                  <div>
                                    <p className="font-semibold text-slate-700">
                                      Raw Normalized Attributes
                                    </p>
                                    <pre className="mt-1 overflow-x-auto rounded border border-slate-200 bg-white p-2.5 font-mono text-[11px] text-slate-900">
                                      {JSON.stringify(ev.attributes ?? {}, null, 2)}
                                    </pre>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {hasMore && nextCursor && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void loadLogs(nextCursor)}
                    className="rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                  >
                    {loadingMore ? "Loading more..." : "Load more events"}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </AppShell>
  );
}
