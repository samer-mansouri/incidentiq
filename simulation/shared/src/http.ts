import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { sanitizeAttributes, type Logger } from './logger.js';
import {
  getCurrentSpanContext,
  getOrCreateDefaultSpanRecorder,
  runWithSpanContext,
  shouldSkipSpanPath,
  startSpanTimer,
  type SpanRecorder
} from './spans.js';
import {
  buildPropagationHeaders,
  extractOrCreateTraceContext,
  formatTraceparent,
  generateSpanId,
  type TraceContext
} from './trace.js';

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export async function readJsonBody<T = unknown>(
  req: IncomingMessage,
  maxBytes = 1048576
): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'payload_too_large', 'Request body exceeds maximum size');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {} as T;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON');
  }
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  traceCtx?: TraceContext
): void {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8'
  };
  if (traceCtx) {
    headers['traceparent'] = traceCtx.traceparent;
    headers['x-request-id'] = traceCtx.requestId;
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(body));
}

export interface HttpJsonResponse<T = unknown> {
  status: number;
  ok: boolean;
  data: T;
  headers: Headers;
}

export async function httpJson<T = unknown>(
  url: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    traceCtx?: TraceContext;
    timeoutMs?: number;
    peerService?: string;
    spanRecorder?: SpanRecorder;
  } = {}
): Promise<HttpJsonResponse<T>> {
  const method = options.method ?? 'GET';
  const active = getCurrentSpanContext();
  const parentCtx = options.traceCtx ?? active?.traceCtx;
  const recorder =
    options.spanRecorder ?? (active && !active.skipSpans ? active.recorder : undefined);
  const parsedUrl = (() => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  })();
  const peerService = options.peerService ?? parsedUrl?.hostname ?? 'unknown';

  const childSpanId = parentCtx ? generateSpanId() : undefined;
  const headers: Record<string, string> = {
    ...(parentCtx && childSpanId
      ? {
          traceparent: formatTraceparent(parentCtx.traceId, childSpanId, parentCtx.traceFlags),
          'x-request-id': parentCtx.requestId
        }
      : parentCtx
        ? buildPropagationHeaders(parentCtx)
        : {}),
    ...(options.headers ?? {})
  };
  if (options.body !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }

  const shouldRecord = Boolean(recorder && parentCtx && childSpanId);
  const spanTimer = shouldRecord ? startSpanTimer() : null;
  const spanPath = parsedUrl ? parsedUrl.pathname : url;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000);
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let data: T;
    try {
      data = (text ? JSON.parse(text) : {}) as T;
    } catch {
      data = { raw: text } as T;
    }
    if (shouldRecord && spanTimer && recorder && parentCtx && childSpanId) {
      recorder.record({
        traceId: parentCtx.traceId,
        spanId: childSpanId,
        parentSpanId: parentCtx.spanId,
        name: `${method} ${spanPath}`,
        kind: 'CLIENT',
        startTimeUnixNano: spanTimer.startNanoStr(),
        endTimeUnixNano: spanTimer.endNano(),
        status: response.status >= 500 ? 'ERROR' : 'OK',
        attributes: sanitizeAttributes({
          'peer.service': peerService,
          'peer.kind': 'service',
          'http.request.method': method,
          'url.path': spanPath,
          'http.response.status_code': response.status
        })
      });
    }
    return {
      status: response.status,
      ok: response.ok,
      data,
      headers: response.headers
    };
  } catch (err) {
    if (shouldRecord && spanTimer && recorder && parentCtx && childSpanId) {
      const errorCode =
        err instanceof Error && err.name === 'AbortError'
          ? 'ABORT_ERR'
          : err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
            ? err.code
            : 'FETCH_ERROR';
      recorder.record({
        traceId: parentCtx.traceId,
        spanId: childSpanId,
        parentSpanId: parentCtx.spanId,
        name: `${method} ${spanPath}`,
        kind: 'CLIENT',
        startTimeUnixNano: spanTimer.startNanoStr(),
        endTimeUnixNano: spanTimer.endNano(),
        status: 'ERROR',
        statusMessage: err instanceof Error ? err.message.slice(0, 256) : String(err).slice(0, 256),
        attributes: sanitizeAttributes({
          'peer.service': peerService,
          'peer.kind': 'service',
          'http.request.method': method,
          'url.path': spanPath,
          error_code: errorCode
        })
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  traceCtx: TraceContext;
  logger: Logger;
}

const SLOW_REQUEST_MS = 250;

export type RequestHandler = (ctx: RequestContext) => Promise<void>;

export function createServiceServer(options: {
  serviceName: string;
  logger: Logger;
  handler: RequestHandler;
  readinessCheck?: () => Promise<boolean>;
  spanRecorder?: SpanRecorder;
}): http.Server {
  const { serviceName, logger, handler, readinessCheck } = options;
  const recorder = options.spanRecorder ?? getOrCreateDefaultSpanRecorder(serviceName);

  return http.createServer(async (req, res) => {
    const traceCtx = extractOrCreateTraceContext(req.headers);
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname.startsWith('/internal/')) traceCtx.local = true;
    const startedAt = Date.now();
    const cpuStart = process.cpuUsage();
    const skipSpans = shouldSkipSpanPath(url.pathname);
    const spanTimer = skipSpans ? null : startSpanTimer();
    const method = req.method ?? 'UNKNOWN';
    const sanitizedPath = url.pathname.replace(/\/faults\/[^/]+$/, '/faults/:faultId');

    const recordServerSpan = (statusCode: number, err?: unknown) => {
      if (skipSpans || !spanTimer) return;
      recorder.record({
        traceId: traceCtx.traceId,
        spanId: traceCtx.spanId,
        ...(traceCtx.parentSpanId ? { parentSpanId: traceCtx.parentSpanId } : {}),
        name: `${method} ${sanitizedPath}`,
        kind: 'SERVER',
        startTimeUnixNano: spanTimer.startNanoStr(),
        endTimeUnixNano: spanTimer.endNano(),
        status: statusCode >= 500 || (err !== undefined && !(err instanceof HttpError && err.statusCode < 500)) ? 'ERROR' : 'OK',
        ...(err instanceof Error ? { statusMessage: err.message.slice(0, 256) } : {}),
        attributes: sanitizeAttributes({
          'http.request.method': method,
          'url.path': sanitizedPath,
          'http.response.status_code': statusCode
        })
      });
    };

    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { status: 'ok', service: serviceName }, traceCtx);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/ready') {
        const ready = readinessCheck ? await readinessCheck() : true;
        sendJson(
          res,
          ready ? 200 : 503,
          { status: ready ? 'ready' : 'not_ready', service: serviceName },
          traceCtx
        );
        return;
      }

      await runWithSpanContext({ serviceName, traceCtx, recorder, skipSpans }, () =>
        handler({ req, res, url, traceCtx, logger })
      );

      if (!res.writableEnded) {
        sendJson(res, 404, { error: 'not_found', path: url.pathname }, traceCtx);
      }

      recordServerSpan(res.statusCode);
      const durationMs = Date.now() - startedAt;
      const slow = durationMs >= SLOW_REQUEST_MS;
      const cpu = process.cpuUsage(cpuStart);
      logger.log(slow ? 'WARN' : 'INFO', slow ? 'Slow request completed' : 'Request completed', traceCtx, {
        method,
        path: sanitizedPath,
        status_code: res.statusCode,
        duration_ms: durationMs,
        // Measured for the whole process, so they show whether the time went into computing or waiting.
        ...(slow
          ? {
              process_cpu_ms: Math.round((cpu.user + cpu.system) / 1000),
              process_rss_mb: Math.round(process.memoryUsage.rss() / 1_048_576)
            }
          : {})
      });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      if (err instanceof HttpError) {
        recordServerSpan(err.statusCode, err);
        logger.warn('Request failed', traceCtx, {
          method,
          path: sanitizedPath,
          status_code: err.statusCode,
          duration_ms: durationMs,
          error_code: err.code
        });
        if (!res.writableEnded) {
          sendJson(res, err.statusCode, { error: err.code, message: err.message }, traceCtx);
        }
      } else {
        recordServerSpan(500, err);
        logger.error('Unhandled request error', traceCtx, {
          method,
          path: sanitizedPath,
          duration_ms: durationMs,
          error_message: err instanceof Error ? err.message : String(err)
        });
        if (!res.writableEnded) {
          sendJson(res, 500, { error: 'internal_error', message: 'Internal server error' }, traceCtx);
        }
      }
    }
  });
}
