import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import {
  type PostmortemBody,
  type PostmortemTimelineEntry,
  renderPostmortemMarkdown,
  validatePostmortemBody,
} from './postmortem-markdown';

export type PostmortemExportFormat = 'json' | 'markdown';

export interface PostmortemRecord {
  id: string;
  project_id: string;
  incident_id: string;
  version: number;
  body: PostmortemBody;
  origin: 'generated' | 'edited';
  created_by: string;
  created_at: string;
}

interface RawPostmortemRow {
  id: string;
  project_id: string;
  incident_id: string;
  version: number | string;
  body: PostmortemBody;
  origin: 'generated' | 'edited';
  created_by: string;
  created_at: string | Date;
}

interface HypothesisShape {
  rank?: number;
  cause_category?: string;
  affected_service?: string;
  summary?: string;
  supporting_evidence?: string[];
}

interface RecommendedActionShape {
  action?: string;
}

const REQUESTS_CTE = `
  requests AS (
    SELECT service_slug,
           max(CASE WHEN COALESCE(attributes->>'status_code', attributes->>'http.status_code') ~ '^[0-9]{3}$'
                    THEN COALESCE(attributes->>'status_code', attributes->>'http.status_code')::int END) AS status
    FROM platform.telemetry_events
    WHERE project_id = $1 AND event_time >= $2::timestamptz AND event_time < $3::timestamptz
    GROUP BY service_slug, COALESCE(span_id, event_id)
    HAVING bool_or(attributes ? 'status_code' OR attributes ? 'http.status_code')
       AND NOT COALESCE(bool_or(attributes->>'path' LIKE '/internal/%' OR attributes->>'path' LIKE '/health%'), false)
  )`;

function formatPostmortem(row: RawPostmortemRow): PostmortemRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    incident_id: row.incident_id,
    version: Number(row.version),
    body: row.body,
    origin: row.origin,
    created_by: row.created_by,
    created_at: new Date(row.created_at).toISOString(),
  };
}

function iso(value: string | Date): string {
  return new Date(value).toISOString();
}

