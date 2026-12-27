import { DatabaseService } from '../database/database.service';

export interface ToolItem {
  kind: string;
  source_ref: string;
  source_revision?: string | null;
  excerpt: string;
  time?: string | null;
  service?: string | null;
  data?: Record<string, unknown>;
}

export interface Range {
  from: string;
  to: string;
}

export const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const clock = (v: unknown) => iso(v)?.slice(11, 19) ?? '?';
const pct = (part: number, whole: number) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : 'n/a');
const ms = (v: unknown) => (v === null || v === undefined ? 'unknown' : `${Math.round(Number(v))} ms`);

/** Words joined with OR: evidence text rarely contains every word of a question. */
export function toOrQuery(text: string): string {
  const words = text.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
  return [...new Set(words)].slice(0, 24).join(' OR ');
}

/** Identical log lines are grouped, so a flood of one error leaves room for the rare line that explains it. */
export async function groupedLogs(
  db: DatabaseService,
  projectId: string,
  range: Range,
  f: { service?: string; minSeverity?: string; contains?: string; traceId?: string; limit: number },
): Promise<ToolItem[]> {
  const ranks = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
  const severities = ranks.slice(Math.max(ranks.indexOf(f.minSeverity ?? 'INFO'), 0));
  const res = await db.query(
    `SELECT service_slug, severity, regexp_replace(message, '[0-9a-f]{8,}|[0-9]+', '#', 'gi') AS template,
            attributes->>'error_code' AS error_code, attributes->>'dependency' AS dependency,
            attributes->>'cache_status' AS cache_status, attributes->>'path' AS path,
            max(COALESCE(attributes->>'status_code', attributes->>'http.status_code')) AS status_code,
            count(*)::int AS count, min(event_time) AS first_at, max(event_time) AS last_at,
            (array_agg(event_id ORDER BY event_time))[1] AS event_id,
            (array_agg(message ORDER BY event_time))[1] AS message,
            left((array_agg(attributes->>'error_message' ORDER BY event_time) FILTER (WHERE attributes->>'error_message' <> ''))[1], 200) AS error_message,
            (array_agg(trace_id ORDER BY event_time) FILTER (WHERE trace_id IS NOT NULL))[1] AS trace_id,
            max(CASE WHEN attributes->>'duration_ms' ~ '^[0-9.]+$' THEN (attributes->>'duration_ms')::float8 END) AS max_ms,
            sum((attributes->>'process_cpu_ms')::float8) FILTER (WHERE attributes->>'process_cpu_ms' ~ '^[0-9.]+$')
              / NULLIF(sum((attributes->>'duration_ms')::float8) FILTER (WHERE attributes->>'process_cpu_ms' ~ '^[0-9.]+$' AND attributes->>'duration_ms' ~ '^[0-9.]+$'), 0) AS cpu_share,
            max(CASE WHEN attributes->>'timeout_ms' ~ '^[0-9.]+$' THEN (attributes->>'timeout_ms')::float8 END) AS timeout_ms,
            max(CASE WHEN attributes->>'process_rss_mb' ~ '^[0-9.]+$' THEN (attributes->>'process_rss_mb')::float8 END) AS rss_mb
     FROM platform.telemetry_events
     WHERE project_id = $1 AND event_time >= $2::timestamptz AND event_time <= $3::timestamptz
       AND severity = ANY($4::text[]) AND ($5::text IS NULL OR service_slug = $5)
       AND ($6::text IS NULL OR trace_id = $6)
       AND ($7::text IS NULL OR to_tsvector('english', message) @@ websearch_to_tsquery('english', $7)
            OR attributes->>'error_code' ILIKE '%' || $8 || '%' OR attributes->>'error_message' ILIKE '%' || $8 || '%')
       AND COALESCE(attributes->>'path', '') !~ '^/(internal|health|ready)'
     GROUP BY 1, 2, 3, 4, 5, 6, 7
     ORDER BY array_position(ARRAY['FATAL','ERROR','WARN','INFO','DEBUG','TRACE'], severity), count(*) DESC, 2
     LIMIT $9`,
    [
      projectId, range.from, range.to, severities, f.service ?? null, f.traceId ?? null,
      f.contains ? toOrQuery(f.contains) || null : null, (f.contains ?? '').replace(/[\\%_]/g, '\\$&'), f.limit,
    ],
  );
  return res.rows.map((r) => {
    const cpuShare = r.cpu_share === null ? null : Math.min(1, Number(r.cpu_share));
    const details = [
      r.path && `path=${r.path}`, r.status_code && `status=${r.status_code}`, r.error_code && `error_code=${r.error_code}`,
      r.error_message && `error=${r.error_message}`,
      r.dependency && `dependency=${r.dependency}`, r.cache_status && `cache_status=${r.cache_status}`,
      r.timeout_ms !== null && `configured_timeout=${r.timeout_ms}ms`, r.max_ms !== null && `max_duration=${ms(r.max_ms)}`, cpuShare !== null && `time_on_cpu=${Math.round(cpuShare * 100)}%`,
      r.rss_mb !== null && `process_memory=${Math.round(r.rss_mb)}MB`,
    ].filter(Boolean).join(' ');
    return {
      kind: 'log_event',
      source_ref: r.event_id,
      excerpt: `${r.severity} ${r.service_slug}: ${r.message} ${details ? `[${details}] ` : ''}seen ${r.count} time(s) from ${clock(r.first_at)} to ${clock(r.last_at)} UTC${r.trace_id ? `, example trace ${r.trace_id}` : ''}`.slice(0, 1500),
      time: iso(r.first_at),
      service: r.service_slug,
      data: { count: r.count, last_seen: iso(r.last_at), severity: r.severity, error_code: r.error_code, error_message: r.error_message, dependency: r.dependency, cache_status: r.cache_status, status_code: r.status_code, message: r.message, cpu_share: cpuShare },
    };
  });
}

