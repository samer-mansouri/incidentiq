import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_SOURCE_TYPES = new Set([
  'runbook',
  'code',
  'architecture',
  'incident_report',
]);

interface InvestigationContextRow {
  id: string;
  project_id: string;
  incident_id: string;
  attempt: number;
  state: string;
  input_window: { start: string; end: string };
  pinned_revisions: string[];
  provider_mode: string;
}

interface IncidentContextRow {
  id: string;
  project_id: string;
  fingerprint: string;
  title: string;
  state: string;
  severity: string;
  origin: string;
  affected_services: string[];
  occurrence_count: number;
  version: number;
  opened_at: string;
  last_seen_at: string;
}

interface AlertContextRow {
  id: string;
  alert_key: string;
  fingerprint: string;
  severity: string;
  summary: string;
  evidence: Record<string, unknown>;
  created_at: string;
}

interface TelemetryContextRow {
  id: string;
  event_id: string;
  service_slug: string;
  environment: string;
  event_time: string;
  severity: string;
  message: string;
  trace_id: string | null;
  span_id: string | null;
  request_id: string | null;
  attributes: Record<string, unknown>;
}

interface DetectorWindowContextRow {
  id: string;
  rule_id: string;
  rule_version: string;
  scope_key: string;
  window_start: string;
  window_end: string;
  metrics: Record<string, unknown>;
  result: string;
}

interface ChunkContextRow {
  id: string;
  project_id: string;
  source_id: string;
  revision_id: string;
  service_slug: string | null;
  source_type: string;
  path: string;
  line_start: number | null;
  line_end: number | null;
  symbol: string | null;
  heading: string | null;
  text_hash: string;
  text: string;
  score?: number;
}

