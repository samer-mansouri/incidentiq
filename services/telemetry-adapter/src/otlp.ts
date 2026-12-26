import { createHash } from 'node:crypto';
import {
  type PrimitiveAttribute,
  redactAttributes,
  redactText,
} from './redact.js';

export type TelemetryEnvironment =
  | 'simulation'
  | 'staging'
  | 'development'
  | 'test';

export type TelemetrySeverity =
  | 'TRACE'
  | 'DEBUG'
  | 'INFO'
  | 'WARN'
  | 'ERROR'
  | 'FATAL';

export interface CanonicalTelemetryEvent {
  schema_version: 1;
  event_id: string;
  event_time: string;
  observed_time: string;
  service: string;
  environment: TelemetryEnvironment;
  service_version?: string;
  severity: TelemetrySeverity;
  message: string;
  trace_id?: string;
  span_id?: string;
  request_id?: string;
  attributes?: Record<string, PrimitiveAttribute>;
}

export interface CanonicalTelemetryBatch {
  schema_version: 1;
  events: CanonicalTelemetryEvent[];
}

export interface OtlpAnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  bytesValue?: string;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: OtlpKeyValue[] };
}

export interface OtlpKeyValue {
  key: string;
  value?: OtlpAnyValue;
}

export interface OtlpLogRecord {
  timeUnixNano?: string | number;
  observedTimeUnixNano?: string | number;
  severityNumber?: number;
  severityText?: string;
  body?: OtlpAnyValue;
  attributes?: OtlpKeyValue[];
  traceId?: string;
  spanId?: string;
}

export interface OtlpScopeLogs {
  scope?: { name?: string; version?: string };
  logRecords?: OtlpLogRecord[];
}

export interface OtlpResourceLogs {
  resource?: { attributes?: OtlpKeyValue[] };
  scopeLogs?: OtlpScopeLogs[];
}

export interface OtlpExportLogsRequest {
  resourceLogs?: OtlpResourceLogs[];
}

export type CanonicalSpanKind =
  | 'internal'
  | 'server'
  | 'client'
  | 'producer'
  | 'consumer';

export type CanonicalSpanStatus = 'unset' | 'ok' | 'error';

export type CanonicalPeerKind =
  | 'service'
  | 'database'
  | 'cache'
  | 'queue'
  | 'external';

export interface CanonicalTraceSpan {
  trace_id: string;
  span_id: string;
  parent_span_id?: string | null;
  service: string;
  environment: TelemetryEnvironment;
  service_version?: string;
  operation: string;
  kind: CanonicalSpanKind;
  start_time: string;
  duration_ms: number;
  status: CanonicalSpanStatus;
  http_status?: number | null;
  peer_service?: string | null;
  peer_kind?: CanonicalPeerKind | null;
  attributes?: Record<string, PrimitiveAttribute>;
}

export interface CanonicalSpanBatch {
  schema_version: 1;
  spans: CanonicalTraceSpan[];
}

export interface OtlpSpan {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  kind?: number | string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: OtlpKeyValue[];
  status?: { code?: number | string; message?: string };
}

export interface OtlpScopeSpans {
  scope?: { name?: string; version?: string };
  spans?: OtlpSpan[];
}

export interface OtlpResourceSpans {
  resource?: { attributes?: OtlpKeyValue[] };
  scopeSpans?: OtlpScopeSpans[];
}

export interface OtlpExportTracesRequest {
  resourceSpans?: OtlpResourceSpans[];
}

export interface NamespacedEvents {
  namespace: string | null;
  events: CanonicalTelemetryEvent[];
}

export interface NamespacedSpans {
  namespace: string | null;
  spans: CanonicalTraceSpan[];
}

const VALID_ENVIRONMENTS = new Set<TelemetryEnvironment>([
  'simulation',
  'staging',
  'development',
  'test',
]);

