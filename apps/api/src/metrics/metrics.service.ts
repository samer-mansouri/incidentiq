import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../common/api-exception';

/**
 * The only PromQL this service can run. `$s` is replaced by a matcher that always carries the
 * project label attached at scrape time, so a query can never read another project's series.
 */
const QUERIES = {
  container_cpu_cores: { scope: 'infra', by: 'service', unit: 'cores', q: 'sum by (service) (rate(container_cpu_usage_seconds_total{$s}[1m]))' },
  // Share of elapsed time (10 scheduler periods a second), so an idle container with one burst stays near zero.
  container_cpu_throttled_ratio: { scope: 'infra', by: 'service', unit: 'ratio', q: 'clamp_max(sum by (service) (rate(container_cpu_cfs_throttled_periods_total{$s}[1m])) / 10, 1)' },
  container_memory_bytes: { scope: 'infra', by: 'service', unit: 'bytes', q: 'max by (service) (container_memory_working_set_bytes{$s})' },
  container_memory_limit_ratio: { scope: 'infra', by: 'service', unit: 'ratio', q: 'max by (service) (container_memory_working_set_bytes{$s}) / max by (service) (container_spec_memory_limit_bytes{$s} > 0)' },
  container_restarts: { scope: 'infra', by: 'service', unit: 'count', q: 'sum by (service) (changes(container_start_time_seconds{$s}[10m]))' },
  db_connections: { scope: 'database', by: 'state', unit: 'connections', q: 'sum by (state) (pg_stat_activity_count{$s})' },
  db_max_connections: { scope: 'database', by: 'job', unit: 'connections', q: 'max by (job) (pg_settings_max_connections{$s})' },
  db_deadlocks: { scope: 'database', by: 'datname', unit: 'per_second', q: 'sum by (datname) (rate(pg_stat_database_deadlocks{$s}[2m]))' },
  db_locks: { scope: 'database', by: 'mode', unit: 'locks', q: 'sum by (mode) (pg_locks_count{$s})' },
  db_longest_transaction_seconds: { scope: 'database', by: 'state', unit: 'seconds', q: 'max by (state) (pg_stat_activity_max_tx_duration{$s})' },
  db_transactions: { scope: 'database', by: 'datname', unit: 'per_second', q: 'sum by (datname) (rate(pg_stat_database_xact_commit{$s}[1m]))' },
  db_rollbacks: { scope: 'database', by: 'datname', unit: 'per_second', q: 'sum by (datname) (rate(pg_stat_database_xact_rollback{$s}[1m]))' },
  db_up: { scope: 'database', by: 'job', unit: 'bool', q: 'min by (job) (pg_up{$s})' },
  cache_memory_bytes: { scope: 'cache', by: 'job', unit: 'bytes', q: 'max by (job) (redis_memory_used_bytes{$s})' },
  cache_memory_limit_bytes: { scope: 'cache', by: 'job', unit: 'bytes', q: 'max by (job) (redis_memory_max_bytes{$s})' },
  cache_evictions: { scope: 'cache', by: 'job', unit: 'per_second', q: 'sum by (job) (rate(redis_evicted_keys_total{$s}[1m]))' },
  cache_rejected_connections: { scope: 'cache', by: 'job', unit: 'per_second', q: 'sum by (job) (rate(redis_rejected_connections_total{$s}[1m]))' },
  cache_up: { scope: 'cache', by: 'job', unit: 'bool', q: 'min by (job) (redis_up{$s})' },
} as const;

export type MetricName = keyof typeof QUERIES;
export const METRIC_NAMES = Object.keys(QUERIES) as MetricName[];
export const metricsInScope = (scope: 'infra' | 'database' | 'cache') =>
  METRIC_NAMES.filter((name) => QUERIES[name].scope === scope);

export interface MetricSeries {
  label: string;
  points: Array<[string, number]>;
  min: number;
  max: number;
  last: number;
  avg: number;
}

export interface MetricResult {
  metric: MetricName;
  unit: string;
  available: boolean;
  reason?: string;
  series: MetricSeries[];
}

const SLUG = /^[a-z0-9-]{1,64}$/;
const MAX_POINTS = 120;

@Injectable()
export class MetricsService {
  async queryRange(
    projectId: string,
    opts: { metric: string; service?: string; from: string; to: string },
    timeoutMs = 4000,
  ): Promise<MetricResult> {
    if (!Object.prototype.hasOwnProperty.call(QUERIES, opts.metric)) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', `metric must be one of ${METRIC_NAMES.join(', ')}`);
    }
    if (opts.service !== undefined && !SLUG.test(opts.service)) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'service is invalid');
    }
    const metric = opts.metric as MetricName;
    const def = QUERIES[metric];
    const unavailable = (reason: string): MetricResult => ({ metric, unit: def.unit, available: false, reason, series: [] });
    const base = process.env.PROMETHEUS_URL;
    if (!base) return unavailable('The metrics store is not configured');

    let matcher = `iq_project="${projectId}"`;
    if (opts.service && def.by === 'service') matcher += `,service="${opts.service}"`;
    const fromS = Math.floor(Date.parse(opts.from) / 1000);
    const toS = Math.floor(Date.parse(opts.to) / 1000);
    if (!(toS > fromS) || toS - fromS > 30 * 86_400) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'Range must be between 1 second and 30 days');
    }
    const step = Math.max(15, Math.ceil((toS - fromS) / MAX_POINTS));
    const params = new URLSearchParams({
      query: def.q.replaceAll('$s', matcher),
      start: String(fromS),
      end: String(toS),
      step: String(step),
      timeout: '3s',
    });
    try {
      const res = await fetch(`${base.replace(/\/+$/, '')}/api/v1/query_range?${params}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return unavailable(`The metrics store answered ${res.status}`);
      const body = (await res.json()) as {
        data?: { result?: Array<{ metric: Record<string, string>; values: Array<[number, string]> }> };
      };
      const series = (body.data?.result ?? []).slice(0, 25).flatMap((r) => {
        const points = r.values
          .map(([t, v]) => [new Date(t * 1000).toISOString(), Number(v)] as [string, number])
          .filter(([, v]) => Number.isFinite(v));
        if (!points.length) return [];
        const values = points.map(([, v]) => v);
        return [{
          label: r.metric[def.by] ?? 'all',
          points,
          min: Math.min(...values),
          max: Math.max(...values),
          last: values[values.length - 1]!,
          avg: values.reduce((a, b) => a + b, 0) / values.length,
        }];
      });
      return series.length
        ? { metric, unit: def.unit, available: true, series }
        : unavailable('No samples in this range');
    } catch {
      return unavailable('The metrics store did not answer in time');
    }
  }
}
