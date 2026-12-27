import * as crypto from 'node:crypto';
import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { LATENCY_RELATIVE_FLOOR_MS, isCompletedRequestEvent } from './detection.rules';
import { investigationLimits } from './investigation.limits';
import type {
  AlertRecord,
  DetectionDb,
  DetectionDbClient,
  DetectorWindowRecord,
  EvidenceRegistryEntry,
  IncidentRecord,
  IncidentSeverity,
  IncidentState,
  InvestigationRecord,
  InvestigationResponse,
  QueryResultLike,
  TelemetryEventRecord,
} from './detection.types';

export const DETECTION_DB = 'DETECTION_DB';

class PgDetectionDb implements DetectionDb {
  constructor(private readonly pool: Pool) {}

  async query<T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResultLike<T>> {
    const res = await this.pool.query<T & QueryResultRow>(text, params);
    return { rows: res.rows, rowCount: res.rowCount };
  }

  async withTransaction<T>(fn: (client: DetectionDbClient) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const wrapped: DetectionDbClient = {
        query: async <R = Record<string, unknown>>(text: string, params: unknown[] = []) => {
          const res = await client.query<R & QueryResultRow>(text, params);
          return { rows: res.rows, rowCount: res.rowCount };
        },
      };
      const result = await fn(wrapped);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

@Injectable()
export class DetectionRepository implements OnModuleDestroy {
  private readonly db: DetectionDb;
  private readonly ownedPool: Pool | null;

  constructor(@Optional() @Inject(DETECTION_DB) injectedDb?: DetectionDb) {
    if (injectedDb) {
      this.db = injectedDb;
      this.ownedPool = null;
    } else {
      const connectionString =
        process.env.DATABASE_URL_PLATFORM ??
        'postgresql://iq_platform:iq_platform@127.0.0.1:5432/incidentiq';
      this.ownedPool = new Pool({
        connectionString,
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        statement_timeout: 30_000,
        options: '-c search_path=platform',
      });
      this.db = new PgDetectionDb(this.ownedPool);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.ownedPool) {
      await this.ownedPool.end();
    }
  }

  async withTransaction<T>(fn: (client: DetectionDbClient) => Promise<T>): Promise<T> {
    return this.db.withTransaction(fn);
  }

  async fetchTelemetryEventsInRange(
    projectId: string,
    windowStartIso: string,
    windowEndIso: string,
  ): Promise<TelemetryEventRecord[]> {
    const res = await this.db.query<TelemetryEventRecord>(
      `SELECT id, project_id, event_id, service_slug, environment,
              event_time::text AS event_time, observed_time::text AS observed_time,
              severity, message, trace_id, span_id, request_id, attributes
       FROM platform.telemetry_events
       WHERE project_id = $1
         AND event_time >= $2::timestamptz
         AND event_time < $3::timestamptz
       ORDER BY event_time ASC, event_id ASC`,
      [projectId, windowStartIso, windowEndIso],
    );
    return [...res.rows, ...(await this.requestsFromSpans(projectId, windowStartIso, windowEndIso, res.rows))];
  }

  /**
   * Requests and failed calls taken from spans, for services whose logs do not carry a status per request. That is the
   * normal case for an application instrumented with OpenTelemetry. Services that do log it are left out, so that no
   * request counts twice.
   */
  private async requestsFromSpans(
    projectId: string,
    windowStartIso: string,
    windowEndIso: string,
    logs: TelemetryEventRecord[],
  ): Promise<TelemetryEventRecord[]> {
    const logged = [...new Set(logs.filter(isCompletedRequestEvent).map((e) => e.service_slug))];
    const res = await this.db.query<TelemetryEventRecord>(
      `SELECT project_id, span_id AS event_id, service_slug, environment, start_time::text AS event_time,
              CASE WHEN status = 'error' OR http_status >= 500 THEN 'ERROR' ELSE 'INFO' END AS severity,
              operation AS message, trace_id, span_id,
              CASE WHEN kind IN ('server', 'consumer')
                   THEN jsonb_build_object('status_code', COALESCE(http_status, CASE WHEN status = 'error' THEN 500 ELSE 200 END), 'duration_ms', duration_ms)
                   ELSE jsonb_build_object('dependency', peer_service, 'error', true) END AS attributes
       FROM platform.trace_spans
       WHERE project_id = $1 AND start_time >= $2::timestamptz AND start_time < $3::timestamptz
         AND service_slug <> ALL($4::text[])
         AND (kind IN ('server', 'consumer') OR (kind IN ('client', 'producer') AND status = 'error' AND peer_service IS NOT NULL))
       ORDER BY start_time, span_id LIMIT 50000`,
      [projectId, windowStartIso, windowEndIso, logged],
    );
    return res.rows;
  }

  async getDetectorWindow(
    projectId: string,
    ruleId: string,
    ruleVersion: string,
    scopeKey: string,
    windowStartIso: string,
  ): Promise<DetectorWindowRecord | null> {
    const res = await this.db.query<DetectorWindowRecord>(
      `SELECT id, project_id, rule_id, rule_version, scope_key,
              window_start::text AS window_start, window_end::text AS window_end,
              metrics, result, created_at::text AS created_at
       FROM platform.detector_windows
       WHERE project_id = $1
         AND rule_id = $2
         AND rule_version = $3
         AND scope_key = $4
         AND window_start = $5::timestamptz`,
      [projectId, ruleId, ruleVersion, scopeKey, windowStartIso],
    );
    return res.rows[0] ?? null;
  }

  async listRecentDetectorWindows(
    projectId: string,
    ruleId: string,
    ruleVersion: string,
    scopeKey: string,
    limit: number,
  ): Promise<DetectorWindowRecord[]> {
    const res = await this.db.query<DetectorWindowRecord>(
      `SELECT id, project_id, rule_id, rule_version, scope_key,
              window_start::text AS window_start, window_end::text AS window_end,
              metrics, result, created_at::text AS created_at
       FROM platform.detector_windows
       WHERE project_id = $1
         AND rule_id = $2
         AND rule_version = $3
         AND scope_key = $4
       ORDER BY window_start DESC
       LIMIT $5`,
      [projectId, ruleId, ruleVersion, scopeKey, limit],
    );
    return res.rows;
  }

  async upsertDetectorWindow(
    client: DetectionDbClient,
    win: DetectorWindowRecord,
  ): Promise<DetectorWindowRecord & { id: string }> {
    const res = await client.query<DetectorWindowRecord & { id: string }>(
      `INSERT INTO platform.detector_windows (
         project_id, rule_id, rule_version, scope_key,
         window_start, window_end, metrics, result
       ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7::jsonb, $8)
       ON CONFLICT (project_id, rule_id, rule_version, scope_key, window_start)
       DO UPDATE SET
         metrics = EXCLUDED.metrics,
         result = EXCLUDED.result
       RETURNING id, project_id, rule_id, rule_version, scope_key,
                 window_start::text AS window_start, window_end::text AS window_end,
                 metrics, result, created_at::text AS created_at`,
      [
        win.project_id,
        win.rule_id,
        win.rule_version,
        win.scope_key,
        win.window_start,
        win.window_end,
        JSON.stringify(win.metrics),
        win.result,
      ],
    );
    return res.rows[0]!;
  }

  async insertAlertIfNew(
    client: DetectionDbClient,
    alert: AlertRecord,
  ): Promise<AlertRecord | null> {
    const res = await client.query<AlertRecord>(
      `INSERT INTO platform.alerts (
         id, project_id, detector_window_id, alert_key, fingerprint,
         severity, summary, evidence, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz)
       ON CONFLICT (project_id, alert_key) DO NOTHING
       RETURNING id, project_id, detector_window_id, alert_key, fingerprint,
                 severity, summary, evidence, created_at::text AS created_at`,
      [
        alert.id,
        alert.project_id,
        alert.detector_window_id,
        alert.alert_key,
        alert.fingerprint,
        alert.severity,
        alert.summary,
        JSON.stringify(alert.evidence),
        alert.created_at,
      ],
    );
    return res.rows[0] ?? null;
  }

  async upsertActiveIncident(
    client: DetectionDbClient,
    params: {
      projectId: string;
      fingerprint: string;
      title: string;
      severity: IncidentSeverity;
      affectedServices: string[];
      seenAtIso: string;
    },
  ): Promise<{ incident: IncidentRecord; isNew: boolean }> {
    const res = await client.query<IncidentRecord & { is_new: boolean }>(
      `INSERT INTO platform.incidents (
         project_id, fingerprint, title, state, severity, origin,
         affected_services, occurrence_count, version, opened_at, last_seen_at
       ) VALUES ($1, $2, $3, 'OPEN', $4, 'detector', $5::text[], 1, 1, $6::timestamptz, $6::timestamptz)
       ON CONFLICT (project_id, fingerprint)
       WHERE state NOT IN ('RESOLVED', 'DISMISSED')
       DO UPDATE SET
         occurrence_count = platform.incidents.occurrence_count + 1,
         last_seen_at = GREATEST(platform.incidents.last_seen_at, EXCLUDED.last_seen_at),
         version = platform.incidents.version + 1
       RETURNING id, project_id, fingerprint, title, state, severity, origin,
                 affected_services, occurrence_count, version,
                 opened_at::text AS opened_at, last_seen_at::text AS last_seen_at,
                 resolved_at::text AS resolved_at, (xmax = 0) AS is_new`,
      [
        params.projectId,
        params.fingerprint,
        params.title,
        params.severity,
        params.affectedServices,
        params.seenAtIso,
      ],
    );
    const row = res.rows[0]!;
    const { is_new, ...incident } = row;
    return { incident, isNew: is_new };
  }

  /**
   * One failure raises alerts on every service it reaches. An alert joins an active incident when that incident
   * already holds the same alert, or opened recently and is connected to it by failing or slow calls.
   */
  async joinRelatedIncident(
    client: DetectionDbClient,
    params: { projectId: string; fingerprint: string; affectedServices: string[]; windowStartIso: string; windowEndIso: string },
  ): Promise<IncidentRecord | null> {
    const active = await client.query<IncidentRecord & { holds_alert: boolean; is_recent: boolean }>(
      `SELECT i.id, i.fingerprint, i.affected_services,
              EXISTS (SELECT 1 FROM platform.incident_alerts ia
                      JOIN platform.alerts a ON a.id = ia.alert_id AND a.project_id = ia.project_id
                      WHERE ia.incident_id = i.id AND ia.project_id = i.project_id AND a.fingerprint = $2) AS holds_alert,
              i.opened_at BETWEEN $3::timestamptz - interval '5 minutes' AND $3::timestamptz + interval '1 minute' AS is_recent
       FROM platform.incidents i
       WHERE i.project_id = $1 AND i.state NOT IN ('RESOLVED', 'DISMISSED') AND i.origin = 'detector'
       ORDER BY i.opened_at`,
      [params.projectId, params.fingerprint, params.windowEndIso],
    );
    if (active.rows.length === 0 || active.rows.some((i) => i.fingerprint === params.fingerprint)) return null;
    let match = active.rows.find((i) => i.holds_alert);
    const recent = active.rows.filter((i) => i.is_recent);
    if (!match && recent.length > 0) {
      const reach = await this.connectedServices(client, params);
      match = recent.find((i) => i.affected_services.some((s) => reach.has(s)));
    }
    if (!match) return null;
    const res = await client.query<IncidentRecord>(
      `UPDATE platform.incidents
       SET affected_services = (SELECT array_agg(DISTINCT s ORDER BY s) FROM unnest(affected_services || $3::text[]) AS s),
           occurrence_count = occurrence_count + 1, version = version + 1,
           last_seen_at = GREATEST(last_seen_at, $4::timestamptz)
       WHERE id = $1 AND project_id = $2 RETURNING *`,
      [match.id, params.projectId, params.affectedServices, params.windowEndIso],
    );
    return res.rows[0] ?? null;
  }

  private async connectedServices(
    client: DetectionDbClient,
    params: { projectId: string; affectedServices: string[]; windowStartIso: string; windowEndIso: string },
  ): Promise<Set<string>> {
    // Without table statistics, as in a new project, the planner would compare every span with every other one.
    await client.query('SET LOCAL enable_nestloop = off');
    const edges = await client.query<{ a: string; b: string }>(
      `SELECT p.service_slug AS a, c.service_slug AS b
       FROM platform.trace_spans c
       JOIN platform.trace_spans p ON p.project_id = c.project_id AND p.trace_id = c.trace_id AND p.span_id = c.parent_span_id
         AND p.start_time >= $2::timestamptz - interval '6 minutes' AND p.start_time < $3::timestamptz + interval '1 minute'
       WHERE c.project_id = $1 AND c.start_time >= $2::timestamptz - interval '1 minute' AND c.start_time < $3::timestamptz
         AND c.service_slug <> p.service_slug
       GROUP BY 1, 2
       HAVING count(*) FILTER (WHERE c.status = 'error' OR p.status = 'error') >= greatest(2, count(*) * 0.05)
           OR percentile_cont(0.95) WITHIN GROUP (ORDER BY p.duration_ms) >= $4`,
      [params.projectId, params.windowStartIso, params.windowEndIso, LATENCY_RELATIVE_FLOOR_MS],
    );
    await client.query('SET LOCAL enable_nestloop = on');
    // "database" or "cache" names a kind of dependency, not one shared system, so it does not connect two services.
    const generic = new Set(['database', 'cache']);
    const reach = new Set(params.affectedServices.filter((s) => !generic.has(s)));
    for (let grew = true; grew; ) {
      grew = false;
      for (const { a, b } of edges.rows) {
        if (reach.has(a) !== reach.has(b)) {
          reach.add(a).add(b);
          grew = true;
        }
      }
    }
    return reach;
  }

  /** Errors, slowness or dependency failures of the service since the given time, by any rule. */
  async hasBreachSince(projectId: string, serviceSlug: string, sinceIso: string): Promise<boolean> {
    const res = await this.db.query(
      `SELECT 1 FROM platform.detector_windows
       WHERE project_id = $1 AND window_start >= $3::timestamptz AND result = 'breached'
         AND $2 IN (split_part(scope_key, ':', 2), split_part(scope_key, ':', 3)) LIMIT 1`,
      [projectId, serviceSlug, sinceIso],
    );
    return res.rows.length > 0;
  }

  async hasRecoveryRecorded(incident: IncidentRecord): Promise<boolean> {
    const res = await this.db.query(
      `SELECT 1 FROM platform.audit_events
       WHERE project_id = $1 AND resource_id = $2 AND action = 'incident.recovery_observed'
         AND (metadata->>'window_end')::timestamptz >= $3::timestamptz LIMIT 1`,
      [incident.project_id, incident.id, incident.last_seen_at],
    );
    return res.rows.length > 0;
  }

  async infrastructureFailures(
    projectId: string,
    startIso: string,
    endIso: string,
  ): Promise<Array<{ environment: string; target: string; source_type: string; operation: string; message: string; events: number; event_ids: string[] }>> {
    const res = await this.db.query<{ environment: string; target: string; source_type: string; operation: string; message: string; events: number; event_ids: string[] }>(
      `SELECT environment, COALESCE(service_slug, workload, resource_name, host, source_instance) AS target, source_type,
              (array_agg(operation ORDER BY event_time))[1] AS operation, (array_agg(message ORDER BY event_time))[1] AS message, count(*)::int AS events,
              (array_agg(id::text ORDER BY event_time))[1:50] AS event_ids
       FROM platform.infra_events
       WHERE project_id = $1 AND severity IN ('error', 'critical')
         AND category IN ('lifecycle', 'health', 'resource', 'scheduling', 'deployment', 'provisioning', 'automation')
         AND ((event_time >= $2::timestamptz AND event_time < $3::timestamptz) OR (last_seen_at >= $2::timestamptz AND last_seen_at < $3::timestamptz))
       GROUP BY 1, 2, 3`,
      [projectId, startIso, endIso],
    );
    return res.rows;
  }

  /** Services that had steady traffic just before this window and sent nothing in it. */
  async silentServices(projectId: string, startIso: string, endIso: string): Promise<Array<{ environment: string; service_slug: string }>> {
    const res = await this.db.query<{ environment: string; service_slug: string }>(
      `SELECT environment, service_slug FROM (
         SELECT environment, service_slug, event_time FROM platform.telemetry_events
         WHERE project_id = $1 AND event_time >= $2::timestamptz - interval '5 minutes' AND event_time < $3::timestamptz
         UNION ALL
         SELECT environment, service_slug, start_time FROM platform.trace_spans
         WHERE project_id = $1 AND start_time >= $2::timestamptz - interval '5 minutes' AND start_time < $3::timestamptz
       ) AS signals
       GROUP BY 1, 2
       HAVING count(*) FILTER (WHERE event_time < $2::timestamptz) >= 40 AND count(*) FILTER (WHERE event_time >= $2::timestamptz) = 0`,
      [projectId, startIso, endIso],
    );
    return res.rows;
  }

  async linkIncidentAlert(
    client: DetectionDbClient,
    projectId: string,
    incidentId: string,
    alertId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO platform.incident_alerts (project_id, incident_id, alert_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (incident_id, alert_id) DO NOTHING`,
      [projectId, incidentId, alertId],
    );
  }

  async getActivePinnedRevisions(
    client: DetectionDbClient,
    projectId: string,
  ): Promise<string[]> {
    const res = await client.query<{ active_revision_id: string }>(
      `SELECT active_revision_id
       FROM platform.knowledge_sources
       WHERE project_id = $1
         AND status = 'active'
         AND active_revision_id IS NOT NULL
       ORDER BY created_at ASC`,
      [projectId],
    );
    return res.rows.map((r) => r.active_revision_id);
  }

  /**
   * Automatic investigations stop at a daily cost per project. One that has no recorded cost yet, or
   * lost its answer, counts at its full limit. The incident is still opened, and a person can start
   * its investigation.
   */
  private async dailyBudgetLeft(client: DetectionDbClient, projectId: string): Promise<boolean> {
    const perRun = investigationLimits().max_cost_usd;
    const raw = Number(process.env.INVESTIGATION_DAILY_BUDGET_USD ?? 0.25);
    const limit = Number.isFinite(raw) ? raw : 0;
    if (limit < perRun) return false;
    // Two windows of one project may be evaluated at the same time.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('investigation-budget:' || $1))`, [projectId]);
    const res = await client.query<{ spent: number }>(
      `SELECT COALESCE(sum(COALESCE((token_usage->>'estimated_cost_usd')::numeric, $2::numeric)), 0)::float8 AS spent
       FROM platform.investigations
       WHERE project_id = $1 AND provider_mode = 'openai' AND created_at > now() - interval '24 hours'`,
      [projectId, perRun],
    );
    return Number(res.rows[0]?.spent ?? 0) + perRun <= limit + 1e-9;
  }

  async createInvestigationAndOutbox(
    client: DetectionDbClient,
    params: {
      investigationId: string;
      projectId: string;
      incidentId: string;
      alertId: string;
      inputWindow: { start: string; end: string };
      pinnedRevisions: string[];
      providerMode: 'fixture' | 'openai';
      occurredAtIso: string;
    },
  ): Promise<InvestigationRecord | null> {
    if (params.providerMode === 'openai' && !(await this.dailyBudgetLeft(client, params.projectId))) {
      return null;
    }
    const configHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({ provider_mode: params.providerMode, ...investigationLimits() }),
      )
      .digest('hex');

    const invRes = await client.query<InvestigationRecord>(
      `INSERT INTO platform.investigations (
         id, project_id, incident_id, attempt, state, config_hash,
         input_window, pinned_revisions, provider_mode
       ) VALUES ($1, $2, $3, 1, 'QUEUED', $4, $5::jsonb, $6::jsonb, $7)
       ON CONFLICT (incident_id, attempt) DO NOTHING
       RETURNING id, project_id, incident_id, attempt, state, config_hash,
                 input_window, pinned_revisions, provider_mode`,
      [
        params.investigationId,
        params.projectId,
        params.incidentId,
        configHash,
        JSON.stringify(params.inputWindow),
        JSON.stringify(params.pinnedRevisions),
        params.providerMode,
      ],
    );

    const investigation = invRes.rows[0] ?? null;
    if (!investigation) {
      return null;
    }

    const envelope = {
      event_id: crypto.randomUUID(),
      event_type: 'investigation.execute',
      schema_version: 1,
      occurred_at: params.occurredAtIso,
      project_id: params.projectId,
      correlation_id: params.incidentId,
      causation_id: params.alertId,
      producer: 'worker.detector',
      payload_ref: null,
      payload: {
        investigation_id: params.investigationId,
        incident_id: params.incidentId,
        project_id: params.projectId,
        correlation_id: params.incidentId,
        attempt: 1,
        input_window: params.inputWindow,
        pinned_revisions: params.pinnedRevisions,
      },
    };

    await client.query(
      `INSERT INTO platform.outbox (event_type, project_id, correlation_id, payload)
       VALUES ('investigation.execute', $1, $2, $3::jsonb)`,
      [params.projectId, params.incidentId, JSON.stringify(envelope)],
    );

    return investigation;
  }

  async findActiveIncidentsForService(
    projectId: string,
    serviceSlug: string,
  ): Promise<IncidentRecord[]> {
    const res = await this.db.query<IncidentRecord>(
      `SELECT id, project_id, fingerprint, title, state, severity, origin,
              affected_services, occurrence_count, version,
              opened_at::text AS opened_at, last_seen_at::text AS last_seen_at,
              resolved_at::text AS resolved_at
       FROM platform.incidents
       WHERE project_id = $1
         AND state NOT IN ('RESOLVED', 'DISMISSED')
         AND $2 = ANY(affected_services)`,
      [projectId, serviceSlug],
    );
    return res.rows;
  }

  async recordAuditEvent(
    client: DetectionDbClient,
    params: {
      projectId: string;
      action: string;
      resourceType: string;
      resourceId: string;
      metadata: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO platform.audit_events (
         project_id, actor_type, action, resource_type, resource_id, metadata
       ) VALUES ($1, 'worker', $2, $3, $4, $5::jsonb)`,
      [
        params.projectId,
        params.action,
        params.resourceType,
        params.resourceId,
        JSON.stringify(params.metadata),
      ],
    );
  }

  async markInvestigationRunning(
    investigationId: string,
    incidentId: string,
  ): Promise<void> {
    const limits = investigationLimits();
    await this.db.withTransaction(async (client) => {
      await client.query(
        `UPDATE platform.investigations
         SET state = 'RUNNING', started_at = COALESCE(started_at, now()), strategy = $2,
             config_hash = encode(sha256(convert_to(jsonb_build_object('provider_mode', provider_mode)::text || $3, 'UTF8')), 'hex')
         WHERE id = $1 AND state = 'QUEUED'`,
        [investigationId, limits.strategy, JSON.stringify(limits)],
      );
      await client.query(
        `UPDATE platform.incidents
         SET state = 'INVESTIGATING', version = version + 1
         WHERE id = $1 AND state = 'OPEN'`,
        [incidentId],
      );
    });
  }

  async completeInvestigationSuccess(params: {
    projectId: string;
    investigationId: string;
    incidentId: string;
    response: InvestigationResponse;
    latencyMs: number;
  }): Promise<{ investigationState: string; incidentState: IncidentState }> {
    const validationStatus =
      params.response.status === 'review_required'
        ? 'valid'
        : params.response.status === 'insufficient_evidence'
          ? 'insufficient_evidence'
          : params.response.status === 'partial'
            ? 'qualified'
            : 'rejected';

    const investigationState =
      params.response.status === 'failed' || params.response.status === 'cancelled'
        ? 'FAILED'
        : params.response.status === 'partial'
          ? 'PARTIAL'
          : 'SUCCEEDED';

    const incidentState: IncidentState =
      investigationState === 'FAILED' ? 'INVESTIGATION_FAILED' : 'REVIEW_REQUIRED';

    await this.db.withTransaction(async (client) => {
      const updateRes = await client.query(
        `UPDATE platform.investigations
         SET state = $2,
             model_id = $3,
             prompt_version = $4,
             provider_mode = $5,
             langfuse_trace_id = $6,
             latency_ms = $7,
             strategy = COALESCE($8, strategy),
             finished_at = now()
         WHERE id = $1 AND state IN ('QUEUED', 'RUNNING')`,
        [
          params.investigationId,
          investigationState,
          params.response.model.id,
          params.response.model.prompt_version,
          params.response.model.provider_mode ?? 'fixture',
          params.response.model.langfuse_trace_id ?? null,
          params.latencyMs,
          // What the engine says it ran outranks what it was asked to run.
          params.response.execution?.strategy ?? null,
        ],
      );
      if (updateRes.rowCount === 0) {
        return;
      }

      const entries: EvidenceRegistryEntry[] = params.response.evidence_registry ?? [];
      for (const entry of entries) {
        await client.query(
          `INSERT INTO platform.evidence (
             project_id, investigation_id, local_id, kind, source_ref,
             source_revision, excerpt, content_hash
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (investigation_id, local_id) DO NOTHING`,
          [
            params.projectId,
            params.investigationId,
            entry.local_id,
            entry.kind,
            entry.source_ref,
            entry.source_revision ?? null,
            entry.excerpt,
            entry.content_hash,
          ],
        );
      }

      await client.query(
        `INSERT INTO platform.findings (
           project_id, investigation_id, structured_output, validation_status, validation_issues
         ) VALUES ($1, $2, $3::jsonb, $4, '[]'::jsonb)
         ON CONFLICT (investigation_id) DO NOTHING`,
        [
          params.projectId,
          params.investigationId,
          JSON.stringify(params.response),
          validationStatus,
        ],
      );

      await client.query(
        `UPDATE platform.incidents
         SET state = $2, version = version + 1
         WHERE id = $1 AND state IN ('OPEN', 'INVESTIGATING')`,
        [params.incidentId, incidentState],
      );
    });

    return { investigationState, incidentState };
  }

  async completeInvestigationFailure(params: {
    investigationId: string;
    incidentId: string;
    errorMessage: string;
    latencyMs: number;
  }): Promise<void> {
    await this.db.withTransaction(async (client) => {
      const failRes = await client.query(
        `UPDATE platform.investigations
         SET state = 'FAILED',
             error_message = $2,
             latency_ms = $3,
             finished_at = now()
         WHERE id = $1 AND state IN ('QUEUED', 'RUNNING')`,
        [params.investigationId, params.errorMessage.slice(0, 1000), params.latencyMs],
      );
      if (failRes.rowCount === 0) {
        return;
      }

      await client.query(
        `UPDATE platform.incidents
         SET state = 'INVESTIGATION_FAILED', version = version + 1
         WHERE id = $1 AND state IN ('OPEN', 'INVESTIGATING')`,
        [params.incidentId],
      );
    });
  }
}
