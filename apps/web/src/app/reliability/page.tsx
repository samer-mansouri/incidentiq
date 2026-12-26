"use client";

import React, { Suspense, useState } from "react";
import Link from "next/link";
import { Plus, Trash2 } from "lucide-react";
import { canLead, isAdmin, roleOf } from "@/lib/access";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatDuration, formatNumber, formatPercent, humanize } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type {
  IncidentSeverity,
  NotificationChannelRecord,
  ReliabilityRange,
  SloIndicator,
  SloReportItem,
} from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { BarList } from "@/components/charts/Bars";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { SelectField, TextField } from "@/components/ui/Field";
import { Dialog } from "@/components/ui/Overlay";
import { Notice, Panel } from "@/components/ui/Panel";
import { Skeleton, SkeletonRows } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { Segmented, TabPanel, Tabs } from "@/components/ui/Tabs";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";
import { cx } from "@/components/ui/cx";

type View = "objectives" | "summary" | "notifications";

const TABS: Array<{ id: View; label: string }> = [
  { id: "objectives", label: "Objectives" },
  { id: "summary", label: "Summary" },
  { id: "notifications", label: "Notifications" },
];

const RANGE_OPTIONS: Array<{ value: ReliabilityRange; label: string }> = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
];

function formatBurnRate(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)}×`;
}

function CreateSloDialog({
  projectId,
  onClose,
  onCreated,
}: {
  projectId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [serviceSlug, setServiceSlug] = useState("");
  const [indicator, setIndicator] = useState<SloIndicator>("availability");
  const [objectivePct, setObjectivePct] = useState("99.5");
  const [latencyMs, setLatencyMs] = useState("500");
  const [windowHours, setWindowHours] = useState("168");
  const [error, setError] = useState<ResourceError | null>(null);
  const [validation, setValidation] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const objective = Number(objectivePct) / 100;
    const hours = Number(windowHours);
    if (!name.trim() || !serviceSlug.trim()) {
      setValidation("Enter a name and service slug.");
      return;
    }
    if (!Number.isFinite(objective) || objective <= 0 || objective >= 1) {
      setValidation("Target must be between 0% and 100% (exclusive).");
      return;
    }
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      setValidation("Window must be a whole number between 1 and 720 hours.");
      return;
    }
    if (indicator === "latency" && (!Number.isInteger(Number(latencyMs)) || Number(latencyMs) <= 0)) {
      setValidation("Latency threshold must be a positive whole number in ms.");
      return;
    }

    setBusy(true);
    setError(null);
    setValidation(null);
    try {
      await apiClient.createSlo(projectId, {
        name: name.trim(),
        service_slug: serviceSlug.trim(),
        indicator,
        objective,
        latency_threshold_ms: indicator === "latency" ? Number(latencyMs) : undefined,
        window_hours: hours,
      });
      notify("Objective created.");
      onCreated();
      onClose();
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Create service level objective" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
        {validation && <Notice tone="critical">{validation}</Notice>}
        {error && <ErrorState title="Objective not created" {...error} />}
        <TextField label="Name" data-autofocus value={name} onChange={setName} placeholder="Checkout availability" />
        <TextField label="Service slug" mono value={serviceSlug} onChange={setServiceSlug} placeholder="checkout" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <SelectField
            label="Indicator"
            value={indicator}
            onChange={(v) => setIndicator(v as SloIndicator)}
            options={[
              { value: "availability", label: "Availability (non-5xx)" },
              { value: "latency", label: "Latency threshold" },
            ]}
          />
          <TextField label="Target (%)" inputMode="decimal" value={objectivePct} onChange={setObjectivePct} />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TextField label="Window (hours)" inputMode="numeric" value={windowHours} onChange={setWindowHours} />
          {indicator === "latency" && (
            <TextField label="Latency threshold (ms)" inputMode="numeric" value={latencyMs} onChange={setLatencyMs} />
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Creating…" : "Create objective"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ObjectivesTab({ projectId, lead }: { projectId: string; lead: boolean }) {
  const report = useResource<SloReportItem[]>(
    `slos:${projectId}`,
    () => apiClient.getSlosReport(projectId)
  );
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<SloReportItem | null>(null);
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await apiClient.deleteSlo(projectId, deleting.slo.id);
      notify(`${deleting.slo.name} deleted.`);
      setDeleting(null);
      await report.reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusy(false);
    }
  };

  const items = report.data ?? [];

  return (
    <div className="space-y-4">
      {!lead && (
        <Notice tone="info" title="View only">
          An admin or incident lead role is required to create or delete objectives.
        </Notice>
      )}
      <Panel
        title="Service level objectives"
        description="Error budgets and multi-window burn rates from recorded requests"
        flush
        actions={
          lead ? (
            <Button size="sm" variant="primary" onClick={() => setCreating(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Create objective
            </Button>
          ) : undefined
        }
      >
        {report.error ? (
          <div className="p-3">
            <ErrorState
              title="Objectives unavailable"
              {...report.error}
              onRetry={() => void report.reload()}
            />
          </div>
        ) : report.loading ? (
          <SkeletonRows rows={4} label="Loading SLO objectives" />
        ) : items.length === 0 ? (
          <EmptyState
            title="No objectives configured"
            description="Create an availability or latency objective to track error budgets and burn rates."
            action={
              lead ? (
                <Button variant="primary" onClick={() => setCreating(true)}>
                  Create objective
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Table label="Service level objectives">
            <thead>
              <tr>
                <Th>Objective</Th>
                <Th>Status</Th>
                <Th align="right">SLI</Th>
                <Th align="right">Target</Th>
                <Th className="hidden md:table-cell">Budget left</Th>
                <Th align="right" className="hidden lg:table-cell">Burn 1h / 6h / 24h</Th>
                {lead && (
                  <Th align="right">
                    <span className="sr-only">Actions</span>
                  </Th>
                )}
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const noData = item.alert === "no_data" || item.sli === null || item.total === 0;
                const budget = item.error_budget_remaining;
                const budgetPct = budget === null ? null : Math.max(0, Math.min(1, budget));
                return (
                  <tr key={item.slo.id}>
                    <Td>
                      <span className="block font-medium text-ink">{item.slo.name}</span>
                      <span className="block font-mono text-2xs text-ink-3">
                        {item.slo.service_slug} · {humanize(item.slo.indicator)}
                        {item.slo.latency_threshold_ms ? ` ≤ ${item.slo.latency_threshold_ms} ms` : ""} · {item.slo.window_hours}h
                      </span>
                    </Td>
                    <Td>
                      <StatusBadge status={noData ? "no_data" : item.alert} />
                    </Td>
                    <Td align="right">
                      {noData ? (
                        <span className="text-ink-3">No data</span>
                      ) : (
                        <>
                          <span className="font-medium text-ink">{formatPercent(item.sli, 2)}</span>
                          <span className="block text-2xs text-ink-3">
                            {formatNumber(item.good)}/{formatNumber(item.total)}
                          </span>
                        </>
                      )}
                    </Td>
                    <Td align="right">{formatPercent(item.objective, 2)}</Td>
                    <Td className="hidden md:table-cell">
                      {noData || budget === null ? (
                        <span className="text-xs text-ink-3">No data</span>
                      ) : (
                        <div className="min-w-28 space-y-1">
                          <span className={cx("num block text-xs font-medium", budget < 0 ? "text-critical" : budget < 0.25 ? "text-warning" : "text-ink")}>
                            {formatPercent(budget, 0)}
                          </span>
                          <div className="h-1.5 overflow-hidden rounded-sm bg-sunken">
                            <div
                              className="h-full"
                              style={{
                                width: `${(budgetPct ?? 0) * 100}%`,
                                background: budget < 0.25 ? "var(--chart-critical)" : "var(--chart-good)",
                              }}
                            />
                          </div>
                        </div>
                      )}
                    </Td>
                    <Td align="right" className="hidden font-mono text-xs lg:table-cell">
                      {noData
                        ? "—"
                        : `${formatBurnRate(item.burn_rate["1h"])} / ${formatBurnRate(item.burn_rate["6h"])} / ${formatBurnRate(item.burn_rate["24h"])}`}
                    </Td>
                    {lead && (
                      <Td align="right">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Delete ${item.slo.name}`}
                          onClick={() => setDeleting(item)}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </Td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Panel>

      {creating && (
        <CreateSloDialog
          projectId={projectId}
          onClose={() => setCreating(false)}
          onCreated={() => void report.reload()}
        />
      )}
      {deleting && (
        <Dialog
          title={`Delete ${deleting.slo.name}?`}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>Cancel</Button>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                Delete objective
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-2">This removes the SLO definition from the project.</p>
        </Dialog>
      )}
    </div>
  );
}

