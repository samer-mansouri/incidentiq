import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Logger } from './logger.js';
import { buildPropagationHeaders, extractOrCreateTraceContext, type TraceContext } from './trace.js';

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
  } = {}
): Promise<HttpJsonResponse<T>> {
  const headers: Record<string, string> = {
    ...(options.traceCtx ? buildPropagationHeaders(options.traceCtx) : {}),
    ...(options.headers ?? {})
  };
  if (options.body !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000);
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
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
    return {
      status: response.status,
      ok: response.ok,
      data,
      headers: response.headers
    };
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

export type RequestHandler = (ctx: RequestContext) => Promise<void>;

export function createServiceServer(options: {
  serviceName: string;
  logger: Logger;
  handler: RequestHandler;
  readinessCheck?: () => Promise<boolean>;
}): http.Server {
  const { serviceName, logger, handler, readinessCheck } = options;

  return http.createServer(async (req, res) => {
    const traceCtx = extractOrCreateTraceContext(req.headers);
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const startedAt = Date.now();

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

      await handler({ req, res, url, traceCtx, logger });

      if (!res.writableEnded) {
        sendJson(res, 404, { error: 'not_found', path: url.pathname }, traceCtx);
      }

      const sanitizedPath = url.pathname.replace(/\/faults\/[^/]+$/, '/faults/:faultId');
      logger.info('Request completed', traceCtx, {
        method: req.method ?? 'UNKNOWN',
        path: sanitizedPath,
        status_code: res.statusCode,
        duration_ms: Date.now() - startedAt
      });
    } catch (err) {
      if (err instanceof HttpError) {
        logger.warn('Request failed', traceCtx, {
          method: req.method ?? 'UNKNOWN',
          path: url.pathname,
          status_code: err.statusCode,
          error_code: err.code
        });
        if (!res.writableEnded) {
          sendJson(res, err.statusCode, { error: err.code, message: err.message }, traceCtx);
        }
      } else {
        logger.error('Unhandled request error', traceCtx, {
          method: req.method ?? 'UNKNOWN',
          path: url.pathname,
          duration_ms: Date.now() - startedAt,
          error_message: err instanceof Error ? err.message : String(err)
        });
        if (!res.writableEnded) {
          sendJson(res, 500, { error: 'internal_error', message: 'Internal server error' }, traceCtx);
        }
      }
    }
  });
}
