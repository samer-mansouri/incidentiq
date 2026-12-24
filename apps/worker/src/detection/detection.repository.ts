import * as crypto from 'node:crypto';
import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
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
      });
      this.ownedPool.on('connect', (client) => {
        void client.query('SET search_path TO platform');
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
    const configHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          provider_mode: params.providerMode,
          max_query_rewrites: 1,
          max_input_tokens: 4096,
          max_output_tokens: 1024,
        }),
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
    await this.db.withTransaction(async (client) => {
      await client.query(
        `UPDATE platform.investigations
         SET state = 'RUNNING', started_at = COALESCE(started_at, now())
         WHERE id = $1 AND state = 'QUEUED'`,
        [investigationId],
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
