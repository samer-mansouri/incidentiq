"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Check } from "lucide-react";
import { isAdmin, roleOf } from "@/lib/access";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatCompact, formatDuration } from "@/lib/format";
import { usePreference } from "@/lib/theme";
import { toResourceError, useResource } from "@/lib/use-resource";
import type { DemoRun, FaultInjectionResponse } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { TimeChart } from "@/components/charts/TimeChart";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { SeverityBadge } from "@/components/SeverityBadge";
import { SCENARIOS, type Scenario } from "@/components/simulator/scenarios";
import { StatusBadge } from "@/components/StatusBadge";
import { Button, buttonClass } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { SelectField, TextField } from "@/components/ui/Field";
import { Notice, Panel } from "@/components/ui/Panel";
import { Table, Td, Th } from "@/components/ui/Table";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";
import { cx } from "@/components/ui/cx";

const MIX = { browse: 0.55, auth: 0.15, checkout: 0.25, order_lookup: 0.05 };
const HISTORY_LIMIT = 10;

interface RunRecord {
  id: string;
  /** Scenarios applied from this browser, newest last. */
  scenarios: string[];
  fault: FaultInjectionResponse | null;
}

function parseHistory(raw: string | null): RunRecord[] {
  try {
    const value = JSON.parse(raw ?? "[]") as RunRecord[];
    return Array.isArray(value) ? value.filter((r) => typeof r?.id === "string" && Array.isArray(r.scenarios)) : [];
  } catch {
    return [];
  }
}

const isOver = (run?: DemoRun | null) => run?.state === "FINISHED" || run?.state === "FAILED";

function outOfRange(value: string, min: number, max: number, integer = true): string | undefined {
  const n = Number(value);
  return value.trim() && Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n)) ? undefined : `Use ${integer ? "a whole number" : "a number"} from ${min} to ${max}.`;
}

function Step({ number, title, state, children }: { number: number; title: string; state: "done" | "current" | "waiting"; children?: React.ReactNode }) {
  return (
    <li aria-current={state === "current" ? "step" : undefined} className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 px-4 py-3">
      <span
        className={cx(
          "num flex h-6 w-6 items-center justify-center rounded-full border text-xs font-medium",
          state === "done" ? "border-transparent bg-ok-soft text-ok" : state === "current" ? "border-accent text-accent" : "border-line text-ink-3"
        )}
      >
        {state === "done" ? <Check className="h-3.5 w-3.5" aria-label="Done" /> : number}
      </span>
      <div className="min-w-0">
        <h3 className={cx("text-sm font-medium leading-6", state === "waiting" ? "text-ink-3" : "text-ink")}>{title}</h3>
        {children && <div className="mt-2">{children}</div>}
      </div>
    </li>
  );
}

function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const left = new Date(until).getTime() - now;
  return <span className="num">{left > 0 ? `Clears itself in ${formatDuration(Math.ceil(left / 1000) * 1000)}` : "Clearing now"}</span>;
}