@Injectable()
export class PostmortemsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async generateDraft(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
  ): Promise<PostmortemRecord> {
    const incRes = await this.db.query<{
      id: string;
      project_id: string;
      title: string;
      state: string;
      severity: string;
      origin: string;
      affected_services: string[];
      opened_at: string | Date;
      last_seen_at: string | Date;
      resolved_at: string | Date | null;
    }>(
      `SELECT id, project_id, title, state, severity, origin,
              affected_services, opened_at, last_seen_at, resolved_at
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

    const openedMs = new Date(incident.opened_at).getTime();
    const endRef = incident.resolved_at ?? incident.last_seen_at;
    const endMs = Math.max(openedMs + 1000, new Date(endRef).getTime());
    const windowStart = new Date(openedMs).toISOString();
    const contextStart = new Date(openedMs - 3_600_000).toISOString();
    const windowEnd = new Date(endMs).toISOString();

    const [
      alertsRes,
      auditRes,
      deploymentsRes,
      infraRes,
      investigationsRes,
      reviewsRes,
      reqTotalsRes,
    ] = await Promise.all([
      this.db.query<{
        id: string;
        severity: string;
        summary: string;
        created_at: string | Date;
      }>(
        `SELECT a.id, a.severity, a.summary, a.created_at
         FROM platform.alerts a
         JOIN platform.incident_alerts ia
           ON ia.alert_id = a.id AND ia.project_id = a.project_id
         WHERE ia.incident_id = $1 AND ia.project_id = $2
         ORDER BY a.created_at ASC`,
        [incidentId, projectId],
      ),
      this.db.query<{
        action: string;
        metadata: Record<string, unknown>;
        created_at: string | Date;
      }>(
        `SELECT action, metadata, created_at
         FROM platform.audit_events
         WHERE project_id = $1 AND resource_id = $2
           AND action IN ('incident.recovery_observed', 'incident.state_changed')
         ORDER BY created_at ASC`,
        [projectId, incidentId],
      ),
      this.db.query<{
        service_slug: string;
        kind: string;
        revision: string;
        status: string;
        change_summary: string;
        started_at: string | Date;
      }>(
        `SELECT service_slug, kind, revision, status, change_summary, started_at
         FROM platform.deployments
         WHERE project_id = $1
           AND started_at >= $2::timestamptz
           AND started_at <= $3::timestamptz
         ORDER BY started_at ASC`,
        [projectId, contextStart, windowEnd],
      ),
      this.db.query<{
        source_type: string;
        category: string;
        operation: string;
        service_slug: string | null;
        message: string;
        event_time: string | Date;
      }>(
        `SELECT source_type, category, operation, service_slug, message, event_time
         FROM platform.infra_events
         WHERE project_id = $1
           AND event_time >= $2::timestamptz
           AND event_time <= $3::timestamptz
         ORDER BY event_time ASC
         LIMIT 50`,
        [projectId, contextStart, windowEnd],
      ),
      this.db.query<{
        id: string;
        attempt: number | string;
        state: string;
        started_at: string | Date | null;
        finished_at: string | Date | null;
        created_at: string | Date;
      }>(
        `SELECT id, attempt, state, started_at, finished_at, created_at
         FROM platform.investigations
         WHERE incident_id = $1 AND project_id = $2
         ORDER BY attempt DESC, created_at DESC`,
        [incidentId, projectId],
      ),
      this.db.query<{
        id: string;
        investigation_id: string | null;
        decision: 'accept' | 'modify' | 'reject';
        revised_summary: string | null;
        reason: string;
        created_at: string | Date;
      }>(
        `SELECT id, investigation_id, decision, revised_summary, reason, created_at
         FROM platform.reviews
         WHERE incident_id = $1 AND project_id = $2
         ORDER BY created_at DESC, id DESC`,
        [incidentId, projectId],
      ),
      this.db.query<{
        total: number | string;
        failed: number | string;
      }>(
        `WITH ${REQUESTS_CTE}
         SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status >= 500)::int AS failed
         FROM requests`,
        [projectId, windowStart, windowEnd],
      ),
    ]);

    const latestInv = investigationsRes.rows[0] ?? null;
    const latestReview = reviewsRes.rows[0] ?? null;
    const targetInvId = latestReview?.investigation_id ?? latestInv?.id ?? null;

    let structuredOutput: Record<string, unknown> = {};
    let evidenceRows: Array<{
      local_id: string;
      kind: string;
      source_ref: string;
      excerpt: string;
    }> = [];

    if (targetInvId) {
      const [findingRes, evRes] = await Promise.all([
        this.db.query<{ structured_output: Record<string, unknown> }>(
          `SELECT structured_output
           FROM platform.findings
           WHERE investigation_id = $1 AND project_id = $2
           LIMIT 1`,
          [targetInvId, projectId],
        ),
        this.db.query<{
          local_id: string;
          kind: string;
          source_ref: string;
          excerpt: string;
        }>(
          `SELECT local_id, kind, source_ref, excerpt
           FROM platform.evidence
           WHERE investigation_id = $1 AND project_id = $2
           ORDER BY local_id ASC`,
          [targetInvId, projectId],
        ),
      ]);
      structuredOutput = findingRes.rows[0]?.structured_output ?? {};
      evidenceRows = evRes.rows;
    }

    const hypotheses = Array.isArray(structuredOutput['hypotheses'])
      ? [...(structuredOutput['hypotheses'] as HypothesisShape[])].sort(
          (a, b) => Number(a.rank ?? 99) - Number(b.rank ?? 99),
        )
      : [];
    const topHyp = hypotheses[0] ?? null;

    const acceptedReview = reviewsRes.rows.find(
      (r) => r.decision === 'accept' || r.decision === 'modify',
    );

    let rootCause: PostmortemBody['root_cause'];
    if (acceptedReview) {
      const text =
        acceptedReview.decision === 'modify' &&
        acceptedReview.revised_summary &&
        acceptedReview.revised_summary.trim().length > 0
          ? acceptedReview.revised_summary.trim()
          : topHyp?.summary?.trim() || acceptedReview.reason.trim() || null;
      rootCause = {
        text,
        basis: 'reviewed',
        evidence_ids: Array.isArray(topHyp?.supporting_evidence)
          ? topHyp.supporting_evidence
          : [],
      };
    } else if (topHyp?.summary && latestReview?.decision !== 'reject') {
      rootCause = {
        text: topHyp.summary,
        basis: 'unreviewed',
        evidence_ids: Array.isArray(topHyp.supporting_evidence)
          ? topHyp.supporting_evidence
          : [],
      };
    } else {
      rootCause = {
        text: null,
        basis: 'undetermined',
        evidence_ids: [],
      };
    }

    const timeline: PostmortemTimelineEntry[] = [
      {
        at: iso(incident.opened_at),
        label: `Incident opened (${incident.origin}, severity=${incident.severity}): ${incident.title}`,
        source: 'incident',
      },
    ];

    for (const alert of alertsRes.rows) {
      timeline.push({
        at: iso(alert.created_at),
        label: `Alert [${alert.severity}]: ${alert.summary}`,
        source: 'alert',
      });
    }

    for (const dep of deploymentsRes.rows) {
      const detail = dep.change_summary ? ` — ${dep.change_summary}` : '';
      timeline.push({
        at: iso(dep.started_at),
        label: `${dep.kind} ${dep.service_slug} @ ${dep.revision} (${dep.status})${detail}`,
        source: 'deployment',
      });
    }

    for (const ie of infraRes.rows) {
      const target = ie.service_slug ? ` on ${ie.service_slug}` : '';
      timeline.push({
        at: iso(ie.event_time),
        label: `${ie.source_type} ${ie.category}/${ie.operation}${target}: ${ie.message}`,
        source: 'infra_event',
      });
    }

    for (const inv of investigationsRes.rows) {
      timeline.push({
        at: iso(inv.started_at ?? inv.created_at),
        label: `Investigation attempt #${inv.attempt} started`,
        source: 'investigation',
      });
      if (inv.finished_at) {
        timeline.push({
          at: iso(inv.finished_at),
          label: `Investigation attempt #${inv.attempt} finished (${inv.state})`,
          source: 'investigation',
        });
      }
    }

    for (const rev of reviewsRes.rows) {
      timeline.push({
        at: iso(rev.created_at),
        label: `Review (${rev.decision}): ${rev.reason}`,
        source: 'review',
      });
    }

    for (const audit of auditRes.rows) {
      if (audit.action === 'incident.recovery_observed') {
        const meta = audit.metadata ?? {};
        const note =
          typeof meta['note'] === 'string' && meta['note'].trim().length > 0
            ? meta['note'].trim()
            : 'Recovery observed by detector';
        timeline.push({
          at: iso(audit.created_at),
          label: note,
          source: 'audit',
        });
      }
    }

    if (incident.resolved_at) {
      timeline.push({
        at: iso(incident.resolved_at),
        label: `Incident resolved (state=${incident.state})`,
        source: 'incident',
      });
    }

    timeline.sort((a, b) => a.at.localeCompare(b.at));

    const totalRequests = Number(reqTotalsRes.rows[0]?.total ?? 0);
    const failedRequests = Number(reqTotalsRes.rows[0]?.failed ?? 0);
    const durationSeconds = incident.resolved_at
      ? Math.max(
          0,
          Math.round(
            (new Date(incident.resolved_at).getTime() - openedMs) / 1000,
          ),
        )
      : null;

    const firstAlert = alertsRes.rows[0];
    const detection = firstAlert
      ? `Alert raised at ${iso(firstAlert.created_at)}: ${firstAlert.summary}`
      : null;

    const mitigatingEvent = [...auditRes.rows]
      .reverse()
      .find(
        (e) =>
          e.action === 'incident.state_changed' &&
          e.metadata?.['to_state'] === 'MITIGATING',
      );
    const mitigation = mitigatingEvent
      ? `Entered MITIGATING at ${iso(mitigatingEvent.created_at)}${
          typeof mitigatingEvent.metadata?.['reason'] === 'string' &&
          mitigatingEvent.metadata['reason'].trim()
            ? `: ${mitigatingEvent.metadata['reason'].trim()}`
            : ''
        }`
      : null;

    const lastRecovery = [...auditRes.rows]
      .reverse()
      .find((e) => e.action === 'incident.recovery_observed');
    const recovery = incident.resolved_at
      ? `Resolved at ${iso(incident.resolved_at)}`
      : lastRecovery
        ? `Recovery observed at ${iso(lastRecovery.created_at)}`
        : null;

    const contributingFactors: string[] = [];
    for (const hyp of hypotheses.slice(1)) {
      if (hyp.summary && hyp.summary.trim().length > 0) {
        contributingFactors.push(hyp.summary.trim());
      }
    }

    const recommendedActions = Array.isArray(
      structuredOutput['recommended_actions'],
    )
      ? (structuredOutput['recommended_actions'] as RecommendedActionShape[])
      : [];
    const followUps = recommendedActions
      .filter((a) => typeof a.action === 'string' && a.action.trim().length > 0)
      .map((a) => ({ action: a.action!.trim(), owner: null }));

    const body: PostmortemBody = {
      summary: rootCause.text ?? incident.title,
      impact: {
        affected_services: Array.isArray(incident.affected_services)
          ? incident.affected_services
          : [],
        failed_requests: totalRequests > 0 ? failedRequests : null,
        total_requests: totalRequests > 0 ? totalRequests : null,
        duration_seconds: durationSeconds,
      },
      timeline,
      detection,
      root_cause: rootCause,
      contributing_factors: contributingFactors,
      mitigation,
      recovery,
      lessons: [],
      follow_ups: followUps,
      evidence: evidenceRows.map((e) => ({
        id: e.local_id,
        kind: e.kind,
        source_ref: e.source_ref,
        excerpt: e.excerpt,
      })),
    };

    return this.saveVersion(
      incidentId,
      projectId,
      workspaceId,
      actorId,
      body,
      'generated',
    );
  }

  async saveEdited(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    rawBody: unknown,
  ): Promise<PostmortemRecord> {
    if (!validatePostmortemBody(rawBody)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid postmortem body structure',
      );
    }

    const incRes = await this.db.query<{ id: string }>(
      `SELECT id FROM platform.incidents WHERE id = $1 AND project_id = $2 LIMIT 1`,
      [incidentId, projectId],
    );
    if (!incRes.rows[0]) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Incident not found',
      );
    }

    return this.saveVersion(
      incidentId,
      projectId,
      workspaceId,
      actorId,
      rawBody,
      'edited',
    );
  }

  private async saveVersion(
    incidentId: string,
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: PostmortemBody,
    origin: 'generated' | 'edited',
  ): Promise<PostmortemRecord> {
    return this.db.withTransaction(async (client) => {
      const verRes = await client.query<{ max_version: number | string }>(
        `SELECT COALESCE(MAX(version), 0)::int AS max_version
         FROM platform.postmortems
         WHERE incident_id = $1 AND project_id = $2`,
        [incidentId, projectId],
      );
      const nextVersion = Number(verRes.rows[0]?.max_version ?? 0) + 1;

      const insertRes = await client.query<RawPostmortemRow>(
        `INSERT INTO platform.postmortems
           (project_id, incident_id, version, body, origin, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         RETURNING id, project_id, incident_id, version, body, origin, created_by, created_at`,
        [
          projectId,
          incidentId,
          nextVersion,
          JSON.stringify(body),
          origin,
          actorId,
        ],
      );
      const saved = formatPostmortem(insertRes.rows[0]!);

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action:
            origin === 'generated' ? 'postmortem.generated' : 'postmortem.edited',
          resourceType: 'postmortem',
          resourceId: saved.id,
          metadata: {
            incident_id: incidentId,
            version: saved.version,
            origin,
          },
        },
        client,
      );

      return saved;
    });
  }

  async listPostmortems(
    incidentId: string,
    projectId: string,
  ): Promise<{ items: PostmortemRecord[] }> {
    const res = await this.db.query<RawPostmortemRow>(
      `SELECT id, project_id, incident_id, version, body, origin, created_by, created_at
       FROM platform.postmortems
       WHERE incident_id = $1 AND project_id = $2
       ORDER BY version DESC`,
      [incidentId, projectId],
    );
    return { items: res.rows.map(formatPostmortem) };
  }

  async exportPostmortem(
    incidentId: string,
    projectId: string,
    versionRaw: string,
    format: PostmortemExportFormat,
  ): Promise<{ format: PostmortemExportFormat; data: PostmortemRecord | string }> {
    if (!/^[1-9][0-9]*$/.test(versionRaw)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'version must be a positive integer',
      );
    }
    const version = Number.parseInt(versionRaw, 10);

    const [pmRes, incRes] = await Promise.all([
      this.db.query<RawPostmortemRow>(
        `SELECT id, project_id, incident_id, version, body, origin, created_by, created_at
         FROM platform.postmortems
         WHERE incident_id = $1 AND project_id = $2 AND version = $3
         LIMIT 1`,
        [incidentId, projectId, version],
      ),
      this.db.query<{ title: string }>(
        `SELECT title FROM platform.incidents WHERE id = $1 AND project_id = $2 LIMIT 1`,
        [incidentId, projectId],
      ),
    ]);

    const row = pmRes.rows[0];
    if (!row) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Postmortem version not found',
      );
    }
    const record = formatPostmortem(row);

    if (format === 'markdown') {
      const title = incRes.rows[0]?.title ?? incidentId;
      return {
        format: 'markdown',
        data: renderPostmortemMarkdown(
          title,
          incidentId,
          record.version,
          record.body,
        ),
      };
    }

    return { format: 'json', data: record };
  }
}
