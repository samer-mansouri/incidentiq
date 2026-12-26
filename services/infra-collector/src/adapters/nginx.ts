import {
  asNumber,
  asString,
  buildEvent,
  isRecord,
  nowIso,
  parseJsonLines,
  resolveService,
  stableEventKey,
  stripUrlQuery,
  toIso,
} from '../redact.js';
import type { AdapterContext, InfraEvent, Severity } from '../types.js';

const WINDOW_MS = 30_000;

// Matches IPv4/IPv6 client annotations in nginx error logs
const CLIENT_ADDR_PATTERN = /,?\s*client:\s*[0-9a-fA-F.:]+/gi;
const REQUEST_URL_PATTERN = /(request:\s*"[A-Z]+\s+)([^"\s?]+)(?:\?[^"\s]*)?(\s+HTTP\/[^"]*")/gi;
const UPSTREAM_QUERY_PATTERN = /(upstream:\s*"[^"\s?]+)(?:\?[^"\s]*)?(")/gi;

const ERROR_PATTERNS: Array<{
  pattern: RegExp;
  operation: string;
  severity: Severity;
  summary: string;
}> = [
  {
    pattern: /upstream timed out/i,
    operation: 'upstream_timeout',
    severity: 'error',
    summary: 'Nginx upstream timed out',
  },
  {
    pattern: /connect\(\) failed/i,
    operation: 'upstream_connect_failed',
    severity: 'error',
    summary: 'Nginx upstream connect() failed',
  },
  {
    pattern: /no live upstreams/i,
    operation: 'no_live_upstreams',
    severity: 'critical',
    summary: 'Nginx has no live upstreams',
  },
];

function sanitizeNginxErrorMessage(line: string): string {
  return line
    .replace(CLIENT_ADDR_PATTERN, '')
    .replace(REQUEST_URL_PATTERN, '$1$2$3')
    .replace(UPSTREAM_QUERY_PATTERN, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeNginxErrorLine(line: string, ctx: AdapterContext): InfraEvent[] {
  const trimmed = line.trim();
  if (!trimmed) {
    return [];
  }

  let matched: (typeof ERROR_PATTERNS)[number] | undefined;
  for (const candidate of ERROR_PATTERNS) {
    if (candidate.pattern.test(trimmed)) {
      matched = candidate;
      break;
    }
  }
  if (!matched) {
    return [];
  }

  const tsMatch = /^(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})/.exec(trimmed);
  const rawTs = tsMatch ? `${tsMatch[1]!.replace(/\//g, '-').replace(' ', 'T')}Z` : undefined;
  const observed = nowIso(ctx);
  const eventTime = toIso(rawTs, observed);

  const serverMatch = /server:\s*([^\s,]+)/i.exec(trimmed);
  const upstreamMatch = /upstream:\s*"?([^"\s,]+)"?/i.exec(trimmed);
  const host = serverMatch?.[1] ?? ctx.host ?? null;
  const upstreamRaw = upstreamMatch?.[1] ? stripUrlQuery(upstreamMatch[1]) : null;
  const cleanedMessage = sanitizeNginxErrorMessage(trimmed);
  const service = resolveService(ctx, host, 'nginx');

  return [
    buildEvent(
      {
        event_key: stableEventKey(['nginx', host ?? '', matched.operation, upstreamRaw ?? '']),
        source_type: 'nginx',
        service,
        host,
        resource_kind: 'upstream',
        resource_name: upstreamRaw ?? host,
        event_time: eventTime,
        observed_time: observed,
        severity: matched.severity,
        category: 'connectivity',
        operation: matched.operation,
        message: `${matched.summary}: ${cleanedMessage}`,
        attributes: {
          ...(upstreamRaw ? { upstream: upstreamRaw } : {}),
        },
      },
      ctx,
    ),
  ];
}

interface AccessWindowBucket {
  service: string | null;
  host: string | null;
  windowStartMs: number;
  total: number;
  errors5xx: number;
  samplePath: string | null;
}

export class NginxAccessAggregator {
  private readonly buckets = new Map<string, AccessWindowBucket>();

