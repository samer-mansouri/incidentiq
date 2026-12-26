import { AsyncLocalStorage } from 'node:async_hooks';
import { exportPauseMs, postTelemetry } from './export.js';
import { flushLogs, sanitizeAttributes, type LogAttributeValue } from './logger.js';
import type { TraceContext } from './trace.js';

export type SpanKind = 'INTERNAL' | 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER';
export type SpanStatusCode = 'UNSET' | 'OK' | 'ERROR';

export interface RecordedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: SpanStatusCode;
  statusMessage?: string;
  attributes: Record<string, LogAttributeValue>;
}

export interface OtlpKeyValue {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: { code: number; message?: string };
}

export interface OtlpExportTracesRequest {
  resourceSpans: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

const SPAN_KIND_NUM: Record<SpanKind, number> = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5
};

const SPAN_STATUS_NUM: Record<SpanStatusCode, number> = {
  UNSET: 0,
  OK: 1,
  ERROR: 2
};

function toOtlpKeyValues(attrs: Record<string, LogAttributeValue>): OtlpKeyValue[] {
  return Object.entries(attrs).map(([key, val]) => {
    if (typeof val === 'number') {
      return Number.isInteger(val)
        ? { key, value: { intValue: String(val) } }
        : { key, value: { doubleValue: val } };
    }
    if (typeof val === 'boolean') {
      return { key, value: { boolValue: val } };
    }
    return { key, value: { stringValue: val === null ? 'null' : String(val) } };
  });
}

export function resolveTracesEndpoint(raw?: string): string {
  const base =
    raw ??
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??
    '';
  const trimmed = base.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/v1/traces')
    ? trimmed
    : `${trimmed.replace(/\/+$/, '')}/v1/traces`;
}

export function shouldSkipSpanPath(pathname: string): boolean {
  return (
    pathname === '/health' ||
    pathname === '/ready' ||
    pathname === '/internal' ||
    pathname.startsWith('/internal/')
  );
}

const SQL_KEYWORD_RE = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*([A-Za-z]+)/;

export function extractSqlOperation(sql: string): string {
  const match = SQL_KEYWORD_RE.exec(sql);
  return match?.[1] ? match[1].toUpperCase() : 'UNKNOWN';
}

export interface SpanRecorderOptions {
  serviceName: string;
  environment?: string;
  serviceVersion?: string;
  serviceNamespace?: string;
  endpoint?: string;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxBufferSize?: number;
  exporter?: (payload: OtlpExportTracesRequest) => Promise<void>;
}

export interface SpanRecorder {
  readonly serviceName: string;
  record(span: RecordedSpan): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  pendingCount(): number;
}

export function createSpanRecorder(options: SpanRecorderOptions): SpanRecorder {
  const environment =
    options.environment ??
    process.env.DEPLOYMENT_ENVIRONMENT ??
    process.env.APP_ENV ??
    'simulation';
  const serviceVersion = options.serviceVersion ?? process.env.SERVICE_VERSION ?? '0.1.0';
  const serviceNamespace = options.serviceNamespace ?? process.env.SERVICE_NAMESPACE;
  const endpoint = resolveTracesEndpoint(options.endpoint);
  const maxBatchSize = Math.max(1, options.maxBatchSize ?? 100);
  const flushIntervalMs = Math.max(10, options.flushIntervalMs ?? 1000);
  const maxBufferSize = Math.max(1, options.maxBufferSize ?? 1000);

  const buffer: RecordedSpan[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  const resourceAttributes: OtlpKeyValue[] = [
    { key: 'service.name', value: { stringValue: options.serviceName } },
    { key: 'deployment.environment', value: { stringValue: environment } },
    { key: 'service.version', value: { stringValue: serviceVersion } }
  ];
  if (serviceNamespace && serviceNamespace.trim()) {
    resourceAttributes.push({
      key: 'service.namespace',
      value: { stringValue: serviceNamespace.trim() }
    });
  }

  function buildPayload(spans: RecordedSpan[]): OtlpExportTracesRequest {
    return {
      resourceSpans: [
        {
          resource: { attributes: resourceAttributes },
          scopeSpans: [
            {
              scope: { name: 'incidentiq-sim-tracer', version: serviceVersion },
              spans: spans.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                name: s.name,
                kind: SPAN_KIND_NUM[s.kind],
                startTimeUnixNano: s.startTimeUnixNano,
                endTimeUnixNano: s.endTimeUnixNano,
                attributes: toOtlpKeyValues(sanitizeAttributes(s.attributes)),
                status: {
                  code: SPAN_STATUS_NUM[s.status],
                  ...(s.statusMessage ? { message: s.statusMessage } : {})
                }
              }))
            }
          ]
        }
      ]
    };
  }

  async function sendBatch(spans: RecordedSpan[]): Promise<void> {
    if (spans.length === 0) return;
    if (!options.exporter && !endpoint) return;
    const payload = buildPayload(spans);
    try {
      if (options.exporter) {
        await options.exporter(payload);
      } else {
        await postTelemetry(endpoint, payload);
      }
    } catch {
      // Never block or fail application requests on telemetry export failures
    }
  }

  function scheduleFlush(): void {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, Math.max(flushIntervalMs, endpoint ? exportPauseMs(endpoint) : 0));
    timer.unref();
  }

  async function flush(): Promise<void> {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (inFlight) {
      await inFlight;
    }
    if (buffer.length === 0) return;

    const batches: RecordedSpan[][] = [];
    while (buffer.length > 0) {
      batches.push(buffer.splice(0, maxBatchSize));
    }

    const work = (async () => {
      for (const batch of batches) {
        await sendBatch(batch);
      }
    })();
    inFlight = work;
    try {
      await work;
    } finally {
      if (inFlight === work) {
        inFlight = null;
      }
    }
  }

  function record(span: RecordedSpan): void {
    if (!options.exporter && !endpoint) return;
    if (buffer.length >= maxBufferSize) {
      buffer.shift();
    }
    buffer.push(span);
    if (buffer.length >= maxBatchSize && !(endpoint && !options.exporter && exportPauseMs(endpoint) > 0)) {
      void flush();
    } else {
      scheduleFlush();
    }
  }

  async function shutdown(): Promise<void> {
    await flush();
  }

  return {
    serviceName: options.serviceName,
    record,
    flush,
    shutdown,
    pendingCount: () => buffer.length
  };
}