function SummaryTab({ projectId }: { projectId: string }) {
  const [range, setRange] = useState<ReliabilityRange>("7d");
  const summary = useResource(
    `reliability:${projectId}:${range}`,
    () => apiClient.getReliabilitySummary(projectId, range)
  );
  const data = summary.data;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          label="Reliability summary range"
          value={range}
          options={RANGE_OPTIONS}
          onChange={setRange}
        />
        <Button onClick={() => void summary.reload()} disabled={summary.refreshing}>
          Refresh
        </Button>
      </div>

      {summary.error ? (
        <ErrorState
          title="Reliability summary unavailable"
          {...summary.error}
          onRetry={() => void summary.reload()}
        />
      ) : summary.loading || !data ? (
        <Skeleton className="h-48" />
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line lg:grid-cols-4">
            <div className="bg-surface px-4 py-3">
              <p className="eyebrow">Incidents opened</p>
              <p className="num mt-0.5 text-2xl font-semibold text-ink">
                {formatNumber(data.incidents_opened)}
              </p>
            </div>
            <div className="bg-surface px-4 py-3">
              <p className="eyebrow">Incidents resolved</p>
              <p className="num mt-0.5 text-2xl font-semibold text-ink">
                {formatNumber(data.incidents_resolved)}
              </p>
            </div>
            <div className="bg-surface px-4 py-3">
              <p className="eyebrow">MTTR</p>
              <p className="num mt-0.5 text-2xl font-semibold text-ink">
                {data.mttr_seconds.value === null ? "—" : formatDuration(data.mttr_seconds.value * 1000)}
              </p>
              <p className="num text-xs text-ink-3">n={formatNumber(data.mttr_seconds.sample_count)}</p>
            </div>
            <div className="bg-surface px-4 py-3">
              <p className="eyebrow">Time to detect</p>
              <p className="num mt-0.5 text-2xl font-semibold text-ink">
                {data.time_to_detect_seconds.value === null
                  ? "—"
                  : formatDuration(data.time_to_detect_seconds.value * 1000)}
              </p>
              <p className="num text-xs text-ink-3">
                n={formatNumber(data.time_to_detect_seconds.sample_count)}
              </p>
            </div>
          </div>

          <div className="grid items-start gap-4 lg:grid-cols-2">
            <Panel title="Incidents per service">
              {data.incidents_per_service.length === 0 ? (
                <p className="text-sm text-ink-3">No incidents opened in this range.</p>
              ) : (
                <BarList
                  max={Math.max(1, ...data.incidents_per_service.map((s) => s.count))}
                  format={(v) => formatNumber(v)}
                  rows={data.incidents_per_service.map((s) => ({
                    key: s.service_slug,
                    label: s.service_slug,
                    value: s.count,
                  }))}
                />
              )}
            </Panel>

            <Panel title="Availability per service" flush>
              {data.availability_per_service.length === 0 ? (
                <p className="p-4 text-sm text-ink-3">No requests recorded in this range.</p>
              ) : (
                <Table label="Availability per service">
                  <thead>
                    <tr>
                      <Th>Service</Th>
                      <Th align="right">Good / Total</Th>
                      <Th align="right">Availability</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.availability_per_service.map((svc) => (
                      <tr key={svc.service_slug}>
                        <Td className="font-mono text-xs">{svc.service_slug}</Td>
                        <Td align="right">
                          {formatNumber(svc.good)} / {formatNumber(svc.total)}
                        </Td>
                        <Td align="right">
                          {svc.availability === null ? "No data" : formatPercent(svc.availability, 2)}
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </Panel>
          </div>

          <Panel title="Recurring fingerprints" flush>
            {data.recurring_fingerprints.length === 0 ? (
              <p className="p-4 text-sm text-ink-3">No recurring incident fingerprints in this range.</p>
            ) : (
              <Table label="Recurring incident fingerprints">
                <thead>
                  <tr>
                    <Th>Fingerprint</Th>
                    <Th align="right">Count</Th>
                    <Th align="right">Last seen</Th>
                  </tr>
                </thead>
                <tbody>
                  {data.recurring_fingerprints.map((fp) => (
                    <tr key={fp.fingerprint}>
                      <Td className="font-mono text-xs">{fp.fingerprint}</Td>
                      <Td align="right">{formatNumber(fp.count)}</Td>
                      <Td align="right">
                        <Time value={fp.last_seen_at} format="relative" />
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Panel>
        </div>
      )}
    </div>
  );
}

function CreateChannelDialog({
  projectId,
  onClose,
  onCreated,
}: {
  projectId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [minSeverity, setMinSeverity] = useState<IncidentSeverity>("high");
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await apiClient.createNotificationChannel(projectId, {
        name: name.trim(),
        url: url.trim(),
        min_severity: minSeverity,
        enabled: true,
      });
      notify("Notification channel created.");
      onCreated();
      onClose();
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Add notification channel" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        {error && <ErrorState title="Channel not created" {...error} />}
        <TextField label="Name" data-autofocus value={name} onChange={setName} placeholder="On-call webhook" />
        <TextField label="Webhook URL" mono value={url} onChange={setUrl} placeholder="https://hooks.example.com/alerts" />
        <SelectField
          label="Minimum severity"
          value={minSeverity}
          onChange={(v) => setMinSeverity(v as IncidentSeverity)}
          options={[
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
            { value: "critical", label: "Critical" },
          ]}
        />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !name.trim() || !url.trim()}>
            {busy ? "Adding…" : "Add channel"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function NotificationsTab({ projectId, admin }: { projectId: string; admin: boolean }) {
  const channels = useResource<NotificationChannelRecord[]>(
    admin ? `notif-channels:${projectId}` : null,
    () => apiClient.listNotificationChannels(projectId)
  );
  const deliveries = useResource(
    `notif-deliveries:${projectId}`,
    () => apiClient.listNotificationDeliveries(projectId, 50)
  );
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<NotificationChannelRecord | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const toggle = async (channel: NotificationChannelRecord) => {
    setBusyId(channel.id);
    try {
      await apiClient.updateNotificationChannel(projectId, channel.id, {
        enabled: !channel.enabled,
      });
      await channels.reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusyId(deleting.id);
    try {
      await apiClient.deleteNotificationChannel(projectId, deleting.id);
      notify(`${deleting.name} deleted.`);
      setDeleting(null);
      await channels.reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <Panel
        title="Notification channels"
        description="Outbound webhooks triggered when incidents meet the severity threshold"
        flush
        actions={
          admin ? (
            <Button size="sm" variant="primary" onClick={() => setCreating(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add channel
            </Button>
          ) : undefined
        }
      >
        {!admin ? (
          <div className="p-4">
            <Notice tone="info" title="Admin required">
              Channel configuration is restricted to project admins. Delivery history is visible
              below.
            </Notice>
          </div>
        ) : channels.error ? (
          <div className="p-3">
            <ErrorState
              title="Channels unavailable"
              {...channels.error}
              onRetry={() => void channels.reload()}
            />
          </div>
        ) : channels.loading ? (
          <SkeletonRows rows={3} label="Loading notification channels" />
        ) : !channels.data || channels.data.length === 0 ? (
          <EmptyState
            title="No notification channels"
            description="Add a webhook channel to receive incident alerts."
          />
        ) : (
          <Table label="Notification channels">
            <thead>
              <tr>
                <Th>Name</Th>
                <Th className="hidden md:table-cell">URL</Th>
                <Th>Min severity</Th>
                <Th>State</Th>
                <Th align="right">
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {channels.data.map((ch) => (
                <tr key={ch.id}>
                  <Td className="font-medium text-ink">{ch.name}</Td>
                  <Td className="hidden font-mono text-xs md:table-cell">{ch.url}</Td>
                  <Td>
                    <SeverityBadge severity={ch.min_severity} />
                  </Td>
                  <Td>
                    <StatusBadge status={ch.enabled ? "active" : "deactivated"} />
                  </Td>
                  <Td align="right">
                    <div className="inline-flex items-center gap-1">
                      <Button
                        size="sm"
                        disabled={busyId === ch.id}
                        onClick={() => void toggle(ch)}
                      >
                        {ch.enabled ? "Disable" : "Enable"}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Delete ${ch.name}`}
                        onClick={() => setDeleting(ch)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      <Panel title="Recent deliveries" description="Latest outbound notification attempts" flush>
        {deliveries.error ? (
          <div className="p-3">
            <ErrorState
              title="Deliveries unavailable"
              {...deliveries.error}
              onRetry={() => void deliveries.reload()}
            />
          </div>
        ) : deliveries.loading ? (
          <SkeletonRows rows={4} label="Loading deliveries" />
        ) : !deliveries.data || deliveries.data.length === 0 ? (
          <EmptyState
            title="No deliveries recorded"
            description="Delivery attempts appear when an incident matches an enabled channel."
          />
        ) : (
          <Table label="Notification deliveries">
            <thead>
              <tr>
                <Th>Channel</Th>
                <Th>Event</Th>
                <Th>State</Th>
                <Th align="right" className="hidden sm:table-cell">Attempts</Th>
                <Th align="right" className="hidden md:table-cell">HTTP</Th>
                <Th align="right">Created</Th>
              </tr>
            </thead>
            <tbody>
              {deliveries.data.map((d) => (
                <tr key={d.id}>
                  <Td>
                    <span className="block font-medium text-ink">{d.channel_name}</span>
                    <Link
                      href={`/incidents/${d.incident_id}`}
                      className="font-mono text-2xs text-accent hover:underline"
                    >
                      {d.incident_id.slice(0, 8)}
                    </Link>
                  </Td>
                  <Td className="font-mono text-xs">{d.event}</Td>
                  <Td>
                    <StatusBadge status={d.state} />
                  </Td>
                  <Td align="right" className="hidden sm:table-cell">{formatNumber(d.attempts)}</Td>
                  <Td align="right" className="hidden font-mono text-xs md:table-cell">
                    {d.response_code ?? "—"}
                  </Td>
                  <Td align="right">
                    <Time value={d.created_at} format="relative" />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      {creating && (
        <CreateChannelDialog
          projectId={projectId}
          onClose={() => setCreating(false)}
          onCreated={() => void channels.reload()}
        />
      )}
      {deleting && (
        <Dialog
          title={`Delete ${deleting.name}?`}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>Cancel</Button>
              <Button variant="danger" disabled={busyId === deleting.id} onClick={() => void remove()}>
                Delete channel
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-2">No more alerts will be sent to this channel.</p>
        </Dialog>
      )}
    </div>
  );
}

function ReliabilityContent() {
  const { status, user, selectedProject, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const view = TABS.find((t) => t.id === params.get("view"))?.id ?? "objectives";
  const project = status === "authenticated" ? selectedProjectId : null;
  const role = roleOf(selectedProject, user);
  const admin = isAdmin(role);
  const lead = canLead(role);

  return (
    <AppShell
      title="Reliability"
      subtitle="Service level objectives, error budgets, MTTR and alert deliveries"
    >
      {!project ? (
        <EmptyState
          title="No project selected"
          description="Select a project to view reliability metrics."
        />
      ) : (
        <>
          <Tabs
            label="Reliability views"
            idBase="reliability"
            items={TABS}
            value={view}
            onChange={(next) => setParams({ view: next === "objectives" ? null : next })}
          />
          <TabPanel idBase="reliability" id={view} key={`${view}:${project}`}>
            {view === "summary" ? (
              <SummaryTab projectId={project} />
            ) : view === "notifications" ? (
              <NotificationsTab projectId={project} admin={admin} />
            ) : (
              <ObjectivesTab projectId={project} lead={lead} />
            )}
          </TabPanel>
        </>
      )}
    </AppShell>
  );
}

export default function ReliabilityPage() {
  return (
    <Suspense>
      <ReliabilityContent />
    </Suspense>
  );
}
