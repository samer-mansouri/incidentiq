import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import { assertContract } from '../common/schemas';
import { DatabaseService } from '../database/database.service';
import { METRIC_NAMES, metricsInScope, type MetricResult, MetricsService } from '../metrics/metrics.service';
import { SpansService } from '../telemetry/spans.service';
import { redactText, redactUnknown } from '../telemetry/redact';
import { type Topology, TopologyService } from '../topology/topology.service';
import { type Args, type ArgSpecs, clampRange, parseArgs } from './tool-args';
import {
  deployments, describeStats, groupedLogs, incidentOnset, infraEvents, iso, memory, type Range, requestStats, searchChunks, type ServiceStats,
  type ToolItem,
} from './tool-queries';

export type SessionKind = 'investigation' | 'conversation';

interface Session {
  kind: SessionKind;
  id: string;
  projectId: string;
  incidentId: string;
  /** Telemetry the session may read. */
  telemetry: Range;
  /** Deployments, configuration and infrastructure history reach further back. */
  history: Range;
  /** When the deviation behind the first alert began, which separates "before" from "during". */
  onsetAt: string;
  revisions: string[];
}

interface Tool {
  description: string;
  args: ArgSpecs;
  run(session: Session, args: Args): Promise<{ items: ToolItem[]; note?: string; unavailable?: boolean }>;
}

const UUID = /^[0-9a-f-]{36}$/i;
const MAX_CALLS = 40;
const TELEMETRY_LEAD_MS = 15 * 60_000;
const HISTORY_LEAD_MS = 24 * 3_600_000;
const TRAIL_MS = 60_000;

const TIME: ArgSpecs = { from: { type: 'time' }, to: { type: 'time' } };
const limit = (max: number, dflt: number): ArgSpecs => ({ limit: { type: 'int', min: 1, max, default: dflt } });
const SERVICE: ArgSpecs = { service: { type: 'slug' } };
const str = (v: unknown) => (v === undefined ? undefined : String(v));

@Injectable()
export class InvestigationToolsService {
  readonly tools: Record<string, Tool>;

