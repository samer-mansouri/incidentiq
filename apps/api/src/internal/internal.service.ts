import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import { toOrQuery } from '../investigation-tools/tool-queries';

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

    const affectedServices = Array.isArray(incident?.affected_services)
      ? incident.affected_services
      : [];

    const telemetryRes = await this.db.query<TelemetryContextRow>(
      `SELECT id, event_id, service_slug, environment, event_time, severity, message,
              trace_id, span_id, request_id, attributes
       FROM platform.telemetry_events
       WHERE project_id = $1
         AND event_time >= $2::timestamptz
         AND event_time <= $3::timestamptz
       ORDER BY
         CASE severity
           WHEN 'FATAL' THEN 0
           WHEN 'ERROR' THEN 1
           WHEN 'WARN' THEN 2
           ELSE 3
         END ASC,
         CASE WHEN array_length($4::text[], 1) IS NOT NULL AND service_slug = ANY($4::text[]) THEN 0 ELSE 1 END ASC,
         event_time DESC
       LIMIT 25`,
      [projectId, windowStart, windowEnd, affectedServices],
    );

    const windowsRes = await this.db.query<DetectorWindowContextRow>(
      `SELECT id, rule_id, rule_version, scope_key, window_start, window_end, metrics, result
       FROM platform.detector_windows
       WHERE project_id = $1
         AND window_end >= $2::timestamptz
         AND window_start <= $3::timestamptz
       ORDER BY
         CASE result
           WHEN 'breached' THEN 0
           WHEN 'silence' THEN 1
           WHEN 'insufficient_sample' THEN 2
           ELSE 3
         END ASC,
         window_start DESC
       LIMIT 15`,
      [projectId, windowStart, windowEnd],
    );

    // Build structured distributed trace & causal analysis from telemetry_events
    const SERVICE_DEPTH: Record<string, number> = {
      'sim-gateway': 0,
      'sim-order': 1,
      'sim-auth': 1,
      'sim-inventory': 2,
      'sim-payment': 2,
    };
    const serviceDepth = (slug: string): number => SERVICE_DEPTH[slug] ?? 3;

    const seedTraceIds = Array.from(
      new Set(
        telemetryRes.rows
          .map((e) => e.trace_id)
          .filter((tid): tid is string => typeof tid === 'string' && tid.length > 0),
      ),
    ).slice(0, 15);

    const allTraceEventsRes =
      seedTraceIds.length > 0
        ? await this.db.query<TelemetryContextRow>(
            `SELECT id, event_id, service_slug, environment, event_time, severity, message,
                    trace_id, span_id, request_id, attributes
             FROM platform.telemetry_events
             WHERE project_id = $1
               AND trace_id = ANY($2::text[])
               AND event_time >= $3::timestamptz
               AND event_time <= $4::timestamptz
             ORDER BY event_time ASC`,
            [projectId, seedTraceIds, windowStart, windowEnd],
          )
        : { rows: [] as TelemetryContextRow[] };

    const traceEventsByTid = new Map<string, TelemetryContextRow[]>();
    for (const evt of allTraceEventsRes.rows.length > 0 ? allTraceEventsRes.rows : telemetryRes.rows) {
      if (!evt.trace_id) continue;
      const list = traceEventsByTid.get(evt.trace_id) ?? [];
      list.push(evt);
      traceEventsByTid.set(evt.trace_id, list);
    }

    const originatingErrorCounts = new Map<string, number>();
    const symptomCounts = new Map<string, number>();
    const edgeStats = new Map<string, { calls: number; errors: number; maxLatencyMs: number }>();
    const leafLatencyMax = new Map<string, number>();

    const traces = Array.from(traceEventsByTid.entries())
      .slice(0, 15)
      .map(([tid, rawSpans]) => {
        const spans = [...rawSpans].sort((a, b) => {
          const dt = new Date(a.event_time).getTime() - new Date(b.event_time).getTime();
          return dt !== 0 ? dt : serviceDepth(a.service_slug) - serviceDepth(b.service_slug);
        });

        // Reconstruct caller -> callee chain ordered by architectural depth then earliest time
        const uniqueServices = Array.from(new Set(spans.map((s) => s.service_slug))).sort(
          (a, b) => serviceDepth(a) - serviceDepth(b),
        );
        for (let i = 0; i < uniqueServices.length - 1; i++) {
          const edgeKey = `${uniqueServices[i]} -> ${uniqueServices[i + 1]}`;
          const prev = edgeStats.get(edgeKey) ?? { calls: 0, errors: 0, maxLatencyMs: 0 };
          prev.calls += 1;
          edgeStats.set(edgeKey, prev);
        }

        const spanDetails = spans.map((s) => {
          const rawSc = s.attributes?.['http.status_code'] ?? s.attributes?.['status_code'];
          const statusCode = typeof rawSc === 'number' ? rawSc : Number.isFinite(Number(rawSc)) ? Number(rawSc) : null;
          const rawDur = s.attributes?.['duration_ms'];
          const durationMs = typeof rawDur === 'number' ? rawDur : Number.isFinite(Number(rawDur)) ? Number(rawDur) : null;
          const isError =
            s.severity === 'FATAL' ||
            s.severity === 'ERROR' ||
            s.severity === 'WARN' ||
            (statusCode !== null && statusCode >= 500);
          return {
            service_slug: s.service_slug,
            span_id: s.span_id,
            event_time: new Date(s.event_time).toISOString(),
            severity: s.severity,
            status_code: statusCode,
            duration_ms: durationMs,
            is_error: isError,
            message: s.message.slice(0, 180),
          };
        });

        const errorSpans = spanDetails.filter((s) => s.is_error);
        const hasError = errorSpans.length > 0;
        let originatingService: string | null = null;
        let earliestErrorTime: string | null = null;
        let propagatedServices: string[] = [];

        if (errorSpans.length > 0) {
          // Deepest failing leaf service, tie-broken by earliest event_time
          const sortedErr = [...errorSpans].sort((a, b) => {
            const depthDiff = serviceDepth(b.service_slug) - serviceDepth(a.service_slug);
            if (depthDiff !== 0) return depthDiff;
            return new Date(a.event_time).getTime() - new Date(b.event_time).getTime();
          });
          originatingService = sortedErr[0]!.service_slug;
          earliestErrorTime = errorSpans.reduce(
            (minT, cur) => (cur.event_time < minT ? cur.event_time : minT),
            errorSpans[0]!.event_time,
          );
          propagatedServices = Array.from(
            new Set(errorSpans.map((s) => s.service_slug).filter((s) => s !== originatingService)),
          );
          originatingErrorCounts.set(
            originatingService,
            (originatingErrorCounts.get(originatingService) ?? 0) + 1,
          );
          for (const sym of propagatedServices) {
            symptomCounts.set(sym, (symptomCounts.get(sym) ?? 0) + 1);
          }
          for (let i = 0; i < uniqueServices.length - 1; i++) {
            const edgeKey = `${uniqueServices[i]} -> ${uniqueServices[i + 1]}`;
            const st = edgeStats.get(edgeKey);
            if (st) st.errors += 1;
          }
        }

        // Critical-path latency: attribute bottleneck to deepest service with significant latency
        const spansWithDur = spanDetails.filter((s) => s.duration_ms !== null);
        const maxDur = spansWithDur.reduce((m, s) => Math.max(m, s.duration_ms ?? 0), 0);
        let criticalPathService: string | null = null;
        if (spansWithDur.length > 0 && maxDur > 0) {
          const significant = spansWithDur.filter((s) => (s.duration_ms ?? 0) >= maxDur * 0.5);
          significant.sort((a, b) => serviceDepth(b.service_slug) - serviceDepth(a.service_slug));
          criticalPathService = (significant[0] ?? spansWithDur[0])!.service_slug;
          const prevMax = leafLatencyMax.get(criticalPathService) ?? 0;
          if (maxDur > prevMax) leafLatencyMax.set(criticalPathService, maxDur);
        }

        const statuses = spanDetails
          .map((s) => s.status_code)
          .filter((sc): sc is number => sc !== null);
        const chainStr = uniqueServices.join(' -> ');
        const originPart = originatingService
          ? ` originating_error=${originatingService}${propagatedServices.length ? ` propagated_to=[${propagatedServices.join(',')}]` : ''}`
          : '';
        const latPart = criticalPathService ? ` critical_path_leaf=${criticalPathService} max_ms=${maxDur}` : '';

        return {
          trace_id: tid,
          services: uniqueServices,
          call_chain: uniqueServices,
          status: hasError ? 'error' : 'ok',
          span_count: spanDetails.length,
          originating_error_service: originatingService,
          earliest_error_time: earliestErrorTime,
          propagated_services: propagatedServices,
          critical_path_service: criticalPathService,
          max_duration_ms: maxDur > 0 ? maxDur : null,
          spans: spanDetails,
          summary: `Trace ${tid} chain=[${chainStr}] spans=${spanDetails.length} status=${hasError ? 'error' : 'ok'}${originPart}${latPart}${statuses.length ? ` http_statuses=${statuses.join(',')}` : ''}`,
        };
      });

    const causalAnalysis = {
      dependency_graph: Array.from(edgeStats.entries()).map(([edge, st]) => ({
        edge,
        calls: st.calls,
        errors: st.errors,
      })),
      originating_error_services: Array.from(originatingErrorCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([service, count]) => ({ service, error_traces: count })),
      upstream_symptom_services: Array.from(symptomCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([service, count]) => ({ service, symptom_traces: count })),
      critical_path_latency: Array.from(leafLatencyMax.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([service, max_duration_ms]) => ({ service, max_duration_ms })),
      breached_detectors: windowsRes.rows
        .filter((w) => w.result === 'breached')
        .map((w) => ({
          rule_id: w.rule_id,
          scope_key: w.scope_key,
          metrics: w.metrics,
        })),
    };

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
      traces,
      causal_analysis: causalAnalysis,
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
    const params: unknown[] = [projectId, toOrQuery(queryText)];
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
              ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) AS score
       FROM platform.chunks c
       ${joinAndRevisionClause}
         AND c.tsv @@ websearch_to_tsquery('english', $2)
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
