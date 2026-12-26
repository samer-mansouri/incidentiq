import { randomBytes } from 'node:crypto';

const TRACEPARENT_RE = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

export function newTraceId() {
  return randomBytes(16).toString('hex');
}

export function newSpanId() {
  return randomBytes(8).toString('hex');
}

export function parseTraceparent(header) {
  if (typeof header !== 'string') return null;
  const match = TRACEPARENT_RE.exec(header.trim().toLowerCase());
  if (!match) return null;
  const [, traceId, parentSpanId, traceFlags] = match;
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) return null;
  return { traceId, parentSpanId, traceFlags };
}

export function formatTraceparent(traceId, spanId, traceFlags = '01') {
  return `00-${traceId}-${spanId}-${traceFlags}`;
}

export function extractTraceContext(headers = {}) {
  const raw = Array.isArray(headers.traceparent) ? headers.traceparent[0] : headers.traceparent;
  const parsed = parseTraceparent(raw);
  const traceId = parsed ? parsed.traceId : newTraceId();
  const traceFlags = parsed ? parsed.traceFlags : '01';
  const spanId = newSpanId();
  return {
    traceId,
    spanId,
    parentSpanId: parsed ? parsed.parentSpanId : null,
    traceFlags,
    traceparent: formatTraceparent(traceId, spanId, traceFlags)
  };
}

function toOtlpAttributes(attrs = {}) {
  const out = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) continue;
    if (typeof val === 'number') {
      out.push(
        Number.isInteger(val)
          ? { key, value: { intValue: String(val) } }
          : { key, value: { doubleValue: val } }
      );
    } else if (typeof val === 'boolean') {
      out.push({ key, value: { boolValue: val } });
    } else {
      out.push({ key, value: { stringValue: val === null ? 'null' : String(val) } });
    }
  }
  return out;
}

const SEVERITY_NUM = {
  TRACE: 1,
  DEBUG: 5,
  INFO: 9,
  WARN: 13,
  ERROR: 17,
  FATAL: 21
};

const SPAN_KIND_NUM = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3
};

function resolveEndpoint(base, suffix) {
  const trimmed = (base ?? '').trim();
  if (!trimmed) return '';
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed.replace(/\/+$/, '')}${suffix}`;
}

export function createTelemetryClient(options) {
  const serviceName = options.serviceName;
  const serviceNamespace = options.serviceNamespace ?? process.env.SERVICE_NAMESPACE ?? 'reference-app';
  const environment = options.environment ?? process.env.DEPLOYMENT_ENVIRONMENT ?? 'development';
  const serviceVersion = options.serviceVersion ?? process.env.SERVICE_VERSION ?? '1.0.0';
  const endpointBase = options.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '';
  const logsUrl = resolveEndpoint(endpointBase, '/v1/logs');
  const tracesUrl = resolveEndpoint(endpointBase, '/v1/traces');
  const maxBatchSize = options.maxBatchSize ?? 50;
  const maxBufferSize = options.maxBufferSize ?? 500;
  const flushIntervalMs = options.flushIntervalMs ?? 500;
  const stdout = options.stdout ?? null;

  const resourceAttrs = toOtlpAttributes({
    'service.name': serviceName,
    'service.namespace': serviceNamespace,
    'deployment.environment': environment,
    'service.version': serviceVersion
  });

  const logBuffer = [];
  const spanBuffer = [];
  let timer = null;

  async function postJson(url, body) {
    if (!url) return;
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(2000)
      });
    } catch {
      // Telemetry export failures must not disrupt request handling
    }
  }

  function scheduleFlush() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, flushIntervalMs);
    timer.unref();
  }

  async function flushLogs() {
    if (logBuffer.length === 0) return;
    const records = logBuffer.splice(0, maxBatchSize);
    await postJson(logsUrl, {
      resourceLogs: [
        {
          resource: { attributes: resourceAttrs },
          scopeLogs: [
            {
              scope: { name: 'reference-app-telemetry', version: serviceVersion },
              logRecords: records
            }
          ]
        }
      ]
    });
  }

  async function flushSpans() {
    if (spanBuffer.length === 0) return;
    const spans = spanBuffer.splice(0, maxBatchSize);
    await postJson(tracesUrl, {
      resourceSpans: [
        {
          resource: { attributes: resourceAttrs },
          scopeSpans: [
            {
              scope: { name: 'reference-app-telemetry', version: serviceVersion },
              spans
            }
          ]
        }
      ]
    });
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    while (logBuffer.length > 0 || spanBuffer.length > 0) {
      await Promise.all([flushLogs(), flushSpans()]);
    }
  }

  function log(severity, message, traceCtx, attributes = {}) {
    const level = String(severity).toUpperCase();
    const record = {
      timeUnixNano: (BigInt(Date.now()) * 1_000_000n).toString(),
      severityNumber: SEVERITY_NUM[level] ?? 9,
      severityText: level,
      body: { stringValue: String(message) },
      attributes: toOtlpAttributes(attributes),
      ...(traceCtx ? { traceId: traceCtx.traceId, spanId: traceCtx.spanId } : {})
    };

    if (stdout) {
      stdout.write(
        `${JSON.stringify({
          timestamp: new Date().toISOString(),
          service: serviceName,
          service_namespace: serviceNamespace,
          service_version: serviceVersion,
          severity: level,
          message,
          trace_id: traceCtx?.traceId ?? null,
          span_id: traceCtx?.spanId ?? null,
          attributes
        })}\n`
      );
    }

    if (!logsUrl) return;
    if (logBuffer.length >= maxBufferSize) {
      logBuffer.shift();
    }
    logBuffer.push(record);
    if (logBuffer.length >= maxBatchSize) {
      void flushLogs();
    } else {
      scheduleFlush();
    }
  }

  function recordSpan(span) {
    if (!tracesUrl) return;
    const otlpSpan = {
      traceId: span.traceId,
      spanId: span.spanId,
      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      name: span.name,
      kind: SPAN_KIND_NUM[span.kind] ?? 1,
      startTimeUnixNano: span.startTimeUnixNano,
      endTimeUnixNano: span.endTimeUnixNano,
      attributes: toOtlpAttributes(span.attributes ?? {}),
      status: {
        code: span.status === 'ERROR' ? 2 : span.status === 'OK' ? 1 : 0,
        ...(span.statusMessage ? { message: span.statusMessage } : {})
      }
    };
    if (spanBuffer.length >= maxBufferSize) {
      spanBuffer.shift();
    }
    spanBuffer.push(otlpSpan);
    if (spanBuffer.length >= maxBatchSize) {
      void flushSpans();
    } else {
      scheduleFlush();
    }
  }

  function startTimer() {
    const startNano = BigInt(Date.now()) * 1_000_000n;
    const startHr = process.hrtime.bigint();
    return {
      startNanoStr: () => startNano.toString(),
      endNanoStr: () => (startNano + (process.hrtime.bigint() - startHr)).toString(),
      durationMs: () => Number(process.hrtime.bigint() - startHr) / 1_000_000
    };
  }

  return {
    log,
    info: (msg, ctx, attrs) => log('INFO', msg, ctx, attrs),
    warn: (msg, ctx, attrs) => log('WARN', msg, ctx, attrs),
    error: (msg, ctx, attrs) => log('ERROR', msg, ctx, attrs),
    recordSpan,
    startTimer,
    flush
  };
}
