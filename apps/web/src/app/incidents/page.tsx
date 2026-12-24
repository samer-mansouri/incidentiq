"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Search, X } from "lucide-react";
import { ApiClientError, apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type { Incident, IncidentSeverity, IncidentState } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";

const INCIDENT_STATES: IncidentState[] = [
  "OPEN",
  "INVESTIGATING",
  "INVESTIGATION_FAILED",
  "REVIEW_REQUIRED",
  "MITIGATING",
  "RESOLVED",
  "DISMISSED",
];

const INCIDENT_SEVERITIES: IncidentSeverity[] = ["critical", "high", "medium", "low"];

function formatTimestamp(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export default function IncidentsPage() {
  const { status: authStatus, selectedProjectId, selectedProject } = useAuth();

  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const [stateFilter, setStateFilter] = useState<IncidentState | "">("");
  const [severityFilter, setSeverityFilter] = useState<IncidentSeverity | "">("");
  const [searchQuery, setSearchQuery] = useState("");

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  const [selectedIncident, setSelectedIncident] = useState<Incident | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const loadIncidents = useCallback(
    async (cursor?: string) => {
      if (!selectedProjectId) {
        setIncidents([]);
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
        const page = await apiClient.listProjectIncidents(selectedProjectId, {
          state: stateFilter,
          severity: severityFilter,
          search: searchQuery.trim() || undefined,
          cursor,
          limit: 25,
        });
        setIncidents((prev) => (cursor ? [...prev, ...page.items] : page.items));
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
            message: err instanceof Error ? err.message : "Failed to load incidents.",
          });
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [selectedProjectId, stateFilter, severityFilter, searchQuery]
  );

  useEffect(() => {
    if (authStatus === "authenticated") {
      void loadIncidents();
    }
  }, [authStatus, loadIncidents]);

  const handleInspectIncident = async (incidentId: string) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const detail = await apiClient.getIncident(incidentId);
      setSelectedIncident(detail);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : "Failed to load incident details.");
    } finally {
      setDetailLoading(false);
    }
  };

  const filteredIncidents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return incidents.filter((item) => {
      if (stateFilter && item.state !== stateFilter) return false;
      if (severityFilter && item.severity !== severityFilter) return false;
      if (q) {
        const haystack = [
          item.title,
          item.id,
          item.fingerprint,
          ...item.affected_services,
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [incidents, stateFilter, severityFilter, searchQuery]);

  const clearFilters = () => {
    setStateFilter("");
    setSeverityFilter("");
    setSearchQuery("");
  };

  return (
    <AppShell
      title="Incidents"
      subtitle={
        selectedProject
          ? `Filterable incident queue for ${selectedProject.name}`
          : "Select a project to inspect incidents."
      }
    >
      {!selectedProjectId ? (
        <EmptyState
          title="No project selected"
          description="Select an active project in the top bar to view its incidents."
        />
      ) : (
        <div className="space-y-5">
          {/* Filter Controls */}
          <section
            aria-label="Incident filters"
            className="rounded-lg border border-slate-200 bg-white p-4"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label
                  htmlFor="incident-search"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Search
                </label>
                <div className="relative mt-1">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    id="incident-search"
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Title, ID, or service..."
                    className="block w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="incident-state-filter"
                  className="block text-xs font-semibold text-slate-700"
                >
                  State
                </label>
                <select
                  id="incident-state-filter"
                  value={stateFilter}
                  onChange={(e) => setStateFilter(e.target.value as IncidentState | "")}
                  className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                >
                  <option value="">All states</option>
                  {INCIDENT_STATES.map((state) => (
                    <option key={state} value={state}>
                      {state}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="incident-severity-filter"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Severity
                </label>
                <select
                  id="incident-severity-filter"
                  value={severityFilter}
                  onChange={(e) => setSeverityFilter(e.target.value as IncidentSeverity | "")}
                  className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                >
                  <option value="">All severities</option>
                  {INCIDENT_SEVERITIES.map((severity) => (
                    <option key={severity} value={severity}>
                      {severity}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-end gap-2">
                <button
                  type="button"
                  onClick={() => void loadIncidents()}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-900"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  Refresh
                </button>
                {(stateFilter || severityFilter || searchQuery) && (
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="inline-flex items-center justify-center rounded-md border border-slate-300 bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          </section>

          {/* Incident List */}
          {loading ? (
            <LoadingState
              label="Loading incidents"
              description="Querying incident records from the Platform API."
            />
          ) : error ? (
            <ErrorState
              title="Failed to load incidents"
              message={error.message}
              code={error.code}
              correlationId={error.correlationId}
              onRetry={() => void loadIncidents()}
            />
          ) : filteredIncidents.length === 0 ? (
            <EmptyState
              title="No matching incidents"
              description={
                stateFilter || severityFilter || searchQuery
                  ? "No incidents match the active filters. Try clearing or broadening your filter criteria."
                  : "No incidents have been recorded for this project yet."
              }
            />
          ) : (
            <div className="space-y-4">
              <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                  <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-600">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Incident
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Severity
                      </th>
                      <th scope="col" className="px-4 py-3">
                        State
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Origin
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Occurrences
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Last Seen
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {filteredIncidents.map((incident) => (
                      <tr key={incident.id} className="hover:bg-slate-50">
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => void handleInspectIncident(incident.id)}
                            className="text-left font-medium text-slate-950 hover:underline focus:outline-none focus:underline"
                          >
                            {incident.title}
                          </button>
                          <p className="mt-0.5 font-mono text-xs text-slate-500">
                            {incident.id} • {incident.affected_services.join(", ") || "no services"}
                          </p>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <SeverityBadge severity={incident.severity} />
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <StatusBadge status={incident.state} />
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap font-mono text-xs text-slate-700">
                          {incident.origin}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap font-mono text-xs text-slate-800">
                          {incident.occurrence_count}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap font-mono text-xs text-slate-600">
                          {formatTimestamp(incident.last_seen_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {hasMore && nextCursor && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void loadIncidents(nextCursor)}
                    className="rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                  >
                    {loadingMore ? "Loading..." : "Load more incidents"}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Selected Incident Detail Panel */}
          {(detailLoading || detailError || selectedIncident) && (
            <section
              aria-label="Incident details"
              className="rounded-lg border border-slate-300 bg-white p-5 shadow-sm"
            >
              <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-3">
                <div>
                  <h2 className="text-base font-semibold text-slate-950">
                    {selectedIncident ? selectedIncident.title : "Incident details"}
                  </h2>
                  {selectedIncident && (
                    <p className="mt-0.5 font-mono text-xs text-slate-500">
                      {selectedIncident.id}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedIncident(null);
                    setDetailError(null);
                  }}
                  aria-label="Close incident details"
                  className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              {detailLoading ? (
                <div className="mt-4">
                  <LoadingState compact label="Loading incident details" />
                </div>
              ) : detailError ? (
                <div className="mt-4">
                  <ErrorState message={detailError} />
                </div>
              ) : selectedIncident ? (
                <dl className="mt-4 grid grid-cols-1 gap-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt className="font-semibold text-slate-600">State</dt>
                    <dd className="mt-1">
                      <StatusBadge status={selectedIncident.state} />
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-600">Severity</dt>
                    <dd className="mt-1">
                      <SeverityBadge severity={selectedIncident.severity} />
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-600">Fingerprint</dt>
                    <dd className="mt-1 break-all font-mono text-slate-900">
                      {selectedIncident.fingerprint}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-600">Affected Services</dt>
                    <dd className="mt-1 font-mono text-slate-900">
                      {selectedIncident.affected_services.join(", ") || "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-600">Opened At</dt>
                    <dd className="mt-1 font-mono text-slate-900">
                      {formatTimestamp(selectedIncident.opened_at)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-600">Last Seen</dt>
                    <dd className="mt-1 font-mono text-slate-900">
                      {formatTimestamp(selectedIncident.last_seen_at)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-600">Resolved At</dt>
                    <dd className="mt-1 font-mono text-slate-900">
                      {formatTimestamp(selectedIncident.resolved_at)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-600">Version / Occurrences</dt>
                    <dd className="mt-1 font-mono text-slate-900">
                      v{selectedIncident.version} • {selectedIncident.occurrence_count}x
                    </dd>
                  </div>
                </dl>
              ) : null}
            </section>
          )}
        </div>
      )}
    </AppShell>
  );
}
