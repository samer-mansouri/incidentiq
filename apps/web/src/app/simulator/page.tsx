"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Play, RefreshCw, ShieldAlert, Square, Trash2 } from "lucide-react";
import { ApiClientError, apiClient, getSimulatorBaseUrl } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type {
  AllowedScenarioId,
  DemoRun,
  FaultInjectionResponse,
  Incident,
  TelemetryEvent,
} from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { StatusBadge } from "@/components/StatusBadge";

const STORAGE_RUN_KEY = "incidentiq_active_demo_run_id";

const SCENARIO_OPTIONS: Array<{
  id: AllowedScenarioId;
  label: string;
  description: string;
}> = [
  {
    id: "S00",
    label: "S00 — Healthy Baseline",
    description: "Clears payment fault and records healthy baseline ground truth.",
  },
  {
    id: "S01",
    label: "S01 — Payment Outage (503)",
    description: "Injects sustained HTTP 503 errors on sim-payment.",
  },
  {
    id: "S09",
    label: "S09 — Brief Transient Fault",
    description: "Injects short-lived transient fault/latency on sim-payment.",
  },
];

export default function SimulatorPage() {
  const { status: authStatus, selectedProjectId, selectedProject } = useAuth();

  const [rps, setRps] = useState(10);
  const [seed, setSeed] = useState(42);
  const [runDuration, setRunDuration] = useState(120);

  const [activeRun, setActiveRun] = useState<DemoRun | null>(null);
  const [activeFault, setActiveFault] = useState<FaultInjectionResponse | null>(null);
  const [scenarioId, setScenarioId] = useState<AllowedScenarioId>("S01");
  const [faultDuration, setFaultDuration] = useState(60);
  const [transientMode, setTransientMode] = useState<"error_503" | "latency">("error_503");

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [simError, setSimError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  const [observedLogs, setObservedLogs] = useState<TelemetryEvent[]>([]);
  const [observedIncidents, setObservedIncidents] = useState<Incident[]>([]);
  const [telemetryLoading, setTelemetryLoading] = useState(false);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);

  const loadObservedTelemetry = useCallback(async () => {
    if (!selectedProjectId) {
      setObservedLogs([]);
      setObservedIncidents([]);
      return;
    }
    setTelemetryLoading(true);
    setTelemetryError(null);
    try {
      const [logsPage, incidentsPage] = await Promise.all([
        apiClient.searchLogs(selectedProjectId, { limit: 25 }),
        apiClient.listProjectIncidents(selectedProjectId, { limit: 5 }),
      ]);
      setObservedLogs(logsPage.items);
      setObservedIncidents(incidentsPage.items);
    } catch (err) {
      setTelemetryError(err instanceof Error ? err.message : "Failed to fetch observed telemetry.");
    } finally {
      setTelemetryLoading(false);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    if (authStatus === "authenticated") {
      void loadObservedTelemetry();
    }
  }, [authStatus, loadObservedTelemetry]);

  useEffect(() => {
    if (authStatus !== "authenticated" || typeof window === "undefined") return;
    const savedRunId = window.sessionStorage.getItem(STORAGE_RUN_KEY);
    if (!savedRunId) return;
    void apiClient
      .getDemoRun(savedRunId)
      .then((run) => setActiveRun(run))
      .catch(() => {
        window.sessionStorage.removeItem(STORAGE_RUN_KEY);
      });
  }, [authStatus]);

  const persistRun = (run: DemoRun | null) => {
    setActiveRun(run);
    if (typeof window !== "undefined") {
      if (run) {
        window.sessionStorage.setItem(STORAGE_RUN_KEY, run.id);
      } else {
        window.sessionStorage.removeItem(STORAGE_RUN_KEY);
      }
    }
  };

  const handleStartRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId) return;

    const boundedRps = Math.min(30, Math.max(1, Math.trunc(rps)));
    const boundedDuration = Math.min(300, Math.max(10, Math.trunc(runDuration)));

    setBusyAction("start");
    setSimError(null);
    try {
      const run = await apiClient.createDemoRun({
        demo_project_id: selectedProjectId,
        seed: Math.trunc(seed),
        workload_config: {
          rps: boundedRps,
          duration_seconds: boundedDuration,
        },
      });
      persistRun(run);
      setActiveFault(null);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSimError({ message: err.message, code: err.code, correlationId: err.correlationId });
      } else {
        setSimError({ message: err instanceof Error ? err.message : "Failed to start run." });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshRun = async () => {
    if (!activeRun) return;
    setBusyAction("refresh");
    setSimError(null);
    try {
      const updated = await apiClient.getDemoRun(activeRun.id);
      persistRun(updated);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSimError({ message: err.message, code: err.code, correlationId: err.correlationId });
      } else {
        setSimError({ message: err instanceof Error ? err.message : "Failed to refresh run." });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopRun = async () => {
    if (!activeRun) return;
    setBusyAction("stop");
    setSimError(null);
    try {
      const updated = await apiClient.stopDemoRun(activeRun.id);
      persistRun(updated);
      setActiveFault(null);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSimError({ message: err.message, code: err.code, correlationId: err.correlationId });
      } else {
        setSimError({ message: err instanceof Error ? err.message : "Failed to stop run." });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleInjectFault = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRun) return;
    const boundedDuration = Math.min(300, Math.max(1, Math.trunc(faultDuration)));
    setBusyAction("inject");
    setSimError(null);
    try {
      const res = await apiClient.injectDemoFault(activeRun.id, {
        scenario_id: scenarioId,
        service: "payment",
        duration_seconds: boundedDuration,
        parameters:
          scenarioId === "S09"
            ? { mode: transientMode, latency_ms: transientMode === "latency" ? 500 : undefined }
            : scenarioId === "S01"
              ? { status_code: 503 }
              : undefined,
      });
      setActiveFault(res.active ? res : null);
      const updated = await apiClient.getDemoRun(activeRun.id);
      persistRun(updated);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSimError({ message: err.message, code: err.code, correlationId: err.correlationId });
      } else {
        setSimError({ message: err instanceof Error ? err.message : "Failed to inject fault." });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearFault = async () => {
    if (!activeRun || !activeFault) return;
    setBusyAction("clear");
    setSimError(null);
    try {
      await apiClient.clearDemoFault(activeRun.id, activeFault.fault_id);
      setActiveFault(null);
      const updated = await apiClient.getDemoRun(activeRun.id);
      persistRun(updated);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSimError({ message: err.message, code: err.code, correlationId: err.correlationId });
      } else {
        setSimError({ message: err instanceof Error ? err.message : "Failed to clear fault." });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const observedErrorCount = observedLogs.filter(
    (l) => l.severity === "ERROR" || l.severity === "FATAL"
  ).length;

  return (
    <AppShell
      title="Simulator Control Panel"
      subtitle={
        selectedProject
          ? `Bounded traffic & allowlisted fault injection (${getSimulatorBaseUrl()})`
          : "Select a project to manage simulation runs."
      }
    >
      {!selectedProjectId ? (
        <EmptyState
          title="No project selected"
          description="Select a project to start bounded simulation runs and observe real telemetry."
        />
      ) : (
        <div className="space-y-6">
          {simError && (
            <ErrorState
              title="Simulator request failed"
              message={simError.message}
              code={simError.code}
              correlationId={simError.correlationId}
            />
          )}

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Run Lifecycle Card */}
            <section
              aria-labelledby="sim-run-heading"
              className="rounded-lg border border-slate-200 bg-white p-5"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 id="sim-run-heading" className="text-base font-semibold text-slate-950">
                  Traffic &amp; Scenario Run
                </h2>
                {activeRun && <StatusBadge status={activeRun.state} />}
              </div>

              {activeRun && activeRun.state !== "FINISHED" && activeRun.state !== "FAILED" ? (
                <div className="mt-4 space-y-3 text-sm">
                  <dl className="space-y-1.5 rounded border border-slate-200 bg-slate-50 p-3 text-xs">
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-600">Run ID</dt>
                      <dd className="font-mono text-slate-950">{activeRun.id}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-600">Seed</dt>
                      <dd className="font-mono text-slate-950">{activeRun.seed}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-600">Target RPS</dt>
                      <dd className="font-mono text-slate-950">
                        {activeRun.workload_config?.rps ?? "—"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-600">Started At</dt>
                      <dd className="font-mono text-slate-950">
                        {new Date(activeRun.started_at).toLocaleString()}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleRefreshRun()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      Refresh State
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleStopRun()}
                      className="inline-flex items-center gap-1.5 rounded-md bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-800 disabled:opacity-50"
                    >
                      <Square className="h-3.5 w-3.5" aria-hidden="true" />
                      {busyAction === "stop" ? "Stopping..." : "Stop Run"}
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={(e) => void handleStartRun(e)} className="mt-4 space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label htmlFor="sim-rps" className="block text-xs font-medium text-slate-700">
                        RPS (1–30)
                      </label>
                      <input
                        id="sim-rps"
                        type="number"
                        min={1}
                        max={30}
                        value={rps}
                        onChange={(e) => setRps(Number(e.target.value))}
                        className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="sim-duration"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Duration (10–300s)
                      </label>
                      <input
                        id="sim-duration"
                        type="number"
                        min={10}
                        max={300}
                        value={runDuration}
                        onChange={(e) => setRunDuration(Number(e.target.value))}
                        className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                      />
                    </div>
                    <div>
                      <label htmlFor="sim-seed" className="block text-xs font-medium text-slate-700">
                        Seed
                      </label>
                      <input
                        id="sim-seed"
                        type="number"
                        value={seed}
                        onChange={(e) => setSeed(Number(e.target.value))}
                        className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={busyAction !== null}
                    className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    {busyAction === "start" ? "Starting..." : "Start Bounded Run"}
                  </button>
                </form>
              )}
            </section>

            {/* Fault Injection Card */}
            <section
              aria-labelledby="sim-fault-heading"
              className="rounded-lg border border-slate-200 bg-white p-5"
            >
              <h2
                id="sim-fault-heading"
                className="flex items-center gap-2 text-base font-semibold text-slate-950"
              >
                <ShieldAlert className="h-4 w-4 text-amber-600" aria-hidden="true" />
                <span>Allowlisted Fault Injection</span>
              </h2>
              <p className="mt-1 text-xs text-slate-600">
                Only allowlisted scenarios (S00, S01, S09) on sim-payment with bounded watchdog
                expiration (max 300s).
              </p>

              {!activeRun || activeRun.state === "FINISHED" || activeRun.state === "FAILED" ? (
                <div className="mt-4">
                  <EmptyState
                    title="No active run"
                    description="Start a simulation run first to inject or clear allowlisted faults."
                  />
                </div>
              ) : activeFault ? (
                <div className="mt-4 space-y-3">
                  <div className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                    <p className="font-semibold">Fault Active: {activeFault.fault_id}</p>
                    <p className="mt-1 font-mono">
                      Expires:{" "}
                      {activeFault.expires_at
                        ? new Date(activeFault.expires_at).toLocaleString()
                        : "—"}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleClearFault()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-100 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    {busyAction === "clear" ? "Clearing..." : "Clear Active Fault"}
                  </button>
                </div>
              ) : (
                <form onSubmit={(e) => void handleInjectFault(e)} className="mt-4 space-y-3">
                  <div>
                    <label
                      htmlFor="sim-scenario"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Scenario
                    </label>
                    <select
                      id="sim-scenario"
                      value={scenarioId}
                      onChange={(e) => setScenarioId(e.target.value as AllowedScenarioId)}
                      className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                    >
                      {SCENARIO_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-xs text-slate-600">
                      {SCENARIO_OPTIONS.find((o) => o.id === scenarioId)?.description}
                    </p>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="sim-fault-duration"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Duration (1–300s)
                      </label>
                      <input
                        id="sim-fault-duration"
                        type="number"
                        min={1}
                        max={300}
                        value={faultDuration}
                        onChange={(e) => setFaultDuration(Number(e.target.value))}
                        className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                      />
                    </div>
                    {scenarioId === "S09" && (
                      <div>
                        <label
                          htmlFor="sim-transient-mode"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Transient Mode
                        </label>
                        <select
                          id="sim-transient-mode"
                          value={transientMode}
                          onChange={(e) =>
                            setTransientMode(e.target.value as "error_503" | "latency")
                          }
                          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                        >
                          <option value="error_503">Short 503 Blip</option>
                          <option value="latency">Latency Spike (500ms)</option>
                        </select>
                      </div>
                    )}
                  </div>

                  <button
                    type="submit"
                    disabled={busyAction !== null}
                    className="rounded-md bg-amber-700 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
                  >
                    {busyAction === "inject" ? "Applying..." : "Apply Scenario"}
                  </button>
                </form>
              )}
            </section>
          </div>

          {/* Observed Telemetry Section */}
          <section aria-labelledby="observed-telemetry-heading" className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 id="observed-telemetry-heading" className="text-base font-semibold text-slate-950">
                Observed Telemetry &amp; Incidents
              </h2>
              <button
                type="button"
                onClick={() => void loadObservedTelemetry()}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Refresh Telemetry
              </button>
            </div>

            {telemetryLoading ? (
              <LoadingState compact label="Loading observed telemetry" />
            ) : telemetryError ? (
              <ErrorState title="Telemetry query failed" message={telemetryError} />
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="rounded-lg border border-slate-200 bg-white p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-600">
                      Recent Events
                    </p>
                    <p className="mt-1 font-mono text-2xl font-semibold text-slate-950">
                      {observedLogs.length}
                    </p>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-600">
                      Error / Fatal Events
                    </p>
                    <p className="mt-1 font-mono text-2xl font-semibold text-slate-950">
                      {observedErrorCount}
                    </p>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-600">
                      Detected Incidents
                    </p>
                    <p className="mt-1 font-mono text-2xl font-semibold text-slate-950">
                      {observedIncidents.length}
                    </p>
                  </div>
                </div>

                {observedLogs.length === 0 ? (
                  <EmptyState
                    title="No observed telemetry yet"
                    description="Start a bounded run and ingest traffic to see real events from /api/v1."
                  />
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                    <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                      <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-600">
                        <tr>
                          <th scope="col" className="px-3 py-2.5">
                            Time
                          </th>
                          <th scope="col" className="px-3 py-2.5">
                            Severity
                          </th>
                          <th scope="col" className="px-3 py-2.5">
                            Service
                          </th>
                          <th scope="col" className="px-3 py-2.5">
                            Message
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {observedLogs.slice(0, 10).map((ev) => (
                          <tr key={ev.event_id}>
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-slate-600">
                              {new Date(ev.event_time).toLocaleTimeString()}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 font-mono font-semibold text-slate-900">
                              {ev.severity}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-slate-800">
                              {ev.service_slug}
                            </td>
                            <td className="px-3 py-2 text-slate-700">{ev.message}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </AppShell>
  );
}