export interface ServiceStats {
  service: string;
  requests: number;
  errors: number;
  p50: number | null;
  p95: number | null;
}

/** Server spans when the project sends traces, otherwise one request per logged span. */
export async function requestStats(db: DatabaseService, projectId: string, range: Range, service?: string): Promise<ServiceStats[]> {
  const params = [projectId, range.from, range.to, service ?? null];
  const agg = `count(*)::int AS requests, count(*) FILTER (WHERE failed)::int AS errors,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95`;
  const spans = await db.query(
    `SELECT service_slug AS service, ${agg} FROM (
       SELECT service_slug, duration_ms, (status = 'error' OR COALESCE(http_status, 0) >= 500) AS failed
       FROM platform.trace_spans
       WHERE project_id = $1 AND start_time >= $2::timestamptz AND start_time < $3::timestamptz
         AND kind IN ('server', 'consumer') AND ($4::text IS NULL OR service_slug = $4)) s
     GROUP BY 1 ORDER BY 1`,
    params,
  );
  const rows = spans.rows.length
    ? spans.rows
    : (
        await db.query(
          `SELECT service_slug AS service, ${agg} FROM (
             SELECT service_slug, bool_or(COALESCE(attributes->>'status_code', attributes->>'http.status_code') ~ '^5[0-9]{2}$') AS failed,
                    max(CASE WHEN attributes->>'duration_ms' ~ '^[0-9.]+$' THEN (attributes->>'duration_ms')::float8 END) AS duration_ms
             FROM platform.telemetry_events
             WHERE project_id = $1 AND event_time >= $2::timestamptz AND event_time < $3::timestamptz
               AND ($4::text IS NULL OR service_slug = $4) AND COALESCE(attributes->>'path', '') !~ '^/(internal|health|ready)'
               AND (attributes ? 'status_code' OR attributes ? 'http.status_code')
             GROUP BY service_slug, COALESCE(span_id, event_id)) s
           GROUP BY 1 ORDER BY 1`,
          params,
        )
      ).rows;
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return rows.map((r) => ({ service: r.service, requests: r.requests, errors: r.errors, p50: num(r.p50), p95: num(r.p95) }));
}

const ONSET_BUCKET_MS = 10_000;
const ONSET_LOOKBACK_MS = 10 * 60_000;
const ALERT_WINDOW_MS = 30_000;

interface Bucket {
  at: number;
  requests: number;
  errors: number;
  p95: number | null;
}

/**
 * When the deviation that raised the alert began. A detector confirms a change over one or more windows, so its alert
 * is later than the change, and "before the alert" would already contain the failure. This walks back from the alert
 * while the service was failing or slow at a comparable level. A failure that began inside the alert window starts at
 * its first deviating seconds, so that the healthy ones do not dilute it. It returns null when there is no such level,
 * and when the level never changes, because then no start was seen.
 */
