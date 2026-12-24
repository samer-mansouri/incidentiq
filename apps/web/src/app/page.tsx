"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { ApiClientError, apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type { Incident, ProjectService } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";

function formatTimestamp(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export default function OverviewPage() {
  const { status: authStatus, selectedProjectId, selectedProject } = useAuth();
  const [services, setServices] = useState<ProjectService[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  const loadOverview = useCallback(async () => {
    if (!selectedProjectId) {
      setServices([]);
      setIncidents([]);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const [servicesData, incidentsPage] = await Promise.all([
        apiClient.listProjectServices(selectedProjectId),
        apiClient.listProjectIncidents(selectedProjectId, { limit: 10 }),
      ]);
      setServices(servicesData);
      setIncidents(incidentsPage.items);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError({
          message: err.message,
          code: err.code,
          correlationId: err.correlationId,
        });
      } else {
        setError({
          message: err instanceof Error ? err.message : "Failed to load project overview.",
        });
      }
    } finally {
      setLoading(false);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    if (authStatus === "authenticated") {
      void loadOverview();
    }
  }, [authStatus, loadOverview]);

  const healthyCount = services.filter((s) => s.status === "healthy").length;
  const degradedOrDownCount = services.filter(
    (s) => s.status === "degraded" || s.status === "down"
  ).length;
  const activeIncidentsCount = incidents.filter(
    (i) => i.state !== "RESOLVED" && i.state !== "DISMISSED"
  ).length;

  return (
    <AppShell
      title="Operations Overview"
      subtitle={
        selectedProject
          ? `Project: ${selectedProject.name}${selectedProject.environment ? ` (${selectedProject.environment})` : ""}`
          : "Select a project to inspect service health and recent incidents."
      }
    >
      {!selectedProjectId ? (
        <EmptyState
          title="No project selected"
          description="Your account does not have an active project assigned yet. Contact an administrator or configure project membership."
        />
      ) : loading ? (
        <LoadingState
          label="Loading operations overview"
          description="Fetching service health and recent incidents from the Platform API."
        />
      ) : error ? (
        <ErrorState
          title="Failed to load overview"
          message={error.message}
          code={error.code}
          correlationId={error.correlationId}
          onRetry={() => void loadOverview()}
        />
      ) : (
        <div className="space-y-6">
          {/* Toolbar & Real Counts */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="grid w-full grid-cols-1 gap-4 sm:grid-cols-3 lg:w-auto lg:flex-1">
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium uppercase tracking-wide text-slate-600">
                  Registered Services
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold text-slate-950">
                  {services.length}
                </p>
                <p className="mt-1 text-xs text-slate-600">
                  {services.length > 0
                    ? `${healthyCount} healthy, ${degradedOrDownCount} degraded/down`
                    : "No services registered"}
                </p>
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium uppercase tracking-wide text-slate-600">
                  Recent Incidents
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold text-slate-950">
                  {incidents.length}
                </p>
                <p className="mt-1 text-xs text-slate-600">
                  {incidents.length > 0
                    ? `${activeIncidentsCount} active in latest page`
                    : "No incidents recorded"}
                </p>
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium uppercase tracking-wide text-slate-600">
                  Telemetry Ingestion
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold text-slate-950">
                  {services.length > 0 ? "Configured" : "Unconfigured"}
                </p>
                <p className="mt-1 text-xs text-slate-600">
                  Status derived from registered project services
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void loadOverview()}
              className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-900"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </button>
          </div>

          {/* Service Health Section */}
          <section aria-labelledby="service-health-heading" className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 id="service-health-heading" className="text-base font-semibold text-slate-950">
                Service Health
              </h2>
              <Link
                href="/settings"
                className="text-xs font-semibold text-slate-700 underline-offset-4 hover:text-slate-950 hover:underline"
              >
                Project settings
              </Link>
            </div>

            {services.length === 0 ? (
              <EmptyState
                title="No services registered"
                description="No telemetry or service heartbeats have been reported for this project yet."
              />
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {services.map((service) => (
                  <div
                    key={service.id}
                    className="rounded-lg border border-slate-200 bg-white p-4"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="truncate text-sm font-semibold text-slate-950">
                          {service.name}
                        </h3>
                        <p className="mt-0.5 font-mono text-xs text-slate-600">
                          {service.environment ?? "default"}
                          {service.version ? ` • v${service.version}` : ""}
                        </p>
                      </div>
                      <StatusBadge status={service.status} />
                    </div>
                    <dl className="mt-3 border-t border-slate-100 pt-2.5 text-xs text-slate-600">
                      <div className="flex justify-between gap-2">
                        <dt>Last heartbeat</dt>
                        <dd className="font-mono text-slate-800">
                          {formatTimestamp(service.last_heartbeat_at)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Recent Incidents Section */}
          <section aria-labelledby="recent-incidents-heading" className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 id="recent-incidents-heading" className="text-base font-semibold text-slate-950">
                Recent Incidents
              </h2>
              <Link
                href="/incidents"
                className="text-xs font-semibold text-slate-700 underline-offset-4 hover:text-slate-950 hover:underline"
              >
                View all incidents
              </Link>
            </div>

            {incidents.length === 0 ? (
              <EmptyState
                title="No incidents recorded"
                description="No open or historical incidents have been reported for this project."
              />
            ) : (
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
                        Services
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Last Seen
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {incidents.map((incident) => (
                      <tr key={incident.id} className="hover:bg-slate-50">
                        <td className="px-4 py-3">
                          <Link
                            href={`/incidents?selected=${encodeURIComponent(incident.id)}`}
                            className="font-medium text-slate-950 hover:underline"
                          >
                            {incident.title}
                          </Link>
                          <p className="mt-0.5 font-mono text-xs text-slate-500">{incident.id}</p>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <SeverityBadge severity={incident.severity} />
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <StatusBadge status={incident.state} />
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-700">
                          {incident.affected_services.length > 0
                            ? incident.affected_services.join(", ")
                            : "—"}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap font-mono text-xs text-slate-600">
                          {formatTimestamp(incident.last_seen_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </AppShell>
  );
}
