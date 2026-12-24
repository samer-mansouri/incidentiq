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

export function decodeOtlpLogs(
  payload: OtlpExportLogsRequest,
  defaultEnv: TelemetryEnvironment = 'simulation',
  now: Date = new Date(),
): CanonicalTelemetryEvent[] {
  if (!payload || !Array.isArray(payload.resourceLogs)) {
    return [];
  }

  const nowIso = now.toISOString();
  const events: CanonicalTelemetryEvent[] = [];

  for (const resourceLog of payload.resourceLogs) {
    const resourceAttrs = keyValuesToRecord(resourceLog?.resource?.attributes);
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

        events.push(event);
      }
    }
  }

  return events;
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