function ScenarioPicker({ value, onChange }: { value: Scenario; onChange: (scenario: Scenario) => void }) {
  return (
    <fieldset>
      <legend className="sr-only">Scenario</legend>
      <div className="divide-y divide-line rounded border border-line">
        {SCENARIOS.map((scenario) => (
          <label key={scenario.id} className={cx("flex cursor-pointer items-start gap-2.5 px-3 py-1.5", scenario.id === value.id ? "bg-accent-soft" : "hover:bg-sunken")}>
            <input type="radio" name="scenario" value={scenario.id} checked={scenario.id === value.id} onChange={() => onChange(scenario)} className="mt-1 accent-[rgb(var(--accent))]" />
            <span className="min-w-0 text-sm">
              <span className="font-medium text-ink">{scenario.name}</span>
              <span className="ml-2 font-mono text-2xs text-ink-3">{scenario.services.join(", ")}</span>
              {scenario.id === value.id && <span className="block text-xs text-ink-2">{scenario.summary}</span>}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Observations({ projectId, run }: { projectId: string; run: DemoRun | null }) {
  const live = run !== null && !isOver(run);
  const pollMs = live ? 5000 : null;
  const from = run?.started_at;
  const until = run?.finished_at ?? undefined;
  const insights = useResource(run && `${projectId}:${run.id}`, () => apiClient.getProjectInsights(projectId, "1h"), { pollMs });
  const events = useResource(run && `${projectId}:${run.id}`, () => apiClient.searchLogs(projectId, { from, to: until, limit: 12 }), { pollMs });
  const incidents = useResource(run && `${projectId}:${run.id}`, () => apiClient.listProjectIncidents(projectId, { from, limit: 5 }), { pollMs });

  // One-minute buckets, limited to the period since this run began.
  const start = run ? new Date(run.started_at).getTime() - 60_000 : 0;
  const points = insights.data?.series.filter((p) => new Date(p.t).getTime() >= start) ?? [];
  const seen = events.data?.items ?? [];

  return (
    <div className="space-y-4">
      <Panel title="Live signals" description={live ? "Refreshing every 5 seconds" : "Requests, errors and events recorded during the run"}>
        {seen.length === 0 ? (
          <EmptyState title="No observed telemetry yet" description={run ? "Start the traffic generator. Events appear a few seconds after requests are handled." : "Start a run and send traffic to see its effect here."} />
        ) : (
          <div className="space-y-5">
            {points.length > 0 && (
              <div className="grid gap-6 lg:grid-cols-2">
                <TimeChart
                  title="Requests per minute"
                  kind="columns"
                  height={140}
                  times={points.map((p) => p.t)}
                  format={formatCompact}
                  series={[
                    { key: "ok", label: "Succeeded", color: "var(--chart-1)", values: points.map((p) => p.requests - p.errors_5xx) },
                    { key: "err", label: "Server errors", color: "var(--chart-critical)", values: points.map((p) => p.errors_5xx) },
                  ]}
                />
                <TimeChart title="p95 latency" height={140} times={points.map((p) => p.t)} format={formatDuration} series={[{ key: "p95", label: "p95", color: "var(--chart-1)", values: points.map((p) => p.p95_ms) }]} />
              </div>
            )}
            <div>
              <h3 className="mb-1 text-xs font-medium text-ink-3">Latest events</h3>
              <ul className="divide-y divide-line border-y border-line">
                {seen.slice(0, 8).map((event) => (
                  <li key={event.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 py-1 text-xs">
                    <span className="font-mono text-ink-3">
                      <Time value={event.event_time} format="clock" />
                    </span>
                    <span className="truncate text-ink">
                      <span className={event.severity === "INFO" ? "text-ink-3" : "font-medium text-warning"}>{event.service_slug}</span> {event.message}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </Panel>
      <Panel title="Incidents during this run" flush>
        {!incidents.data || incidents.data.items.length === 0 ? (
          <p className="px-4 py-4 text-sm text-ink-3">{run ? "No incident so far. Detection needs a sustained breach with enough traffic." : "Incidents opened by the detector during a run are listed here."}</p>
        ) : (
          <ul className="divide-y divide-line">
            {incidents.data.items.map((incident) => (
              <li key={incident.id}>
                <Link href={`/incidents/${incident.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 -outline-offset-2 hover:bg-sunken">
                  <span className="min-w-0 flex-1 basis-52 truncate text-sm font-medium text-ink">{incident.title}</span>
                  <SeverityBadge severity={incident.severity} />
                  <StatusBadge status={incident.state} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

export default function SimulatorPage() {
  const { status, user, selectedProject, selectedProjectId } = useAuth();
  const project = status === "authenticated" ? selectedProjectId : null;
  const admin = isAdmin(roleOf(selectedProject, user));

  const [stored, store] = usePreference(`incidentiq_simulator_${project ?? "none"}`);
  const history = useMemo(() => parseHistory(stored), [stored]);
  const [viewing, setViewing] = useState<string | null>(null);
  const record = history.find((r) => r.id === viewing) ?? history[0] ?? null;

  const [rps, setRps] = useState("10");
  const [duration, setDuration] = useState("300");
  const [seed, setSeed] = useState("42");
  const [scenario, setScenario] = useState<Scenario>(SCENARIOS[0]!);
  const [service, setService] = useState(SCENARIOS[0]!.services[0]!);
  const [values, setValues] = useState<Record<string, string>>({});
  const [faultSeconds, setFaultSeconds] = useState(String(SCENARIOS[0]!.duration));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof toResourceError> | null>(null);
  const [live, setLive] = useState(false);

  const run = useResource(
    admin && project && record ? `${project}:${record.id}` : null,
    async () => {
      const current = await apiClient.getDemoRun(project!, record!.id);
      setLive(!isOver(current));
      return current;
    },
    { pollMs: live ? 3000 : null }
  );
  const current = run.data;
  const open = current !== null && !isOver(current);
  const faultOn = current?.state === "FAULT_ACTIVE";
  const applied = (record?.scenarios.length ?? 0) > 0;
  const traffic = useResource(current && `${project}:${current.id}`, () => apiClient.searchLogs(project!, { from: current!.started_at, limit: 1 }), { pollMs: open ? 5000 : null });
  const flowing = (traffic.data?.items.length ?? 0) > 0;

  const save = (records: RunRecord[]) => store(JSON.stringify(records.slice(0, HISTORY_LIMIT)));
  const patch = (id: string, change: (r: RunRecord) => RunRecord) => save(history.map((r) => (r.id === id ? change(r) : r)));

  const pick = (next: Scenario) => {
    setScenario(next);
    setService(next.services[0]!);
    setValues({});
    setFaultSeconds(String(next.duration));
  };

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(toResourceError(err));
    } finally {
      setBusy(false);
    }
  };

  const invalidRun = { rps: outOfRange(rps, 1, 30), duration: outOfRange(duration, 10, 1800), seed: outOfRange(seed, 0, 2_147_483_647) };
  const valueOf = (name: string, initial: number) => values[name] ?? String(initial);
  const invalidFault =
    outOfRange(faultSeconds, 5, 300) !== undefined || scenario.parameters.some((p) => outOfRange(valueOf(p.name, p.initial), p.min, p.max, (p.step ?? 1) >= 1) !== undefined);

  const start = () =>
    act(async () => {
      const created = await apiClient.createDemoRun(project!, {
        seed: Number(seed),
        workload_config: { target_rps: Number(rps), duration_seconds: Number(duration), warmup_seconds: 5, mix: MIX },
      });
      save([{ id: created.id, scenarios: [], fault: null }, ...history]);
      setViewing(created.id);
      notify("Run started.");
    });

  const inject = () =>
    act(async () => {
      const fault = await apiClient.injectDemoFault(project!, record!.id, {
        scenario_id: scenario.id,
        service,
        duration_seconds: Number(faultSeconds),
        parameters: Object.fromEntries(scenario.parameters.map((p) => [p.name, Number(valueOf(p.name, p.initial))])),
      });
      patch(record!.id, (r) => ({ ...r, scenarios: [...r.scenarios, scenario.id], fault: fault.active ? fault : null }));
      notify(fault.active ? `${scenario.name} is active.` : `${scenario.name} recorded.`);
      await run.reload();
    });

  const clear = () =>
    act(async () => {
      await apiClient.clearDemoFault(project!, record!.id, record!.fault!.fault_id);
      patch(record!.id, (r) => ({ ...r, fault: null }));
      notify("Fault cleared.");
      await run.reload();
    });

  const stop = () =>
    act(async () => {
      await apiClient.stopDemoRun(project!, record!.id);
      patch(record!.id, (r) => ({ ...r, fault: null }));
      notify("Run stopped.");
      await run.reload();
    });

  const command = `make traffic RPS=${current?.workload_config.target_rps ?? rps} DURATION=${current?.workload_config.duration_seconds ?? duration} SEED=${current?.seed ?? seed}`;
  const scenarioName = (id: string) => SCENARIOS.find((s) => s.id === id)?.name ?? id;

  return (
    <AppShell title="Simulator" subtitle="Break the demo shop on purpose, then watch detection and investigation respond">
      {!project ? (
        <EmptyState title="No project selected" description="Select a project to run an experiment." />
      ) : (
        <div className="space-y-4">
          {!admin && (
            <Notice tone="info" title="View only">
              An admin role is required to start runs and inject faults.
            </Notice>
          )}
          {faultOn && (
            <Notice
              tone="critical"
              title={`Fault active${record?.scenarios.length ? `: ${scenarioName(record.scenarios[record.scenarios.length - 1]!)}` : ""}`}
              actions={
                record?.fault ? (
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => void clear()}>
                    Clear fault
                  </Button>
                ) : undefined
              }
            >
              {record?.fault?.expires_at ? <Countdown until={record.fault.expires_at} /> : "Stop the run to clear it."}
            </Notice>
          )}
          {error && <ErrorState title="The simulator rejected the request" {...error} />}

          <div className="grid items-start gap-4 xl:grid-cols-[26rem_minmax(0,1fr)]">
            <Panel
              title="Experiment"
              flush
              actions={
                current ? (
                  <>
                    <StatusBadge status={current.state} />
                    {open && (
                      <Button size="sm" disabled={busy} onClick={() => void stop()}>
                        Stop run
                      </Button>
                    )}
                  </>
                ) : undefined
              }
            >
              {run.error && (
                <div className="p-4 pb-0">
                  <ErrorState title="Run unavailable" {...run.error} onRetry={() => void run.reload()} />
                </div>
              )}
              <ol className="divide-y divide-line">
                <Step number={1} title="Start healthy traffic" state={open && flowing ? "done" : "current"}>
                  {!open ? (
                    <div className="space-y-3">
                      <div className="grid grid-cols-3 gap-2">
                        <TextField label="Requests/s" inputMode="numeric" value={rps} onChange={setRps} error={invalidRun.rps} disabled={!admin} />
                        <TextField label="Seconds" inputMode="numeric" value={duration} onChange={setDuration} error={invalidRun.duration} disabled={!admin} />
                        <TextField label="Seed" inputMode="numeric" value={seed} onChange={setSeed} error={invalidRun.seed} disabled={!admin} />
                      </div>
                      <Button variant="primary" className="w-full" disabled={!admin || busy || Object.values(invalidRun).some(Boolean)} onClick={() => void start()}>
                        Start Bounded Run
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-2 text-sm text-ink-2">
                      <p>{flowing ? "Requests are arriving." : "The run is open. Send traffic from the repository root:"}</p>
                      <p className="flex items-center gap-1 rounded border border-line bg-sunken py-1 pl-2.5 pr-1 font-mono text-xs text-ink">
                        <span className="min-w-0 flex-1 break-all">{command}</span>
                        <CopyButton value={command} label="Copy traffic command" />
                      </p>
                    </div>
                  )}
                </Step>
                <Step number={2} title="Choose a scenario" state={applied ? "done" : open ? "current" : "waiting"}>
                  <ScenarioPicker value={scenario} onChange={pick} />
                </Step>
                <Step number={3} title="Set its parameters" state={applied ? "done" : open ? "current" : "waiting"}>
                  <div className="grid grid-cols-2 gap-2">
                    <SelectField label="Target" value={service} onChange={setService} options={scenario.services.map((s) => ({ value: s, label: s }))} disabled={scenario.services.length === 1} />
                    <TextField label="Active for (s)" inputMode="numeric" value={faultSeconds} onChange={setFaultSeconds} error={outOfRange(faultSeconds, 5, 300)} />
                    {scenario.parameters.map((p) => {
                      const value = valueOf(p.name, p.initial);
                      return (
                        <TextField
                          key={p.name}
                          label={p.unit ? `${p.label} (${p.unit})` : p.label}
                          inputMode="decimal"
                          value={value}
                          onChange={(next) => setValues((prev) => ({ ...prev, [p.name]: next }))}
                          error={outOfRange(value, p.min, p.max, (p.step ?? 1) >= 1)}
                        />
                      );
                    })}
                  </div>
                  <p className="mt-2 text-xs text-ink-3">Expect: {scenario.signal.charAt(0).toLowerCase() + scenario.signal.slice(1)}.</p>
                </Step>
                <Step number={4} title="Inject the fault" state={applied ? "done" : open && flowing ? "current" : "waiting"}>
                  <Button variant="danger" className="w-full" disabled={!admin || !open || faultOn || busy || invalidFault} onClick={() => void inject()}>
                    {faultOn ? "Fault already active" : `Inject ${scenario.name.toLowerCase()}`}
                  </Button>
                  <p className="mt-2 text-xs text-ink-3">A sustained fault opens an incident, and its investigation starts automatically with the configured model. Provider charges may apply.</p>
                </Step>
                <Step number={5} title="Watch the signals change" state={applied && !faultOn ? "done" : faultOn ? "current" : "waiting"} />
                <Step number={6} title="Open the incident it causes" state={applied ? "current" : "waiting"} />
                <Step number={7} title="Review the investigation" state={applied ? "current" : "waiting"}>
                  <Link href="/incidents?state=REVIEW_REQUIRED" className={buttonClass("secondary", "sm")}>
                    Incidents awaiting review
                  </Link>
                </Step>
                <Step number={8} title="Clear the fault and confirm recovery" state={current?.state === "FINISHED" && applied ? "done" : current?.state === "RECOVERING" ? "current" : "waiting"}>
                  {current?.state === "RECOVERING" && <p className="text-sm text-ink-2">The fault is cleared. Keep traffic running until errors return to zero, then stop the run.</p>}
                </Step>
              </ol>
            </Panel>

            <div className="min-w-0 space-y-4">
              <Observations projectId={project} run={current} />
              <Panel title="Recent runs" description="Started from this browser" flush>
                {history.length === 0 ? (
                  <p className="px-4 py-4 text-sm text-ink-3">Runs you start are listed here.</p>
                ) : (
                  <Table label="Recent runs">
                    <thead>
                      <tr>
                        <Th>Run</Th>
                        <Th>Scenarios applied</Th>
                        <Th align="right">
                          <span className="sr-only">Actions</span>
                        </Th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.map((item) => (
                        <tr key={item.id}>
                          <Td className="font-mono text-xs">{item.id.slice(0, 8)}</Td>
                          <Td>{item.scenarios.length > 0 ? item.scenarios.map(scenarioName).join(", ") : "None"}</Td>
                          <Td align="right">
                            <Button size="sm" variant="ghost" disabled={item.id === record?.id} onClick={() => setViewing(item.id)}>
                              {item.id === record?.id ? "Shown" : "Show"}
                            </Button>
                          </Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </Panel>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