export function onsetFrom(buckets: Bucket[], alertAt: number): number | null {
  const window = buckets.filter((b) => b.at >= alertAt && b.at < alertAt + ALERT_WINDOW_MS && b.requests > 0);
  const requests = window.reduce((n, b) => n + b.requests, 0);
  if (!requests) return null;
  const errorRate = window.reduce((n, b) => n + b.errors, 0) / requests;
  const slowest = Math.max(...window.map((b) => b.p95 ?? 0));
  const deviates = (b: Bucket) =>
    errorRate >= 0.03 ? b.errors / b.requests >= Math.max(0.03, errorRate * 0.3) : slowest >= 100 && (b.p95 ?? 0) >= slowest * 0.5;
  const first = Math.min(...window.filter(deviates).map((b) => b.at));
  if (!Number.isFinite(first)) return null;
  if (first > alertAt) return first;
  let onset = alertAt;
  for (const b of buckets.filter((x) => x.at < alertAt && x.requests > 0).sort((x, y) => y.at - x.at)) {
    // Quiet for longer than two buckets: what lies before is a different episode.
    if (onset - b.at > 3 * ONSET_BUCKET_MS) return onset;
    if (!deviates(b)) return onset;
    onset = b.at;
  }
  return null;
}

export async function incidentOnset(db: DatabaseService, projectId: string, services: string[], alertAt: Date): Promise<Date> {
  if (!services.length) return alertAt;
  const params = [projectId, new Date(alertAt.getTime() - ONSET_LOOKBACK_MS), new Date(alertAt.getTime() + ALERT_WINDOW_MS), services, alertAt];
  const bucket = (time: string) => `floor(extract(epoch FROM ${time} - $5::timestamptz) / ${ONSET_BUCKET_MS / 1000})::int`;
  const spans = await db.query(
    `SELECT service_slug AS service, ${bucket('start_time')} AS n, count(*)::int AS requests,
            count(*) FILTER (WHERE status = 'error' OR COALESCE(http_status, 0) >= 500)::int AS errors,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95
     FROM platform.trace_spans
     WHERE project_id = $1 AND start_time >= $2 AND start_time < $3 AND service_slug = ANY($4::text[]) AND kind IN ('server', 'consumer')
     GROUP BY 1, 2`,
    params,
  );
  const rows = spans.rows.length
    ? spans.rows
    : (
        await db.query(
          `SELECT service_slug AS service, ${bucket('event_time')} AS n, count(*)::int AS requests,
                  count(*) FILTER (WHERE COALESCE(attributes->>'status_code', attributes->>'http.status_code') ~ '^5[0-9]{2}$')::int AS errors,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY (attributes->>'duration_ms')::float8) AS p95
           FROM platform.telemetry_events
           WHERE project_id = $1 AND event_time >= $2 AND event_time < $3 AND service_slug = ANY($4::text[])
             AND COALESCE(attributes->>'path', '') !~ '^/(internal|health|ready)' AND attributes->>'duration_ms' ~ '^[0-9]+(\\.[0-9]+)?$'
           GROUP BY 1, 2`,
          params,
        )
      ).rows;
  const start = alertAt.getTime();
  const onsets = services
    .map((service) => onsetFrom(
      rows
        .filter((r) => r.service === service)
        .map((r) => ({ at: start + r.n * ONSET_BUCKET_MS, requests: r.requests, errors: r.errors, p95: r.p95 === null ? null : Number(r.p95) })),
      start,
    ))
    .filter((at): at is number => at !== null);
  return new Date(onsets.length ? Math.min(...onsets) : start);
}

export function describeStats(now: ServiceStats | undefined, before: ServiceStats | undefined, service: string): string {
  const part = (s: ServiceStats | undefined) =>
    s?.requests ? `${s.requests} requests, ${s.errors} failed (${pct(s.errors, s.requests)}), p50 ${ms(s.p50)}, p95 ${ms(s.p95)}` : 'no requests recorded';
  const ratio = now?.p95 && before?.p95 && before.requests >= 5 ? ` p95 is ${(now.p95 / before.p95).toFixed(1)}x the earlier value.` : '';
  return `${service} during the incident: ${part(now)}. Before it: ${part(before)}.${ratio}`;
}