export interface ActiveSpanContext {
  serviceName: string;
  traceCtx: TraceContext;
  recorder: SpanRecorder;
  skipSpans: boolean;
}

const spanStorage = new AsyncLocalStorage<ActiveSpanContext>();

export function runWithSpanContext<T>(ctx: ActiveSpanContext, fn: () => T): T {
  return spanStorage.run(ctx, fn);
}

export function getCurrentSpanContext(): ActiveSpanContext | undefined {
  return spanStorage.getStore();
}

const defaultRecorders = new Map<string, SpanRecorder>();

export function getOrCreateDefaultSpanRecorder(serviceName: string): SpanRecorder {
  let existing = defaultRecorders.get(serviceName);
  if (!existing) {
    existing = createSpanRecorder({ serviceName });
    defaultRecorders.set(serviceName, existing);
  }
  return existing;
}

export function registerDefaultSpanRecorder(recorder: SpanRecorder): void {
  defaultRecorders.set(recorder.serviceName, recorder);
}

export async function flushAllSpanRecorders(): Promise<void> {
  await Promise.all([flushLogs(), ...[...defaultRecorders.values()].map((r) => r.shutdown())]);
}

export function nowUnixNano(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

export interface SpanTimer {
  startNano: bigint;
  startHr: bigint;
  endNano(): string;
  startNanoStr(): string;
}

export function startSpanTimer(): SpanTimer {
  const startNano = nowUnixNano();
  const startHr = process.hrtime.bigint();
  return {
    startNano,
    startHr,
    startNanoStr: () => startNano.toString(),
    endNano: () => {
      const elapsed = process.hrtime.bigint() - startHr;
      return (startNano + (elapsed > 0n ? elapsed : 0n)).toString();
    }
  };
}

export async function withClientSpan<T>(
  options: {
    name: string;
    peerService: string;
    peerKind: 'service' | 'database' | 'cache' | 'queue' | 'external';
    spanId: string;
    traceCtx?: TraceContext;
    recorder?: SpanRecorder;
    attributes?: Record<string, unknown>;
  },
  fn: () => Promise<T>
): Promise<T> {
  const active = getCurrentSpanContext();
  const recorder = options.recorder ?? (active && !active.skipSpans ? active.recorder : undefined);
  const parentCtx = options.traceCtx ?? active?.traceCtx;

  if (!recorder || !parentCtx || (active?.skipSpans && !options.recorder)) {
    return fn();
  }

  const timer = startSpanTimer();
  const attrs: Record<string, unknown> = {
    'peer.service': options.peerService,
    'peer.kind': options.peerKind,
    ...(options.attributes ?? {})
  };

  try {
    const result = await fn();
    recorder.record({
      traceId: parentCtx.traceId,
      spanId: options.spanId,
      parentSpanId: parentCtx.spanId,
      name: options.name,
      kind: 'CLIENT',
      startTimeUnixNano: timer.startNanoStr(),
      endTimeUnixNano: timer.endNano(),
      status: 'OK',
      attributes: sanitizeAttributes(attrs)
    });
    return result;
  } catch (err) {
    recorder.record({
      traceId: parentCtx.traceId,
      spanId: options.spanId,
      parentSpanId: parentCtx.spanId,
      name: options.name,
      kind: 'CLIENT',
      startTimeUnixNano: timer.startNanoStr(),
      endTimeUnixNano: timer.endNano(),
      status: 'ERROR',
      statusMessage: err instanceof Error ? err.message.slice(0, 256) : String(err).slice(0, 256),
      attributes: sanitizeAttributes({
        ...attrs,
        ...(err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
          ? { error_code: err.code }
          : {})
      })
    });
    throw err;
  }
}
