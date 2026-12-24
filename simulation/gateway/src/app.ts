import type http from 'node:http';
import {
  buildPropagationHeaders,
  createServiceServer,
  HttpError,
  sendJson,
  type Logger
} from '@incidentiq/sim-shared';

export interface GatewayRoutesConfig {
  authUrl: string;
  inventoryUrl: string;
  orderUrl: string;
}

function resolveUpstreamUrl(pathname: string, search: string, cfg: GatewayRoutesConfig): string | null {
  if (pathname.startsWith('/auth/')) {
    return `${cfg.authUrl}${pathname}${search}`;
  }
  if (pathname === '/products' || pathname.startsWith('/inventory/')) {
    return `${cfg.inventoryUrl}${pathname}${search}`;
  }
  if (pathname === '/checkout') {
    return `${cfg.orderUrl}/orders/checkout${search}`;
  }
  if (pathname.startsWith('/orders/')) {
    return `${cfg.orderUrl}${pathname}${search}`;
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
  options: GatewayRoutesConfig & { logger: Logger }
): http.Server {
  const { logger, authUrl, inventoryUrl, orderUrl } = options;

  return createServiceServer({
    serviceName: 'sim-gateway',
    logger,
    handler: async ({ req, res, url, traceCtx }) => {
      const targetUrl = resolveUpstreamUrl(url.pathname, url.search, {
        authUrl,
        inventoryUrl,
        orderUrl
      });

      if (!targetUrl) {
        sendJson(res, 404, { error: 'not_found', path: url.pathname }, traceCtx);
        return;
      }

      const body = await readRawBody(req);
      const forwardHeaders: Record<string, string> = {
        ...buildPropagationHeaders(traceCtx)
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

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const upstream = await fetch(targetUrl, {
          method: req.method ?? 'GET',
          headers: forwardHeaders,
          body,
          signal: controller.signal
        });

        const text = await upstream.text();
        const respHeaders: Record<string, string> = {
          'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
          ...buildPropagationHeaders(traceCtx)
        };

        logger.info('Gateway proxied request', traceCtx, {
          method: req.method ?? 'GET',
          path: url.pathname,
          status_code: upstream.status
        });

        res.writeHead(upstream.status, respHeaders);
        res.end(text);
      } catch {
        logger.error('Gateway upstream request failed', traceCtx, {
          method: req.method ?? 'GET',
          path: url.pathname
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
