"use client";

import React, { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { isRecorded } from "@/lib/access";
import { useAuth } from "@/lib/auth-context";
import { formatBetween, formatNumber } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type { IncidentListParams, IncidentSeverity, IncidentSort, ProjectService } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { SearchField, SelectField, TextField } from "@/components/ui/Field";
import { Dialog } from "@/components/ui/Overlay";
import { Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { type SortState, Table, Td, Th } from "@/components/ui/Table";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";

const PAGE_SIZE = 25;

const STATE_OPTIONS = [
  { value: "", label: "All states" },
  { value: "active", label: "Active" },
  { value: "OPEN", label: "Open" },
  { value: "INVESTIGATING", label: "Investigating" },
  { value: "REVIEW_REQUIRED", label: "Review required" },
  { value: "INVESTIGATION_FAILED", label: "Investigation failed" },
  { value: "MITIGATING", label: "Mitigating" },
  { value: "RESOLVED", label: "Resolved" },
  { value: "DISMISSED", label: "Dismissed" },
];

const SEVERITY_OPTIONS = [
  { value: "", label: "All severities" },
  { value: "critical", label: "Critical" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

const WINDOWS: Record<string, { label: string; hours: number }> = {
  "24h": { label: "Seen in last 24 hours", hours: 24 },
  "7d": { label: "Seen in last 7 days", hours: 168 },
  "30d": { label: "Seen in last 30 days", hours: 720 },
};

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 120);
}

function ReportIncident({ projectId, services, onClose }: { projectId: string; services: ProjectService[]; onClose: () => void }) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [severity, setSeverity] = useState<IncidentSeverity>("medium");
  const [selected, setSelected] = useState<string[]>([]);
  const [titleError, setTitleError] = useState<string>();
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per form, so retrying after a lost response cannot create a second incident.
  const [idempotencyKey] = useState(() => `manual-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = title.trim();
    if (!name) {
      setTitleError("Describe what is failing.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const incident = await apiClient.createIncident(
        projectId,
        {
          title: name,
          severity,
          affected_services: selected,
          origin: "manual",
          fingerprint: `manual:${[...selected].sort().join("+") || "project"}:${slugify(name) || "incident"}`,
        },
        idempotencyKey
      );
      notify("Incident reported.");
      router.push(`/incidents/${incident.id}`);
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Report incident" description="Use this when detection missed a problem or has not reported it yet." onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
        {error && <ErrorState title="Incident not created" {...error} />}
        <TextField
          label="Title"
          value={title}
          data-autofocus
          maxLength={200}
          placeholder="Checkout returns 502 for card payments"
          error={titleError}
          onChange={(value) => {
            setTitle(value);
            setTitleError(undefined);
          }}
        />
        <SelectField label="Severity" value={severity} onChange={(value) => setSeverity(value as IncidentSeverity)} options={SEVERITY_OPTIONS.slice(1)} />
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-ink-2">Affected services</legend>
          {services.length === 0 ? (
            <p className="text-sm text-ink-3">No services are registered in this project.</p>
          ) : (
            <div className="grid grid-cols-2 gap-1.5">
              {services.map((service) => {
                const slug = service.slug ?? service.id;
                return (
                  <label key={service.id} className="flex items-center gap-2 rounded px-1 py-0.5 text-sm text-ink hover:bg-sunken">
                    <input
                      type="checkbox"
                      checked={selected.includes(slug)}
                      onChange={(e) => setSelected((prev) => (e.target.checked ? [...prev, slug] : prev.filter((s) => s !== slug)))}
                      className="h-4 w-4 accent-[rgb(var(--accent))]"
                    />
                    {service.display_name ?? slug}
                  </label>
                );
              })}
            </div>
          )}
        </fieldset>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Reporting…" : "Report incident"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Incidents() {
  const { status, selectedProjectId, selectedProject } = useAuth();
  const [params, setParams] = useQueryState();
  const [reporting, setReporting] = useState(false);
  const project = status === "authenticated" ? selectedProjectId : null;

  const state = params.get("state") ?? "";
  const severity = params.get("severity") ?? "";
  const service = params.get("service") ?? "";
  const search = params.get("q") ?? "";
  const window_ = params.get("window") ?? "";
  const sort: SortState<IncidentSort> = {
    key: (["opened", "occurrences", "severity"] as const).find((key) => key === params.get("sort")) ?? "last_seen",
    direction: params.get("order") === "asc" ? "asc" : "desc",
  };
  const filtered = Boolean(state || severity || service || search || window_);

  const filterKey = JSON.stringify([project, state, severity, service, search, window_, sort.key, sort.direction]);
  // Cursors of the pages already visited; the last one is the page on screen.
  const [trail, setTrail] = useState<{ key: string; cursors: string[] }>({ key: filterKey, cursors: [] });
  const cursors = trail.key === filterKey ? trail.cursors : [];
  const cursor = cursors[cursors.length - 1];
  useEffect(() => setTrail({ key: filterKey, cursors: [] }), [filterKey]);

  const query = useMemo<IncidentListParams>(() => {
    const hours = WINDOWS[window_]?.hours;
    return {
      state: state as IncidentListParams["state"],
      severity: severity as IncidentListParams["severity"],
      service,
      search,
      from: hours ? new Date(Date.now() - hours * 3_600_000).toISOString() : undefined,
      sort: sort.key === "last_seen" && sort.direction === "desc" ? undefined : sort.key,
      order: sort.direction === "asc" ? "asc" : undefined,
      cursor,
      limit: PAGE_SIZE,
    };
  }, [state, severity, service, search, window_, sort.key, sort.direction, cursor]);

  const incidents = useResource(project && `${filterKey}:${cursor ?? ""}`, () => apiClient.listProjectIncidents(project!, query), { pollMs: 20_000 });
  const services = useResource(project, () => apiClient.listProjectServices(project!));

  // Incidents carry telemetry names, which can differ from registered names, so offer both.
  const serviceOptions = useMemo(() => {
    const names = new Set<string>(services.data?.map((s) => s.slug ?? "").filter(Boolean));
    incidents.data?.items.forEach((incident) => incident.affected_services.forEach((name) => names.add(name)));
    if (service) names.add(service);
    return [{ value: "", label: "All services" }, ...[...names].sort().map((name) => ({ value: name, label: name }))];
  }, [services.data, incidents.data, service]);

  const page = incidents.data;
  const onSort = (next: SortState<IncidentSort>) =>
    setParams({ sort: next.key === "last_seen" ? null : next.key, order: next.direction === "asc" ? "asc" : null });
  const clear = () => setParams({ state: null, severity: null, service: null, q: null, window: null });

  return (
    <AppShell
      title="Incidents"
      subtitle="Detected and reported problems, most recently active first"
      actions={
        isRecorded(selectedProject) ? undefined : (
          <Button variant="primary" onClick={() => setReporting(true)} disabled={!project}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Report incident
          </Button>
        )
      }
    >
      {!project ? (
        <EmptyState title="No project selected" description="Select a project to view its incidents." />
      ) : (
        <Panel flush>
          <div className="grid grid-cols-2 gap-2 border-b border-line p-3 md:grid-cols-3 xl:grid-cols-[minmax(12rem,1fr)_repeat(4,minmax(0,11rem))_auto]">
            <SearchField label="Search incidents" placeholder="Search title or fingerprint" value={search} onCommit={(q) => setParams({ q })} className="col-span-2 md:col-span-3 xl:col-span-1" />
            <SelectField label="State" hideLabel value={state} onChange={(value) => setParams({ state: value })} options={STATE_OPTIONS} />
            <SelectField label="Severity" hideLabel value={severity} onChange={(value) => setParams({ severity: value })} options={SEVERITY_OPTIONS} />
            <SelectField label="Service" hideLabel value={service} onChange={(value) => setParams({ service: value })} options={serviceOptions} />
            <SelectField
              label="Activity window"
              hideLabel
              value={window_}
              onChange={(value) => setParams({ window: value })}
              options={[{ value: "", label: "Seen at any time" }, ...Object.entries(WINDOWS).map(([value, { label }]) => ({ value, label }))]}
            />
            <Button variant="ghost" onClick={clear} disabled={!filtered}>
              Clear filters
            </Button>
          </div>

          {incidents.error && (
            <div className="p-3">
              <ErrorState title="Incidents unavailable" {...incidents.error} onRetry={() => void incidents.reload()} />
            </div>
          )}
          {incidents.loading ? (
            <SkeletonRows rows={10} label="Loading incidents" />
          ) : page && page.items.length === 0 ? (
            <EmptyState
              title={filtered ? "No incidents match these filters" : "No incidents recorded"}
              description={filtered ? "Widen the activity window or clear a filter." : "Detected and manually reported incidents appear here."}
              action={filtered ? <Button onClick={clear}>Clear filters</Button> : undefined}
            />
          ) : page ? (
            <>
              <Table label="Incidents" className={incidents.refreshing ? "opacity-90" : undefined}>
                <thead>
                  <tr>
                    <Th className="hidden sm:table-cell" sortKey="severity" sort={sort} onSort={onSort}>
                      Severity
                    </Th>
                    <Th>Incident</Th>
                    <Th className="hidden sm:table-cell">State</Th>
                    <Th className="hidden lg:table-cell">Services</Th>
                    <Th className="hidden md:table-cell" align="right" sortKey="occurrences" sort={sort} onSort={onSort}>
                      Occurrences
                    </Th>
                    <Th className="hidden xl:table-cell" align="right" sortKey="opened" sort={sort} onSort={onSort}>
                      Opened
                    </Th>
                    <Th className="hidden xl:table-cell" align="right">
                      Active for
                    </Th>
                    <Th align="right" sortKey="last_seen" sort={sort} onSort={onSort}>
                      Last seen
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map((incident) => (
                    <tr key={incident.id} className="relative hover:bg-sunken">
                      <Td className="hidden sm:table-cell">
                        <SeverityBadge severity={incident.severity} />
                      </Td>
                      <Td className="min-w-52">
                        {/* The link covers the row, so the whole row is one click target. */}
                        <Link href={`/incidents/${incident.id}`} className="font-medium text-ink after:absolute after:inset-0 hover:underline">
                          {incident.title}
                        </Link>
                        <span className="mt-1 flex gap-3 sm:hidden">
                          <SeverityBadge severity={incident.severity} />
                          <StatusBadge status={incident.state} />
                        </span>
                        <span className="hidden font-mono text-2xs text-ink-3 sm:block">
                          {incident.id.slice(0, 8)}
                          {incident.origin === "manual" && " · reported manually"}
                        </span>
                      </Td>
                      <Td className="hidden sm:table-cell">
                        <StatusBadge status={incident.state} />
                      </Td>
                      <Td className="hidden font-mono text-xs lg:table-cell">{incident.affected_services.join(", ") || "—"}</Td>
                      <Td className="hidden md:table-cell" align="right">
                        {formatNumber(incident.occurrence_count)}
                      </Td>
                      <Td className="hidden xl:table-cell" align="right">
                        <Time value={incident.opened_at} />
                      </Td>
                      <Td className="hidden xl:table-cell" align="right">
                        {formatBetween(incident.opened_at, incident.resolved_at ?? incident.last_seen_at)}
                      </Td>
                      <Td align="right">
                        <Time value={incident.last_seen_at} format="relative" />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              <div className="flex items-center justify-between px-3 py-2 text-xs text-ink-3">
                <span className="num">
                  Showing {cursors.length * PAGE_SIZE + 1}–{cursors.length * PAGE_SIZE + page.items.length}
                </span>
                <div className="flex gap-2">
                  <Button size="sm" disabled={cursors.length === 0} onClick={() => setTrail({ key: filterKey, cursors: cursors.slice(0, -1) })}>
                    <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    Previous
                  </Button>
                  <Button size="sm" disabled={!page.next_cursor} onClick={() => setTrail({ key: filterKey, cursors: [...cursors, page.next_cursor!] })}>
                    Next
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </>
          ) : null}
        </Panel>
      )}
      {reporting && project && <ReportIncident projectId={project} services={services.data ?? []} onClose={() => setReporting(false)} />}
    </AppShell>
  );
}

export default function IncidentsPage() {
  return (
    <Suspense>
      <Incidents />
    </Suspense>
  );
}
