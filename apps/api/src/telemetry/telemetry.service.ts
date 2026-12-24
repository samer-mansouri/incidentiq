import { HttpStatus, Injectable } from '@nestjs/common';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { decodeCursor, encodeCursor } from '../common/cursor';
import { DatabaseService } from '../database/database.service';
import { redactTelemetryPayload } from './redact';

export interface CanonicalTelemetryEvent {
  schema_version: 1;
  event_id: string;
  event_time: string;
  observed_time: string;
  service: string;
  environment: 'simulation' | 'staging' | 'development' | 'test';
  service_version?: string;
  severity: 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
  message: string;
  trace_id?: string;
  span_id?: string;
  request_id?: string;
  attributes?: Record<string, string | number | boolean | null>;
}

export interface TelemetryEventRecord {
  id: string;
  project_id: string;
  batch_id: string | null;
  event_id: string;
  service_id: string | null;
  service_slug: string;
  environment: string;
  service_version: string | null;
  event_time: string;
  observed_time: string;
  severity: string;
  message: string;
  trace_id: string | null;
  span_id: string | null;
  request_id: string | null;
  attributes: Record<string, unknown>;
  created_at: string;
}

export interface IngestBatchResult {
  batch_id: string;
  status: 'accepted' | 'partial' | 'quarantined';
  accepted_count: number;
  rejected_count: number;
  deduplicated_count: number;
}

export interface LogSearchFilters {
  environment?: string;
  service?: string;
  severity?: string;
  from?: string;
  to?: string;
  q?: string;
  traceId?: string;
  limit?: number;
  cursor?: string;
}

export interface TraceCorrelationResult {
  trace_id: string;
  project_id: string;
  events: TelemetryEventRecord[];
  services: string[];
}

const VALID_SEVERITIES = new Set([
  'TRACE',
  'DEBUG',
  'INFO',
  'WARN',
  'ERROR',
  'FATAL',
]);

const VALID_ENVIRONMENTS = new Set([
  'simulation',
  'staging',
  'development',
  'test',
]);

const TRACE_ID_RE = /^[a-f0-9]{32}$/;

function locateContractsDir(): string {
  if (process.env.CONTRACTS_DIR) {
    return process.env.CONTRACTS_DIR;
  }
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'packages', 'contracts');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Could not locate packages/contracts directory');
}