const INFRA_COLUMNS = `id, source_type, source_instance, namespace, service_slug, resource_kind, resource_name, workload, container, host,
  event_time, last_seen_at, severity, category, operation, revision, previous_revision, message, attributes, occurrences`;

export async function infraEvents(
  db: DatabaseService,
  projectId: string,
  range: Range,
  f: { types?: readonly string[]; categories?: readonly string[]; operations?: string; service?: string; resource?: string; limit: number },
): Promise<ToolItem[]> {
  const res = await db.query(
    `SELECT ${INFRA_COLUMNS} FROM platform.infra_events
     WHERE project_id = $1 AND last_seen_at >= $2::timestamptz AND event_time <= $3::timestamptz
       AND ($4::text[] IS NULL OR source_type = ANY($4)) AND ($5::text[] IS NULL OR category = ANY($5))
       AND ($6::text IS NULL OR service_slug = $6 OR workload = $6 OR container = $6)
       AND ($7::text IS NULL OR resource_name ILIKE $7 || '%') AND ($8::text IS NULL OR operation ~* $8)
     ORDER BY array_position(ARRAY['critical','error','warning','info'], severity), last_seen_at DESC LIMIT $9`,
    [
      projectId, range.from, range.to, f.types ?? null, f.categories ?? null, f.service ?? null,
      f.resource ? f.resource.replace(/[\\%_]/g, '\\$&') : null, f.operations ?? null, f.limit,
    ],
  );
  return res.rows.map((r) => {
    const target = [r.namespace, r.resource_kind, r.resource_name ?? r.container ?? r.workload].filter(Boolean).join('/');
    const attrs = Object.entries((r.attributes ?? {}) as Record<string, unknown>).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(' ');
    return {
      kind: r.category === 'configuration' ? 'config_change' : 'infra_event',
      source_ref: `infra:${r.id}`,
      source_revision: r.revision,
      excerpt: `${r.severity} ${r.source_type} ${r.operation} ${target}${r.service_slug ? ` (service ${r.service_slug})` : ''}: ${r.message}${attrs ? ` [${attrs}]` : ''} at ${iso(r.event_time)}${r.occurrences > 1 ? `, ${r.occurrences} times until ${clock(r.last_seen_at)}` : ''}`.slice(0, 2000),
      time: iso(r.event_time),
      service: r.service_slug,
      data: { source_type: r.source_type, category: r.category, operation: r.operation, severity: r.severity, resource: target, occurrences: r.occurrences, last_seen: iso(r.last_seen_at), attributes: r.attributes },
    };
  });
}

export async function deployments(
  db: DatabaseService,
  projectId: string,
  range: Range,
  f: { service?: string; revision?: string; kinds?: string[]; limit: number },
): Promise<ToolItem[]> {
  const res = await db.query(
    `SELECT * FROM platform.deployments
     WHERE project_id = $1 AND started_at >= $2::timestamptz AND started_at <= $3::timestamptz
       AND ($4::text IS NULL OR service_slug = $4) AND ($5::text IS NULL OR revision = $5) AND ($6::text[] IS NULL OR kind = ANY($6))
     ORDER BY started_at DESC LIMIT $7`,
    [projectId, range.from, range.to, f.service ?? null, f.revision ?? null, f.kinds ?? null, f.limit],
  );
  return res.rows.map((r) => {
    const changes = (r.config_changes as Array<{ key: string; before: string | null; after: string | null }>)
      .slice(0, 12).map((c) => `${c.key}: ${c.before ?? 'unset'} -> ${c.after ?? 'unset'}`).join('; ');
    return {
      kind: r.kind === 'config' ? 'config_change' : 'deployment',
      source_ref: `deployment:${r.id}`,
      source_revision: r.revision,
      excerpt: `${r.kind} of ${r.service_slug} to revision ${r.revision}${r.previous_revision ? ` (was ${r.previous_revision})` : ''} ${r.status} at ${iso(r.started_at)}${r.commit_sha ? `, commit ${r.commit_sha.slice(0, 12)}` : ''}. ${r.change_summary}${changes ? ` Configuration: ${changes}` : ''}`.slice(0, 2500),
      time: iso(r.started_at),
      service: r.service_slug,
      data: { kind: r.kind, status: r.status, revision: r.revision, previous_revision: r.previous_revision, config_changes: r.config_changes },
    };
  });
}

