"use client";

import React, { Suspense, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, KeyRound, Plus, RotateCw, Trash2 } from "lucide-react";
import { isAdmin, roleOf } from "@/lib/access";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatNumber, humanize, shortId } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type {
  CursorPage,
  EventSource,
  EventSourceType,
  InfraEvent,
  InfraEventFilters,
  MetricName,
  MetricResult,
  TimeRange,
} from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { MetricCard } from "@/components/infrastructure/MetricCard";
import { LogLevel } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { SearchField, SelectField, TextField } from "@/components/ui/Field";
import { Dialog, Drawer } from "@/components/ui/Overlay";
import { Facts, Notice, Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { Segmented, TabPanel, Tabs } from "@/components/ui/Tabs";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";

type View = "sources" | "events" | "metrics";

const TABS: Array<{ id: View; label: string }> = [
  { id: "sources", label: "Sources" },
  { id: "events", label: "Events" },
  { id: "metrics", label: "Metrics" },
];

const SOURCE_TYPES: EventSourceType[] = [
  "docker",
  "kubernetes",
  "terraform",
  "ansible",
  "helm",
  "argocd",
  "nginx",
  "postgresql",
  "redis",
  "linux",
  "prometheus",
  "deployment",
  "configuration",
];

const ENVIRONMENTS = ["simulation", "staging", "development", "test"];

const RANGE_OPTIONS: Array<{ value: TimeRange; label: string }> = [
  { value: "15m", label: "15m" },
  { value: "1h", label: "1h" },
  { value: "6h", label: "6h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
];

const RANGE_MINUTES: Record<TimeRange, number> = {
  "15m": 15,
  "1h": 60,
  "6h": 360,
  "24h": 1440,
  "7d": 10_080,
};

const SEVERITY_OPTIONS = [
  { value: "", label: "All severities" },
  { value: "fatal", label: "Fatal" },
  { value: "error", label: "Error" },
  { value: "warn", label: "Warn" },
  { value: "info", label: "Info" },
  { value: "debug", label: "Debug" },
];

const METRIC_NAMES: MetricName[] = [
  "container_cpu_cores",
  "container_cpu_throttled_ratio",
  "container_memory_bytes",
  "container_memory_limit_ratio",
  "container_restarts",
  "db_connections",
  "db_max_connections",
  "db_locks",
  "db_deadlocks",
  "cache_memory_bytes",
  "cache_memory_limit_bytes",
  "cache_evictions",
];

function OneTimeKeyDialog({
  title,
  rawKey,
  prefix,
  note,
  onClose,
}: {
  title: string;
  rawKey: string;
  prefix: string;
  note?: string;
  onClose: () => void;
}) {
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="space-y-4">
        <Notice tone="warning" title="Copy this key now — it will not be shown again">
          Store this key in your secret manager before closing this dialog. Only the prefix{" "}
          <span className="font-mono text-xs">{prefix}…</span> is retained after creation.
          {note ? ` ${note}` : ""}
        </Notice>
        <div className="flex items-center gap-1 rounded border border-line bg-sunken py-1.5 pl-3 pr-1.5 font-mono text-xs text-ink">
          <span className="min-w-0 flex-1 break-all" data-testid="one-time-source-key">
            {rawKey}
          </span>
          <CopyButton value={rawKey} label="Copy source key" />
        </div>
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            I have stored it
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function RegisterSourceDialog({
  projectId,
  defaultEnv,
  onClose,
  onCreated,
}: {
  projectId: string;
  defaultEnv: string;
  onClose: () => void;
  onCreated: (key: { id: string; key: string; key_prefix: string; name: string }) => void;
}) {
  const [name, setName] = useState("");
  const [sourceType, setSourceType] = useState<EventSourceType>("docker");
  const [instance, setInstance] = useState("");
  const [environment, setEnvironment] = useState(
    ENVIRONMENTS.includes(defaultEnv) ? defaultEnv : "staging"
  );
  const [cluster, setCluster] = useState("");
  const [invalid, setInvalid] = useState<{ name?: string; instance?: string }>({});
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const problems = {
      name: name.trim() ? undefined : "Enter a source name.",
      instance: instance.trim() ? undefined : "Enter an instance identifier.",
    };
    setInvalid(problems);
    if (problems.name || problems.instance) return;
    setBusy(true);
    setError(null);
    try {
      const created = await apiClient.createEventSource(projectId, {
        name: name.trim(),
        source_type: sourceType,
        source_instance: instance.trim(),
        environment,
        cluster: cluster.trim() || undefined,
      });
      onCreated({ ...created, name: name.trim() });
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Register event source" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
        {error && <ErrorState title="Source not registered" {...error} />}
        <TextField
          label="Name"
          data-autofocus
          value={name}
          onChange={setName}
          error={invalid.name}
          placeholder="prod-docker-node-1"
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <SelectField
            label="Technology"
            value={sourceType}
            onChange={(v) => setSourceType(v as EventSourceType)}
            options={SOURCE_TYPES.map((t) => ({ value: t, label: humanize(t) }))}
          />
          <SelectField
            label="Environment"
            value={environment}
            onChange={setEnvironment}
            options={ENVIRONMENTS.map((e) => ({ value: e, label: humanize(e) }))}
          />
        </div>
        <TextField
          label="Source instance"
          value={instance}
          onChange={setInstance}
          error={invalid.instance}
          mono
          placeholder="node-01"
        />
        <TextField
          label="Cluster (optional)"
          value={cluster}
          onChange={setCluster}
          mono
          placeholder="eu-west-1"
        />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Registering…" : "Register source"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function SourcesTab({
  projectId,
  defaultEnv,
  admin,
}: {
  projectId: string;
  defaultEnv: string;
  admin: boolean;
}) {
  const sources = useResource(projectId, () => apiClient.listEventSources(projectId));
  const [registering, setRegistering] = useState(false);
  const [issuedKey, setIssuedKey] = useState<{
    title: string;
    key: string;
    prefix: string;
    note?: string;
  } | null>(null);
  const [revoking, setRevoking] = useState<EventSource | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const rotate = async (source: EventSource) => {
    setBusyId(source.id);
    try {
      const rotated = await apiClient.rotateEventSourceKey(projectId, source.id);
      setIssuedKey({
        title: `Rotated key for ${source.name}`,
        key: rotated.key,
        prefix: rotated.key_prefix,
        note: `The previous key remains valid until ${new Date(rotated.previous_key_valid_until).toLocaleString()}.`,
      });
      await sources.reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusyId(null);
    }
  };

  const revoke = async () => {
    if (!revoking) return;
    setBusyId(revoking.id);
    try {
      await apiClient.revokeEventSource(projectId, revoking.id);
      notify(`${revoking.name} revoked.`);
      setRevoking(null);
      await sources.reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusyId(null);
    }
  };

  const items = sources.data ?? [];
  const silentCount = items.filter((s) => s.state === "silent").length;

  return (
    <div className="space-y-4">
      {!admin && (
        <Notice tone="info" title="View only">
          An admin role is required to register, rotate or revoke event sources.
        </Notice>
      )}
      {silentCount > 0 && (
        <Notice
          tone="warning"
          title={`${silentCount} silent ${silentCount === 1 ? "source" : "sources"}`}
        >
          No recent heartbeat was received. Silence does not mean healthy operation — check the
          collector.
        </Notice>
      )}
      <Panel
        title="Event sources"
        description="Registered infrastructure collectors and their heartbeat state"
        flush
        actions={
          admin ? (
            <Button size="sm" variant="primary" onClick={() => setRegistering(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Register source
            </Button>
          ) : undefined
        }
      >
        {sources.error ? (
          <div className="p-3">
            <ErrorState
              title="Sources unavailable"
              {...sources.error}
              onRetry={() => void sources.reload()}
            />
          </div>
        ) : sources.loading ? (
          <SkeletonRows label="Loading event sources" />
        ) : items.length === 0 ? (
          <EmptyState
            title="No event sources registered"
            description="Register a collector to start receiving infrastructure and deployment events."
            action={
              admin ? (
                <Button variant="primary" onClick={() => setRegistering(true)}>
                  Register source
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Table label="Infrastructure event sources">
            <thead>
              <tr>
                <Th>Source</Th>
                <Th>State</Th>
                <Th className="hidden md:table-cell">Technology</Th>
                <Th className="hidden lg:table-cell">Key prefix</Th>
                <Th align="right" className="hidden sm:table-cell">
                  Events
                </Th>
                <Th align="right" className="hidden md:table-cell">
                  Last heartbeat
                </Th>
                {admin && (
                  <Th align="right">
                    <span className="sr-only">Actions</span>
                  </Th>
                )}
              </tr>
            </thead>
            <tbody>
              {items.map((source) => (
                <tr key={source.id}>
                  <Td>
                    <span className="block font-medium text-ink">{source.name}</span>
                    <span className="block font-mono text-2xs text-ink-3">
                      {source.source_instance} · {source.environment}
                    </span>
                    {source.state === "silent" && (
                      <span className="mt-0.5 inline-flex items-center gap-1 text-2xs font-medium text-warning">
                        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                        No heartbeat received recently
                      </span>
                    )}
                    {source.state === "degraded" && source.health?.last_error && (
                      <span className="mt-0.5 block text-2xs text-warning">
                        {source.health.last_error}
                      </span>
                    )}
                  </Td>
                  <Td>
                    <StatusBadge status={source.state} />
                    {source.health && (source.health.dropped ?? 0) > 0 && (
                      <span className="num block text-2xs text-warning">
                        {formatNumber(source.health.dropped)} dropped
                      </span>
                    )}
                  </Td>
                  <Td className="hidden md:table-cell">{humanize(source.source_type)}</Td>
                  <Td className="hidden font-mono text-xs lg:table-cell">
                    {source.key_prefix}…
                  </Td>
                  <Td align="right" className="hidden sm:table-cell">
                    {formatNumber(source.event_count)}
                  </Td>
                  <Td align="right" className="hidden md:table-cell">
                    {source.last_heartbeat_at ? (
                      <Time value={source.last_heartbeat_at} format="relative" />
                    ) : (
                      <span className="text-ink-3">Never</span>
                    )}
                  </Td>
                  {admin && (
                    <Td align="right">
                      {source.state !== "revoked" && (
                        <div className="inline-flex items-center gap-1">
                          <Button
                            size="sm"
                            disabled={busyId === source.id}
                            onClick={() => void rotate(source)}
                            aria-label={`Rotate key for ${source.name}`}
                          >
                            <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                            <span className="hidden xl:inline">Rotate</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={busyId === source.id}
                            onClick={() => setRevoking(source)}
                            aria-label={`Revoke ${source.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span className="hidden xl:inline">Revoke</span>
                          </Button>
                        </div>
                      )}
                    </Td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      {registering && (
        <RegisterSourceDialog
          projectId={projectId}
          defaultEnv={defaultEnv}
          onClose={() => setRegistering(false)}
          onCreated={(created) => {
            setRegistering(false);
            setIssuedKey({
              title: `Source key for ${created.name}`,
              key: created.key,
              prefix: created.key_prefix,
            });
            void sources.reload();
          }}
        />
      )}

      {issuedKey && (
        <OneTimeKeyDialog
          title={issuedKey.title}
          rawKey={issuedKey.key}
          prefix={issuedKey.prefix}
          note={issuedKey.note}
          onClose={() => setIssuedKey(null)}
        />
      )}

      {revoking && (
        <Dialog
          title={`Revoke ${revoking.name}?`}
          onClose={() => setRevoking(null)}
          footer={
            <>
              <Button onClick={() => setRevoking(null)}>Keep source</Button>
              <Button
                variant="danger"
                disabled={busyId === revoking.id}
                onClick={() => void revoke()}
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                Revoke source
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-2">
            Collectors using this source key stop ingesting immediately. This cannot be undone.
          </p>
        </Dialog>
      )}
    </div>
  );
}

function EventsTab({ projectId }: { projectId: string }) {
  const [params, setParams] = useQueryState();
  const sourceType = params.get("source_type") ?? "";
  const service = params.get("service") ?? "";
  const severity = params.get("severity") ?? "";
  const category = params.get("category") ?? "";
  const q = params.get("q") ?? "";
  const range = (RANGE_OPTIONS.find((r) => r.value === params.get("range"))?.value ??
    "24h") as TimeRange;
  const [selected, setSelected] = useState<InfraEvent | null>(null);
  const [more, setMore] = useState<{ busy: boolean; error: ResourceError | null }>({
    busy: false,
    error: null,
  });

  const filtered = Boolean(sourceType || service || severity || category || q);
  const query: InfraEventFilters = useMemo(
    () => ({
      source_type: sourceType || undefined,
      service: service || undefined,
      severity: severity || undefined,
      category: category || undefined,
      q: q || undefined,
      from: new Date(Date.now() - RANGE_MINUTES[range] * 60_000).toISOString(),
      limit: 50,
    }),
    [sourceType, service, severity, category, q, range]
  );

  const key = JSON.stringify([projectId, sourceType, service, severity, category, q, range]);
  const events = useResource<CursorPage<InfraEvent>>(key, () =>
    apiClient.listInfraEvents(projectId, query)
  );
  const services = useResource(projectId, () => apiClient.listProjectServices(projectId));

  const items = events.data?.items ?? [];
  const loadMore = async () => {
    const cursor = events.data?.next_cursor;
    if (!cursor || !events.data) return;
    setMore({ busy: true, error: null });
    try {
      const next = await apiClient.listInfraEvents(projectId, { ...query, cursor });
      events.setData({ ...next, items: [...events.data.items, ...next.items] });
      setMore({ busy: false, error: null });
    } catch (err) {
      setMore({ busy: false, error: toResourceError(err) });
    }
  };

  const clear = () =>
    setParams({ source_type: null, service: null, severity: null, category: null, q: null });

  const serviceOptions = [
    { value: "", label: "All services" },
    ...[
      ...new Set([
        ...(services.data?.map((s) => s.slug ?? "").filter(Boolean) ?? []),
        ...(service ? [service] : []),
      ]),
    ]
      .sort()
      .map((s) => ({ value: s, label: s })),
  ];

  return (
    <Panel flush>
      <div className="grid grid-cols-2 gap-2 border-b border-line p-3 lg:grid-cols-[minmax(10rem,1fr)_repeat(4,minmax(0,9.5rem))_auto_auto]">
        <SearchField
          label="Search events"
          placeholder="Search message"
          value={q}
          onCommit={(value) => setParams({ q: value || null })}
          className="col-span-2 lg:col-span-1"
        />
        <SelectField
          label="Technology"
          hideLabel
          value={sourceType}
          onChange={(v) => setParams({ source_type: v || null })}
          options={[
            { value: "", label: "All technologies" },
            ...SOURCE_TYPES.map((t) => ({ value: t, label: humanize(t) })),
          ]}
        />
        <SelectField
          label="Service"
          hideLabel
          value={service}
          onChange={(v) => setParams({ service: v || null })}
          options={serviceOptions}
        />
        <SelectField
          label="Severity"
          hideLabel
          value={severity}
          onChange={(v) => setParams({ severity: v || null })}
          options={SEVERITY_OPTIONS}
        />
        <TextField
          label="Category"
          hideLabel
          placeholder="Category"
          value={category}
          onChange={(v) => setParams({ category: v || null })}
        />
        <SelectField
          label="Time range"
          hideLabel
          value={range}
          onChange={(v) => setParams({ range: v === "24h" ? null : v })}
          options={RANGE_OPTIONS.map((r) => ({ value: r.value, label: `Last ${r.label}` }))}
        />
        <div className="col-span-2 flex gap-2 lg:col-span-1">
          <Button variant="ghost" onClick={clear} disabled={!filtered}>
            Clear
          </Button>
          <Button onClick={() => void events.reload()} disabled={events.refreshing}>
            Refresh
          </Button>
        </div>
      </div>

      {events.error && (
        <div className="p-3">
          <ErrorState
            title="Infrastructure events unavailable"
            {...events.error}
            onRetry={() => void events.reload()}
          />
        </div>
      )}

      {events.loading ? (
        <SkeletonRows rows={8} label="Loading infrastructure events" />
      ) : items.length === 0 && !events.error ? (
        <EmptyState
          title={filtered ? "No events match these filters" : "No infrastructure events recorded"}
          description={
            filtered
              ? "Try a wider time range or clear a filter."
              : "Register an event source to receive container, database and platform events."
          }
          action={filtered ? <Button onClick={clear}>Clear filters</Button> : undefined}
        />
      ) : (
        <>
          <Table label="Infrastructure events">
            <thead>
              <tr>
                <Th>Time</Th>
                <Th>Severity</Th>
                <Th className="hidden md:table-cell">Source</Th>
                <Th className="hidden sm:table-cell">Service</Th>
                <Th>Message</Th>
                <Th align="right" className="hidden lg:table-cell">
                  Count
                </Th>
              </tr>
            </thead>
            <tbody>
              {items.map((ev) => (
                <tr key={ev.id} className="hover:bg-sunken">
                  <Td className="whitespace-nowrap font-mono text-xs">
                    <Time value={ev.last_seen_at} format="clock" />
                  </Td>
                  <Td>
                    <LogLevel level={ev.severity.toUpperCase()} />
                  </Td>
                  <Td className="hidden whitespace-nowrap md:table-cell">
                    {humanize(ev.source_type)}
                    <span className="block text-2xs text-ink-3">{ev.category}</span>
                  </Td>
                  <Td className="hidden font-mono text-xs sm:table-cell">
                    {ev.service_slug ?? "—"}
                  </Td>
                  <Td>
                    <button
                      type="button"
                      onClick={() => setSelected(ev)}
                      className="max-w-md truncate rounded text-left text-ink hover:underline"
                    >
                      {ev.message}
                    </button>
                  </Td>
                  <Td align="right" className="hidden lg:table-cell">
                    {formatNumber(ev.occurrences)}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-ink-3">
            <span className="num">{formatNumber(items.length)} events loaded</span>
            {more.error && <span className="text-critical">{more.error.message}</span>}
            {events.data?.next_cursor && (
              <Button size="sm" disabled={more.busy} onClick={() => void loadMore()}>
                {more.busy ? "Loading…" : "Load older events"}
              </Button>
            )}
          </div>
        </>
      )}

      {selected && (
        <Drawer
          title="Infrastructure event"
          description={`${humanize(selected.source_type)} · ${selected.category} / ${selected.operation}`}
          onClose={() => setSelected(null)}
          footer={
            selected.trace_id ? (
              <Link
                href={`/evidence?trace=${encodeURIComponent(selected.trace_id)}`}
                className="inline-flex h-8 items-center rounded border border-line-strong bg-surface px-3 text-sm font-medium text-ink hover:bg-sunken"
              >
                Open trace {shortId(selected.trace_id, 12)}
              </Link>
            ) : undefined
          }
        >
          <div className="space-y-4">
            <pre className="whitespace-pre-wrap break-words rounded border border-line bg-sunken p-3 font-mono text-xs text-ink">
              {selected.message}
            </pre>
            <Facts
              className="grid-cols-2"
              items={[
                { label: "Severity", value: <LogLevel level={selected.severity.toUpperCase()} /> },
                { label: "Occurrences", value: formatNumber(selected.occurrences) },
                { label: "First seen", value: <Time value={selected.event_time} /> },
                { label: "Last seen", value: <Time value={selected.last_seen_at} /> },
                { label: "Service", value: selected.service_slug ?? "—", mono: true },
                { label: "Instance", value: selected.source_instance, mono: true },
                { label: "Resource", value: selected.resource_name ?? selected.resource_kind ?? "—", mono: true },
                { label: "Host / container", value: [selected.host, selected.container].filter(Boolean).join(" / ") || "—", mono: true },
                { label: "Revision", value: selected.revision ?? "—", mono: true },
                { label: "Previous revision", value: selected.previous_revision ?? "—", mono: true },
              ]}
            />
            <div>
              <h3 className="eyebrow mb-1">Attributes</h3>
              <pre className="thin-scroll overflow-x-auto rounded border border-line bg-sunken p-3 font-mono text-xs text-ink">
                {JSON.stringify(selected.attributes ?? {}, null, 2)}
              </pre>
            </div>
          </div>
        </Drawer>
      )}
    </Panel>
  );
}

function MetricsTab({ projectId }: { projectId: string }) {
  const [params, setParams] = useQueryState();
  const range = (RANGE_OPTIONS.find((r) => r.value === params.get("range"))?.value ??
    "1h") as TimeRange;
  const service = params.get("service") ?? "";
  const services = useResource(projectId, () => apiClient.listProjectServices(projectId));

  const metrics = useResource<Record<MetricName, MetricResult>>(
    `${projectId}:${range}:${service}`,
    async () => {
      const entries = await Promise.all(
        METRIC_NAMES.map(async (metric) => {
          const result = await apiClient.queryMetric(projectId, {
            metric,
            range,
            service: service || undefined,
          });
          return [metric, result] as const;
        })
      );
      return Object.fromEntries(entries) as Record<MetricName, MetricResult>;
    }
  );

  const m = metrics.data;
  const serviceOptions = [
    { value: "", label: "All services" },
    ...(services.data?.map((s) => s.slug ?? "").filter(Boolean) ?? []).map((s) => ({
      value: s,
      label: s,
    })),
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            label="Metrics range"
            value={range}
            options={RANGE_OPTIONS}
            onChange={(next) => setParams({ range: next === "1h" ? null : next })}
          />
          <SelectField
            label="Service filter"
            hideLabel
            className="w-44"
            value={service}
            onChange={(v) => setParams({ service: v || null })}
            options={serviceOptions}
          />
        </div>
        <Button onClick={() => void metrics.reload()} disabled={metrics.refreshing}>
          Refresh
        </Button>
      </div>

      {metrics.error && (
        <ErrorState
          title="Metrics unavailable"
          {...metrics.error}
          onRetry={() => void metrics.reload()}
        />
      )}

      <section aria-label="Container metrics" className="space-y-2">
        <h2 className="text-sm font-semibold text-ink">Compute and containers</h2>
        <div className="grid gap-4 lg:grid-cols-2">
          <MetricCard
            title="CPU usage"
            unit="cores"
            primary={m?.container_cpu_cores ?? null}
            loading={metrics.loading}
          />
          <MetricCard
            title="CPU throttling ratio"
            unit="ratio"
            primary={m?.container_cpu_throttled_ratio ?? null}
            loading={metrics.loading}
          />
          <MetricCard
            title="Memory vs limit"
            unit="bytes"
            primary={m?.container_memory_bytes ?? null}
            loading={metrics.loading}
          />
          <MetricCard
            title="Memory limit ratio"
            unit="ratio"
            primary={m?.container_memory_limit_ratio ?? null}
            loading={metrics.loading}
          />
          <MetricCard
            title="Container restarts"
            unit="count"
            primary={m?.container_restarts ?? null}
            loading={metrics.loading}
          />
        </div>
      </section>

      <section aria-label="Database metrics" className="space-y-2">
        <h2 className="text-sm font-semibold text-ink">Database</h2>
        <div className="grid gap-4 lg:grid-cols-3">
          <MetricCard
            title="Connections"
            unit="connections"
            primary={m?.db_connections ?? null}
            limit={m?.db_max_connections ?? null}
            limitLabel="max"
            loading={metrics.loading}
          />
          <MetricCard
            title="Locks"
            unit="locks"
            primary={m?.db_locks ?? null}
            loading={metrics.loading}
          />
          <MetricCard
            title="Deadlocks"
            unit="per_second"
            primary={m?.db_deadlocks ?? null}
            loading={metrics.loading}
          />
        </div>
      </section>

      <section aria-label="Cache metrics" className="space-y-2">
        <h2 className="text-sm font-semibold text-ink">Cache</h2>
        <div className="grid gap-4 lg:grid-cols-2">
          <MetricCard
            title="Memory vs limit"
            unit="bytes"
            primary={m?.cache_memory_bytes ?? null}
            limit={m?.cache_memory_limit_bytes ?? null}
            limitLabel="limit"
            loading={metrics.loading}
          />
          <MetricCard
            title="Evictions"
            unit="per_second"
            primary={m?.cache_evictions ?? null}
            loading={metrics.loading}
          />
        </div>
      </section>
    </div>
  );
}

function InfrastructureContent() {
  const { status, user, selectedProject, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const view = TABS.find((tab) => tab.id === params.get("view"))?.id ?? "sources";
  const project = status === "authenticated" ? selectedProjectId : null;
  const admin = isAdmin(roleOf(selectedProject, user));

  return (
    <AppShell
      title="Infrastructure"
      subtitle="Event sources, platform events and resource metrics"
    >
      {!project ? (
        <EmptyState
          title="No project selected"
          description="Select a project to inspect its infrastructure."
        />
      ) : (
        <>
          <Tabs
            label="Infrastructure views"
            idBase="infrastructure"
            items={TABS}
            value={view}
            onChange={(next) => setParams({ view: next === "sources" ? null : next })}
          />
          <TabPanel idBase="infrastructure" id={view} key={`${view}:${project}`}>
            {view === "events" ? (
              <EventsTab projectId={project} />
            ) : view === "metrics" ? (
              <MetricsTab projectId={project} />
            ) : (
              <SourcesTab
                projectId={project}
                defaultEnv={selectedProject?.environment ?? "staging"}
                admin={admin}
              />
            )}
          </TabPanel>
        </>
      )}
    </AppShell>
  );
}

export default function InfrastructurePage() {
  return (
    <Suspense>
      <InfrastructureContent />
    </Suspense>
  );
}