const contractsDir = locateContractsDir();
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const telemetryEventSchema = JSON.parse(
  fs.readFileSync(
    path.join(contractsDir, 'schemas', 'telemetry-event.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

const queueEventEnvelopeSchema = JSON.parse(
  fs.readFileSync(
    path.join(contractsDir, 'schemas', 'queue-event-envelope.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

const validateTelemetryEvent =
  ajv.compile<CanonicalTelemetryEvent>(telemetryEventSchema);
const validateQueueEventEnvelope = ajv.compile(queueEventEnvelopeSchema);

@Injectable()
export class TelemetryService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async ingestBatch(
    projectId: string,
    ingestionKeyId: string,
    rawBody: unknown,
    declaredBytes?: number,
  ): Promise<IngestBatchResult> {
    const maxEvents = Number(process.env.INGESTION_MAX_BATCH_EVENTS ?? 500);
    const maxBytes = Number(process.env.INGESTION_MAX_BATCH_BYTES ?? 1048576);

    if (declaredBytes !== undefined && declaredBytes > maxBytes) {
      throw new ApiException(
        HttpStatus.PAYLOAD_TOO_LARGE,
        'PAYLOAD_TOO_LARGE',
        `Batch payload exceeds maximum size of ${maxBytes} bytes`,
      );
    }

    const serializedSize = Buffer.byteLength(
      JSON.stringify(rawBody ?? null),
      'utf8',
    );
    if (serializedSize > maxBytes) {
      throw new ApiException(
        HttpStatus.PAYLOAD_TOO_LARGE,
        'PAYLOAD_TOO_LARGE',
        `Batch payload exceeds maximum size of ${maxBytes} bytes`,
      );
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Request body must be a JSON object',
      );
    }

    const body = rawBody as Record<string, unknown>;
    if (body.schema_version !== 1) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'schema_version must equal 1',
      );
    }

    if (!Array.isArray(body.events) || body.events.length === 0) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'events must be a non-empty array',
      );
    }

    if (body.events.length > maxEvents) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'BATCH_LIMIT_EXCEEDED',
        `Batch cannot exceed ${maxEvents} events`,
        { max_events: maxEvents, received: body.events.length },
      );
    }

    const events = body.events;

    return this.db.withTransaction(async (client) => {
      const batchRes = await client.query<{ id: string }>(
        `INSERT INTO platform.ingestion_batches
           (project_id, status, accepted_count, rejected_count, source)
         VALUES ($1, 'accepted', 0, 0, 'canonical_api')
         RETURNING id`,
        [projectId],
      );
      const batchId = batchRes.rows[0]!.id;

      const serviceCache = new Map<string, string | null>();
      const insertedEventIds: string[] = [];
      let acceptedCount = 0;
      let rejectedCount = 0;
      let deduplicatedCount = 0;

      for (const rawEvent of events) {
        const redacted = redactTelemetryPayload(rawEvent);

        if (!validateTelemetryEvent(redacted)) {
          const reason = (validateTelemetryEvent.errors ?? [])
            .map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`)
            .join('; ')
            .slice(0, 512);
          await client.query(
            `INSERT INTO platform.quarantined_events
               (project_id, batch_id, reason, redacted_payload)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [
              projectId,
              batchId,
              reason || 'Schema validation failed',
              JSON.stringify(redacted ?? {}),
            ],
          );
          rejectedCount++;
          continue;
        }

        const evt = redacted;
        const serviceKey = `${evt.service}::${evt.environment}`;
        let serviceId = serviceCache.get(serviceKey);
        if (serviceId === undefined) {
          const svcRes = await client.query<{ id: string }>(
            `SELECT id
             FROM platform.services
             WHERE project_id = $1 AND slug = $2 AND environment = $3
             LIMIT 1`,
            [projectId, evt.service, evt.environment],
          );
          serviceId = svcRes.rows[0]?.id ?? null;
          serviceCache.set(serviceKey, serviceId);
        }

        const insertRes = await client.query<{ event_id: string }>(
          `INSERT INTO platform.telemetry_events
             (project_id, batch_id, event_id, service_id, service_slug, environment,
              service_version, event_time, observed_time, severity, message,
              trace_id, span_id, request_id, attributes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz,
                   $10, $11, $12, $13, $14, $15::jsonb)
           ON CONFLICT (project_id, event_id) DO NOTHING
           RETURNING event_id`,
          [
            projectId,
            batchId,
            evt.event_id,
            serviceId,
            evt.service,
            evt.environment,
            evt.service_version ?? null,
            evt.event_time,
            evt.observed_time,
            evt.severity,
            evt.message,
            evt.trace_id ?? null,
            evt.span_id ?? null,
            evt.request_id ?? null,
            JSON.stringify(evt.attributes ?? {}),
          ],
        );

        if (insertRes.rows[0]) {
          insertedEventIds.push(insertRes.rows[0].event_id);
        } else {
          deduplicatedCount++;
        }
        acceptedCount++;
      }

      const finalStatus: 'accepted' | 'partial' | 'quarantined' =
        rejectedCount === 0
          ? 'accepted'
          : acceptedCount > 0
            ? 'partial'
            : 'quarantined';

      await client.query(
        `UPDATE platform.ingestion_batches
         SET status = $1, accepted_count = $2, rejected_count = $3
         WHERE id = $4`,
        [finalStatus, acceptedCount, rejectedCount, batchId],
      );

      if (insertedEventIds.length > 0) {
        const envelope = {
          event_id: randomUUID(),
          event_type: 'telemetry.normalize',
          schema_version: 1,
          occurred_at: new Date().toISOString(),
          project_id: projectId,
          correlation_id: batchId,
          causation_id: null,
          producer: 'api.telemetry',
          payload_ref: null,
          payload: {
            batch_id: batchId,
            event_ids: insertedEventIds,
            accepted_count: acceptedCount,
            rejected_count: rejectedCount,
            deduplicated_count: deduplicatedCount,
            source: 'canonical_api',
          },
        };

        if (!validateQueueEventEnvelope(envelope)) {
          throw new ApiException(
            HttpStatus.INTERNAL_SERVER_ERROR,
            'CONTRACT_ERROR',
            'Outbox event envelope failed schema validation',
          );
        }

        await client.query(
          `INSERT INTO platform.outbox
             (event_type, project_id, correlation_id, payload)
           VALUES ($1, $2, $3, $4::jsonb)`,
          ['telemetry.normalize', projectId, batchId, JSON.stringify(envelope)],
        );
      }

      await this.auditService.recordEvent(
        {
          projectId,
          actorId: ingestionKeyId,
          actorType: 'ingestion_key',
          action: 'telemetry.batch_ingested',
          resourceType: 'ingestion_batch',
          resourceId: batchId,
          metadata: {
            status: finalStatus,
            accepted_count: acceptedCount,
            rejected_count: rejectedCount,
            deduplicated_count: deduplicatedCount,
          },
        },
        client,
      );

      return {
        batch_id: batchId,
        status: finalStatus,
        accepted_count: acceptedCount,
        rejected_count: rejectedCount,
        deduplicated_count: deduplicatedCount,
      };
    });
  }

  async searchLogs(
    projectId: string,
    filters: LogSearchFilters,
  ): Promise<{
    items: TelemetryEventRecord[];
    next_cursor: string | null;
    has_more: boolean;
  }> {
    const safeLimit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const params: unknown[] = [projectId];
    const clauses: string[] = ['project_id = $1'];

    if (filters.environment) {
      if (!VALID_ENVIRONMENTS.has(filters.environment)) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Invalid environment filter',
        );
      }
      params.push(filters.environment);
      clauses.push(`environment = $${params.length}`);
    }

    if (filters.service) {
      params.push(filters.service);
      clauses.push(`service_slug = $${params.length}`);
    }

    if (filters.severity) {
      const severities = filters.severity
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      for (const sev of severities) {
        if (!VALID_SEVERITIES.has(sev)) {
          throw new ApiException(
            HttpStatus.BAD_REQUEST,
            'VALIDATION_ERROR',
            `Invalid severity filter: ${sev}`,
          );
        }
      }
      if (severities.length > 0) {
        params.push(severities);
        clauses.push(`severity = ANY($${params.length})`);
      }
    }

    if (filters.from) {
      const parsed = new Date(filters.from);
      if (Number.isNaN(parsed.getTime())) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Invalid from timestamp',
        );
      }
      params.push(parsed.toISOString());
      clauses.push(`event_time >= $${params.length}::timestamptz`);
    }

    if (filters.to) {
      const parsed = new Date(filters.to);
      if (Number.isNaN(parsed.getTime())) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Invalid to timestamp',
        );
      }
      params.push(parsed.toISOString());
      clauses.push(`event_time <= $${params.length}::timestamptz`);
    }

    if (filters.traceId) {
      if (!TRACE_ID_RE.test(filters.traceId)) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Invalid trace_id format',
        );
      }
      params.push(filters.traceId);
      clauses.push(`trace_id = $${params.length}`);
    }

    if (filters.q && filters.q.trim()) {
      params.push(filters.q.trim());
      clauses.push(
        `to_tsvector('english', message) @@ plainto_tsquery('english', $${params.length})`,
      );
    }

    if (filters.cursor) {
      const decoded = decodeCursor(filters.cursor);
      if (!decoded) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Invalid cursor parameter',
        );
      }
      params.push(decoded.ts, decoded.id);
      clauses.push(
        `(event_time, event_id) < ($${params.length - 1}::timestamptz, $${params.length})`,
      );
    }

    params.push(safeLimit + 1);
    const sql = `SELECT id, project_id, batch_id, event_id, service_id, service_slug, environment,
                        service_version, event_time, observed_time, severity, message,
                        trace_id, span_id, request_id, attributes, created_at
                 FROM platform.telemetry_events
                 WHERE ${clauses.join(' AND ')}
                 ORDER BY event_time DESC, event_id DESC
                 LIMIT $${params.length}`;

    const res = await this.db.query<TelemetryEventRecord>(sql, params);
    const hasMore = res.rows.length > safeLimit;
    const rows = hasMore ? res.rows.slice(0, safeLimit) : res.rows;
    const items = rows.map((row) => this.serializeEvent(row));
    const last = items[items.length - 1];

    return {
      items,
      next_cursor:
        hasMore && last
          ? encodeCursor({ ts: last.event_time, id: last.event_id })
          : null,
      has_more: hasMore,
    };
  }

  async getTrace(
    projectId: string,
    traceId: string,
  ): Promise<TraceCorrelationResult> {
    if (!TRACE_ID_RE.test(traceId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid traceId format (expected 32 lowercase hex chars)',
      );
    }

    const res = await this.db.query<TelemetryEventRecord>(
      `SELECT id, project_id, batch_id, event_id, service_id, service_slug, environment,
              service_version, event_time, observed_time, severity, message,
              trace_id, span_id, request_id, attributes, created_at
       FROM platform.telemetry_events
       WHERE project_id = $1 AND trace_id = $2
       ORDER BY event_time ASC, event_id ASC`,
      [projectId, traceId],
    );

    const events = res.rows.map((row) => this.serializeEvent(row));
    const services = Array.from(new Set(events.map((e) => e.service_slug)));

    return {
      trace_id: traceId,
      project_id: projectId,
      events,
      services,
    };
  }

  private serializeEvent(row: TelemetryEventRecord): TelemetryEventRecord {
    return {
      ...row,
      event_time: new Date(row.event_time).toISOString(),
      observed_time: new Date(row.observed_time).toISOString(),
      created_at: new Date(row.created_at).toISOString(),
    };
  }
}
