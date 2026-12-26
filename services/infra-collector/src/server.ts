import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { ADAPTERS, RECEIVER_ROUTES } from './adapters/index.js';
import { type DeliveryClient, routeToSourceType } from './delivery.js';
import type { CollectorMetrics } from './metrics.js';
import {
  type AdapterContext,
  COLLECTOR_VERSION,
  type DeploymentRecord,
  type InfraEvent,
  isDeploymentRecord,
} from './types.js';

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export interface CollectorServerOptions {
  inboundToken: string;
  context: AdapterContext;
  delivery: DeliveryClient;
  metrics: CollectorMetrics;
  maxBodyBytes?: number;
}

const ROUTE_SET = new Set<string>(RECEIVER_ROUTES);

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function extractBearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function sendText(res: ServerResponse, statusCode: number, contentType: string, body: string): void {
  res.writeHead(statusCode, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Payload too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function createCollectorServer(options: CollectorServerOptions): Server {
  const expectedToken = options.inboundToken.trim();
  if (!expectedToken) {
    throw new Error('COLLECTOR_INBOUND_TOKEN must be set to start the HTTP receiver');
  }

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';

    if (method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, {
        status: 'ok',
        service: 'infra-collector',
        version: COLLECTOR_VERSION,
        queue_depth: options.delivery.queueDepth,
        dropped: options.delivery.dropped,
        delivered: options.delivery.delivered,
      });
      return;
    }

    if (method === 'GET' && urlPath === '/metrics') {
      sendText(
        res,
        200,
        'text/plain; version=0.0.4; charset=utf-8',
        options.metrics.toPrometheus(),
      );
      return;
    }

    if (method === 'POST' && urlPath.startsWith('/v1/')) {
      const route = urlPath.slice('/v1/'.length);
      if (!ROUTE_SET.has(route)) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Adapter route not found' });
        return;
      }

      const token = extractBearerToken(req.headers.authorization);
      if (!token || !constantTimeTokenMatch(token, expectedToken)) {
        sendJson(res, 401, {
          code: 'UNAUTHORIZED',
          message: 'Missing or invalid bearer token',
        });
        return;
      }

      const sourceType = routeToSourceType(route);
      if (!sourceType || !options.delivery.hasKeyForSource(sourceType)) {
        sendJson(res, 422, {
          code: 'SOURCE_NOT_CONFIGURED',
          message: `No source key configured for ${route}`,
        });
        return;
      }

      try {
        const rawBody = await readBody(req, maxBodyBytes);
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
        const bodyText = rawBody.toString('utf8');
        let input: unknown;
        if (contentType.includes('application/json')) {
          try {
            input = JSON.parse(bodyText);
          } catch {
            sendJson(res, 400, {
              code: 'INVALID_JSON',
              message: 'Request body must be valid JSON',
            });
            return;
          }
        } else {
          const trimmed = bodyText.trim();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
              input = JSON.parse(trimmed);
            } catch {
              input = bodyText;
            }
          } else {
            input = bodyText;
          }
        }

        const adapter = ADAPTERS[route];
        if (!adapter) {
          sendJson(res, 404, { code: 'NOT_FOUND', message: 'Adapter not found' });
          return;
        }

        const normalized = adapter(input, options.context);
        const events: InfraEvent[] = [];
        const deployments: DeploymentRecord[] = [];
        for (const item of normalized) {
          if (isDeploymentRecord(item)) {
            deployments.push(item);
          } else {
            events.push(item);
          }
        }

        options.metrics.recordAdapterEvents(route, normalized.length);
        const eventResult = events.length > 0 ? options.delivery.enqueueEvents(events) : { enqueued: 0, deduplicated: 0, dropped: 0 };
        const depResult = deployments.length > 0 ? options.delivery.enqueueDeployments(deployments) : { enqueued: 0, dropped: 0 };

        sendJson(res, 202, {
          status: 'accepted',
          adapter: route,
          events_enqueued: eventResult.enqueued,
          events_deduplicated: eventResult.deduplicated,
          deployments_enqueued: depResult.enqueued,
          dropped: eventResult.dropped + depResult.dropped,
        });
        return;
      } catch (err) {
        options.metrics.recordAdapterError(route);
        const statusCode =
          err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
            ? err.statusCode
            : 500;
        sendJson(res, statusCode, {
          code: statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Unexpected collector error',
        });
        return;
      }
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Route not found' });
  });
}