function extractAnyValue(value: OtlpAnyValue | undefined): unknown {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.stringValue === 'string') return value.stringValue;
  if (typeof value.boolValue === 'boolean') return value.boolValue;
  if (value.intValue !== undefined) {
    const num = Number(value.intValue);
    return Number.isSafeInteger(num) ? num : String(value.intValue);
  }
  if (typeof value.doubleValue === 'number') return value.doubleValue;
  if (typeof value.bytesValue === 'string') return value.bytesValue;
  if (value.arrayValue && Array.isArray(value.arrayValue.values)) {
    return value.arrayValue.values.map((v) => extractAnyValue(v));
  }
  if (value.kvlistValue && Array.isArray(value.kvlistValue.values)) {
    const obj: Record<string, unknown> = {};
    for (const kv of value.kvlistValue.values) {
      if (kv && typeof kv.key === 'string') {
        obj[kv.key] = extractAnyValue(kv.value);
      }
    }
    return obj;
  }
  return null;
}

function toPrimitiveAttribute(raw: unknown): PrimitiveAttribute {
  if (
    raw === null ||
    typeof raw === 'string' ||
    typeof raw === 'boolean' ||
    (typeof raw === 'number' && Number.isFinite(raw))
  ) {
    return raw;
  }
  if (raw === undefined) return null;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function keyValuesToRecord(
  kvs: OtlpKeyValue[] | undefined,
): Record<string, PrimitiveAttribute> {
  const record: Record<string, PrimitiveAttribute> = {};
  if (!Array.isArray(kvs)) return record;
  for (const kv of kvs) {
    if (!kv || typeof kv.key !== 'string' || !kv.key) continue;
    record[kv.key] = toPrimitiveAttribute(extractAnyValue(kv.value));
  }
  return record;
}

function nanoToIso(
  nano: string | number | undefined,
  fallbackIso: string,
): string {
  if (nano === undefined || nano === null || nano === '') return fallbackIso;
  try {
    const ns = typeof nano === 'number' ? BigInt(Math.trunc(nano)) : BigInt(nano);
    if (ns <= 0n) return fallbackIso;
    const ms = Number(ns / 1_000_000n);
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return fallbackIso;
    return date.toISOString();
  } catch {
    return fallbackIso;
  }
}

function normalizeServiceSlug(raw: unknown): string {
  const base =
    typeof raw === 'string' && raw.trim().length > 0
      ? raw.trim().toLowerCase()
      : 'unknown-service';
  const cleaned = base.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  const result = cleaned.slice(0, 64);
  return result.length > 0 ? result : 'unknown-service';
}

function normalizeEnvironment(
  raw: unknown,
  defaultEnv: TelemetryEnvironment,
): TelemetryEnvironment {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as TelemetryEnvironment;
    if (VALID_ENVIRONMENTS.has(lower)) return lower;
  }
  return defaultEnv;
}

function normalizeSeverity(
  severityNumber: number | undefined,
  severityText: string | undefined,
): TelemetrySeverity {
  if (typeof severityNumber === 'number' && severityNumber > 0) {
    if (severityNumber <= 4) return 'TRACE';
    if (severityNumber <= 8) return 'DEBUG';
    if (severityNumber <= 12) return 'INFO';
    if (severityNumber <= 16) return 'WARN';
    if (severityNumber <= 20) return 'ERROR';
    return 'FATAL';
  }
  if (typeof severityText === 'string') {
    const upper = severityText.trim().toUpperCase();
    if (upper === 'TRACE') return 'TRACE';
    if (upper === 'DEBUG') return 'DEBUG';
    if (upper === 'INFO' || upper === 'INFORMATION') return 'INFO';
    if (upper === 'WARN' || upper === 'WARNING') return 'WARN';
    if (upper === 'ERROR' || upper === 'ERR') return 'ERROR';
    if (upper === 'FATAL' || upper === 'CRITICAL') return 'FATAL';
  }
  return 'INFO';
}

