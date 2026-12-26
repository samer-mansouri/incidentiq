import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AuditService, CursorPage } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import {
  IncidentState,
  isValidIncidentTransition,
  ReviewDecisionInput,
  validateReviewDecision,
} from '../common/contracts';
import { decodeCursor, encodeCursor } from '../common/cursor';
import { DatabaseService } from '../database/database.service';

export type IncidentSeverity = 'low' | 'medium' | 'high' | 'critical';
export type IncidentOrigin = 'detector' | 'manual';

export interface IncidentRecord {
  id: string;
  project_id: string;
  fingerprint: string;
  title: string;
  state: IncidentState;
  severity: IncidentSeverity;
  origin: IncidentOrigin;
  affected_services: string[];
  occurrence_count: number;
  version: number;
  opened_at: string;
  last_seen_at: string;
  resolved_at: string | null;
}

export interface ReviewRecord {
  id: string;
  project_id: string;
  incident_id: string;
  investigation_id: string | null;
  actor_id: string;
  decision: 'accept' | 'modify' | 'reject';
  revised_summary: string | null;
  reason: string;
  incident_version: number;
  created_at: string;
}

const VALID_STATES = new Set<string>([
  'OPEN',
  'INVESTIGATING',
  'INVESTIGATION_FAILED',
  'REVIEW_REQUIRED',
  'MITIGATING',
  'RESOLVED',
  'DISMISSED',
]);

const VALID_SEVERITIES = new Set<string>(['low', 'medium', 'high', 'critical']);

function formatIncident(row: IncidentRecord): IncidentRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    fingerprint: row.fingerprint,
    title: row.title,
    state: row.state,
    severity: row.severity,
    origin: row.origin,
    affected_services: Array.isArray(row.affected_services)
      ? row.affected_services
      : [],
    occurrence_count: Number(row.occurrence_count),
    version: Number(row.version),
    opened_at: new Date(row.opened_at).toISOString(),
    last_seen_at: new Date(row.last_seen_at).toISOString(),
    resolved_at: row.resolved_at
      ? new Date(row.resolved_at).toISOString()
      : null,
  };
}

const SEVERITY_RANK = `array_position(ARRAY['low','medium','high','critical'], severity::text)`;
const SEVERITY_ORDER = ['low', 'medium', 'high', 'critical'];

/** Columns a caller may sort by. Values are fixed SQL, never request input. */
const INCIDENT_SORTS: Record<
  string,
  { sql: string; type: 'timestamptz' | 'int'; key: (row: IncidentRecord) => string | number }
> = {
  last_seen: { sql: 'last_seen_at', type: 'timestamptz', key: (r) => r.last_seen_at },
  opened: { sql: 'opened_at', type: 'timestamptz', key: (r) => r.opened_at },
  occurrences: { sql: 'occurrence_count', type: 'int', key: (r) => r.occurrence_count },
  severity: { sql: SEVERITY_RANK, type: 'int', key: (r) => SEVERITY_ORDER.indexOf(r.severity) + 1 },
};

