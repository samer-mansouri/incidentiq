import {
  asNumber,
  asString,
  buildEvent,
  hashShort,
  isRecord,
  nowIso,
  resolveService,
  stableEventKey,
  stripSqlLiterals,
  toIso,
} from '../redact.js';
import type { AdapterContext, InfraCategory, InfraEvent, Severity } from '../types.js';

const DEFAULT_SLOW_QUERY_MS = 1000;

interface PgClassification {
  operation: string;
  severity: Severity;
  category: InfraCategory;
  sqlstate?: string;
}

function classifyPgRecord(
  level: string,
  sqlstate: string | null,
  message: string,
  slowQueryMs: number,
): { classification: PgClassification; durationMs?: number } | null {
  const lower = message.toLowerCase();
  const upperLevel = level.toUpperCase();

  if (sqlstate === '40P01' || lower.includes('deadlock detected')) {
    return {
      classification: {
        operation: 'deadlock_detected',
        severity: 'error',
        category: 'resource',
        sqlstate: '40P01',
      },
    };
  }
  if (sqlstate === '53300' || lower.includes('too many connections')) {
    return {
      classification: {
        operation: 'too_many_connections',
        severity: 'critical',
        category: 'resource',
        sqlstate: '53300',
      },
    };
  }
  if (sqlstate === '57014' || lower.includes('canceling statement due to statement timeout') || lower.includes('canceling statement due to timeout')) {
    return {
      classification: {
        operation: 'statement_timeout',
        severity: 'warning',
        category: 'resource',
        sqlstate: '57014',
      },
    };
  }

  const durationMatch = /duration:\s*(\d+(?:\.\d+)?)\s*ms/i.exec(message);
  if (durationMatch) {
    const durationMs = Number(durationMatch[1]);
    if (Number.isFinite(durationMs) && durationMs >= slowQueryMs) {
      return {
        classification: {
          operation: 'slow_statement',
          severity: durationMs >= slowQueryMs * 5 ? 'error' : 'warning',
          category: 'resource',
          ...(sqlstate ? { sqlstate } : {}),
        },
        durationMs,
      };
    }
    return null;
  }

  if (lower.includes('connection refused') || lower.includes('connection reset') || lower.includes('terminating connection')) {
    return {
      classification: {
        operation: 'connection_terminated',
        severity: upperLevel === 'FATAL' || upperLevel === 'PANIC' ? 'critical' : 'error',
        category: 'connectivity',
        ...(sqlstate ? { sqlstate } : {}),
      },
    };
  }

  if (upperLevel === 'PANIC') {
    return {
      classification: {
        operation: 'pg_panic',
        severity: 'critical',
        category: 'health',
        ...(sqlstate ? { sqlstate } : {}),
      },
    };
  }
  if (upperLevel === 'FATAL') {
    return {
      classification: {
        operation: 'pg_fatal',
        severity: 'critical',
        category: 'health',
        ...(sqlstate ? { sqlstate } : {}),
      },
    };
  }

  return null;
}

function normalizePgObject(obj: Record<string, unknown>, ctx: AdapterContext): InfraEvent[] {
  const level = asString(obj.error_severity) ?? asString(obj.level) ?? 'LOG';
  const sqlstate = asString(obj.state_code) ?? asString(obj.sqlstate);
  const rawMessage = asString(obj.message);
  if (!rawMessage) {
    return [];
  }
  const slowThreshold = ctx.slowQueryMs ?? DEFAULT_SLOW_QUERY_MS;
  const result = classifyPgRecord(level, sqlstate, rawMessage, slowThreshold);
  if (!result) {
    return [];
  }

  const sanitizedMsg = stripSqlLiterals(rawMessage);
  const rawQuery = asString(obj.query) ?? asString(obj.statement);
  const sanitizedQuery = rawQuery ? stripSqlLiterals(rawQuery) : null;
  const dbname = asString(obj.dbname) ?? asString(obj.database_name);
  const applicationName = asString(obj.application_name);
  const observed = nowIso(ctx);
  const eventTime = toIso(obj.timestamp, observed);
  const service = resolveService(ctx, applicationName, dbname, 'postgresql');
  const detail = asString(obj.detail);

  return [
    buildEvent(
      {
        event_key: stableEventKey([
          'postgresql',
          dbname ?? '',
          result.classification.operation,
          result.classification.sqlstate ?? '',
          hashShort(sanitizedMsg),
        ]),
        source_type: 'postgresql',
        service,
        resource_kind: 'database',
        resource_name: dbname ?? 'postgresql',
        event_time: eventTime,
        observed_time: observed,
        severity: result.classification.severity,
        category: result.classification.category,
        operation: result.classification.operation,
        message: detail ? `${sanitizedMsg} (${stripSqlLiterals(detail)})` : sanitizedMsg,
        attributes: {
          pg_severity: level.toUpperCase(),
          ...(result.classification.sqlstate ? { sqlstate: result.classification.sqlstate } : {}),
          ...(dbname ? { database: dbname } : {}),
          ...(result.durationMs !== undefined ? { duration_ms: result.durationMs } : {}),
          ...(sanitizedQuery ? { statement: sanitizedQuery } : {}),
          ...(asNumber(obj.pid) !== null ? { pid: asNumber(obj.pid) } : {}),
        },
      },
      ctx,
    ),
  ];
}

function normalizePgStderrLine(line: string, ctx: AdapterContext): InfraEvent[] {
  const trimmed = line.trim();
  if (!trimmed) {
    return [];
  }
  const tsMatch = /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s+[A-Z0-9:+-]+)?)/.exec(trimmed);
  const severityMatch = /\b(FATAL|PANIC|ERROR|WARNING|LOG):\s*([\s\S]+)$/.exec(trimmed);
  if (!severityMatch) {
    return [];
  }
  const level = severityMatch[1]!;
  const message = severityMatch[2]!.trim();
  const sqlstateMatch = /\b([0-9A-Z]{5})\b/.exec(trimmed);
  const sqlstate =
    sqlstateMatch && ['40P01', '53300', '57014'].includes(sqlstateMatch[1]!) ? sqlstateMatch[1]! : null;

  return normalizePgObject(
    {
      timestamp: tsMatch?.[1],
      error_severity: level,
      state_code: sqlstate,
      message,
    },
    ctx,
  );
}

export function normalizePostgresql(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => normalizePostgresql(item, ctx));
  }
  if (isRecord(raw)) {
    return normalizePgObject(raw, ctx);
  }
  if (typeof raw !== 'string') {
    return [];
  }
  const events: InfraEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          events.push(...normalizePgObject(parsed, ctx));
          continue;
        }
      } catch {
        // Fall through to stderr parser
      }
    }
    events.push(...normalizePgStderrLine(trimmed, ctx));
  }
  return events;
}