function decodeHexId(
  raw: string | undefined,
  expectedBytes: number,
): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const hexLen = expectedBytes * 2;
  const hexRe = new RegExp(`^[a-fA-F0-9]{${hexLen}}$`);
  let hex: string | undefined;
  if (hexRe.test(trimmed)) {
    hex = trimmed.toLowerCase();
  } else {
    try {
      const buf = Buffer.from(trimmed, 'base64');
      if (buf.length === expectedBytes) {
        hex = buf.toString('hex');
      }
    } catch {
      return undefined;
    }
  }
  if (!hex || /^0+$/.test(hex)) return undefined;
  return hex;
}

function formatMessage(body: OtlpAnyValue | undefined): string {
  const extracted = extractAnyValue(body);
  let text = '';
  if (typeof extracted === 'string') {
    text = extracted;
  } else if (extracted !== null && extracted !== undefined) {
    try {
      text = JSON.stringify(extracted);
    } catch {
      text = String(extracted);
    }
  }
  const redacted = redactText(text).trim();
  if (!redacted) return '(empty log message)';
  return redacted.slice(0, 4096);
}

export function decodeOtlpLogsByNamespace(
  payload: OtlpExportLogsRequest,
  defaultEnv: TelemetryEnvironment = 'simulation',
  now: Date = new Date(),
): NamespacedEvents[] {
  if (!payload || !Array.isArray(payload.resourceLogs)) {
    return [];
  }

  const nowIso = now.toISOString();
  const grouped = new Map<string, NamespacedEvents>();

  for (const resourceLog of payload.resourceLogs) {
    const resourceAttrs = keyValuesToRecord(resourceLog?.resource?.attributes);
    const rawNamespace = resourceAttrs['service.namespace'];
    const namespace =
      typeof rawNamespace === 'string' && rawNamespace.trim()
        ? rawNamespace.trim()
        : null;
    const groupKey = namespace ?? '__default__';
    let bucket = grouped.get(groupKey);
    if (!bucket) {
      bucket = { namespace, events: [] };
      grouped.set(groupKey, bucket);
    }

    const service = normalizeServiceSlug(resourceAttrs['service.name']);
    const environment = normalizeEnvironment(
      resourceAttrs['deployment.environment'] ??
        resourceAttrs['deployment.environment.name'] ??
        resourceAttrs['environment'],
      defaultEnv,
    );
    const rawVersion = resourceAttrs['service.version'];
    const serviceVersion =
      typeof rawVersion === 'string' && rawVersion.trim()
        ? rawVersion.trim().slice(0, 64)
        : undefined;

    const scopeLogs = Array.isArray(resourceLog?.scopeLogs)
      ? resourceLog.scopeLogs
      : [];

    for (const scopeLog of scopeLogs) {
      const records = Array.isArray(scopeLog?.logRecords)
        ? scopeLog.logRecords
        : [];

      for (let idx = 0; idx < records.length; idx++) {
        const record = records[idx];
        if (!record || typeof record !== 'object') continue;

        const recordAttrs = keyValuesToRecord(record.attributes);
        const eventEnv = normalizeEnvironment(
          recordAttrs['environment'],
          environment,
        );

        const observedTime = nanoToIso(record.observedTimeUnixNano, nowIso);
        const eventTime = nanoToIso(record.timeUnixNano, observedTime);
        const severity = normalizeSeverity(
          record.severityNumber,
          record.severityText,
        );
        const message = formatMessage(record.body);
        const traceId = decodeHexId(record.traceId, 16);
        const spanId = decodeHexId(record.spanId, 8);

        const rawRequestId =
          recordAttrs['request.id'] ??
          recordAttrs['http.request_id'] ??
          recordAttrs['request_id'];
        const requestId =
          typeof rawRequestId === 'string' && rawRequestId.trim()
            ? rawRequestId.trim().slice(0, 128)
            : undefined;

        const rawEventId = recordAttrs['event.id'] ?? recordAttrs['event_id'];
        let eventId: string;
        if (typeof rawEventId === 'string' && rawEventId.trim()) {
          eventId = rawEventId.trim().slice(0, 128);
        } else {
          const digest = createHash('sha256')
            .update(
              JSON.stringify({
                service,
                eventTime,
                traceId: traceId ?? null,
                spanId: spanId ?? null,
                severity,
                message,
                idx,
              }),
            )
            .digest('hex')
            .slice(0, 32);
          eventId = `otlp_${digest}`;
        }

        const mergedAttrs: Record<string, PrimitiveAttribute> = {};
        for (const [k, v] of Object.entries(resourceAttrs)) {
          if (
            k === 'service.name' ||
            k === 'service.version' ||
            k === 'deployment.environment' ||
            k === 'deployment.environment.name'
          ) {
            continue;
          }
          mergedAttrs[k] = v;
        }
        for (const [k, v] of Object.entries(recordAttrs)) {
          if (k === 'event.id' || k === 'event_id') continue;
          mergedAttrs[k] = v;
        }

        const redactedAttrs = redactAttributes(mergedAttrs);
        const limitedAttrs: Record<string, PrimitiveAttribute> = {};
        let propCount = 0;
        for (const [k, v] of Object.entries(redactedAttrs)) {
          if (propCount >= 64) break;
          limitedAttrs[k] = v;
          propCount++;
        }

        const event: CanonicalTelemetryEvent = {
          schema_version: 1,
          event_id: eventId,
          event_time: eventTime,
          observed_time: observedTime,
          service,
          environment: eventEnv,
          severity,
          message,
          ...(serviceVersion ? { service_version: serviceVersion } : {}),
          ...(traceId ? { trace_id: traceId } : {}),
          ...(spanId ? { span_id: spanId } : {}),
          ...(requestId ? { request_id: requestId } : {}),
          ...(propCount > 0 ? { attributes: limitedAttrs } : {}),
        };

        bucket.events.push(event);
      }
    }
  }

  return [...grouped.values()];
}

