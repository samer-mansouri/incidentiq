import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_TRUST = new Set<string>([
  'validated',
  'unverified',
  'rejected',
  'superseded',
]);

const PATCH_TRUST = new Set<string>(['superseded', 'rejected']);

const DEFAULT_EXPIRY_DAYS = 365;

export type MemoryTrust = 'validated' | 'unverified' | 'rejected' | 'superseded';

export interface IncidentMemoryRecord {
  id: string;
  project_id: string;
  incident_id: string;
  investigation_id: string | null;
  revision: number;
  trust: MemoryTrust;
  cause_category: string;
  origin_service: string;
  affected_services: string[];
  signals: string[];
  summary: string;
  resolution: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  expires_at: string | null;
  occurred_at: string;
  created_at: string;
}

interface RawMemoryRow {
  id: string;
  project_id: string;
  incident_id: string;
  investigation_id: string | null;
  revision: number | string;
  trust: MemoryTrust;
  cause_category: string;
  origin_service: string;
  affected_services: string[];
  signals: string[];
  summary: string;
  resolution: string | null;
  reviewed_by: string | null;
  reviewed_at: string | Date | null;
  expires_at: string | Date | null;
  occurred_at: string | Date;
  created_at: string | Date;
}

interface HypothesisShape {
  rank?: number;
  cause_category?: string;
  affected_service?: string;
  summary?: string;
}

function formatMemory(row: RawMemoryRow): IncidentMemoryRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    incident_id: row.incident_id,
    investigation_id: row.investigation_id ?? null,
    revision: Number(row.revision),
    trust: row.trust,
    cause_category: row.cause_category,
    origin_service: row.origin_service,
    affected_services: Array.isArray(row.affected_services)
      ? row.affected_services
      : [],
    signals: Array.isArray(row.signals) ? row.signals : [],
    summary: row.summary,
    resolution: row.resolution ?? null,
    reviewed_by: row.reviewed_by ?? null,
    reviewed_at: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    occurred_at: new Date(row.occurred_at).toISOString(),
    created_at: new Date(row.created_at).toISOString(),
  };
}

function pickTopHypothesis(
  structuredOutput: Record<string, unknown> | undefined,
): HypothesisShape | null {
  const hyps = structuredOutput?.['hypotheses'];
  if (!Array.isArray(hyps) || hyps.length === 0) {
    return null;
  }
  const sorted = [...(hyps as HypothesisShape[])].sort(
    (a, b) => Number(a.rank ?? 99) - Number(b.rank ?? 99),
  );
  return sorted[0] ?? null;
}

function assertUuid(id: string, label: string): void {
  if (!UUID_RE.test(id)) {
    throw new ApiException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      `Invalid ${label}`,
    );
  }
}