  add(record: Record<string, unknown>, ctx: AdapterContext): InfraEvent[] {
    const status = asNumber(record.status);
    if (status === null) {
      return [];
    }
    const observed = nowIso(ctx);
    const tsIso = toIso(record.time_local ?? record.time_iso8601 ?? record.timestamp, observed);
    const tsMs = Date.parse(tsIso);
    const windowStartMs = Math.floor(tsMs / WINDOW_MS) * WINDOW_MS;
    const host = asString(record.host) ?? asString(record.server_name) ?? ctx.host ?? null;
    const service = resolveService(ctx, asString(record.service), asString(record.upstream), host, 'nginx');
    const rawUri = asString(record.request_uri) ?? asString(record.uri) ?? asString(record.path);
    const cleanPath = rawUri ? stripUrlQuery(rawUri) : null;

    const bucketKey = `${service ?? 'nginx'}:${host ?? ''}:${windowStartMs}`;
    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        service,
        host,
        windowStartMs,
        total: 0,
        errors5xx: 0,
        samplePath: null,
      };
      this.buckets.set(bucketKey, bucket);
    }
    bucket.total += 1;
    if (status >= 500 && status < 600) {
      bucket.errors5xx += 1;
      if (!bucket.samplePath && cleanPath) {
        bucket.samplePath = cleanPath;
      }
    }
    return [];
  }

  flush(ctx: AdapterContext, nowMs?: number): InfraEvent[] {
    const cutoff = nowMs === undefined ? Infinity : nowMs - WINDOW_MS;
    const events: InfraEvent[] = [];
    for (const [key, bucket] of this.buckets) {
      if (bucket.windowStartMs > cutoff) {
        continue;
      }
      this.buckets.delete(key);
      if (bucket.errors5xx === 0 || bucket.total === 0) {
        continue;
      }
      const ratio = bucket.errors5xx / bucket.total;
      const pct = Math.round(ratio * 1000) / 10;
      const windowIso = new Date(bucket.windowStartMs).toISOString();
      const observed = nowIso(ctx);
      const severity: Severity = ratio >= 0.25 ? 'critical' : ratio >= 0.05 ? 'error' : 'warning';

      events.push(
        buildEvent(
          {
            event_key: stableEventKey([
              'nginx',
              bucket.host ?? '',
              bucket.service ?? 'nginx',
              'http_5xx_ratio',
              bucket.windowStartMs,
            ]),
            source_type: 'nginx',
            service: bucket.service,
            host: bucket.host,
            resource_kind: 'http_window',
            resource_name: bucket.samplePath ?? bucket.host ?? 'nginx',
            event_time: windowIso,
            observed_time: observed,
            severity,
            category: 'health',
            operation: 'http_5xx_ratio',
            message: `Nginx 5xx rate ${pct}% (${bucket.errors5xx}/${bucket.total}) in 30s window${bucket.samplePath ? ` (sample path ${bucket.samplePath})` : ''}`,
            attributes: {
              window_seconds: 30,
              total_requests: bucket.total,
              error_5xx_count: bucket.errors5xx,
              error_5xx_ratio: Math.round(ratio * 10000) / 10000,
              ...(bucket.samplePath ? { sample_path: bucket.samplePath } : {}),
            },
          },
          ctx,
        ),
      );
    }
    return events;
  }
}

export function ingestNginxChunk(
  rawText: string,
  ctx: AdapterContext,
  aggregator: NginxAccessAggregator,
  nowMs?: number,
): InfraEvent[] {
  const events: InfraEvent[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          if (asString(parsed.error) || asString(parsed.message)) {
            const msg = asString(parsed.error) ?? asString(parsed.message) ?? '';
            events.push(...normalizeNginxErrorLine(msg, ctx));
          } else {
            aggregator.add(parsed, ctx);
          }
        }
        continue;
      } catch {
        // Fall through to error log parsing
      }
    }
    events.push(...normalizeNginxErrorLine(trimmed, ctx));
  }
  events.push(...aggregator.flush(ctx, nowMs));
  return events;
}

export function normalizeNginx(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  const aggregator = new NginxAccessAggregator();

  if (typeof raw === 'string') {
    return ingestNginxChunk(raw, ctx, aggregator);
  }

  const events: InfraEvent[] = [];
  const records = parseJsonLines(raw);
  for (const rec of records) {
    if (asNumber(rec.status) !== null) {
      aggregator.add(rec, ctx);
    } else {
      const msg = asString(rec.message) ?? asString(rec.error) ?? '';
      if (msg) {
        events.push(...normalizeNginxErrorLine(msg, ctx));
      }
    }
  }
  events.push(...aggregator.flush(ctx));
  return events;
}