export function decodeOtlpLogs(
  payload: OtlpExportLogsRequest,
  defaultEnv: TelemetryEnvironment = 'simulation',
  now: Date = new Date(),
): CanonicalTelemetryEvent[] {
  return decodeOtlpLogsByNamespace(payload, defaultEnv, now).flatMap(
    (group) => group.events,
  );
}

const VALID_PEER_KINDS = new Set<CanonicalPeerKind>([
  'service',
  'database',
  'cache',
  'queue',
  'external',
]);

function normalizeSpanKind(raw: number | string | undefined): CanonicalSpanKind {
  if (typeof raw === 'number') {
    if (raw === 2) return 'server';
    if (raw === 3) return 'client';
    if (raw === 4) return 'producer';
    if (raw === 5) return 'consumer';
    return 'internal';
  }
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase().replace(/^SPAN_KIND_/, '');
    if (upper === 'SERVER') return 'server';
    if (upper === 'CLIENT') return 'client';
    if (upper === 'PRODUCER') return 'producer';
    if (upper === 'CONSUMER') return 'consumer';
  }
  return 'internal';
}

function normalizeSpanStatus(
  status: { code?: number | string } | undefined,
): CanonicalSpanStatus {
  const code = status?.code;
  if (code === 1 || code === 'STATUS_CODE_OK' || code === 'OK' || code === 'ok') {
    return 'ok';
  }
  if (
    code === 2 ||
    code === 'STATUS_CODE_ERROR' ||
    code === 'ERROR' ||
    code === 'error'
  ) {
    return 'error';
  }
  return 'unset';
}

function parseNanoBigInt(nano: string | number | undefined): bigint | null {
  if (nano === undefined || nano === null || nano === '') return null;
  try {
    const ns = typeof nano === 'number' ? BigInt(Math.trunc(nano)) : BigInt(nano);
    return ns > 0n ? ns : null;
  } catch {
    return null;
  }
}

