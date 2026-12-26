import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import { assertContract } from '../common/schemas';
import { DatabaseService } from '../database/database.service';
import { redactText, redactUnknown } from './redact';

export interface SpanRow {
  trace_id: string; span_id: string; parent_span_id: string | null; service_slug: string; environment: string;
  service_version: string | null; operation: string; kind: string; start_time: string | Date; duration_ms: number;
  status: string; http_status: number | null; peer_service: string | null; peer_kind: string | null;
  attributes: Record<string, unknown>;
}

export const SPAN_COLUMNS = `trace_id, span_id, parent_span_id, service_slug, environment, service_version, operation, kind,
  start_time, duration_ms, status, http_status, peer_service, peer_kind, attributes`;

@Injectable()
export class SpansService {
  constructor(private readonly db: DatabaseService) {}

  async ingest(projectId: string, body: unknown) {
    const { spans } = assertContract<{ spans: Array<Record<string, unknown>> }>('span-batch', body);
    const rows = spans.map((s) => ({
      ...s,
      operation: redactText(String(s.operation)).split('?')[0],
      attributes: redactUnknown(s.attributes ?? {}),
    }));
    const res = await this.db.query(
      `INSERT INTO platform.trace_spans
         (project_id, trace_id, span_id, parent_span_id, service_slug, environment, service_version, operation, kind,
          start_time, duration_ms, status, http_status, peer_service, peer_kind, attributes)
       SELECT $1, s.trace_id, s.span_id, s.parent_span_id, s.service, s.environment, s.service_version, s.operation, s.kind,
              s.start_time, s.duration_ms, s.status, s.http_status, s.peer_service, s.peer_kind, COALESCE(s.attributes, '{}'::jsonb)
       FROM jsonb_to_recordset($2::jsonb) AS s(
         trace_id text, span_id text, parent_span_id text, service text, environment text, service_version text,
         operation text, kind text, start_time timestamptz, duration_ms float8, status text, http_status int,
         peer_service text, peer_kind text, attributes jsonb)
       ON CONFLICT DO NOTHING RETURNING span_id`,
      [projectId, JSON.stringify(rows)],
    );
    return { accepted_count: spans.length, deduplicated_count: spans.length - res.rows.length };
  }

  async getTrace(projectId: string, traceId: string) {
    if (!/^[a-f0-9]{32}$/.test(traceId)) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'trace id must be 32 hexadecimal characters');
    }
    const res = await this.db.query<SpanRow & Record<string, unknown>>(
      `SELECT ${SPAN_COLUMNS} FROM platform.trace_spans
       WHERE project_id = $1 AND trace_id = $2 ORDER BY start_time, span_id LIMIT 500`,
      [projectId, traceId],
    );
    return { trace_id: traceId, spans: res.rows };
  }

  /** One row per trace, newest first, optionally limited to failing or slow traces. */
  async searchTraces(
    projectId: string,
    f: { from: string; to: string; service?: string; errorsOnly?: boolean; minDurationMs?: number; limit?: number },
  ) {
    const res = await this.db.query(
      `SELECT trace_id, min(start_time) AS started_at,
              max(duration_ms) AS duration_ms, count(*)::int AS spans,
              count(*) FILTER (WHERE status = 'error')::int AS error_spans,
              array_agg(DISTINCT service_slug) AS services,
              (array_agg(operation ORDER BY start_time))[1] AS operation
       FROM platform.trace_spans
       WHERE project_id = $1 AND start_time >= $2::timestamptz AND start_time <= $3::timestamptz
       GROUP BY trace_id
       HAVING ($4::text IS NULL OR bool_or(service_slug = $4))
          AND (NOT $5::boolean OR bool_or(status = 'error'))
          AND max(duration_ms) >= $6::float8
       ORDER BY min(start_time) DESC LIMIT $7`,
      [projectId, f.from, f.to, f.service ?? null, f.errorsOnly ?? false, f.minDurationMs ?? 0, Math.min(Math.max(f.limit ?? 25, 1), 100)],
    );
    return { items: res.rows };
  }
}