export async function searchChunks(
  db: DatabaseService,
  projectId: string,
  f: { query: string; types: string[]; service?: string; revisions: string[]; symbol?: string; limit: number },
): Promise<ToolItem[]> {
  const res = await db.query(
    `SELECT c.id, c.revision_id, r.revision, c.service_slug, c.source_type, c.path, c.line_start, c.line_end, c.symbol, c.heading,
            c.text_hash, c.text, ts_rank_cd(c.tsv, q.q, 1) AS score
     FROM platform.chunks c
     JOIN platform.source_revisions r ON r.id = c.revision_id AND r.project_id = c.project_id
     JOIN platform.knowledge_sources k ON k.id = c.source_id AND k.project_id = c.project_id,
          websearch_to_tsquery('english', $2) AS q(q)
     WHERE c.project_id = $1 AND c.source_type = ANY($3::text[]) AND c.tsv @@ q.q
       AND ($4::text IS NULL OR c.service_slug IS NULL OR c.service_slug = $4 OR 'sim-' || c.service_slug = $4)
       AND (CASE WHEN cardinality($5::uuid[]) > 0 THEN c.revision_id = ANY($5::uuid[])
                 ELSE k.status = 'active' AND k.active_revision_id = c.revision_id END)
       AND ($6::text IS NULL OR c.symbol = $6)
     ORDER BY score DESC, c.id LIMIT $7`,
    [projectId, toOrQuery(f.query), f.types, f.service ?? null, f.revisions, f.symbol ?? null, f.limit],
  );
  return res.rows.map((r) => ({
    kind: 'knowledge_chunk',
    source_ref: `${r.path}${r.line_start ? `:${r.line_start}-${r.line_end ?? r.line_start}` : ''}`,
    source_revision: r.revision_id,
    excerpt: String(r.text).slice(0, 3000),
    service: r.service_slug,
    data: { chunk_id: r.id, source_type: r.source_type, path: r.path, symbol: r.symbol, heading: r.heading, revision: r.revision, content_hash: r.text_hash, score: Number(r.score) },
  }));
}

export async function memory(
  db: DatabaseService,
  projectId: string,
  f: { incidentId: string; before: string; service?: string; category?: string; symptoms?: string; trust: string[]; limit: number },
): Promise<ToolItem[]> {
  const res = await db.query(
    `SELECT m.*, CASE WHEN $6::text IS NULL THEN 0 ELSE ts_rank_cd(m.tsv, websearch_to_tsquery('english', $6), 1) END AS rank
     FROM platform.incident_memory m
     WHERE m.project_id = $1 AND m.incident_id <> $2 AND m.occurred_at < $3::timestamptz AND m.trust = ANY($7::text[])
       AND (m.expires_at IS NULL OR m.expires_at > now())
       AND ($4::text IS NULL OR m.origin_service = $4 OR $4 = ANY(m.affected_services))
       AND ($5::text IS NULL OR m.cause_category = $5)
       AND ($6::text IS NULL OR m.tsv @@ websearch_to_tsquery('english', $6))
     ORDER BY rank DESC, m.occurred_at DESC LIMIT $8`,
    [projectId, f.incidentId, f.before, f.service ?? null, f.category ?? null, f.symptoms ? toOrQuery(f.symptoms) : null, f.trust, f.limit],
  );
  return res.rows.map((r) => ({
    kind: 'similar_incident',
    source_ref: `memory:${r.id}`,
    source_revision: String(r.revision),
    excerpt: `Earlier incident on ${iso(r.occurred_at)?.slice(0, 10)} (${r.trust === 'validated' ? 'confirmed by a reviewer' : 'not confirmed by a reviewer'}): ${r.cause_category} at ${r.origin_service}. ${r.summary}${r.resolution ? ` Resolution: ${r.resolution}` : ''} Signals: ${r.signals.join(', ') || 'none recorded'}.`.slice(0, 2000),
    time: iso(r.occurred_at),
    service: r.origin_service,
    data: { trust: r.trust, cause_category: r.cause_category, origin_service: r.origin_service, signals: r.signals },
  }));
}
