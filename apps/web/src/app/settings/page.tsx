"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ApiClientError, apiClient, getApiBaseUrl } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type { ProjectService } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { StatusBadge } from "@/components/StatusBadge";

export default function SettingsPage() {
  const { status: authStatus, user, selectedProjectId, selectedProject } = useAuth();
  const [services, setServices] = useState<ProjectService[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  const loadServices = useCallback(async () => {
    if (!selectedProjectId) {
      setServices([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await apiClient.listProjectServices(selectedProjectId);
      setServices(data);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError({
          message: err.message,
          code: err.code,
          correlationId: err.correlationId,
        });
      } else {
        setError({
          message: err instanceof Error ? err.message : "Failed to load project services.",
        });
      }
    } finally {
      setLoading(false);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    if (authStatus === "authenticated") {
      void loadServices();
    }
  }, [authStatus, loadServices]);

  return (
    <AppShell
      title="Settings"
      subtitle="Active project configuration, registered services, and operator session details."
    >
      <div className="space-y-6">
        {/* Operator & API Info */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <section
            aria-labelledby="operator-profile-heading"
            className="rounded-lg border border-slate-200 bg-white p-5"
          >
            <h2 id="operator-profile-heading" className="text-base font-semibold text-slate-950">
              Operator Session
            </h2>
            <dl className="mt-4 space-y-2.5 text-sm">
              <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                <dt className="text-slate-600">Email</dt>
                <dd className="font-mono text-slate-950">{user?.email ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                <dt className="text-slate-600">User ID</dt>
                <dd className="font-mono text-slate-950">{user?.id ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-slate-600">Role</dt>
                <dd className="font-mono text-slate-950">{user?.role ?? "—"}</dd>
              </div>
            </dl>
          </section>

          <section
            aria-labelledby="project-info-heading"
            className="rounded-lg border border-slate-200 bg-white p-5"
          >
            <h2 id="project-info-heading" className="text-base font-semibold text-slate-950">
              Active Project &amp; API
            </h2>
            <dl className="mt-4 space-y-2.5 text-sm">
              <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                <dt className="text-slate-600">Project Name</dt>
                <dd className="font-medium text-slate-950">{selectedProject?.name ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                <dt className="text-slate-600">Project ID</dt>
                <dd className="font-mono text-slate-950">{selectedProject?.id ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                <dt className="text-slate-600">Environment</dt>
                <dd className="font-mono text-slate-950">
                  {selectedProject?.environment ?? "—"}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-slate-600">API Base URL</dt>
                <dd className="break-all font-mono text-xs text-slate-950">{getApiBaseUrl()}</dd>
              </div>
            </dl>
          </section>
        </div>

        {/* Registered Services */}
        <section aria-labelledby="registered-services-heading" className="space-y-3">
          <h2 id="registered-services-heading" className="text-base font-semibold text-slate-950">
            Registered Services
          </h2>

          {!selectedProjectId ? (
            <EmptyState
              title="No project selected"
              description="Select a project to view its registered services."
            />
          ) : loading ? (
            <LoadingState compact label="Loading registered services" />
          ) : error ? (
            <ErrorState
              title="Failed to load services"
              message={error.message}
              code={error.code}
              correlationId={error.correlationId}
              onRetry={() => void loadServices()}
            />
          ) : services.length === 0 ? (
            <EmptyState
              title="No services configured"
              description="No services have been registered under this project yet."
            />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-600">
                  <tr>
                    <th scope="col" className="px-4 py-3">
                      Service
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Environment
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Version
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Owner Team
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {services.map((service) => (
                    <tr key={service.id}>
                      <td className="px-4 py-3">
                        <p className="font-medium text-slate-950">
                          {service.display_name ?? service.name ?? service.slug ?? service.id}
                        </p>
                        <p className="font-mono text-xs text-slate-500">{service.id}</p>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <StatusBadge status={service.status ?? "unknown"} />
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-700">
                        {service.environment ?? "—"}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-700">
                        {service.version ?? "—"}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-700">
                        {service.owner_team ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
