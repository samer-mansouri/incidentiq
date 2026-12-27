import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { IncidentState, isValidIncidentTransition } from '../common/contracts';
import { DatabaseService } from '../database/database.service';

export type InvestigationState =
  | 'QUEUED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'PARTIAL'
  | 'FAILED'
  | 'CANCELLED';

export interface InvestigationRecord {
  id: string;
  project_id: string;
  incident_id: string;
  attempt: number;
  state: InvestigationState;
  stage: string | null;
  config_hash: string;
  input_window: { start: string; end: string };
  pinned_revisions: string[];
  model_id: string | null;
  prompt_version: string | null;
  provider_mode: 'fixture' | 'openai';
  /** What the engine ran. Null when nobody recorded it. */
  strategy?: string | null;
  langfuse_trace_id: string | null;
  token_usage: Record<string, unknown> | null;
  latency_ms: number | null;
  error_message: string | null;
  created_by: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface EvidenceRecord {
  id: string;
  project_id: string;
  investigation_id: string;
  local_id: string;
  kind: string;
  source_ref: string;
  source_revision: string | null;
  excerpt: string;
  content_hash: string;
  created_at: string;
}

export interface FindingRecord {
  id: string;
  project_id: string;
  investigation_id: string;
  structured_output: Record<string, unknown>;
  validation_status: string;
  validation_issues: unknown[];
  created_at: string;
}

export interface InvestigationDetailRecord extends InvestigationRecord {
  findings: FindingRecord | null;
  evidence: EvidenceRecord[];
}

function formatInvestigation(row: InvestigationRecord): InvestigationRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    incident_id: row.incident_id,
    attempt: Number(row.attempt),
    state: row.state,
    stage: row.stage ?? null,
    config_hash: row.config_hash,
    input_window: row.input_window,
    pinned_revisions: Array.isArray(row.pinned_revisions)
      ? row.pinned_revisions
      : [],
    model_id: row.model_id ?? null,
    prompt_version: row.prompt_version ?? null,
    provider_mode: row.provider_mode === 'openai' ? 'openai' : 'fixture',
    strategy: row.strategy ?? null,
    langfuse_trace_id: row.langfuse_trace_id ?? null,
    token_usage: row.token_usage ?? null,
    latency_ms: row.latency_ms !== null && row.latency_ms !== undefined ? Number(row.latency_ms) : null,
    error_message: row.error_message ?? null,
    created_by: row.created_by ?? null,
    started_at: row.started_at ? new Date(row.started_at).toISOString() : null,
    finished_at: row.finished_at
      ? new Date(row.finished_at).toISOString()
      : null,
    created_at: new Date(row.created_at).toISOString(),
  };
}

function formatEvidence(row: EvidenceRecord): EvidenceRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    investigation_id: row.investigation_id,
    local_id: row.local_id,
    kind: row.kind,
    source_ref: row.source_ref,
    source_revision: row.source_revision ?? null,
    excerpt: row.excerpt,
    content_hash: row.content_hash,
    created_at: new Date(row.created_at).toISOString(),
  };
}

function parseInputWindow(
  raw: unknown,
  openedAt: string,
  lastSeenAt: string,
): { start: string; end: string } {
  if (raw === undefined || raw === null) {
    const startMs = new Date(openedAt).getTime() - 15 * 60 * 1000;
    const endMs =
      Math.max(new Date(lastSeenAt).getTime(), Date.now()) + 5 * 60 * 1000;
    return {
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
    };
  }

  if (typeof raw !== 'object') {
    throw new ApiException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      'input_window must be an object with start and end ISO timestamps',
    );
  }

  const candidate = raw as { start?: unknown; end?: unknown };
  if (
    typeof candidate.start !== 'string' ||
    typeof candidate.end !== 'string'
  ) {
    throw new ApiException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      'input_window.start and input_window.end must be ISO-8601 strings',
    );
  }

  const startMs = Date.parse(candidate.start);
  const endMs = Date.parse(candidate.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
    throw new ApiException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      'input_window.start must be strictly before input_window.end',
    );
  }

  return {
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
  };
}