export function decodeOtlpTracesByNamespace(
  payload: OtlpExportTracesRequest,
  defaultEnv: TelemetryEnvironment = 'simulation',
  now: Date = new Date(),
): NamespacedSpans[] {
  if (!payload || !Array.isArray(payload.resourceSpans)) {
    return [];
  }

  const nowIso = now.toISOString();
  const grouped = new Map<string, NamespacedSpans>();

  for (const resourceSpan of payload.resourceSpans) {
    const resourceAttrs = keyValuesToRecord(resourceSpan?.resource?.attributes);
    const rawNamespace = resourceAttrs['service.namespace'];
    const namespace =
      typeof rawNamespace === 'string' && rawNamespace.trim()
        ? rawNamespace.trim()
        : null;
    const groupKey = namespace ?? '__default__';
    let bucket = grouped.get(groupKey);
    if (!bucket) {
      bucket = { namespace, spans: [] };
      grouped.set(groupKey, bucket);
    }

    const service = normalizeServiceSlug(resourceAttrs['service.name']);
    const environment = normalizeEnvironment(
      resourceAttrs['deployment.environment'] ??
        resourceAttrs['deployment.environment.name'] ??
        resourceAttrs['environment'],
      defaultEnv,
    );
    const rawVersion = resourceAttrs['service.version'];
    const serviceVersion =
      typeof rawVersion === 'string' && rawVersion.trim()
        ? rawVersion.trim().slice(0, 64)
        : undefined;

    const scopeSpans = Array.isArray(resourceSpan?.scopeSpans)
      ? resourceSpan.scopeSpans
      : [];

    for (const scopeSpan of scopeSpans) {
      const rawSpans = Array.isArray(scopeSpan?.spans) ? scopeSpan.spans : [];

      for (const rawSpan of rawSpans) {
        if (!rawSpan || typeof rawSpan !== 'object') continue;

        const traceId = decodeHexId(rawSpan.traceId, 16);
        const spanId = decodeHexId(rawSpan.spanId, 8);
        if (!traceId || !spanId) continue;

        const parentSpanId = decodeHexId(rawSpan.parentSpanId, 8) ?? null;
        const spanAttrs = keyValuesToRecord(rawSpan.attributes);
        const spanEnv = normalizeEnvironment(spanAttrs['environment'], environment);

        const startNs = parseNanoBigInt(rawSpan.startTimeUnixNano);
        const endNs = parseNanoBigInt(rawSpan.endTimeUnixNano);
        const startTime = nanoToIso(rawSpan.startTimeUnixNano, nowIso);
        let durationMs = 0;
        if (startNs !== null && endNs !== null && endNs >= startNs) {
          durationMs = Number(endNs - startNs) / 1_000_000;
        }

        const rawOp =
          typeof rawSpan.name === 'string' && rawSpan.name.trim()
            ? redactText(rawSpan.name.trim())
            : 'unknown';
        const operation = rawOp.slice(0, 256) || 'unknown';

        const rawHttpStatus =
          spanAttrs['http.response.status_code'] ?? spanAttrs['http.status_code'];
        const httpStatusNum =
          typeof rawHttpStatus === 'number'
            ? rawHttpStatus
            : typeof rawHttpStatus === 'string' && /^\d{3}$/.test(rawHttpStatus)
              ? Number(rawHttpStatus)
              : null;
        const httpStatus =
          httpStatusNum !== null &&
          Number.isInteger(httpStatusNum) &&
          httpStatusNum >= 100 &&
          httpStatusNum <= 599
            ? httpStatusNum
            : null;

        const rawPeerService =
          spanAttrs['peer.service'] ?? spanAttrs['peer_service'];
        const peerService =
          typeof rawPeerService === 'string' && rawPeerService.trim()
            ? redactText(rawPeerService.trim()).slice(0, 64)
            : null;

        const rawPeerKind = spanAttrs['peer.kind'] ?? spanAttrs['peer_kind'];
        let peerKind: CanonicalPeerKind | null = null;
        if (typeof rawPeerKind === 'string') {
          const lower = rawPeerKind.trim().toLowerCase() as CanonicalPeerKind;
          if (VALID_PEER_KINDS.has(lower)) {
            peerKind = lower;
          }
        }
        if (!peerKind) {
          const dbSys = spanAttrs['db.system'];
          if (typeof dbSys === 'string' && dbSys.trim()) {
            const lowerDb = dbSys.trim().toLowerCase();
            peerKind =
              lowerDb === 'redis' || lowerDb === 'memcached'
                ? 'cache'
                : 'database';
          } else if (peerService) {
            peerKind = 'service';
          }
        }

        const mergedAttrs: Record<string, PrimitiveAttribute> = {};
        for (const [k, v] of Object.entries(resourceAttrs)) {
          if (
            k === 'service.name' ||
            k === 'service.version' ||
            k === 'deployment.environment' ||
            k === 'deployment.environment.name'
          ) {
            continue;
          }
          mergedAttrs[k] = v;
        }
        for (const [k, v] of Object.entries(spanAttrs)) {
          mergedAttrs[k] = v;
        }

        const redactedAttrs = redactAttributes(mergedAttrs);
        const limitedAttrs: Record<string, PrimitiveAttribute> = {};
        let propCount = 0;
        for (const [k, v] of Object.entries(redactedAttrs)) {
          if (propCount >= 32) break;
          limitedAttrs[k] = typeof v === 'string' ? v.slice(0, 1024) : v;
          propCount++;
        }

        const span: CanonicalTraceSpan = {
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: parentSpanId,
          service,
          environment: spanEnv,
          ...(serviceVersion ? { service_version: serviceVersion } : {}),
          operation,
          kind: normalizeSpanKind(rawSpan.kind),
          start_time: startTime,
          duration_ms: durationMs,
          status: normalizeSpanStatus(rawSpan.status),
          http_status: httpStatus,
          peer_service: peerService,
          peer_kind: peerKind,
          ...(propCount > 0 ? { attributes: limitedAttrs } : {}),
        };

        bucket.spans.push(span);
      }
    }
  }

  return [...grouped.values()];
}

