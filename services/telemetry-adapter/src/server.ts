import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { gunzipSync } from 'node:zlib';
import {
  type CanonicalTelemetryBatch,
  chunkTelemetryEvents,
  decodeOtlpLogs,
  type OtlpExportLogsRequest,
  type TelemetryEnvironment,
} from './otlp.js';

export interface ForwardResult {
  ok: boolean;
  status: number;
  body?: unknown;
}

export type BatchForwarder = (
  batch: CanonicalTelemetryBatch,
  ingestionKeyOverride?: string,
) => Promise<ForwardResult>;

export interface AdapterConfig {
  port: number;
  apiBaseUrl: string;
  ingestionKey: string;
  defaultEnvironment: TelemetryEnvironment;
  maxBodyBytes: number;
  maxBatchEvents: number;
  maxBatchBytes: number;
  forwarder?: BatchForwarder;
}

export function loadAdapterConfig(): AdapterConfig {
  const port = Number(
    process.env.TELEMETRY_ADAPTER_PORT ?? process.env.PORT ?? 4319,
  );
  const apiBaseUrl = (
    process.env.PLATFORM_API_URL ??
    process.env.API_BASE_URL ??
    'http://127.0.0.1:4000'
  ).replace(/\/+$/, '');
  const ingestionKey = process.env.INGESTION_KEY ?? '';
  const defaultEnvRaw = (
    process.env.DEFAULT_ENVIRONMENT ??
    process.env.APP_ENV ??
    'simulation'
  ).toLowerCase();
  const defaultEnvironment: TelemetryEnvironment =
    defaultEnvRaw === 'staging' ||
    defaultEnvRaw === 'development' ||
    defaultEnvRaw === 'test'
      ? defaultEnvRaw
      : 'simulation';

  return {
    port: Number.isFinite(port) ? port : 4319,
    apiBaseUrl,
    ingestionKey,
    defaultEnvironment,
    maxBodyBytes: Number(process.env.ADAPTER_MAX_BODY_BYTES ?? 4 * 1024 * 1024),
    maxBatchEvents: Number(process.env.INGESTION_MAX_BATCH_EVENTS ?? 500),
    maxBatchBytes: Number(process.env.INGESTION_MAX_BATCH_BYTES ?? 1048576),
  };
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

async function readBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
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

export function createHttpForwarder(
  apiBaseUrl: string,
  ingestionKey: string,
): BatchForwarder {
  return async (
    batch: CanonicalTelemetryBatch,
    ingestionKeyOverride?: string,
  ): Promise<ForwardResult> => {
    const effectiveKey = ingestionKey || ingestionKeyOverride || '';
    const response = await fetch(`${apiBaseUrl}/api/v1/telemetry/logs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(effectiveKey ? { 'x-ingestion-key': effectiveKey } : {}),
      },
      body: JSON.stringify(batch),
    });

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }

    return {
      ok: response.ok,
      status: response.status,
      body,
    };
  };
}

export function createAdapterServer(config: AdapterConfig): Server {
  const forwarder =
    config.forwarder ??
    createHttpForwarder(config.apiBaseUrl, config.ingestionKey);

  return createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0];

    if (method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { status: 'ok', service: 'telemetry-adapter' });
      return;
    }

    if (method === 'GET' && urlPath === '/ready') {
      if (!config.ingestionKey && !config.forwarder) {
        sendJson(res, 503, {
          status: 'not_ready',
          reason: 'INGESTION_KEY not configured',
        });
        return;
      }
      sendJson(res, 200, { status: 'ready', service: 'telemetry-adapter' });
      return;
    }

    if (method === 'POST' && urlPath === '/v1/logs') {
      try {
        const rawBody = await readBody(req, config.maxBodyBytes);
        const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase();
        const bodyBuf = encoding.includes('gzip') ? gunzipSync(rawBody) : rawBody;
        let parsed: OtlpExportLogsRequest;
        try {
          parsed = JSON.parse(bodyBuf.toString('utf8')) as OtlpExportLogsRequest;
        } catch {
          sendJson(res, 400, {
            code: 'INVALID_JSON',
            message: 'Request body must be valid JSON',
          });
          return;
        }

        if (!parsed || !Array.isArray(parsed.resourceLogs)) {
          sendJson(res, 400, {
            code: 'VALIDATION_ERROR',
            message: 'Expected OTLP resourceLogs array',
          });
          return;
        }

        const events = decodeOtlpLogs(parsed, config.defaultEnvironment);
        if (events.length === 0) {
          sendJson(res, 200, { partialSuccess: {} });
          return;
        }

        const batches = chunkTelemetryEvents(
          events,
          config.maxBatchEvents,
          config.maxBatchBytes,
        );

        const headerKey =
          typeof req.headers['x-ingestion-key'] === 'string'
            ? req.headers['x-ingestion-key'].trim()
            : undefined;
        let forwarded = 0;
        for (const batch of batches) {
          const result = await forwarder(
            batch,
            config.ingestionKey ? undefined : headerKey,
          );
          if (!result.ok) {
            sendJson(res, result.status >= 400 ? result.status : 502, {
              code: 'FORWARD_FAILED',
              message: `Platform API returned status ${result.status}`,
              details: { forwarded_events: forwarded },
            });
            return;
          }
          forwarded += batch.events.length;
        }

        sendJson(res, 200, { partialSuccess: {} });
        return;
      } catch (err) {
        const statusCode =
          err &&
          typeof err === 'object' &&
          'statusCode' in err &&
          typeof err.statusCode === 'number'
            ? err.statusCode
            : 500;
        sendJson(res, statusCode, {
          code: statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR',
          message:
            err instanceof Error ? err.message : 'Unexpected adapter error',
        });
        return;
      }
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Route not found' });
  });
}
