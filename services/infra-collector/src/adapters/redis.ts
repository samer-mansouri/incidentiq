import {
  asNumber,
  asString,
  buildEvent,
  isRecord,
  nowIso,
  resolveService,
  stableEventKey,
} from '../redact.js';
import type { AdapterContext, InfraEvent } from '../types.js';

function parseRedisInfo(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const idx = trimmed.indexOf(':');
    if (idx <= 0) {
      continue;
    }
    map[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return map;
}

export function normalizeRedisInfo(infoText: string, ctx: AdapterContext): InfraEvent[] {
  const metrics = parseRedisInfo(infoText);
  const events: InfraEvent[] = [];
  const observed = nowIso(ctx);
  const host = ctx.host ?? 'redis';
  const service = resolveService(ctx, host, 'redis');

  const evicted = asNumber(metrics.evicted_keys) ?? 0;
  if (evicted > 0) {
    events.push(
      buildEvent(
        {
          event_key: stableEventKey(['redis', host, 'evicted_keys']),
          source_type: 'redis',
          service,
          host,
          resource_kind: 'redis',
          resource_name: host,
          event_time: observed,
          observed_time: observed,
          severity: 'warning',
          category: 'resource',
          operation: 'evictions',
          message: `Redis reported ${evicted} evicted keys`,
          attributes: { evicted_keys: evicted },
        },
        ctx,
      ),
    );
  }

  const rejected = asNumber(metrics.rejected_connections) ?? 0;
  if (rejected > 0) {
    events.push(
      buildEvent(
        {
          event_key: stableEventKey(['redis', host, 'rejected_connections']),
          source_type: 'redis',
          service,
          host,
          resource_kind: 'redis',
          resource_name: host,
          event_time: observed,
          observed_time: observed,
          severity: 'error',
          category: 'resource',
          operation: 'rejected_connections',
          message: `Redis rejected ${rejected} client connections`,
          attributes: { rejected_connections: rejected },
        },
        ctx,
      ),
    );
  }

  const usedMemory = asNumber(metrics.used_memory);
  const maxMemory = asNumber(metrics.maxmemory);
  if (usedMemory !== null && maxMemory !== null && maxMemory > 0) {
    const ratio = usedMemory / maxMemory;
    if (ratio >= 0.9) {
      const pct = Math.round(ratio * 1000) / 10;
      events.push(
        buildEvent(
          {
            event_key: stableEventKey(['redis', host, 'memory_high']),
            source_type: 'redis',
            service,
            host,
            resource_kind: 'redis',
            resource_name: host,
            event_time: observed,
            observed_time: observed,
            severity: ratio >= 0.97 ? 'critical' : 'warning',
            category: 'resource',
            operation: 'memory_high',
            message: `Redis memory utilization at ${pct}% of maxmemory`,
            attributes: {
              used_memory_bytes: usedMemory,
              maxmemory_bytes: maxMemory,
              memory_percent: pct,
            },
          },
          ctx,
        ),
      );
    }
  }

  const linkStatus = (metrics.master_link_status ?? '').toLowerCase();
  if (linkStatus === 'down') {
    events.push(
      buildEvent(
        {
          event_key: stableEventKey(['redis', host, 'master_link_down']),
          source_type: 'redis',
          service,
          host,
          resource_kind: 'redis',
          resource_name: host,
          event_time: observed,
          observed_time: observed,
          severity: 'error',
          category: 'connectivity',
          operation: 'replication_link_down',
          message: 'Redis replication link to master is down',
          attributes: {
            master_link_status: 'down',
            ...(metrics.role ? { role: metrics.role } : {}),
          },
        },
        ctx,
      ),
    );
  }

  if (metrics.loading === '1') {
    events.push(
      buildEvent(
        {
          event_key: stableEventKey(['redis', host, 'loading']),
          source_type: 'redis',
          service,
          host,
          resource_kind: 'redis',
          resource_name: host,
          event_time: observed,
          observed_time: observed,
          severity: 'warning',
          category: 'health',
          operation: 'loading',
          message: 'Redis is loading dataset into memory',
          attributes: { loading: true },
        },
        ctx,
      ),
    );
  }

  return events;
}

export function normalizeRedisLogLine(line: string, ctx: AdapterContext): InfraEvent[] {
  const trimmed = line.trim();
  if (!trimmed) {
    return [];
  }
  const observed = nowIso(ctx);
  const host = ctx.host ?? 'redis';
  const service = resolveService(ctx, host, 'redis');

  if (/OOM command not allowed/i.test(trimmed)) {
    return [
      buildEvent(
        {
          event_key: stableEventKey(['redis', host, 'oom_command_rejected']),
          source_type: 'redis',
          service,
          host,
          resource_kind: 'redis',
          resource_name: host,
          event_time: observed,
          observed_time: observed,
          severity: 'critical',
          category: 'resource',
          operation: 'oom_command_not_allowed',
          message: trimmed,
        },
        ctx,
      ),
    ];
  }

  if (/connection reset/i.test(trimmed)) {
    return [
      buildEvent(
        {
          event_key: stableEventKey(['redis', host, 'connection_reset']),
          source_type: 'redis',
          service,
          host,
          resource_kind: 'redis',
          resource_name: host,
          event_time: observed,
          observed_time: observed,
          severity: 'warning',
          category: 'connectivity',
          operation: 'connection_reset',
          message: trimmed,
        },
        ctx,
      ),
    ];
  }

  return [];
}

export function normalizeRedis(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  if (typeof raw === 'string') {
    if (raw.includes('used_memory:') || raw.includes('evicted_keys:') || raw.includes('# Memory')) {
      return normalizeRedisInfo(raw, ctx);
    }
    return raw.split(/\r?\n/).flatMap((line) => normalizeRedisLogLine(line, ctx));
  }
  if (isRecord(raw)) {
    const info = asString(raw.info);
    if (info) {
      return normalizeRedisInfo(info, ctx);
    }
    const log = asString(raw.log) ?? asString(raw.message);
    if (log) {
      return normalizeRedisLogLine(log, ctx);
    }
  }
  return [];
}
