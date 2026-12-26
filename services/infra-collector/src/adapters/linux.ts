import {
  asString,
  buildEvent,
  nowIso,
  parseJsonLines,
  resolveService,
  stableEventKey,
  toIso,
} from '../redact.js';
import type { AdapterContext, InfraCategory, InfraEvent, Severity } from '../types.js';

const DEFAULT_ALLOWED_UNITS = new Set([
  'kernel',
  'docker.service',
  'containerd.service',
  'kubelet.service',
  'nginx.service',
  'postgresql.service',
  'redis.service',
  'redis-server.service',
  'systemd-journald.service',
]);

function classifyLinuxMessage(message: string): {
  operation: string;
  severity: Severity;
  category: InfraCategory;
} | null {
  const lower = message.toLowerCase();
  if (
    lower.includes('oom-killer') ||
    lower.includes('out of memory') ||
    lower.includes('killed process')
  ) {
    return { operation: 'oom_killer', severity: 'critical', category: 'resource' };
  }
  if (lower.includes('no space left on device') || lower.includes('enospc') || lower.includes('disk full')) {
    return { operation: 'disk_full', severity: 'critical', category: 'resource' };
  }
  if (lower.includes('failed with result') || lower.includes('entered failed state') || lower.includes('failed to start')) {
    return { operation: 'service_failed', severity: 'error', category: 'lifecycle' };
  }
  return null;
}

function normalizeJournalEntry(entry: Record<string, unknown>, ctx: AdapterContext): InfraEvent[] {
  // Never read user or command fields (_UID, _GID, _COMM, _CMDLINE, _EXE, USER, etc.)
  const unit = asString(entry._SYSTEMD_UNIT) ?? asString(entry.UNIT) ?? asString(entry._TRANSPORT);
  if (!unit) {
    return [];
  }
  const allowedUnits = ctx.allowedUnits
    ? new Set(ctx.allowedUnits.map((u) => u.toLowerCase()))
    : DEFAULT_ALLOWED_UNITS;
  if (!allowedUnits.has(unit.toLowerCase())) {
    return [];
  }

  const rawMessage = asString(entry.MESSAGE);
  if (!rawMessage) {
    return [];
  }

  const classified = classifyLinuxMessage(rawMessage);
  if (!classified) {
    return [];
  }

  const host = asString(entry._HOSTNAME) ?? ctx.host ?? null;
  const observed = nowIso(ctx);
  const rawMicros = asString(entry.__REALTIME_TIMESTAMP);
  const eventTime = rawMicros && /^\d+$/.test(rawMicros)
    ? toIso(Math.floor(Number(rawMicros) / 1000), observed)
    : observed;
  const service = resolveService(ctx, unit.replace(/\.service$/i, ''), host);

  return [
    buildEvent(
      {
        event_key: stableEventKey(['linux', host ?? '', unit, classified.operation]),
        source_type: 'linux',
        service,
        host,
        resource_kind: 'systemd_unit',
        resource_name: unit,
        event_time: eventTime,
        observed_time: observed,
        severity: classified.severity,
        category: classified.category,
        operation: classified.operation,
        message: `${unit}: ${rawMessage}`,
        attributes: {
          unit,
        },
      },
      ctx,
    ),
  ];
}

export function normalizeLinux(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  const entries = parseJsonLines(raw);
  return entries.flatMap((entry) => normalizeJournalEntry(entry, ctx));
}