@Injectable()
export class InvestigationsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async triggerInvestigation(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: {
      input_window?: unknown;
      pinned_revisions?: unknown;
      provider_mode?: unknown;
      model_id?: unknown;
    },
    idempotencyKey?: string,
    correlationId?: string,
  ): Promise<{ status: number; body: InvestigationRecord }> {
    if (
      body.pinned_revisions !== undefined &&
      (!Array.isArray(body.pinned_revisions) ||
        body.pinned_revisions.some((r) => typeof r !== 'string' || !r.trim()))
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'pinned_revisions must be an array of non-empty strings',
      );
    }

    if (
      body.provider_mode !== undefined &&
      body.provider_mode !== 'fixture' &&
      body.provider_mode !== 'openai'
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'provider_mode must be fixture or openai',
      );
    }

    if (
      body.model_id !== undefined &&
      (typeof body.model_id !== 'string' || !body.model_id.trim())
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'model_id must be a non-empty string',
      );
    }

    const providerMode: 'fixture' | 'openai' =
      body.provider_mode === 'openai' || body.provider_mode === 'fixture'
        ? body.provider_mode
        : process.env.AI_PROVIDER === 'openai'
          ? 'openai'
          : 'fixture';
    const requestedModelId =
      typeof body.model_id === 'string' && body.model_id.trim()
        ? body.model_id.trim()
        : null;

    const route = `POST /api/v1/incidents/${incidentId}/investigations`;

    return this.db.withTransaction(async (client) => {
      const incRes = await client.query<{
        id: string;
        state: IncidentState;
        opened_at: string;
        last_seen_at: string;
      }>(
        `SELECT id, state, opened_at, last_seen_at
         FROM platform.incidents
         WHERE id = $1 AND project_id = $2
         LIMIT 1`,
        [incidentId, projectId],
      );
      const incident = incRes.rows[0];
      if (!incident) {
        throw new ApiException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Incident not found',
        );
      }

      const inputWindow = parseInputWindow(
        body.input_window,
        incident.opened_at,
        incident.last_seen_at,
      );

      let pinnedRevisions: string[];
      if (Array.isArray(body.pinned_revisions)) {
        pinnedRevisions = body.pinned_revisions.map((r: string) => r.trim());
      } else {
        const revRes = await client.query<{ active_revision_id: string }>(
          `SELECT active_revision_id
           FROM platform.knowledge_sources
           WHERE project_id = $1
             AND status = 'active'
             AND active_revision_id IS NOT NULL
           ORDER BY created_at ASC`,
          [projectId],
        );
        pinnedRevisions = revRes.rows.map((r) => r.active_revision_id);
      }

      const requestHash = createHash('sha256')
        .update(
          JSON.stringify({
            incidentId,
            projectId,
            input_window: body.input_window ? inputWindow : 'default',
            pinned_revisions: body.pinned_revisions ? pinnedRevisions : 'active',
            provider_mode: providerMode,
            model_id: requestedModelId,
          }),
        )
        .digest('hex');

      if (idempotencyKey && idempotencyKey.trim()) {
        const key = idempotencyKey.trim();
        const existing = await client.query<{
          request_hash: string;
          response_status: number;
          response_body: InvestigationRecord;
          expires_at: string;
        }>(
          `SELECT request_hash, response_status, response_body, expires_at
           FROM platform.idempotency_keys
           WHERE key = $1 AND route = $2
           LIMIT 1`,
          [key, route],
        );

        const row = existing.rows[0];
        if (row && new Date(row.expires_at).getTime() > Date.now()) {
          if (row.request_hash !== requestHash) {
            throw new ApiException(
              HttpStatus.CONFLICT,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency-Key already used with a different request payload',
            );
          }
          return {
            status: row.response_status,
            body: row.response_body,
          };
        }
      }

      if (
        incident.state !== 'INVESTIGATING' &&
        !isValidIncidentTransition(incident.state, 'INVESTIGATING')
      ) {
        throw new ApiException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'INVALID_STATE_TRANSITION',
          `Cannot trigger investigation when incident is in state ${incident.state}`,
        );
      }

      const activeRes = await client.query<{ id: string; state: string }>(
        `SELECT id, state
         FROM platform.investigations
         WHERE incident_id = $1 AND project_id = $2 AND state IN ('QUEUED', 'RUNNING')
         LIMIT 1`,
        [incidentId, projectId],
      );
      if (activeRes.rows[0]) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'ACTIVE_INVESTIGATION_EXISTS',
          'An active investigation is already queued or running for this incident',
          { active_investigation_id: activeRes.rows[0].id },
        );
      }

      const attemptRes = await client.query<{ next_attempt: number }>(
        `SELECT COALESCE(MAX(attempt), 0) + 1 AS next_attempt
         FROM platform.investigations
         WHERE incident_id = $1`,
        [incidentId],
      );
      const attempt = Number(attemptRes.rows[0]?.next_attempt ?? 1);

      const configHash = createHash('sha256')
        .update(
          JSON.stringify({
            provider_mode: providerMode,
            max_query_rewrites: 1,
            max_input_tokens: 4096,
            max_output_tokens: 1024,
          }),
        )
        .digest('hex');

      const investigationId = randomUUID();
      const invRes = await client.query<InvestigationRecord>(
        `INSERT INTO platform.investigations (
           id, project_id, incident_id, attempt, state, stage, config_hash,
           input_window, pinned_revisions, model_id, provider_mode, created_by
         ) VALUES ($1, $2, $3, $4, 'QUEUED', 'queued', $5, $6::jsonb, $7::jsonb, $8, $9, $10)
         RETURNING id, project_id, incident_id, attempt, state, stage, config_hash,
                   input_window, pinned_revisions, model_id, prompt_version, provider_mode, strategy,
                   langfuse_trace_id, token_usage, latency_ms, error_message, created_by,
                   started_at, finished_at, created_at`,
        [
          investigationId,
          projectId,
          incidentId,
          attempt,
          configHash,
          JSON.stringify(inputWindow),
          JSON.stringify(pinnedRevisions),
          requestedModelId,
          providerMode,
          actorId,
        ],
      );
      const created = formatInvestigation(invRes.rows[0]!);

      if (incident.state !== 'INVESTIGATING') {
        await client.query(
          `UPDATE platform.incidents
           SET state = 'INVESTIGATING', version = version + 1
           WHERE id = $1 AND project_id = $2`,
          [incidentId, projectId],
        );
      }

      const effectiveCorrelationId = correlationId?.trim() || incidentId;
      const envelope = {
        event_id: randomUUID(),
        event_type: 'investigation.execute',
        schema_version: 1,
        occurred_at: new Date().toISOString(),
        project_id: projectId,
        correlation_id: effectiveCorrelationId,
        causation_id: null,
        producer: 'platform-api',
        payload_ref: null,
        payload: {
          investigation_id: created.id,
          incident_id: incidentId,
          project_id: projectId,
          correlation_id: effectiveCorrelationId,
          attempt,
          input_window: inputWindow,
          pinned_revisions: pinnedRevisions,
          provider_mode: providerMode,
          model_id: requestedModelId,
        },
      };

      await client.query(
        `INSERT INTO platform.outbox (event_type, project_id, correlation_id, payload)
         VALUES ('investigation.execute', $1, $2, $3::jsonb)`,
        [projectId, effectiveCorrelationId, JSON.stringify(envelope)],
      );

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'investigation.queued',
          resourceType: 'investigation',
          resourceId: created.id,
          metadata: {
            incident_id: incidentId,
            attempt,
            provider_mode: providerMode,
          },
        },
        client,
      );

      if (idempotencyKey && idempotencyKey.trim()) {
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await client.query(
          `INSERT INTO platform.idempotency_keys
             (key, project_id, actor_id, route, request_hash, response_status, response_body, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
           ON CONFLICT (key, route, request_hash) DO NOTHING`,
          [
            idempotencyKey.trim(),
            projectId,
            actorId,
            route,
            requestHash,
            HttpStatus.ACCEPTED,
            JSON.stringify(created),
            expiresAt.toISOString(),
          ],
        );
      }

      return {
        status: HttpStatus.ACCEPTED,
        body: created,
      };
    });
  }

  async listByIncident(
    incidentId: string,
    projectId: string,
  ): Promise<{ items: InvestigationRecord[] }> {
    const res = await this.db.query<InvestigationRecord>(
      `SELECT id, project_id, incident_id, attempt, state, stage, config_hash,
              input_window, pinned_revisions, model_id, prompt_version, provider_mode, strategy,
              langfuse_trace_id, token_usage, latency_ms, error_message, created_by,
              started_at, finished_at, created_at
       FROM platform.investigations
       WHERE incident_id = $1 AND project_id = $2
       ORDER BY attempt DESC, created_at DESC`,
      [incidentId, projectId],
    );
    return {
      items: res.rows.map(formatInvestigation),
    };
  }

  /** What the investigation did, in order: stages, tool calls, model calls and decisions. */
  async listSteps(investigationId: string, projectId: string) {
    const res = await this.db.query<Record<string, unknown> & { created_at: Date; cost_usd: string | null }>(
      `SELECT seq, kind, stage, name, status, input, summary, evidence_ids, duration_ms,
              input_tokens, output_tokens, cost_usd, created_at
       FROM platform.investigation_steps
       WHERE investigation_id = $1 AND project_id = $2
       ORDER BY seq
       LIMIT 300`,
      [investigationId, projectId],
    );
    return {
      items: res.rows.map((row) => ({
        ...row,
        cost_usd: row.cost_usd === null ? null : Number(row.cost_usd),
        created_at: new Date(row.created_at).toISOString(),
      })),
    };
  }

  async getInvestigation(
    investigationId: string,
    projectId: string,
  ): Promise<InvestigationDetailRecord> {
    const invRes = await this.db.query<InvestigationRecord>(
      `SELECT id, project_id, incident_id, attempt, state, stage, config_hash,
              input_window, pinned_revisions, model_id, prompt_version, provider_mode, strategy,
              langfuse_trace_id, token_usage, latency_ms, error_message, created_by,
              started_at, finished_at, created_at
       FROM platform.investigations
       WHERE id = $1 AND project_id = $2
       LIMIT 1`,
      [investigationId, projectId],
    );
    const inv = invRes.rows[0];
    if (!inv) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Investigation not found',
      );
    }

    const findingRes = await this.db.query<FindingRecord>(
      `SELECT id, project_id, investigation_id, structured_output,
              validation_status, validation_issues, created_at
       FROM platform.findings
       WHERE investigation_id = $1 AND project_id = $2
       LIMIT 1`,
      [investigationId, projectId],
    );

    const evidenceRes = await this.db.query<EvidenceRecord>(
      `SELECT id, project_id, investigation_id, local_id, kind, source_ref,
              source_revision, excerpt, content_hash, created_at
       FROM platform.evidence
       WHERE investigation_id = $1 AND project_id = $2
       ORDER BY local_id ASC`,
      [investigationId, projectId],
    );

    const findingRow = findingRes.rows[0];
    return {
      ...formatInvestigation(inv),
      findings: findingRow
        ? {
            ...findingRow,
            validation_issues: Array.isArray(findingRow.validation_issues)
              ? findingRow.validation_issues
              : [],
            created_at: new Date(findingRow.created_at).toISOString(),
          }
        : null,
      evidence: evidenceRes.rows.map(formatEvidence),
    };
  }

  async cancelInvestigation(
    investigationId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    reason?: string,
  ): Promise<InvestigationRecord> {
    const cancelReason =
      typeof reason === 'string' && reason.trim()
        ? reason.trim().slice(0, 500)
        : 'Cancelled by user';

    return this.db.withTransaction(async (client) => {
      const invRes = await client.query<InvestigationRecord>(
        `SELECT id, project_id, incident_id, attempt, state, stage, config_hash,
                input_window, pinned_revisions, model_id, prompt_version, provider_mode, strategy,
                langfuse_trace_id, token_usage, latency_ms, error_message, created_by,
                started_at, finished_at, created_at
         FROM platform.investigations
         WHERE id = $1 AND project_id = $2
         LIMIT 1`,
        [investigationId, projectId],
      );
      const inv = invRes.rows[0];
      if (!inv) {
        throw new ApiException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Investigation not found',
        );
      }

      if (inv.state === 'CANCELLED') {
        return formatInvestigation(inv);
      }

      if (inv.state !== 'QUEUED' && inv.state !== 'RUNNING') {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'INVALID_STATE_TRANSITION',
          `Cannot cancel investigation in terminal state ${inv.state}`,
        );
      }

      const updatedRes = await client.query<InvestigationRecord>(
        `UPDATE platform.investigations
         SET state = 'CANCELLED',
             stage = 'cancelled',
             error_message = $3,
             finished_at = now()
         WHERE id = $1 AND project_id = $2
         RETURNING id, project_id, incident_id, attempt, state, stage, config_hash,
                   input_window, pinned_revisions, model_id, prompt_version, provider_mode, strategy,
                   langfuse_trace_id, token_usage, latency_ms, error_message, created_by,
                   started_at, finished_at, created_at`,
        [investigationId, projectId, cancelReason],
      );

      await client.query(
        `UPDATE platform.incidents
         SET state = 'INVESTIGATION_FAILED', version = version + 1
         WHERE id = $1 AND project_id = $2 AND state = 'INVESTIGATING'`,
        [inv.incident_id, projectId],
      );

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'investigation.cancelled',
          resourceType: 'investigation',
          resourceId: investigationId,
          metadata: {
            incident_id: inv.incident_id,
            previous_state: inv.state,
            reason: cancelReason,
          },
        },
        client,
      );

      return formatInvestigation(updatedRes.rows[0]!);
    });
  }

  async getEvidenceItem(
    investigationId: string,
    evidenceId: string,
    projectId: string,
  ): Promise<EvidenceRecord> {
    const res = await this.db.query<EvidenceRecord>(
      `SELECT id, project_id, investigation_id, local_id, kind, source_ref,
              source_revision, excerpt, content_hash, created_at
       FROM platform.evidence
       WHERE investigation_id = $1
         AND project_id = $2
         AND (id::text = $3 OR local_id = $3)
       LIMIT 1`,
      [investigationId, projectId, evidenceId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Evidence item not found',
      );
    }
    return formatEvidence(row);
  }
}
