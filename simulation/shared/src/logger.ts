import type { Writable } from 'node:stream';
import { TelemetryBuffer } from './export.js';
import type { TraceContext } from './trace.js';

export type LogSeverity = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
export type LogAttributeValue = string | number | boolean | null;

export interface StructuredLogEntry {
  schema_version: 1;
  service: string;
  service_version: string;
  environment: string;
  severity: LogSeverity;
  message: string;
  trace_id: string;
  span_id: string;
  request_id: string;
  timestamp: string;
  attributes: Record<string, LogAttributeValue>;
}

const FORBIDDEN_KEY_RE =
  /(secret|password|passwd|token|authorization|api_?key|card|pan|cvv|cvc|expiry|fault_?id|benchmark|scenario_?id|ground_?truth)/i;

const REDACT_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]'],
  [/\b(?:\d[ -]*?){13,19}\b/g, '[REDACTED_CARD]']
];

export function sanitizeLogString(value: string): string {
  let result = value;
  for (const [pattern, replacement] of REDACT_VALUE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result.slice(0, 4096);
}

export function sanitizeAttributes(
  attrs?: Record<string, unknown>
): Record<string, LogAttributeValue> {
  if (!attrs) return {};
  const out: Record<string, LogAttributeValue> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (FORBIDDEN_KEY_RE.test(key)) {
      continue;
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = sanitizeLogString(value);
    } else if (value !== undefined) {
      out[key] = sanitizeLogString(String(value));
    }
  }
  return out;
}

export interface Logger {
  log(
    severity: LogSeverity,
    message: string,
    ctx?: Partial<Pick<TraceContext, 'traceId' | 'spanId' | 'requestId' | 'local'>>,
    attributes?: Record<string, unknown>
  ): void;
  info(
    message: string,
    ctx?: Partial<Pick<TraceContext, 'traceId' | 'spanId' | 'requestId' | 'local'>>,
    attributes?: Record<string, unknown>
  ): void;
  warn(
    message: string,
    ctx?: Partial<Pick<TraceContext, 'traceId' | 'spanId' | 'requestId' | 'local'>>,
    attributes?: Record<string, unknown>
  ): void;
  error(
    message: string,
    ctx?: Partial<Pick<TraceContext, 'traceId' | 'spanId' | 'requestId' | 'local'>>,
    attributes?: Record<string, unknown>
  ): void;
  debug(
    message: string,
    ctx?: Partial<Pick<TraceContext, 'traceId' | 'spanId' | 'requestId' | 'local'>>,
    attributes?: Record<string, unknown>
  ): void;
}

const logBuffers = new Set<TelemetryBuffer<object>>();

export async function flushLogs(): Promise<void> {
  await Promise.all([...logBuffers].map((b) => b.flush()));
}

export function createLogger(
  service: string,
  options?: {
    environment?: string;
    serviceVersion?: string;
    serviceNamespace?: string;
    stream?: Pick<Writable, 'write'>;
  }
): Logger {
  const environment =
    options?.environment ??
    process.env.DEPLOYMENT_ENVIRONMENT ??
    process.env.APP_ENV ??
    'simulation';
  const serviceVersion = options?.serviceVersion ?? process.env.SERVICE_VERSION ?? '0.1.0';
  const serviceNamespace = options?.serviceNamespace ?? process.env.SERVICE_NAMESPACE;
  const stream = options?.stream ?? process.stdout;
  const otlpRaw =
    !options?.stream
      ? (process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ??
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??
        '')
      : '';
  const otlpUrl = otlpRaw
    ? otlpRaw.endsWith('/v1/logs')
      ? otlpRaw
      : `${otlpRaw.replace(/\/+$/, '')}/v1/logs`
    : '';

  const resourceAttrs = [
    { key: 'service.name', value: { stringValue: service } },
    { key: 'deployment.environment', value: { stringValue: environment } },
    { key: 'service.version', value: { stringValue: serviceVersion } },
    ...(serviceNamespace?.trim()
      ? [{ key: 'service.namespace', value: { stringValue: serviceNamespace.trim() } }]
      : [])
  ];
  const buffer = otlpUrl
    ? new TelemetryBuffer<object>(otlpUrl, (logRecords) => ({
        resourceLogs: [
          {
            resource: { attributes: resourceAttrs },
            scopeLogs: [{ scope: { name: 'incidentiq-sim-logger', version: serviceVersion }, logRecords }]
          }
        ]
      }))
    : null;
  if (buffer) logBuffers.add(buffer);

  const log: Logger['log'] = (severity, message, ctx, attributes) => {
    const entry: StructuredLogEntry = {
      schema_version: 1,
      service,
      service_version: serviceVersion,
      environment,
      severity,
      message: sanitizeLogString(message),
      trace_id: ctx?.traceId ?? '00000000000000000000000000000000',
      span_id: ctx?.spanId ?? '0000000000000000',
      request_id: ctx?.requestId ?? 'none',
      timestamp: new Date().toISOString(),
      attributes: sanitizeAttributes(attributes)
    };
    stream.write(`${JSON.stringify(entry)}\n`);

    if (ctx?.local) return;
    buffer?.add({
      timeUnixNano: `${BigInt(Date.now()) * 1_000_000n}`,
      severityText: entry.severity,
      body: { stringValue: entry.message },
      attributes: Object.entries(entry.attributes).map(([key, val]) => {
        if (typeof val === 'number') {
          return Number.isInteger(val)
            ? { key, value: { intValue: String(val) } }
            : { key, value: { doubleValue: val } };
        }
        if (typeof val === 'boolean') {
          return { key, value: { boolValue: val } };
        }
        return { key, value: { stringValue: val === null ? 'null' : String(val) } };
      }),
      traceId: entry.trace_id,
      spanId: entry.span_id
    });
  };

  return {
    log,
    info: (message, ctx, attributes) => log('INFO', message, ctx, attributes),
    warn: (message, ctx, attributes) => log('WARN', message, ctx, attributes),
    error: (message, ctx, attributes) => log('ERROR', message, ctx, attributes),
    debug: (message, ctx, attributes) => log('DEBUG', message, ctx, attributes)
  };
}