function hashExcerpt(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

@Injectable()
export class InternalService {
  constructor(private readonly db: DatabaseService) {}

  async getInvestigationContext(investigationId: string) {
    if (!UUID_RE.test(investigationId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid investigation identifier',
      );
    }

    const invRes = await this.db.query<InvestigationContextRow>(
      `SELECT id, project_id, incident_id, attempt, state, input_window, pinned_revisions, provider_mode
       FROM platform.investigations
       WHERE id = $1
       LIMIT 1`,
      [investigationId],
    );
    const inv = invRes.rows[0];
    if (!inv) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Investigation not found',
      );
    }

    const projectId = inv.project_id;
    const pinnedRevisions = Array.isArray(inv.pinned_revisions)
      ? inv.pinned_revisions
      : [];
    const windowStart = inv.input_window?.start ?? new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const windowEnd = inv.input_window?.end ?? new Date().toISOString();

    const incRes = await this.db.query<IncidentContextRow>(
      `SELECT id, project_id, fingerprint, title, state, severity, origin,
              affected_services, occurrence_count, version, opened_at, last_seen_at
       FROM platform.incidents
       WHERE id = $1 AND project_id = $2
       LIMIT 1`,
      [inv.incident_id, projectId],
    );
    const incident = incRes.rows[0] ?? null;

    const alertsRes = await this.db.query<AlertContextRow>(
      `SELECT a.id, a.alert_key, a.fingerprint, a.severity, a.summary, a.evidence, a.created_at
       FROM platform.alerts a
       JOIN platform.incident_alerts ia
         ON ia.alert_id = a.id AND ia.project_id = a.project_id
       WHERE ia.incident_id = $1 AND ia.project_id = $2
       ORDER BY a.created_at DESC
       LIMIT 20`,
      [inv.incident_id, projectId],
    );

    const telemetryRes = await this.db.query<TelemetryContextRow>(
      `SELECT id, event_id, service_slug, environment, event_time, severity, message,
              trace_id, span_id, request_id, attributes
       FROM platform.telemetry_events
       WHERE project_id = $1
         AND event_time >= $2::timestamptz
         AND event_time <= $3::timestamptz
       ORDER BY event_time DESC
       LIMIT 100`,
      [projectId, windowStart, windowEnd],
    );

    const windowsRes = await this.db.query<DetectorWindowContextRow>(
      `SELECT id, rule_id, rule_version, scope_key, window_start, window_end, metrics, result
       FROM platform.detector_windows
       WHERE project_id = $1
         AND window_end >= $2::timestamptz
         AND window_start <= $3::timestamptz
       ORDER BY window_start DESC
       LIMIT 50`,
      [projectId, windowStart, windowEnd],
    );

    const chunksRes =
      pinnedRevisions.length > 0
        ? await this.db.query<ChunkContextRow>(
            `SELECT c.id, c.project_id, c.source_id, c.revision_id, c.service_slug,
                    c.source_type, c.path, c.line_start, c.line_end, c.symbol, c.heading,
                    c.text_hash, c.text
             FROM platform.chunks c
             WHERE c.project_id = $1 AND c.revision_id = ANY($2::uuid[])
             ORDER BY c.created_at ASC
             LIMIT 50`,
            [projectId, pinnedRevisions],
          )
        : await this.db.query<ChunkContextRow>(
            `SELECT c.id, c.project_id, c.source_id, c.revision_id, c.service_slug,
                    c.source_type, c.path, c.line_start, c.line_end, c.symbol, c.heading,
                    c.text_hash, c.text
             FROM platform.chunks c
             JOIN platform.knowledge_sources ks
               ON ks.id = c.source_id
              AND ks.project_id = c.project_id
              AND ks.active_revision_id = c.revision_id
             WHERE c.project_id = $1 AND ks.status = 'active'
             ORDER BY c.created_at ASC
             LIMIT 50`,
            [projectId],
          );

    const evidenceCandidates: Array<{
      local_id: string;
      kind: string;
      source_ref: string;
      source_revision: string | null;
      excerpt: string;
      content_hash: string;
    }> = [];

    let nextIdx = 1;
    for (const evt of telemetryRes.rows) {
      const excerpt = `[${new Date(evt.event_time).toISOString()}] ${evt.severity} ${evt.service_slug}: ${evt.message}`.slice(0, 4096);
      evidenceCandidates.push({
        local_id: `E${nextIdx++}`,
        kind: 'log_event',
        source_ref: evt.event_id,
        source_revision: null,
        excerpt,
        content_hash: hashExcerpt(excerpt),
      });
    }

    for (const win of windowsRes.rows) {
      const excerpt = `Detector ${win.rule_id}@${win.rule_version} (${win.scope_key}) [${new Date(win.window_start).toISOString()}..${new Date(win.window_end).toISOString()}] result=${win.result} metrics=${JSON.stringify(win.metrics)}`.slice(0, 4096);
      evidenceCandidates.push({
        local_id: `E${nextIdx++}`,
        kind: 'detector_window',
        source_ref: win.id,
        source_revision: null,
        excerpt,
        content_hash: hashExcerpt(excerpt),
      });
    }

    for (const chunk of chunksRes.rows) {
      const lineSuffix =
        chunk.line_start !== null ? `:${chunk.line_start}${chunk.line_end ? `-${chunk.line_end}` : ''}` : '';
      const excerpt = chunk.text.slice(0, 4096);
      evidenceCandidates.push({
        local_id: `E${nextIdx++}`,
        kind: 'knowledge_chunk',
        source_ref: `${chunk.path}${lineSuffix}`,
        source_revision: chunk.revision_id,
        excerpt,
        content_hash: chunk.text_hash || hashExcerpt(excerpt),
      });
    }

    return {
      investigation: {
        id: inv.id,
        project_id: inv.project_id,
        incident_id: inv.incident_id,
        attempt: Number(inv.attempt),
        state: inv.state,
        input_window: inv.input_window,
        pinned_revisions: pinnedRevisions,
        provider_mode: inv.provider_mode,
      },
      incident: incident
        ? {
            ...incident,
            occurrence_count: Number(incident.occurrence_count),
            version: Number(incident.version),
            opened_at: new Date(incident.opened_at).toISOString(),
            last_seen_at: new Date(incident.last_seen_at).toISOString(),
          }
        : null,
      alerts: alertsRes.rows.map((a) => ({
        ...a,
        created_at: new Date(a.created_at).toISOString(),
      })),
      telemetry_events: telemetryRes.rows.map((t) => ({
        ...t,
        event_time: new Date(t.event_time).toISOString(),
      })),
      detector_windows: windowsRes.rows.map((w) => ({
        ...w,
        window_start: new Date(w.window_start).toISOString(),
        window_end: new Date(w.window_end).toISOString(),
      })),
      knowledge_chunks: chunksRes.rows,
      evidence_candidates: evidenceCandidates,
    };
  }

  async searchProjectChunks(
    projectId: string,
    opts: {
      q?: string;
      limit?: number;
      service_slug?: string;
      source_type?: string;
      revision_ids?: string[];
    },
  ) {
    if (!UUID_RE.test(projectId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid project identifier',
      );
    }

    const queryText = typeof opts.q === 'string' ? opts.q.trim() : '';
    if (!queryText) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Query parameter q is required',
      );
    }

    if (opts.source_type && !ALLOWED_SOURCE_TYPES.has(opts.source_type)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid source_type filter',
      );
    }

    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    const params: unknown[] = [projectId, queryText];
    const filters: string[] = [];

    if (opts.service_slug?.trim()) {
      params.push(opts.service_slug.trim());
      filters.push(`c.service_slug = $${params.length}`);
    }
    if (opts.source_type) {
      params.push(opts.source_type);
      filters.push(`c.source_type = $${params.length}`);
    }

    const revisionIds = (opts.revision_ids ?? []).filter((r) => UUID_RE.test(r));
    let joinAndRevisionClause = `
       JOIN platform.knowledge_sources ks
         ON ks.id = c.source_id
        AND ks.project_id = c.project_id
        AND ks.active_revision_id = c.revision_id
       WHERE c.project_id = $1
         AND ks.status = 'active'`;

    if (revisionIds.length > 0) {
      params.push(revisionIds);
      joinAndRevisionClause = `
       WHERE c.project_id = $1
         AND c.revision_id = ANY($${params.length}::uuid[])`;
    }

    params.push(limit);
    const extraFilters =
      filters.length > 0 ? `AND ${filters.join(' AND ')}` : '';

    const res = await this.db.query<ChunkContextRow>(
      `SELECT c.id, c.project_id, c.source_id, c.revision_id, c.service_slug,
              c.source_type, c.path, c.line_start, c.line_end, c.symbol, c.heading,
              c.text_hash, c.text,
              ts_rank_cd(c.tsv, plainto_tsquery('english', $2)) AS score
       FROM platform.chunks c
       ${joinAndRevisionClause}
         AND c.tsv @@ plainto_tsquery('english', $2)
         ${extraFilters}
       ORDER BY score DESC, c.id ASC
       LIMIT $${params.length}`,
      params,
    );

    const items = res.rows.map((row) => ({
      ...row,
      chunk_id: row.id,
      content_hash: row.text_hash,
      score: Number(row.score ?? 0),
    }));

    return {
      items,
      query: queryText,
      total: items.length,
    };
  }
}