export function decodeOtlpTraces(
  payload: OtlpExportTracesRequest,
  defaultEnv: TelemetryEnvironment = 'simulation',
  now: Date = new Date(),
): CanonicalTraceSpan[] {
  return decodeOtlpTracesByNamespace(payload, defaultEnv, now).flatMap(
    (group) => group.spans,
  );
}

export function chunkTraceSpans(
  spans: CanonicalTraceSpan[],
  maxSpans = 500,
  maxBytes = 1048576,
): CanonicalSpanBatch[] {
  const batches: CanonicalSpanBatch[] = [];
  let current: CanonicalTraceSpan[] = [];

  for (const span of spans) {
    const candidate = [...current, span];
    const candidateBytes = Buffer.byteLength(
      JSON.stringify({ schema_version: 1, spans: candidate }),
      'utf8',
    );

    if (
      current.length > 0 &&
      (candidate.length > maxSpans || candidateBytes > maxBytes)
    ) {
      batches.push({ schema_version: 1, spans: current });
      current = [span];
    } else {
      current = candidate;
    }
  }

  if (current.length > 0) {
    batches.push({ schema_version: 1, spans: current });
  }

  return batches;
}

export function chunkTelemetryEvents(
  events: CanonicalTelemetryEvent[],
  maxEvents = 500,
  maxBytes = 1048576,
): CanonicalTelemetryBatch[] {
  const batches: CanonicalTelemetryBatch[] = [];
  let current: CanonicalTelemetryEvent[] = [];

  for (const event of events) {
    const candidate = [...current, event];
    const candidateBytes = Buffer.byteLength(
      JSON.stringify({ schema_version: 1, events: candidate }),
      'utf8',
    );

    if (
      current.length > 0 &&
      (candidate.length > maxEvents || candidateBytes > maxBytes)
    ) {
      batches.push({ schema_version: 1, events: current });
      current = [event];
    } else {
      current = candidate;
    }
  }

  if (current.length > 0) {
    batches.push({ schema_version: 1, events: current });
  }

  return batches;
}