  constructor(
    private readonly db: DatabaseService,
    private readonly topology: TopologyService,
    private readonly metrics: MetricsService,
    private readonly spans: SpansService,
  ) {
    const infra = (description: string, types: readonly string[], extra: { categories?: string[]; operations?: string } = {}): Tool => ({
      description,
      args: { ...SERVICE, resource: { type: 'text', max: 128 }, ...TIME, ...limit(25, 12) },
      run: async (s, a) => this.withSources(s, types, {
        items: await infraEvents(this.db, s.projectId, clampRange(a, s.history), {
          types, ...extra, service: str(a.service), resource: str(a.resource), limit: Number(a.limit),
        }),
      }),
    });
    const metric = (description: string, names: readonly string[]): Tool => ({
      description,
      args: { metric: { type: 'enum', values: names, required: true }, ...SERVICE, ...TIME },
      run: async (s, a) => this.metricItems(s, [String(a.metric)], clampRange(a, s.telemetry), str(a.service)),
    });
    const knowledge = (description: string, types: string[]): Tool => ({
      description,
      args: { query: { type: 'text', max: 400, required: true }, ...SERVICE, ...limit(12, 6) },
      run: async (s, a) => ({
        items: await searchChunks(this.db, s.projectId, {
          query: String(a.query), types, service: str(a.service), revisions: s.revisions, limit: Number(a.limit),
        }),
      }),
    });

    this.tools = {
      search_logs: {
        description: 'Log lines grouped by message, most severe first',
        args: {
          ...SERVICE, min_severity: { type: 'enum', values: ['INFO', 'WARN', 'ERROR', 'FATAL'] },
          contains: { type: 'text', max: 200 }, trace_id: { type: 'hex32' }, ...TIME, ...limit(30, 12),
        },
        run: async (s, a) => ({
          items: await groupedLogs(this.db, s.projectId, clampRange(a, s.telemetry), {
            service: str(a.service), minSeverity: str(a.min_severity), contains: str(a.contains), traceId: str(a.trace_id), limit: Number(a.limit),
          }),
        }),
      },
      get_log_event: {
        description: 'One log event with all its attributes',
        args: { event_id: { type: 'text', max: 128, required: true } },
        run: async (s, a) => ({ items: await this.logEvent(s, String(a.event_id)) }),
      },
      get_trace: {
        description: 'Every span of one trace, with parents, durations and errors',
        args: { trace_id: { type: 'hex32', required: true } },
        run: (s, a) => this.traceItems(s, String(a.trace_id)),
      },
      search_traces: {
        description: 'Failing or slow traces',
        args: { ...SERVICE, outcome: { type: 'enum', values: ['error', 'any'] }, min_duration_ms: { type: 'int', min: 0, max: 600_000, default: 0 }, ...TIME, ...limit(20, 8) },
        run: async (s, a) => {
          const { items } = await this.spans.searchTraces(s.projectId, {
            ...clampRange(a, s.telemetry), service: str(a.service), errorsOnly: a.outcome === 'error', minDurationMs: Number(a.min_duration_ms), limit: Number(a.limit),
          });
          return {
            items: items.map((t) => ({
              kind: 'trace', source_ref: `trace:${t.trace_id}`, time: iso(t.started_at),
              excerpt: `Trace ${t.trace_id} ${t.operation}: ${t.spans} spans across ${t.services.join(', ')}, ${t.error_spans} failed, longest ${Math.round(t.duration_ms)} ms`,
              data: { trace_id: t.trace_id, duration_ms: t.duration_ms, error_spans: t.error_spans, services: t.services },
            })),
          };
        },
      },
      get_service_metrics: {
        description: 'Requests, failures and latency per service, before and during the incident',
        args: SERVICE,
        run: (s, a) => this.serviceStats(s, str(a.service)),
      },
      query_metric_range: metric('One stored metric over time', METRIC_NAMES),
      query_infrastructure_metrics: metric('One container metric over time', metricsInScope('infra')),
      get_container_metrics: {
        description: 'CPU, throttling, memory and restarts of a service container',
        args: { service: { type: 'slug', required: true }, ...TIME },
        run: (s, a) => this.metricItems(s, metricsInScope('infra'), clampRange(a, s.telemetry), String(a.service)),
      },
      get_database_metrics: {
        description: 'Database connections, locks, deadlocks and database log events',
        args: TIME,
        run: async (s, a) => {
          const range = clampRange(a, s.telemetry);
          const [m, events] = await Promise.all([
            this.metricItems(s, metricsInScope('database'), range),
            infraEvents(this.db, s.projectId, range, { types: ['postgresql'], limit: 12 }),
          ]);
          return { items: [...events, ...m.items], note: m.note, unavailable: m.unavailable && !events.length };
        },
      },
      get_detector_windows: {
        description: 'Detector results with their measured values',
        args: { ...SERVICE, result: { type: 'enum', values: ['breached', 'healthy', 'insufficient_sample', 'silence'] }, ...TIME, ...limit(30, 12) },
        run: async (s, a) => ({ items: await this.detectorWindows(s, clampRange(a, s.telemetry), str(a.service), str(a.result), Number(a.limit)) }),
      },
      get_service_dependencies: {
        description: 'Calls between services, databases and caches, observed in traces or declared',
        args: SERVICE,
        run: async (s, a) => this.dependencyItems(s, str(a.service)),
      },
      get_affected_services: {
        description: 'Services that failed or slowed down, and the callers that reach them',
        args: {},
        run: (s) => this.affectedServices(s),
      },
      get_recent_deployments: {
        description: 'Deployments and rollbacks up to 24 hours before the incident',
        args: { ...SERVICE, ...limit(15, 8) },
        run: async (s, a) => ({
          items: await deployments(this.db, s.projectId, s.history, { service: str(a.service), kinds: ['deploy', 'rollback'], limit: Number(a.limit) }),
        }),
      },
      inspect_deployment_revision: {
        description: 'One deployed revision with its configuration changes and rollout events',
        args: { service: { type: 'slug', required: true }, revision: { type: 'text', max: 128, required: true } },
        run: async (s, a) => {
          const [rows, events] = await Promise.all([
            deployments(this.db, s.projectId, s.history, { service: String(a.service), revision: String(a.revision), limit: 3 }),
            infraEvents(this.db, s.projectId, s.history, { service: String(a.service), categories: ['deployment', 'scheduling', 'health'], limit: 6 }),
          ]);
          return { items: [...rows, ...events] };
        },
      },
      find_related_configuration_changes: {
        description: 'Configuration changes recorded before the incident',
        args: { ...SERVICE, ...limit(20, 10) },
        run: async (s, a) => {
          const f = { service: str(a.service), limit: Number(a.limit) };
          const [releases, events] = await Promise.all([
            deployments(this.db, s.projectId, s.history, { ...f }),
            infraEvents(this.db, s.projectId, s.history, { ...f, categories: ['configuration', 'provisioning'] }),
          ]);
          const changed = releases.filter((r) => r.kind === 'config_change' || ((r.data?.config_changes as unknown[]) ?? []).length > 0);
          return { items: [...changed, ...events].slice(0, f.limit) };
        },
      },
      get_container_events: infra('Container restarts, exits, health and out-of-memory events', ['docker', 'kubernetes'], { categories: ['lifecycle', 'health', 'resource'] }),
      get_kubernetes_events: infra('Kubernetes events for pods, workloads and scheduling', ['kubernetes']),
      get_workload_health: infra('Unhealthy workloads: probes, rollouts and replica shortfalls', ['kubernetes', 'docker', 'argocd'], { categories: ['health', 'scheduling', 'deployment'] }),
      get_pod_restart_history: infra('Restarts and crash loops', ['kubernetes', 'docker'], { operations: 'restart|crash|backoff|back-off|oom|die|kill' }),
      get_terraform_diagnostics: infra('Provisioning errors and applied changes', ['terraform']),
      get_ansible_task_results: infra('Failed, unreachable and changed automation tasks', ['ansible']),
      get_helm_release_events: infra('Helm release history and failures', ['helm']),
      get_argocd_sync_events: infra('Argo CD sync and health events', ['argocd']),
      get_system_logs: infra('Host, proxy, database and cache log events', ['linux', 'nginx', 'postgresql', 'redis']),
      search_source_code: knowledge('Source code by symbol or text', ['code']),
      search_runbooks: knowledge('Runbooks, architecture notes and documentation', ['runbook', 'architecture', 'documentation', 'incident_report']),
      search_configuration_history: knowledge('Indexed configuration files', ['configuration']),
      inspect_code_revision: {
        description: 'Code of one service at the indexed revision, with the deployment that shipped it',
        args: { service: { type: 'slug', required: true }, query: { type: 'text', max: 200, required: true }, revision: { type: 'text', max: 128 } },
        run: async (s, a) => {
          const [code, shipped] = await Promise.all([
            searchChunks(this.db, s.projectId, { query: String(a.query), types: ['code'], service: String(a.service), revisions: s.revisions, limit: 5 }),
            deployments(this.db, s.projectId, s.history, { service: String(a.service), revision: str(a.revision), limit: 2 }),
          ]);
          return { items: [...shipped, ...code] };
        },
      },
      find_similar_incidents: {
        description: 'Earlier incidents with similar symptoms, marked confirmed or not',
        args: { symptoms: { type: 'text', max: 400, required: true }, ...SERVICE, ...limit(8, 4) },
        run: async (s, a) => ({
          items: await memory(this.db, s.projectId, {
            incidentId: s.incidentId, before: s.telemetry.from, symptoms: String(a.symptoms), service: str(a.service), trust: ['validated', 'unverified'], limit: Number(a.limit),
          }),
        }),
      },
      retrieve_validated_findings: {
        description: 'Causes that a reviewer confirmed for a service',
        args: { ...SERVICE, cause_category: { type: 'text', max: 64 }, ...limit(8, 4) },
        run: async (s, a) => ({
          items: await memory(this.db, s.projectId, {
            incidentId: s.incidentId, before: s.telemetry.from, service: str(a.service), category: str(a.cause_category), trust: ['validated'], limit: Number(a.limit),
          }),
        }),
      },
      inspect_evidence: {
        description: 'Full stored record behind an evidence reference',
        args: { source_ref: { type: 'text', max: 512, required: true } },
        run: (s, a) => this.inspect(s, String(a.source_ref)),
      },
    };
  }

