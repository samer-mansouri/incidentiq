import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

const RANGES = {
  '1h': { seconds: 3_600, bucket: 60 },
  '6h': { seconds: 21_600, bucket: 300 },
  '24h': { seconds: 86_400, bucket: 1_800 },
  '7d': { seconds: 604_800, bucket: 10_800 },
} as const;

export type InsightRange = keyof typeof RANGES;

export interface RequestTotals {
  requests: number;
  errors_5xx: number;
  p95_ms: number | null;
}

export interface ProjectInsights {
  range: InsightRange;
  from: string;
  to: string;
  bucket_seconds: number;
  totals: RequestTotals & { events: number; warn_events: number; error_events: number };
  previous: RequestTotals;
  series: Array<RequestTotals & { t: string }>;
  services: Array<
    RequestTotals & {
      slug: string;
      last_event_at: string | null;
      detector_result: string | null;
      detector_at: string | null;
    }
  >;
  incidents: {
    by_state: Record<string, number>;
    active_by_severity: Record<string, number>;
    opened_in_range: number;
  };
  detection: {
    windows: number;
    breached: number;
    healthy: number;
    insufficient_sample: number;
    series: Array<{ t: string; breached: number; healthy: number }>;
  };
  investigations: Array<{
    provider_mode: string;
    model_id: string | null;
    runs: number;
    succeeded: number;
    failed: number;
    runs_with_usage: number;
    total_tokens: number | null;
    estimated_cost_usd: number | null;
    avg_latency_ms: number | null;
  }>;
}

/**
 * One row per handled request. Services emit several log events per span, so a
 * request is identified by its span and carries the highest status it logged.
 * Health probes and simulator control calls are not user-facing traffic.
 */
const REQUESTS_CTE = `
  requests AS (
    SELECT service_slug,
           min(event_time) AS t,
           max(CASE WHEN COALESCE(attributes->>'status_code', attributes->>'http.status_code') ~ '^[0-9]{3}$'
                    THEN COALESCE(attributes->>'status_code', attributes->>'http.status_code')::int END) AS status,
           max(CASE WHEN attributes->>'duration_ms' ~ '^[0-9]+([.][0-9]+)?$'
                    THEN (attributes->>'duration_ms')::float8 END) AS duration_ms
    FROM platform.telemetry_events
    WHERE project_id = $1 AND event_time >= $2::timestamptz AND event_time < $3::timestamptz
    GROUP BY service_slug, COALESCE(span_id, event_id)
    HAVING bool_or(attributes ? 'status_code' OR attributes ? 'http.status_code')
       AND NOT COALESCE(bool_or(attributes->>'path' LIKE '/internal/%' OR attributes->>'path' LIKE '/health%'), false)
  )`;

const TOTALS_SQL = `
  count(*)::int AS requests,
  count(*) FILTER (WHERE status >= 500)::int AS errors_5xx,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms`;

interface TotalsRow {
  requests: number;
  errors_5xx: number;
  p95_ms: number | null;
}