@Injectable()
export class MemoryService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async recordMemory(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: { resolution?: unknown; cause_category?: unknown; origin_service?: unknown },
    now = new Date(),
  ): Promise<IncidentMemoryRecord> {
    if (
      body.resolution !== undefined &&
      body.resolution !== null &&
      typeof body.resolution !== 'string'
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'resolution must be a string',
      );
    }
    const resolution =
      typeof body.resolution === 'string' && body.resolution.trim().length > 0
        ? body.resolution.trim()
        : null;

    const correction = (key: 'cause_category' | 'origin_service'): string | null => {
      const value = body[key];
      if (value === undefined || value === null || value === '') return null;
      if (typeof value !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(value)) {
        throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', `${key} is invalid`);
      }
      return value;
    };
    const correctedCategory = correction('cause_category');
    const correctedOrigin = correction('origin_service');

    return this.db.withTransaction(async (client) => {
      const incRes = await client.query<{
        id: string;
        project_id: string;
        title: string;
        affected_services: string[];
        opened_at: string | Date;
        last_seen_at: string | Date;
        resolved_at: string | Date | null;
      }>(
        `SELECT id, project_id, title, affected_services, opened_at, last_seen_at, resolved_at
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

      const reviewRes = await client.query<{
        id: string;
        investigation_id: string | null;
        actor_id: string;
        decision: 'accept' | 'modify' | 'reject';
        revised_summary: string | null;
        reason: string;
        created_at: string | Date;
      }>(
        `SELECT id, investigation_id, actor_id, decision, revised_summary, reason, created_at
         FROM platform.reviews
         WHERE incident_id = $1 AND project_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [incidentId, projectId],
      );
      const review = reviewRes.rows[0];
      if (!review) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'REVIEW_REQUIRED',
          'An incident review is required before recording incident memory',
        );
      }

      let investigationId: string | null = review.investigation_id ?? null;
      if (!investigationId) {
        const invRes = await client.query<{ id: string }>(
          `SELECT id
           FROM platform.investigations
           WHERE incident_id = $1 AND project_id = $2
           ORDER BY attempt DESC, created_at DESC
           LIMIT 1`,
          [incidentId, projectId],
        );
        investigationId = invRes.rows[0]?.id ?? null;
      }

      let topHyp: HypothesisShape | null = null;
      if (investigationId) {
        const findingRes = await client.query<{
          structured_output: Record<string, unknown>;
        }>(
          `SELECT structured_output
           FROM platform.findings
           WHERE investigation_id = $1 AND project_id = $2
           LIMIT 1`,
          [investigationId, projectId],
        );
        topHyp = pickTopHypothesis(findingRes.rows[0]?.structured_output);
      }

      const trust: MemoryTrust =
        review.decision === 'reject' ? 'rejected' : 'validated';

      // A reviewer who rewrote the finding did not confirm the category the model chose.
      const modelCategoryStands = review.decision !== 'modify';
      const causeCategory =
        correctedCategory ??
        (modelCategoryStands && typeof topHyp?.cause_category === 'string' &&
        topHyp.cause_category.trim().length > 0
          ? topHyp.cause_category.trim()
          : 'unknown');

      const affectedServices = Array.isArray(incident.affected_services)
        ? incident.affected_services
        : [];
      const originService =
        correctedOrigin ??
        (typeof topHyp?.affected_service === 'string' &&
        topHyp.affected_service.trim().length > 0
          ? topHyp.affected_service.trim()
          : affectedServices[0] ?? 'unknown');

      const summary =
        review.decision === 'modify' &&
        typeof review.revised_summary === 'string' &&
        review.revised_summary.trim().length > 0
          ? review.revised_summary.trim()
          : typeof topHyp?.summary === 'string' &&
              topHyp.summary.trim().length > 0
            ? topHyp.summary.trim()
            : incident.title;

      const windowStart = new Date(incident.opened_at).toISOString();
      const windowEnd = new Date(
        incident.resolved_at ?? incident.last_seen_at,
      ).toISOString();

      const [ruleRes, errorCodeRes] = await Promise.all([
        client.query<{ rule_id: string }>(
          `SELECT DISTINCT dw.rule_id
           FROM platform.detector_windows dw
           LEFT JOIN platform.alerts a
             ON a.detector_window_id = dw.id AND a.project_id = dw.project_id
           LEFT JOIN platform.incident_alerts ia
             ON ia.alert_id = a.id AND ia.project_id = dw.project_id AND ia.incident_id = $2
           WHERE dw.project_id = $1
             AND (
               ia.incident_id IS NOT NULL
               OR (dw.result = 'breached'
                   AND dw.window_start >= $3::timestamptz
                   AND dw.window_start <= $4::timestamptz)
             )`,
          [projectId, incidentId, windowStart, windowEnd],
        ),
        client.query<{ error_code: string }>(
          `SELECT DISTINCT attributes->>'error_code' AS error_code
           FROM platform.telemetry_events
           WHERE project_id = $1
             AND event_time >= $2::timestamptz
             AND event_time <= $3::timestamptz
             AND attributes ? 'error_code'
             AND attributes->>'error_code' <> ''`,
          [projectId, windowStart, windowEnd],
        ),
      ]);

      const signalSet = new Set<string>();
      for (const r of ruleRes.rows) {
        if (typeof r.rule_id === 'string' && r.rule_id.trim().length > 0) {
          signalSet.add(r.rule_id.trim());
        }
      }
      for (const r of errorCodeRes.rows) {
        if (
          typeof r.error_code === 'string' &&
          r.error_code.trim().length > 0
        ) {
          signalSet.add(r.error_code.trim());
        }
      }
      const signals = [...signalSet].sort();

      const revRes = await client.query<{ max_revision: number | string }>(
        `SELECT COALESCE(MAX(revision), 0)::int AS max_revision
         FROM platform.incident_memory
         WHERE incident_id = $1 AND project_id = $2`,
        [incidentId, projectId],
      );
      const nextRevision = Number(revRes.rows[0]?.max_revision ?? 0) + 1;

      const supersededRes = await client.query<{ id: string }>(
        `UPDATE platform.incident_memory
         SET trust = 'superseded'
         WHERE incident_id = $1
           AND project_id = $2
           AND trust <> 'superseded'
         RETURNING id`,
        [incidentId, projectId],
      );

      const expiresAt = new Date(
        now.getTime() + DEFAULT_EXPIRY_DAYS * 86_400_000,
      ).toISOString();

      const insertRes = await client.query<RawMemoryRow>(
        `INSERT INTO platform.incident_memory
           (project_id, incident_id, investigation_id, revision, trust,
            cause_category, origin_service, affected_services, signals,
            summary, resolution, reviewed_by, reviewed_at, expires_at, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::text[], $10, $11, $12, $13::timestamptz, $14::timestamptz, $15::timestamptz)
         RETURNING id, project_id, incident_id, investigation_id, revision, trust,
                   cause_category, origin_service, affected_services, signals,
                   summary, resolution, reviewed_by, reviewed_at, expires_at, occurred_at, created_at`,
        [
          projectId,
          incidentId,
          investigationId,
          nextRevision,
          trust,
          causeCategory,
          originService,
          affectedServices.length > 0
            ? affectedServices
            : originService !== 'unknown'
              ? [originService]
              : [],
          signals,
          summary,
          resolution,
          review.actor_id,
          new Date(review.created_at).toISOString(),
          expiresAt,
          windowStart,
        ],
      );

      const created = formatMemory(insertRes.rows[0]!);
      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'memory.recorded',
          resourceType: 'incident_memory',
          resourceId: created.id,
          metadata: {
            incident_id: incidentId,
            revision: created.revision,
            trust: created.trust,
            review_id: review.id,
            review_decision: review.decision,
            superseded_ids: supersededRes.rows.map((r) => r.id),
          },
        },
        client,
      );

      return created;
    });
  }

  async listMemory(
    projectId: string,
    filters: { trust?: string; service?: string; limit?: number },
  ): Promise<{ items: IncidentMemoryRecord[] }> {
    const params: unknown[] = [projectId];
    const clauses = ['project_id = $1'];

    if (filters.trust !== undefined && filters.trust !== '') {
      if (!VALID_TRUST.has(filters.trust)) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'trust must be one of validated, unverified, rejected, superseded',
        );
      }
      params.push(filters.trust);
      clauses.push(`trust = $${params.length}`);
    }

    if (filters.service !== undefined && filters.service.trim() !== '') {
      params.push(filters.service.trim());
      clauses.push(
        `(origin_service = $${params.length} OR $${params.length} = ANY(affected_services))`,
      );
    }

    const limit =
      filters.limit && Number.isFinite(filters.limit)
        ? Math.min(Math.max(Math.trunc(filters.limit), 1), 100)
        : 50;
    params.push(limit);

    const res = await this.db.query<RawMemoryRow>(
      `SELECT id, project_id, incident_id, investigation_id, revision, trust,
              cause_category, origin_service, affected_services, signals,
              summary, resolution, reviewed_by, reviewed_at, expires_at, occurred_at, created_at
       FROM platform.incident_memory
       WHERE ${clauses.join(' AND ')}
       ORDER BY occurred_at DESC, revision DESC
       LIMIT $${params.length}`,
      params,
    );

    return { items: res.rows.map(formatMemory) };
  }

  async updateMemoryTrust(
    projectId: string,
    workspaceId: string,
    actorId: string,
    memoryId: string,
    body: { trust?: unknown; reason?: unknown },
  ): Promise<IncidentMemoryRecord> {
    assertUuid(memoryId, 'memory identifier');

    if (typeof body.trust !== 'string' || !PATCH_TRUST.has(body.trust)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'trust must be superseded or rejected',
      );
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'reason is required',
      );
    }

    const nextTrust = body.trust as 'superseded' | 'rejected';

    return this.db.withTransaction(async (client) => {
      const existingRes = await client.query<{
        id: string;
        incident_id: string;
        trust: MemoryTrust;
      }>(
        `SELECT id, incident_id, trust
         FROM platform.incident_memory
         WHERE id = $1 AND project_id = $2
         LIMIT 1`,
        [memoryId, projectId],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new ApiException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Incident memory entry not found',
        );
      }

      const updateRes = await client.query<RawMemoryRow>(
        `UPDATE platform.incident_memory
         SET trust = $1
         WHERE id = $2 AND project_id = $3
         RETURNING id, project_id, incident_id, investigation_id, revision, trust,
                   cause_category, origin_service, affected_services, signals,
                   summary, resolution, reviewed_by, reviewed_at, expires_at, occurred_at, created_at`,
        [nextTrust, memoryId, projectId],
      );
      const updated = formatMemory(updateRes.rows[0]!);

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'memory.trust_updated',
          resourceType: 'incident_memory',
          resourceId: memoryId,
          metadata: {
            incident_id: existing.incident_id,
            from_trust: existing.trust,
            to_trust: nextTrust,
            reason,
          },
        },
        client,
      );

      return updated;
    });
  }
}