  catalog() {
    return Object.entries(this.tools).map(([name, t]) => ({ name, description: t.description, args: t.args }));
  }

  async execute(kind: string, sessionId: string, tokenProjectId: string, name: string, rawArgs: unknown, stage?: string) {
    const session = await this.loadSession(kind, sessionId, tokenProjectId);
    const tool = Object.prototype.hasOwnProperty.call(this.tools, name) ? this.tools[name] : undefined;
    if (!tool) throw new ApiException(HttpStatus.NOT_FOUND, 'UNKNOWN_TOOL', 'This tool does not exist');
    await this.assertBudget(session);
    const started = Date.now();
    let args: Args = {};
    const record = (status: string, summary: string) =>
      this.recordStep(session, {
        kind: 'tool', stage: (stage ?? 'tool').slice(0, 64), name, status,
        input: redactUnknown(Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))) as Record<string, unknown>,
        summary, duration_ms: Date.now() - started,
      });
    try {
      args = parseArgs(tool.args, rawArgs);
      const { items, note, unavailable } = await tool.run(session, args);
      const clean = items.slice(0, 50).map((i) => ({ ...i, excerpt: redactText(i.excerpt) || '(empty)' }));
      const status = unavailable && !clean.length ? 'unavailable' : clean.length ? 'ok' : 'empty';
      const summary = [`${clean.length} result(s)`, note].filter(Boolean).join('. ').slice(0, 1000);
      const result = assertContract('tool-result', {
        schema_version: 1, tool: name, status, summary, truncated: 'limit' in args && items.length >= Number(args.limit), items: clean,
      });
      await record(status === 'ok' ? 'ok' : 'empty', summary);
      return result;
    } catch (err) {
      const known = err instanceof ApiException;
      await record(known ? 'rejected' : 'error', known ? err.message : 'The tool failed');
      if (known) throw err;
      throw new ApiException(HttpStatus.INTERNAL_SERVER_ERROR, 'TOOL_FAILED', 'The tool failed');
    }
  }

  /** Stages, model calls and decisions reported by the engine; tool calls are recorded here, never by the caller. */
  async recordEngineSteps(sessionId: string, tokenProjectId: string, body: unknown) {
    const session = await this.loadSession('investigation', sessionId, tokenProjectId);
    const steps = (body as { steps?: unknown })?.steps;
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 20) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'steps must hold 1 to 20 entries');
    }
    const int = (v: unknown) => (Number.isFinite(Number(v)) && v !== null && v !== undefined ? Math.max(0, Math.trunc(Number(v))) : null);
    for (const raw of steps as Array<Record<string, unknown>>) {
      const kind = String(raw?.kind);
      const status = String(raw?.status);
      if (!['stage', 'model', 'retrieval', 'decision'].includes(kind) || !['ok', 'empty', 'error', 'rejected', 'skipped'].includes(status)) {
        throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'A step has an unknown kind or outcome');
      }
      const evidence = Array.isArray(raw.evidence_ids) ? raw.evidence_ids.map(String).filter((e) => /^E[0-9]+$/.test(e)).slice(0, 60) : [];
      await this.recordStep(session, {
        kind, status, stage: String(raw.stage ?? '').slice(0, 64), name: String(raw.name ?? raw.stage ?? '').slice(0, 64),
        input: redactUnknown(raw.input && typeof raw.input === 'object' ? raw.input : {}) as Record<string, unknown>,
        summary: redactText(String(raw.summary ?? '')).slice(0, 2000), evidence_ids: evidence, duration_ms: int(raw.duration_ms) ?? 0,
        input_tokens: int(raw.input_tokens), output_tokens: int(raw.output_tokens),
        cost_usd: Number.isFinite(Number(raw.cost_usd)) && raw.cost_usd !== null ? Number(raw.cost_usd ?? 0) : null,
      });
    }
    return { recorded: steps.length };
  }

  private async loadSession(kind: string, id: string, tokenProjectId: string): Promise<Session> {
    if ((kind !== 'investigation' && kind !== 'conversation') || !UUID.test(id)) {
      throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Session not found');
    }
    const res = await this.db.query(
      kind === 'investigation'
        ? `SELECT project_id, incident_id, input_window, pinned_revisions, state FROM platform.investigations WHERE id = $1 AND project_id = $2`
        : `SELECT project_id, incident_id, input_window, '[]'::jsonb AS pinned_revisions, 'RUNNING' AS state FROM platform.conversations WHERE id = $1 AND project_id = $2`,
      [id, tokenProjectId],
    );
    const row = res.rows[0];
    if (!row) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Session not found');
    if (!['QUEUED', 'RUNNING'].includes(row.state)) {
      throw new ApiException(HttpStatus.CONFLICT, 'SESSION_CLOSED', 'This investigation has already finished');
    }
    const start = Date.parse(row.input_window?.start);
    const end = Date.parse(row.input_window?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw new ApiException(HttpStatus.CONFLICT, 'SESSION_INVALID', 'The session has no time window');
    }
    const breach = await this.db.query<{ at: Date | null; services: string[] | null }>(
      `SELECT min((a.evidence->>'window_start')::timestamptz) AS at, (SELECT affected_services FROM platform.incidents WHERE id = $1 AND project_id = $2) AS services
       FROM platform.alerts a JOIN platform.incident_alerts ia ON ia.alert_id = a.id AND ia.project_id = a.project_id
       WHERE ia.incident_id = $1 AND ia.project_id = $2`,
      [row.incident_id, row.project_id],
    );
    const alert = breach.rows[0];
    const at = alert?.at ? (await incidentOnset(this.db, row.project_id, alert.services ?? [], new Date(alert.at))).getTime() : start;
    const to = new Date(end + TRAIL_MS).toISOString();
    return {
      kind, id, projectId: row.project_id, incidentId: row.incident_id,
      telemetry: { from: new Date(start - TELEMETRY_LEAD_MS).toISOString(), to },
      history: { from: new Date(start - HISTORY_LEAD_MS).toISOString(), to },
      onsetAt: new Date(Math.min(Math.max(at, start - TELEMETRY_LEAD_MS), end)).toISOString(),
      revisions: Array.isArray(row.pinned_revisions) ? row.pinned_revisions.filter((r: unknown) => typeof r === 'string' && UUID.test(r)) : [],
    };
  }

  private async assertBudget(s: Session) {
    if (s.kind !== 'investigation') return;
    const res = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM platform.investigation_steps WHERE investigation_id = $1 AND project_id = $2 AND kind = 'tool'`,
      [s.id, s.projectId],
    );
    if ((res.rows[0]?.n ?? 0) >= MAX_CALLS) {
      throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, 'TOOL_BUDGET_EXHAUSTED', `An investigation may call at most ${MAX_CALLS} tools`);
    }
  }

  private async recordStep(
    s: Session,
    step: {
      kind: string; stage: string; name: string; status: string; input: Record<string, unknown>; summary: string; duration_ms: number;
      evidence_ids?: string[]; input_tokens?: number | null; output_tokens?: number | null; cost_usd?: number | null;
    },
  ) {
    if (s.kind !== 'investigation') return;
    await this.db.withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [s.id]);
      await client.query(
        `INSERT INTO platform.investigation_steps
           (project_id, investigation_id, seq, kind, stage, name, status, input, summary, evidence_ids, duration_ms, input_tokens, output_tokens, cost_usd)
         SELECT $1, $2, COALESCE(max(seq), 0) + 1, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13
         FROM platform.investigation_steps WHERE investigation_id = $2 AND project_id = $1`,
        [
          s.projectId, s.id, step.kind, step.stage, step.name, step.status, JSON.stringify(step.input), step.summary, step.evidence_ids ?? [],
          step.duration_ms, step.input_tokens ?? null, step.output_tokens ?? null, step.cost_usd ?? null,
        ],
      );
      if (step.kind === 'stage') {
        await client.query(`UPDATE platform.investigations SET stage = $3 WHERE id = $1 AND project_id = $2 AND state = 'RUNNING'`, [s.id, s.projectId, step.stage]);
      }
    });
  }

  /** Tells an empty answer from a blind spot: no events means little when no collector was reporting. */
  private async withSources(s: Session, types: readonly string[], result: { items: ToolItem[] }) {
    if (result.items.length) return result;
    const res = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM platform.event_sources
       WHERE project_id = $1 AND source_type = ANY($2::text[]) AND created_at <= $3::timestamptz AND last_heartbeat_at IS NOT NULL
         AND (revoked_at IS NULL OR revoked_at >= $4::timestamptz)`,
      [s.projectId, types, s.telemetry.to, s.telemetry.from],
    );
    return res.rows[0]?.n
      ? { ...result, note: `A collector covers ${types.join(', ')} and reported nothing matching` }
      : { ...result, unavailable: true, note: `No collector reports ${types.join(' or ')} events for this project, so nothing can be concluded` };
  }

  private async metricItems(s: Session, names: readonly string[], range: Range, service?: string) {
    const results: MetricResult[] = await Promise.all(names.map((metric) => this.metrics.queryRange(s.projectId, { metric, service, ...range })));
    const items = results.flatMap((r) =>
      r.series.slice(0, 8).map((x): ToolItem => {
        const before = x.points.filter(([t]) => t < s.onsetAt).map(([, v]) => v);
        const during = x.points.filter(([t]) => t >= s.onsetAt).map(([, v]) => v);
        const fmt = (v: number) => Number(v.toPrecision(4));
        const part = (vs: number[]) => (vs.length ? `average ${fmt(vs.reduce((a, b) => a + b, 0) / vs.length)}, peak ${fmt(Math.max(...vs))}` : 'no samples');
        return {
          kind: 'metric_series', source_ref: `metric:${r.metric}:${x.label}`, time: x.points[0]?.[0] ?? null, service: service ?? (r.metric.startsWith('container_') ? x.label : null),
          excerpt: `${r.metric} for ${x.label} (${r.unit}): before the incident ${part(before)}; during ${part(during)}; latest ${fmt(x.last)}.`,
          data: { metric: r.metric, unit: r.unit, label: x.label, points: x.points.slice(-60) },
        };
      }),
    );
    const missing = results.filter((r) => !r.available);
    return {
      items,
      unavailable: !items.length,
      note: missing.length ? `Not available: ${missing.map((m) => `${m.metric} (${m.reason})`).join('; ')}`.slice(0, 700) : undefined,
    };
  }

  private async serviceStats(s: Session, service?: string) {
    const [now, before] = await Promise.all([
      requestStats(this.db, s.projectId, { from: s.onsetAt, to: s.telemetry.to }, service),
      requestStats(this.db, s.projectId, { from: s.telemetry.from, to: s.onsetAt }, service),
    ]);
    const names = [...new Set([...now, ...before].map((r) => r.service))].sort();
    return {
      items: names.map((name): ToolItem => {
        const n = now.find((r) => r.service === name);
        const b = before.find((r) => r.service === name);
        return {
          kind: 'metric_series', source_ref: `requests:${name}`, time: s.onsetAt, service: name,
          excerpt: describeStats(n, b, name), data: { during: n ?? null, before: b ?? null },
        };
      }),
      note: names.length ? undefined : 'No request telemetry was recorded',
    };
  }

  /** Windows of this incident come first; those of an earlier one can fall into the same range. */
  private async detectorWindows(s: Session, range: Range, service?: string, result?: string, max = 12): Promise<ToolItem[]> {
    const res = await this.db.query(
      `SELECT id, rule_id, rule_version, scope_key, window_start, window_end, metrics, result FROM platform.detector_windows
       WHERE project_id = $1 AND window_end >= $2::timestamptz AND window_start <= $3::timestamptz
         AND ($4::text IS NULL OR split_part(scope_key, ':', 2) = $4 OR split_part(scope_key, ':', 3) = $4) AND ($5::text IS NULL OR result = $5)
       ORDER BY array_position(ARRAY['breached','silence','healthy','insufficient_sample'], result), window_end <= $7::timestamptz, window_start LIMIT $6`,
      [s.projectId, range.from, range.to, service ?? null, result ?? null, max, s.onsetAt],
    );
    return res.rows.map((w) => ({
      kind: 'detector_window', source_ref: w.id, time: iso(w.window_start), service: String(w.scope_key).split(':')[1] ?? null,
      excerpt: `Detector ${w.rule_id} on ${w.scope_key} was ${w.result} from ${iso(w.window_start)} to ${iso(w.window_end)}: ${Object.entries(w.metrics).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join(' ')}`,
      data: { rule_id: w.rule_id, scope_key: w.scope_key, result: w.result, metrics: w.metrics },
    }));
  }

  private async dependencyItems(s: Session, service?: string) {
    const graph = await this.topology.build(s.projectId, s.onsetAt, s.telemetry.to);
    const edges = graph.edges.filter((e) => !service || e.from === service || e.to === service).slice(0, 50);
    return {
      items: edges.map((e): ToolItem => ({
        kind: 'service_dependency', source_ref: `edge:${e.from}>${e.to}`, service: e.from, time: s.onsetAt,
        excerpt: e.basis === 'trace'
          ? `${e.from} called ${e.to} (${e.to_kind}) ${e.calls} times during the incident: ${e.errors} failed, p95 ${e.p95_ms ?? 'unknown'} ms`
          : `${e.from} is declared to depend on ${e.to}, but no call was traced during the incident`,
        data: { ...e },
      })),
      note: graph.edges.some((e) => e.basis === 'trace') ? undefined : 'No trace shows a call between services; only declared dependencies are listed',
    };
  }

  private async affectedServices(s: Session) {
    const [graph, stats] = await Promise.all([this.topology.build(s.projectId, s.onsetAt, s.telemetry.to), this.serviceStats(s)]);
    const affected = stats.items.filter((i) => {
      const { during: n, before: b } = i.data as { during: ServiceStats | null; before: ServiceStats | null };
      if (!n) return Boolean(b && b.requests >= 5);
      if (n.errors > 0) return true;
      if (!n.p95 || n.p95 <= 100 || !b?.p95 || b.requests < 5) return false;
      // A few slow requests before the incident raise the earlier p95 but not the earlier median.
      return n.p95 > 3 * b.p95 || (n.p50 !== null && b.p50 !== null && n.p50 > 100 && n.p50 > 3 * b.p50);
    });
    return {
      items: affected.map((i) => ({ ...i, source_ref: `affected:${i.service}`, excerpt: `${i.excerpt} Callers: ${this.callers(graph, i.service!).join(', ') || 'none traced'}.` })),
      note: stats.note,
    };
  }

  private callers(graph: Topology, id: string): string[] {
    const seen = new Set<string>();
    const queue = [id];
    while (queue.length) {
      const current = queue.shift()!;
      for (const e of graph.edges) {
        if (e.to === current && e.from !== id && !seen.has(e.from)) {
          seen.add(e.from);
          queue.push(e.from);
        }
      }
    }
    return [...seen];
  }

  private async traceItems(s: Session, traceId: string) {
    const { spans } = await this.spans.getTrace(s.projectId, traceId);
    const inside = spans.filter((x) => iso(x.start_time)! >= s.telemetry.from && iso(x.start_time)! <= s.telemetry.to);
    if (!inside.length) return { items: [], note: 'No spans of this trace are inside the investigation window' };
    const byId = new Map(inside.map((x) => [x.span_id, x]));
    const depth = (x: (typeof inside)[number], hops = 0): number => {
      const parent = x.parent_span_id ? byId.get(x.parent_span_id) : undefined;
      return parent && hops < 32 ? 1 + depth(parent, hops + 1) : 0;
    };
    const lines = inside.slice(0, 40).map((x) =>
      `${'  '.repeat(Math.min(depth(x), 8))}${x.service_slug} ${x.kind} ${x.operation}${x.peer_service ? ` -> ${x.peer_service}` : ''} ${Math.round(x.duration_ms)} ms ${x.status}${x.http_status ? ` ${x.http_status}` : ''}`);
    const failed = inside.filter((x) => x.status === 'error').sort((a, b) => depth(b) - depth(a));
    return {
      items: [{
        kind: 'trace', source_ref: `trace:${traceId}`, time: iso(inside[0]!.start_time), service: failed[0]?.service_slug ?? null,
        excerpt: `Trace ${traceId}\n${lines.join('\n')}`.slice(0, 4000),
        data: {
          spans: inside.slice(0, 100).map((x) => ({
            span_id: x.span_id, parent_span_id: x.parent_span_id, service: x.service_slug, operation: x.operation, kind: x.kind,
            peer_service: x.peer_service, peer_kind: x.peer_kind, duration_ms: x.duration_ms, status: x.status, http_status: x.http_status,
          })),
        },
      }],
    };
  }

  private async logEvent(s: Session, eventId: string): Promise<ToolItem[]> {
    const res = await this.db.query(
      `SELECT * FROM platform.telemetry_events
       WHERE project_id = $1 AND event_id = $2 AND event_time >= $3::timestamptz AND event_time <= $4::timestamptz`,
      [s.projectId, eventId, s.telemetry.from, s.telemetry.to],
    );
    return res.rows.map((r) => ({
      kind: 'log_event', source_ref: r.event_id, time: iso(r.event_time), service: r.service_slug, source_revision: r.service_version,
      excerpt: `${iso(r.event_time)} ${r.severity} ${r.service_slug}: ${r.message} ${JSON.stringify(redactUnknown(r.attributes))}`.slice(0, 4000),
      data: { trace_id: r.trace_id, span_id: r.span_id, attributes: redactUnknown(r.attributes) },
    }));
  }

  private async inspect(s: Session, ref: string): Promise<{ items: ToolItem[]; note?: string }> {
    const [, scheme, rest] = /^([a-z]+):(.+)$/.exec(ref) ?? [];
    if (scheme === 'trace' && rest && /^[a-f0-9]{32}$/.test(rest)) return this.traceItems(s, rest);
    if (scheme === 'infra' && rest && UUID.test(rest)) {
      const all = await infraEvents(this.db, s.projectId, s.history, { limit: 200 });
      return { items: all.filter((i) => i.source_ref === ref) };
    }
    if (scheme === 'deployment' && rest && UUID.test(rest)) {
      const all = await deployments(this.db, s.projectId, s.history, { limit: 100 });
      return { items: all.filter((i) => i.source_ref === ref) };
    }
    if (UUID.test(ref)) {
      return { items: (await this.detectorWindows(s, s.telemetry, undefined, undefined, 200)).filter((i) => i.source_ref === ref) };
    }
    return { items: await this.logEvent(s, ref) };
  }
}