function toTotals(row?: TotalsRow): RequestTotals {
  return {
    requests: Number(row?.requests ?? 0),
    errors_5xx: Number(row?.errors_5xx ?? 0),
    p95_ms:
      row?.p95_ms === null || row?.p95_ms === undefined
        ? null
        : Math.round(Number(row.p95_ms) * 10) / 10,
  };
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function iso(value: string | Date | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

@Injectable()
export class InsightsService {
  constructor(private readonly db: DatabaseService) {}

  async getInsights(
    projectId: string,
    rangeRaw?: string,
    now = new Date(),
  ): Promise<ProjectInsights> {
    const range = (rangeRaw ?? '24h') as InsightRange;
    if (!Object.prototype.hasOwnProperty.call(RANGES, range)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `range must be one of ${Object.keys(RANGES).join(', ')}`,
      );
    }
    const { seconds, bucket } = RANGES[range];
    // Align to bucket boundaries so consecutive refreshes return stable buckets.
    const toMs = Math.ceil(now.getTime() / (bucket * 1000)) * bucket * 1000;
    const fromMs = toMs - seconds * 1000;
    const from = new Date(fromMs).toISOString();
    const to = new Date(toMs).toISOString();
    const window = [projectId, from, to];

    const [totals, previous, series, services, events, states, severities, opened, detectors, detection, investigations] =
      await Promise.all([
        this.db.query<TotalsRow>(`WITH ${REQUESTS_CTE} SELECT ${TOTALS_SQL} FROM requests`, window),
        this.db.query<TotalsRow>(`WITH ${REQUESTS_CTE} SELECT ${TOTALS_SQL} FROM requests`, [
          projectId,
          new Date(fromMs - seconds * 1000).toISOString(),
          from,
        ]),
        this.db.query<TotalsRow & { bucket: string }>(
          `WITH ${REQUESTS_CTE}
           SELECT floor(extract(epoch FROM t) / $4::int)::bigint AS bucket, ${TOTALS_SQL}
           FROM requests GROUP BY 1`,
          [...window, bucket],
        ),
        this.db.query<TotalsRow & { service_slug: string }>(
          `WITH ${REQUESTS_CTE} SELECT service_slug, ${TOTALS_SQL} FROM requests GROUP BY 1 ORDER BY 1`,
          window,
        ),
        this.db.query<{ service_slug: string; events: number; warn: number; error: number; last_event_at: string }>(
          `SELECT service_slug, count(*)::int AS events,
                  count(*) FILTER (WHERE severity = 'WARN')::int AS warn,
                  count(*) FILTER (WHERE severity IN ('ERROR', 'FATAL'))::int AS error,
                  max(event_time) AS last_event_at
           FROM platform.telemetry_events
           WHERE project_id = $1 AND event_time >= $2::timestamptz AND event_time < $3::timestamptz
           GROUP BY 1`,
          window,
        ),
        this.db.query<{ state: string; count: number }>(
          `SELECT state, count(*)::int AS count FROM platform.incidents WHERE project_id = $1 GROUP BY 1`,
          [projectId],
        ),
        this.db.query<{ severity: string; count: number }>(
          `SELECT severity, count(*)::int AS count FROM platform.incidents
           WHERE project_id = $1 AND state NOT IN ('RESOLVED', 'DISMISSED') GROUP BY 1`,
          [projectId],
        ),
        this.db.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM platform.incidents
           WHERE project_id = $1 AND opened_at >= $2::timestamptz AND opened_at < $3::timestamptz`,
          window,
        ),
        // Any breached rule in the latest conclusive window marks the service as breached.
        this.db.query<{ slug: string; result: string; window_start: string }>(
          `SELECT DISTINCT ON (slug) slug, result, window_start FROM (
             SELECT split_part(scope_key, ':', 2) AS slug, result, window_start
             FROM platform.detector_windows
             WHERE project_id = $1 AND window_start >= $2::timestamptz AND window_start < $3::timestamptz
               AND result <> 'insufficient_sample'
           ) w ORDER BY slug, window_start DESC, (result = 'breached') DESC`,
          window,
        ),
        this.db.query<{ bucket: string; result: string; count: number }>(
          `SELECT floor(extract(epoch FROM window_start) / $4::int)::bigint AS bucket, result, count(*)::int AS count
           FROM platform.detector_windows
           WHERE project_id = $1 AND window_start >= $2::timestamptz AND window_start < $3::timestamptz
           GROUP BY 1, 2`,
          [...window, bucket],
        ),
        this.db.query<Record<string, unknown>>(
          `SELECT provider_mode, model_id, count(*)::int AS runs,
                  count(*) FILTER (WHERE state IN ('SUCCEEDED', 'PARTIAL'))::int AS succeeded,
                  count(*) FILTER (WHERE state = 'FAILED')::int AS failed,
                  count(token_usage->>'total_tokens')::int AS runs_with_usage,
                  sum((token_usage->>'total_tokens')::float8) AS total_tokens,
                  sum((token_usage->>'estimated_cost_usd')::float8) AS estimated_cost_usd,
                  avg(latency_ms)::float8 AS avg_latency_ms
           FROM platform.investigations
           WHERE project_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
           GROUP BY 1, 2 ORDER BY 3 DESC`,
          window,
        ),
      ]);

    const firstBucket = fromMs / 1000 / bucket;
    const bucketCount = seconds / bucket;
    const seriesByBucket = new Map(series.rows.map((r) => [Number(r.bucket), r]));
    const detectionCounts = (result: string, index?: number) =>
      detection.rows
        .filter((r) => r.result === result && (index === undefined || Number(r.bucket) === index))
        .reduce((sum, r) => sum + Number(r.count), 0);

    const buckets = Array.from({ length: bucketCount }, (_, i) => firstBucket + i);
    const bucketTime = (index: number) => new Date(index * bucket * 1000).toISOString();
    const requestsBySlug = new Map(services.rows.map((r) => [r.service_slug, r]));
    const detectorBySlug = new Map(detectors.rows.map((r) => [r.slug, r]));
    const sumEvents = (key: 'events' | 'warn' | 'error') =>
      events.rows.reduce((sum, r) => sum + Number(r[key]), 0);

    return {
      range,
      from,
      to,
      bucket_seconds: bucket,
      totals: {
        ...toTotals(totals.rows[0]),
        events: sumEvents('events'),
        warn_events: sumEvents('warn'),
        error_events: sumEvents('error'),
      },
      previous: toTotals(previous.rows[0]),
      series: buckets.map((index) => ({
        t: bucketTime(index),
        ...toTotals(seriesByBucket.get(index)),
      })),
      services: events.rows
        .map((row) => ({
          slug: row.service_slug,
          ...toTotals(requestsBySlug.get(row.service_slug)),
          last_event_at: iso(row.last_event_at),
          detector_result: detectorBySlug.get(row.service_slug)?.result ?? null,
          detector_at: iso(detectorBySlug.get(row.service_slug)?.window_start),
        }))
        .sort((a, b) => a.slug.localeCompare(b.slug)),
      incidents: {
        by_state: Object.fromEntries(states.rows.map((r) => [r.state, Number(r.count)])),
        active_by_severity: Object.fromEntries(
          severities.rows.map((r) => [r.severity, Number(r.count)]),
        ),
        opened_in_range: Number(opened.rows[0]?.count ?? 0),
      },
      detection: {
        windows: detection.rows.reduce((sum, r) => sum + Number(r.count), 0),
        breached: detectionCounts('breached'),
        healthy: detectionCounts('healthy'),
        insufficient_sample: detectionCounts('insufficient_sample'),
        series: buckets.map((index) => ({
          t: bucketTime(index),
          breached: detectionCounts('breached', index),
          healthy: detectionCounts('healthy', index),
        })),
      },
      investigations: investigations.rows.map((r) => ({
        provider_mode: String(r.provider_mode),
        model_id: (r.model_id as string | null) ?? null,
        runs: Number(r.runs),
        succeeded: Number(r.succeeded),
        failed: Number(r.failed),
        runs_with_usage: Number(r.runs_with_usage),
        total_tokens: nullableNumber(r.total_tokens),
        estimated_cost_usd: nullableNumber(r.estimated_cost_usd),
        avg_latency_ms: nullableNumber(r.avg_latency_ms),
      })),
    };
  }
}