@Injectable()
export class IncidentsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async listIncidents(
    projectId: string,
    filters: {
      state?: string;
      severity?: string;
      service?: string;
      search?: string;
      from?: string;
      sort?: string;
      order?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<CursorPage<IncidentRecord>> {
    const safeLimit = Math.min(Math.max(filters.limit ?? 25, 1), 100);
    const params: unknown[] = [projectId];
    const clauses: string[] = ['project_id = $1'];

    const sortName = filters.sort ?? 'last_seen';
    if (!Object.prototype.hasOwnProperty.call(INCIDENT_SORTS, sortName)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `sort must be one of ${Object.keys(INCIDENT_SORTS).join(', ')}`,
      );
    }
    const sort = INCIDENT_SORTS[sortName]!;
    const ascending = filters.order === 'asc';

    if (filters.from) {
      const from = new Date(filters.from);
      if (Number.isNaN(from.getTime())) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Invalid from timestamp',
        );
      }
      params.push(from.toISOString());
      clauses.push(`last_seen_at >= $${params.length}::timestamptz`);
    }

    if (filters.state === 'active') {
      clauses.push(`state NOT IN ('RESOLVED', 'DISMISSED')`);
    } else if (filters.state && VALID_STATES.has(filters.state)) {
      params.push(filters.state);
      clauses.push(`state = $${params.length}`);
    }

    if (filters.severity && VALID_SEVERITIES.has(filters.severity)) {
      params.push(filters.severity);
      clauses.push(`severity = $${params.length}`);
    }

    if (filters.service && filters.service.trim()) {
      params.push(filters.service.trim());
      clauses.push(`$${params.length} = ANY(affected_services)`);
    }

    if (filters.search && filters.search.trim()) {
      params.push(`%${filters.search.trim()}%`);
      clauses.push(
        `(title ILIKE $${params.length} OR fingerprint ILIKE $${params.length})`,
      );
    }

    if (filters.cursor) {
      const decoded = decodeCursor(filters.cursor);
      const cursorKey = sort.type === 'int' ? decoded?.k : decoded?.ts;
      if (!decoded || cursorKey === undefined) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'INVALID_CURSOR',
          'Invalid pagination cursor',
        );
      }
      params.push(cursorKey, decoded.id);
      clauses.push(
        `(${sort.sql}, id) ${ascending ? '>' : '<'} ($${params.length - 1}::${sort.type}, $${params.length}::uuid)`,
      );
    }

    params.push(safeLimit + 1);
    const res = await this.db.query<IncidentRecord>(
      `SELECT id, project_id, fingerprint, title, state, severity, origin,
              affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at
       FROM platform.incidents
       WHERE ${clauses.join(' AND ')}
       ORDER BY ${sort.sql} ${ascending ? 'ASC' : 'DESC'}, id ${ascending ? 'ASC' : 'DESC'}
       LIMIT $${params.length}`,
      params,
    );

    const hasMore = res.rows.length > safeLimit;
    const rows = hasMore ? res.rows.slice(0, safeLimit) : res.rows;
    const items = rows.map(formatIncident);
    const last = items[items.length - 1];
    const lastKey = last ? sort.key(last) : null;

    return {
      items,
      next_cursor:
        hasMore && last
          ? encodeCursor({
              ts: typeof lastKey === 'string' ? lastKey : last.last_seen_at,
              id: last.id,
              ...(typeof lastKey === 'number' ? { k: lastKey } : {}),
            })
          : null,
      has_more: hasMore,
    };
  }

  async createIncident(
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: {
      title?: unknown;
      fingerprint?: unknown;
      severity?: unknown;
      origin?: unknown;
      affected_services?: unknown;
    },
    idempotencyKey?: string,
  ): Promise<{ status: number; body: IncidentRecord }> {
    if (
      typeof body.title !== 'string' ||
      body.title.trim().length === 0 ||
      body.title.trim().length > 256 ||
      typeof body.fingerprint !== 'string' ||
      body.fingerprint.trim().length === 0 ||
      body.fingerprint.trim().length > 256 ||
      typeof body.severity !== 'string' ||
      !VALID_SEVERITIES.has(body.severity)
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Valid title, fingerprint, and severity (low|medium|high|critical) are required',
      );
    }

    const title = body.title.trim();
    const fingerprint = body.fingerprint.trim();
    const severity = body.severity as IncidentSeverity;
    const origin: IncidentOrigin =
      body.origin === 'detector' ? 'detector' : 'manual';
    const affectedServices = Array.isArray(body.affected_services)
      ? body.affected_services.filter(
          (s): s is string => typeof s === 'string' && s.trim().length > 0,
        )
      : [];

    const route = `POST /api/v1/projects/${projectId}/incidents`;
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          projectId,
          title,
          fingerprint,
          severity,
          origin,
          affected_services: affectedServices,
        }),
      )
      .digest('hex');

    return this.db.withTransaction(async (client) => {
      if (idempotencyKey && idempotencyKey.trim()) {
        const key = idempotencyKey.trim();
        const existing = await client.query<{
          request_hash: string;
          response_status: number;
          response_body: IncidentRecord;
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

      let created: IncidentRecord;
      try {
        const insertRes = await client.query<IncidentRecord>(
          `INSERT INTO platform.incidents
             (project_id, fingerprint, title, state, severity, origin, affected_services, created_by)
           VALUES ($1, $2, $3, 'OPEN', $4, $5, $6, $7)
           RETURNING id, project_id, fingerprint, title, state, severity, origin,
                     affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at`,
          [
            projectId,
            fingerprint,
            title,
            severity,
            origin,
            affectedServices,
            actorId,
          ],
        );
        created = formatIncident(insertRes.rows[0]!);
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          throw new ApiException(
            HttpStatus.CONFLICT,
            'ACTIVE_INCIDENT_EXISTS',
            'An active incident with this fingerprint already exists in the project',
          );
        }
        throw err;
      }

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'incident.created',
          resourceType: 'incident',
          resourceId: created.id,
          metadata: { fingerprint, severity, origin },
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
            HttpStatus.CREATED,
            JSON.stringify(created),
            expiresAt.toISOString(),
          ],
        );
      }

      return {
        status: HttpStatus.CREATED,
        body: created,
      };
    });
  }

  async getIncident(
    incidentId: string,
    projectId: string,
  ): Promise<IncidentRecord> {
    const res = await this.db.query<IncidentRecord>(
      `SELECT id, project_id, fingerprint, title, state, severity, origin,
              affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at
       FROM platform.incidents
       WHERE id = $1 AND project_id = $2
       LIMIT 1`,
      [incidentId, projectId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Incident not found',
      );
    }
    return formatIncident(row);
  }

  async transitionState(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: { state?: unknown; expected_version?: unknown; reason?: unknown },
  ): Promise<IncidentRecord> {
    if (
      typeof body.state !== 'string' ||
      !VALID_STATES.has(body.state) ||
      typeof body.expected_version !== 'number' ||
      !Number.isInteger(body.expected_version) ||
      body.expected_version < 1
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Valid target state and integer expected_version >= 1 are required',
      );
    }

    const targetState = body.state as IncidentState;
    const expectedVersion = body.expected_version;
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : null;

    return this.db.withTransaction(async (client) => {
      const currentRes = await client.query<IncidentRecord>(
        `SELECT id, project_id, fingerprint, title, state, severity, origin,
                affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at
         FROM platform.incidents
         WHERE id = $1 AND project_id = $2
         LIMIT 1`,
        [incidentId, projectId],
      );
      const current = currentRes.rows[0];
      if (!current) {
        throw new ApiException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Incident not found',
        );
      }

      if (!isValidIncidentTransition(current.state, targetState)) {
        throw new ApiException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'INVALID_STATE_TRANSITION',
          `Transition from ${current.state} to ${targetState} is not allowed`,
          { from: current.state, to: targetState },
        );
      }

      const updateRes = await client.query<IncidentRecord>(
        `UPDATE platform.incidents
         SET state = $1,
             version = version + 1,
             resolved_at = CASE
               WHEN $1 IN ('RESOLVED', 'DISMISSED') THEN now()
               WHEN $1 = 'OPEN' THEN NULL
               ELSE resolved_at
             END
         WHERE id = $2 AND project_id = $3 AND version = $4
         RETURNING id, project_id, fingerprint, title, state, severity, origin,
                   affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at`,
        [targetState, incidentId, projectId, expectedVersion],
      );

      const updated = updateRes.rows[0];
      if (!updated) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'VERSION_CONFLICT',
          'Incident version conflict; reload and retry',
          { expected_version: expectedVersion, current_version: current.version },
        );
      }

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'incident.state_changed',
          resourceType: 'incident',
          resourceId: incidentId,
          metadata: {
            from_state: current.state,
            to_state: targetState,
            previous_version: current.version,
            new_version: updated.version,
            reason,
          },
        },
        client,
      );

      return formatIncident(updated);
    });
  }

  async createReview(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    rawBody: unknown,
  ): Promise<ReviewRecord> {
    if (!validateReviewDecision(rawBody)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Review payload failed schema validation',
        { errors: validateReviewDecision.errors ?? [] },
      );
    }

    const body = rawBody as ReviewDecisionInput;

    return this.db.withTransaction(async (client) => {
      const incRes = await client.query<{ id: string; version: number }>(
        `SELECT id, version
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

      if (Number(incident.version) !== body.expected_version) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'VERSION_CONFLICT',
          'Incident version conflict; reload and retry',
          {
            expected_version: body.expected_version,
            current_version: Number(incident.version),
          },
        );
      }

      const latestInvRes = await client.query<{ id: string }>(
        `SELECT id
         FROM platform.investigations
         WHERE incident_id = $1 AND project_id = $2
         ORDER BY attempt DESC, created_at DESC
         LIMIT 1`,
        [incidentId, projectId],
      );
      const latestInvestigationId = latestInvRes.rows[0]?.id ?? null;

      const reviewRes = await client.query<ReviewRecord>(
        `INSERT INTO platform.reviews
           (project_id, incident_id, investigation_id, actor_id, decision, revised_summary, reason, incident_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, project_id, incident_id, investigation_id, actor_id, decision, revised_summary, reason, incident_version, created_at`,
        [
          projectId,
          incidentId,
          latestInvestigationId,
          actorId,
          body.decision,
          body.revised_summary ?? null,
          body.reason,
          incident.version,
        ],
      );
      const created = reviewRes.rows[0]!;

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'incident.review_submitted',
          resourceType: 'review',
          resourceId: created.id,
          metadata: {
            incident_id: incidentId,
            decision: body.decision,
            incident_version: incident.version,
          },
        },
        client,
      );

      return {
        ...created,
        incident_version: Number(created.incident_version),
        created_at: new Date(created.created_at).toISOString(),
      };
    });
  }

  async listReviews(
    incidentId: string,
    projectId: string,
  ): Promise<{ items: ReviewRecord[] }> {
    const res = await this.db.query<ReviewRecord>(
      `SELECT id, project_id, incident_id, investigation_id, actor_id,
              decision, revised_summary, reason, incident_version, created_at
       FROM platform.reviews
       WHERE incident_id = $1 AND project_id = $2
       ORDER BY created_at DESC`,
      [incidentId, projectId],
    );
    return {
      items: res.rows.map((row) => ({
        ...row,
        incident_version: Number(row.incident_version),
        created_at: new Date(row.created_at).toISOString(),
      })),
    };
  }

  async askFollowUp(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: { question?: unknown; investigation_id?: unknown },
  ): Promise<{
    incident_id: string;
    investigation_id: string | null;
    question: string;
    answer: string;
    citations: Array<{
      local_id: string;
      kind: string;
      source_ref: string;
      excerpt: string;
    }>;
    grounded: boolean;
    provider_mode: 'fixture' | 'openai';
  }> {
    if (
      typeof body.question !== 'string' ||
      body.question.trim().length === 0 ||
      body.question.trim().length > 2000
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'question must be a non-empty string (max 2000 characters)',
      );
    }
    const question = body.question.trim();

    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let requestedInvestigationId: string | null = null;
    if (body.investigation_id !== undefined && body.investigation_id !== null) {
      if (
        typeof body.investigation_id !== 'string' ||
        !uuidRe.test(body.investigation_id)
      ) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'investigation_id must be a valid UUID',
        );
      }
      requestedInvestigationId = body.investigation_id;
    }

    const incident = await this.getIncident(incidentId, projectId);

    const invRes = requestedInvestigationId
      ? await this.db.query<{ id: string; provider_mode: string; state: string }>(
          `SELECT id, provider_mode, state
           FROM platform.investigations
           WHERE id = $1 AND incident_id = $2 AND project_id = $3
           LIMIT 1`,
          [requestedInvestigationId, incidentId, projectId],
        )
      : await this.db.query<{ id: string; provider_mode: string; state: string }>(
          `SELECT id, provider_mode, state
           FROM platform.investigations
           WHERE incident_id = $1 AND project_id = $2
           ORDER BY attempt DESC, created_at DESC
           LIMIT 1`,
          [incidentId, projectId],
        );

    const investigation = invRes.rows[0] ?? null;
    if (requestedInvestigationId && !investigation) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Investigation not found for this incident',
      );
    }

    const providerMode: 'fixture' | 'openai' =
      investigation?.provider_mode === 'openai' ? 'openai' : 'fixture';

    let evidenceRows: Array<{
      local_id: string;
      kind: string;
      source_ref: string;
      excerpt: string;
    }> = [];
    let hypotheses: Array<{ summary?: string; supporting_evidence?: string[] }> = [];

    if (investigation) {
      const evRes = await this.db.query<{
        local_id: string;
        kind: string;
        source_ref: string;
        excerpt: string;
      }>(
        `SELECT local_id, kind, source_ref, excerpt
         FROM platform.evidence
         WHERE investigation_id = $1 AND project_id = $2
         ORDER BY local_id ASC`,
        [investigation.id, projectId],
      );
      evidenceRows = evRes.rows;

      const findingRes = await this.db.query<{
        structured_output: Record<string, unknown>;
      }>(
        `SELECT structured_output
         FROM platform.findings
         WHERE investigation_id = $1 AND project_id = $2
         LIMIT 1`,
        [investigation.id, projectId],
      );
      const structured = findingRes.rows[0]?.structured_output;
      if (structured && Array.isArray(structured['hypotheses'])) {
        hypotheses = structured['hypotheses'] as Array<{
          summary?: string;
          supporting_evidence?: string[];
        }>;
      }
    }

    const tokens = Array.from(
      new Set(
        question
          .toLowerCase()
          .split(/[^a-z0-9_]+/)
          .filter((t) => t.length >= 3),
      ),
    );

    const scored = evidenceRows
      .map((ev) => {
        const haystack = `${ev.kind} ${ev.source_ref} ${ev.excerpt}`.toLowerCase();
        const score = tokens.reduce(
          (acc, tok) => (haystack.includes(tok) ? acc + 1 : acc),
          0,
        );
        return { ev, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.ev.local_id.localeCompare(b.ev.local_id))
      .slice(0, 5)
      .map((item) => item.ev);

    const citations =
      scored.length > 0
        ? scored
        : [];

    let answer: string;
    let grounded: boolean;

    if (evidenceRows.length === 0) {
      grounded = false;
      answer = `Insufficient evidence: no persisted investigation evidence is available for incident "${incident.title}" to answer this question.`;
    } else if (citations.length === 0) {
      grounded = false;
      answer = `Insufficient evidence in the current investigation registry to answer "${question}" with grounded citations. Available evidence IDs: ${evidenceRows.map((e) => e.local_id).join(', ')}.`;
    } else {
      grounded = true;
      const topHyp = hypotheses[0];
      const citeList = citations
        .map((c) => `[${c.local_id}] (${c.kind}: ${c.source_ref}) ${c.excerpt.slice(0, 200)}`)
        .join('; ');
      answer = topHyp?.summary
        ? `Based on the investigation evidence for "${incident.title}": ${topHyp.summary} Supporting evidence: ${citeList}.`
        : `Based on the investigation evidence for "${incident.title}": ${citeList}.`;
    }

    await this.auditService.recordEvent({
      workspaceId,
      projectId,
      actorId,
      actorType: 'user',
      action: 'incident.follow_up_asked',
      resourceType: 'incident',
      resourceId: incidentId,
      metadata: {
        investigation_id: investigation?.id ?? null,
        grounded,
        citation_ids: citations.map((c) => c.local_id),
      },
    });

    return {
      incident_id: incidentId,
      investigation_id: investigation?.id ?? null,
      question,
      answer,
      citations,
      grounded,
      provider_mode: providerMode,
    };
  }
}
