import type http from 'node:http';
import {
  buildPropagationHeaders,
  createServiceServer,
  formatTraceparent,
  generateSpanId,
  getOrCreateDefaultSpanRecorder,
  HttpError,
  sanitizeAttributes,
  sendJson,
  startSpanTimer,
  type Logger,
  type SpanRecorder
} from '@incidentiq/sim-shared';

export interface GatewayRoutesConfig {
  authUrl: string;
  inventoryUrl: string;
  orderUrl: string;
}

function resolveUpstream(
  pathname: string,
  search: string,
  cfg: GatewayRoutesConfig
): { url: string; peerService: string } | null {
  if (pathname.startsWith('/auth/')) {
    return { url: `${cfg.authUrl}${pathname}${search}`, peerService: 'sim-auth' };
  }
  if (pathname === '/products' || pathname.startsWith('/inventory/')) {
    return { url: `${cfg.inventoryUrl}${pathname}${search}`, peerService: 'sim-inventory' };
  }
  if (pathname === '/checkout') {
    return { url: `${cfg.orderUrl}/orders/checkout${search}`, peerService: 'sim-order' };
  }
  if (pathname.startsWith('/orders/')) {
    return { url: `${cfg.orderUrl}${pathname}${search}`, peerService: 'sim-order' };
  }
  return null;
}

async function readRawBody(req: http.IncomingMessage, maxBytes = 1048576): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return undefined;
  }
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
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

export function createGatewayServer(
  options: GatewayRoutesConfig & { logger: Logger; spanRecorder?: SpanRecorder }
): http.Server {
  const { logger, authUrl, inventoryUrl, orderUrl } = options;
  const spanRecorder = options.spanRecorder ?? getOrCreateDefaultSpanRecorder('sim-gateway');

  return createServiceServer({
    serviceName: 'sim-gateway',
    logger,
    spanRecorder,
    handler: async ({ req, res, url, traceCtx }) => {
      const target = resolveUpstream(url.pathname, url.search, {
        authUrl,
        inventoryUrl,
        orderUrl
      });

      if (!target) {
        sendJson(res, 404, { error: 'not_found', path: url.pathname }, traceCtx);
        return;
      }

      const body = await readRawBody(req);
      const clientSpanId = generateSpanId();
      const forwardHeaders: Record<string, string> = {
        traceparent: formatTraceparent(traceCtx.traceId, clientSpanId, traceCtx.traceFlags),
        'x-request-id': traceCtx.requestId
      };

      const contentType = req.headers['content-type'];
      if (typeof contentType === 'string') {
        forwardHeaders['content-type'] = contentType;
      }
      const authHeader = req.headers['authorization'];
      if (typeof authHeader === 'string') {
        forwardHeaders['authorization'] = authHeader;
      }
      const sessionHeader = req.headers['x-session-token'];
      if (typeof sessionHeader === 'string') {
        forwardHeaders['x-session-token'] = sessionHeader;
      }

      const method = req.method ?? 'GET';
      const spanTimer = startSpanTimer();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const upstream = await fetch(target.url, {
          method,
          headers: forwardHeaders,
          body,
          signal: controller.signal
        });
        const text = await upstream.text();
        const status = upstream.status;
        const respContentType =
          upstream.headers.get('content-type') ?? 'application/json; charset=utf-8';

        spanRecorder.record({
          traceId: traceCtx.traceId,
          spanId: clientSpanId,
          parentSpanId: traceCtx.spanId,
          name: `${method} ${url.pathname}`,
          kind: 'CLIENT',
          startTimeUnixNano: spanTimer.startNanoStr(),
          endTimeUnixNano: spanTimer.endNano(),
          status: status >= 500 ? 'ERROR' : 'OK',
          attributes: sanitizeAttributes({
            'peer.service': target.peerService,
            'peer.kind': 'service',
            'http.request.method': method,
            'url.path': url.pathname,
            'http.response.status_code': status
          })
        });

        const respHeaders: Record<string, string> = {
          'content-type': respContentType,
          ...buildPropagationHeaders(traceCtx)
        };

        logger.info('Gateway proxied request', traceCtx, {
          method,
          path: url.pathname,
          status_code: status
        });

        res.writeHead(status, respHeaders);
        res.end(text);
      } catch (err) {
        spanRecorder.record({
          traceId: traceCtx.traceId,
          spanId: clientSpanId,
          parentSpanId: traceCtx.spanId,
          name: `${method} ${url.pathname}`,
          kind: 'CLIENT',
          startTimeUnixNano: spanTimer.startNanoStr(),
          endTimeUnixNano: spanTimer.endNano(),
          status: 'ERROR',
          statusMessage: err instanceof Error ? err.message.slice(0, 256) : String(err).slice(0, 256),
          attributes: sanitizeAttributes({
            'peer.service': target.peerService,
            'peer.kind': 'service',
            'http.request.method': method,
            'url.path': url.pathname,
            error_code: err instanceof Error && err.name === 'AbortError' ? 'ABORT_ERR' : 'FETCH_ERROR'
          })
        });
        logger.error('Gateway upstream request failed', traceCtx, {
          method,
          path: url.pathname,
          peer_service: target.peerService
        });
        sendJson(
          res,
          502,
          { error: 'bad_gateway', message: 'Upstream service unavailable' },
          traceCtx
        );
      } finally {
        clearTimeout(timer);
      }
    }
  });
}
