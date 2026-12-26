"use client";

import React, { Suspense } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatCompact, formatDuration, formatNumber, formatPercent, formatUsd, humanize } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { useResource } from "@/lib/use-resource";
import type { IncidentSeverity, InsightRange, ProjectInsights, ProjectService, RequestTotals } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { BarList } from "@/components/charts/Bars";
import { TimeChart } from "@/components/charts/TimeChart";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LogLevel, SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { Button, buttonClass } from "@/components/ui/Button";
import { Notice, Panel } from "@/components/ui/Panel";
import { Skeleton, SkeletonRows } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { Segmented } from "@/components/ui/Tabs";
import { Time } from "@/components/ui/Time";

const RANGES: Array<{ value: InsightRange; label: string }> = [
  { value: "1h", label: "1h" },
  { value: "6h", label: "6h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
];

const SEVERITIES: Array<{ key: IncidentSeverity; color: string }> = [
  { key: "critical", color: "var(--chart-critical)" },
  { key: "high", color: "var(--chart-serious)" },
  { key: "medium", color: "var(--chart-warning)" },
  { key: "low", color: "var(--chart-1)" },
];

const errorRate = (totals: RequestTotals) => (totals.requests > 0 ? totals.errors_5xx / totals.requests : null);

/** Relative change against the preceding period, or null when there is nothing to compare with. */
function change(current: number | null, previous: number | null): number | null {
  return current === null || previous === null || previous === 0 ? null : (current - previous) / previous;
}

function Kpi({ label, value, detail, href }: { label: string; value: string; detail: React.ReactNode; href?: string }) {
  const body = (
    <>
      <p className="eyebrow">{label}</p>
      <p className="num mt-0.5 text-2xl font-semibold tracking-tight text-ink">{value}</p>
      <p className="num mt-0.5 text-xs text-ink-3">{detail}</p>
    </>
  );
  const shared = "block min-w-0 bg-surface px-4 py-3";
  return href ? (
    <Link href={href} className={`${shared} transition-colors -outline-offset-2 hover:bg-sunken`}>
      {body}
    </Link>
  ) : (
    <div className={shared}>{body}</div>
  );
}

function Trend({ current, previous, range }: { current: number | null; previous: number | null; range: string }) {
  const delta = change(current, previous);
  if (delta === null) return <>No earlier {range} to compare</>;
  const sign = delta > 0 ? "+" : "";
  return (
    <>
      {sign}
      {formatPercent(delta, 0)} vs previous {range}
    </>
  );
}

function Kpis({ insights }: { insights: ProjectInsights }) {
  const { incidents, totals, previous, range } = insights;
  const states = incidents.by_state;
  const active = Object.values(incidents.active_by_severity).reduce((sum, n) => sum + (n ?? 0), 0);
  return (
    <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line md:grid-cols-3 xl:grid-cols-6">
      <Kpi label="Active incidents" value={formatNumber(active)} detail={`${formatNumber(incidents.opened_in_range)} opened in ${range}`} href="/incidents?state=active" />
      <Kpi label="Critical and active" value={formatNumber(incidents.active_by_severity.critical ?? 0)} detail="Highest severity" href="/incidents?state=active&severity=critical" />
      <Kpi label="Awaiting review" value={formatNumber(states.REVIEW_REQUIRED ?? 0)} detail={`${formatNumber(states.INVESTIGATION_FAILED ?? 0)} failed investigations`} href="/incidents?state=REVIEW_REQUIRED" />
      <Kpi label="Requests" value={formatCompact(totals.requests)} detail={<Trend current={totals.requests} previous={previous.requests} range={range} />} />
      <Kpi label="Server error rate" value={formatPercent(errorRate(totals))} detail={<Trend current={errorRate(totals)} previous={errorRate(previous)} range={range} />} />
      <Kpi label="p95 latency" value={formatDuration(totals.p95_ms)} detail={<Trend current={totals.p95_ms} previous={previous.p95_ms} range={range} />} />
    </div>
  );
}

function ServiceHealth({ services, insights }: { services: ProjectService[]; insights: ProjectInsights | null }) {
  // Simulated services report telemetry under a `sim-` prefix of their registered slug.
  const measured = new Map(insights?.services.map((s) => [s.slug, s]) ?? []);
  const rows = services.map((service) => {
    const slug = service.slug ?? "";
    const match = measured.get(slug)?.requests ? measured.get(slug) : (measured.get(`sim-${slug}`) ?? measured.get(slug));
    if (match) measured.delete(match.slug);
    return { key: service.id, name: service.display_name ?? service.name ?? slug, slug: match?.slug ?? slug, match };
  });
  const unregistered = [...measured.values()].map((match) => ({ key: match.slug, name: match.slug, slug: match.slug, match }));
  const all = [...rows, ...unregistered];

  if (all.length === 0) {
    return <EmptyState title="No services registered" description="Register services in Settings, or send telemetry to see them here." />;
  }
  return (
    <Table label="Service health">
      <thead>
        <tr>
          <Th>Service</Th>
          <Th>Detector</Th>
          <Th align="right">Requests</Th>
          <Th align="right">5xx rate</Th>
          <Th align="right">p95</Th>
          <Th align="right">Last event</Th>
        </tr>
      </thead>
      <tbody>
        {all.map(({ key, name, slug, match }) => (
          <tr key={key} className="hover:bg-sunken">
            <Td>
              <Link href={`/evidence?service=${encodeURIComponent(slug)}`} className="font-medium text-ink hover:underline">
                {name}
              </Link>
              {name !== slug && <span className="ml-2 font-mono text-2xs text-ink-3">{slug}</span>}
            </Td>
            <Td>
              <StatusBadge status={match?.detector_result ?? "no_data"} />
            </Td>
            <Td align="right">{match ? formatNumber(match.requests) : "—"}</Td>
            <Td align="right">{match ? formatPercent(errorRate(match)) : "—"}</Td>
            <Td align="right">{formatDuration(match?.p95_ms)}</Td>
            <Td align="right">
              <Time value={match?.last_event_at} format="relative" />
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function InvestigationActivity({ insights }: { insights: ProjectInsights }) {
  if (insights.investigations.length === 0) {
    return <EmptyState title="No investigations in this range" description="Runs appear here with their model, token use and estimated cost." />;
  }
  return (
    <>
      <Table label="Investigation activity by model">
        <thead>
          <tr>
            <Th>Model</Th>
            <Th align="right">Runs</Th>
            <Th align="right">Failed</Th>
            <Th align="right">Avg latency</Th>
            <Th align="right">Tokens</Th>
            <Th align="right">Est. cost</Th>
          </tr>
        </thead>
        <tbody>
          {insights.investigations.map((row) => (
            <tr key={`${row.provider_mode}-${row.model_id}`}>
              <Td>
                <span className="font-medium text-ink">{row.model_id ?? "Never started"}</span>
                <span className="ml-2 text-xs text-ink-3">{row.provider_mode === "fixture" ? "fixture, no model call" : row.provider_mode}</span>
              </Td>
              <Td align="right">{formatNumber(row.runs)}</Td>
              <Td align="right">{formatNumber(row.failed)}</Td>
              <Td align="right">{row.succeeded > 0 ? formatDuration(row.avg_latency_ms) : "—"}</Td>
              <Td align="right">
                <span title={`Reported by ${row.runs_with_usage} of ${row.runs} runs`}>{formatCompact(row.total_tokens)}</span>
              </Td>
              <Td align="right">{formatUsd(row.estimated_cost_usd)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <p className="px-4 py-2 text-xs text-ink-3">Cost is estimated from reported tokens and published rates. It is not a billed amount.</p>
    </>
  );
}

function Overview() {
  const { status, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const range = RANGES.find((r) => r.value === params.get("range"))?.value ?? "24h";
  const project = status === "authenticated" ? selectedProjectId : null;

  const insights = useResource(project && `${project}:${range}`, () => apiClient.getProjectInsights(project!, range), { pollMs: 30_000 });
  const services = useResource(project, () => apiClient.listProjectServices(project!));
  const incidents = useResource(project, () => apiClient.listProjectIncidents(project!, { limit: 8 }), { pollMs: 30_000 });
  const events = useResource(project, () => apiClient.searchLogs(project!, { limit: 8, severity: "WARN,ERROR,FATAL" }), { pollMs: 30_000 });

  const data = insights.data;
  const times = data?.series.map((p) => p.t) ?? [];
  const idle = data !== null && data.totals.events === 0;
  const refresh = () => void Promise.all([insights.reload(), services.reload(), incidents.reload(), events.reload()]);

  return (
    <AppShell
      title="Overview"
      subtitle="Service health, incidents and investigation activity"
      actions={
        <>
          <Segmented label="Time range" options={RANGES} value={range} onChange={(value) => setParams({ range: value === "24h" ? null : value })} />
          <Button onClick={refresh} disabled={insights.refreshing || !project}>
            Refresh
          </Button>
        </>
      }
    >
      {!project ? (
        <EmptyState title="No project selected" description="You need access to a project to see its operations." />
      ) : (
        <div className="space-y-4">
          {insights.error && <ErrorState title="Activity metrics unavailable" {...insights.error} onRetry={() => void insights.reload()} />}
          {insights.loading && <Skeleton className="h-[5.5rem]" />}
          {data && <Kpis insights={data} />}
          {idle && (
            <Notice
              title={`No telemetry in the last ${range}`}
              actions={
                <>
                  {range !== "7d" && (
                    <Button size="sm" onClick={() => setParams({ range: "7d" })}>
                      Show 7 days
                    </Button>
                  )}
                  <Link href="/simulator" className={buttonClass("secondary", "sm")}>
                    Generate traffic
                  </Link>
                </>
              }
            >
              Charts stay empty until services report again. Incident counts below cover all time.
            </Notice>
          )}

          {data && (
            <Panel title="Traffic" description="Requests handled by every service, excluding health checks">
              <div className="grid gap-x-8 gap-y-5 lg:grid-cols-3">
                <TimeChart
                  title="Requests"
                  kind="columns"
                  times={times}
                  format={formatCompact}
                  series={[
                    { key: "ok", label: "Succeeded", color: "var(--chart-1)", values: data.series.map((p) => p.requests - p.errors_5xx) },
                    { key: "err", label: "Server errors", color: "var(--chart-critical)", values: data.series.map((p) => p.errors_5xx) },
                  ]}
                />
                <TimeChart
                  title="Server error rate"
                  times={times}
                  format={(v) => formatPercent(v, 0)}
                  series={[{ key: "rate", label: "5xx rate", color: "var(--chart-critical)", values: data.series.map(errorRate) }]}
                />
                <TimeChart
                  title="p95 latency"
                  times={times}
                  format={formatDuration}
                  series={[{ key: "p95", label: "p95", color: "var(--chart-1)", values: data.series.map((p) => p.p95_ms) }]}
                />
              </div>
            </Panel>
          )}

          <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <Panel title="Service health" description="From telemetry and the latest conclusive detector window" flush>
              {services.error ? (
                <div className="p-4">
                  <ErrorState title="Services unavailable" {...services.error} onRetry={() => void services.reload()} />
                </div>
              ) : services.data ? (
                <ServiceHealth services={services.data} insights={data} />
              ) : (
                <SkeletonRows label="Loading services" />
              )}
            </Panel>

            <Panel
              title="Recent incidents"
              flush
              actions={
                <Link href="/incidents" className={buttonClass("ghost", "sm")}>
                  All incidents
                </Link>
              }
            >
              {incidents.error ? (
                <div className="p-4">
                  <ErrorState title="Incidents unavailable" {...incidents.error} onRetry={() => void incidents.reload()} />
                </div>
              ) : !incidents.data ? (
                <SkeletonRows label="Loading incidents" />
              ) : incidents.data.items.length === 0 ? (
                <EmptyState title="No incidents recorded" description="Detected and manually reported incidents appear here." />
              ) : (
                <ul className="divide-y divide-line">
                  {incidents.data.items.map((incident) => (
                    <li key={incident.id}>
                      <Link href={`/incidents/${incident.id}`} className="block px-4 py-2 -outline-offset-2 hover:bg-sunken">
                        <span className="block truncate text-sm font-medium text-ink">{incident.title}</span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-4 gap-y-1">
                          <SeverityBadge severity={incident.severity} />
                          <StatusBadge status={incident.state} />
                          <span className="ml-auto text-xs text-ink-3">
                            <Time value={incident.last_seen_at} format="relative" />
                          </span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>

          {data && (
            <div className="grid items-start gap-4 xl:grid-cols-3">
              <Panel title="Active incidents by severity">
                <BarList
                  labelWidth="5.5rem"
                  max={Math.max(1, ...SEVERITIES.map((s) => data.incidents.active_by_severity[s.key] ?? 0))}
                  format={formatNumber}
                  rows={SEVERITIES.map((s) => ({ key: s.key, label: humanize(s.key), value: data.incidents.active_by_severity[s.key] ?? 0, color: s.color }))}
                />
              </Panel>
              <Panel title="Detection" description={`${formatNumber(data.detection.windows)} windows checked, ${formatNumber(data.detection.insufficient_sample)} with too little traffic`} className="xl:col-span-2">
                <TimeChart
                  title="Detector windows"
                  kind="columns"
                  height={120}
                  times={data.detection.series.map((p) => p.t)}
                  format={formatCompact}
                  emptyLabel="No conclusive windows in this range"
                  series={[
                    { key: "healthy", label: "Healthy", color: "var(--chart-neutral)", values: data.detection.series.map((p) => p.healthy) },
                    { key: "breached", label: "Breached", color: "var(--chart-critical)", values: data.detection.series.map((p) => p.breached) },
                  ]}
                />
              </Panel>
            </div>
          )}

          <div className="grid items-start gap-4 xl:grid-cols-2">
            {data && (
              <Panel title="Investigation activity" description={`Runs started in the last ${range}`} flush>
                <InvestigationActivity insights={data} />
              </Panel>
            )}
            <Panel
              title="Recent warnings and errors"
              flush
              actions={
                <Link href="/evidence?severity=WARN,ERROR,FATAL" className={buttonClass("ghost", "sm")}>
                  Open in Telemetry
                </Link>
              }
            >
              {events.error ? (
                <div className="p-4">
                  <ErrorState title="Events unavailable" {...events.error} onRetry={() => void events.reload()} />
                </div>
              ) : !events.data ? (
                <SkeletonRows label="Loading events" />
              ) : events.data.items.length === 0 ? (
                <EmptyState title="No warnings or errors" description="Nothing at warning level or above has been reported." />
              ) : (
                <ul className="divide-y divide-line">
                  {events.data.items.map((event) => (
                    <li key={event.id} className="grid grid-cols-[3rem_minmax(0,1fr)_auto] items-baseline gap-3 px-4 py-1.5">
                      <LogLevel level={event.severity} />
                      <Link href={event.trace_id ? `/evidence?trace=${event.trace_id}` : `/evidence?service=${event.service_slug}`} className="truncate text-sm text-ink hover:underline">
                        <span className="text-ink-3">{event.service_slug}</span> {event.message}
                      </Link>
                      <span className="text-xs text-ink-3">
                        <Time value={event.event_time} format="relative" />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>
        </div>
      )}
    </AppShell>
  );
}

export default function OverviewPage() {
  return (
    <Suspense>
      <Overview />
    </Suspense>
  );
}
