import { readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { gunzipSync } from 'node:zlib';
import {
  type CanonicalSpanBatch,
  type CanonicalTelemetryBatch,
  chunkTelemetryEvents,
  chunkTraceSpans,
  decodeOtlpLogsByNamespace,
  decodeOtlpTracesByNamespace,
  type OtlpExportLogsRequest,
  type OtlpExportTracesRequest,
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

export type SpanBatchForwarder = (
  batch: CanonicalSpanBatch,
  ingestionKeyOverride?: string,
) => Promise<ForwardResult>;

export interface AdapterConfig {
  port: number;
  apiBaseUrl: string;
  ingestionKey: string;
  projectKeys?: Record<string, string>;
  defaultEnvironment: TelemetryEnvironment;
  maxBodyBytes: number;
  maxBatchEvents: number;
  maxBatchBytes: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  forwarder?: BatchForwarder;
  spanForwarder?: SpanBatchForwarder;
  /** Read for every request, so a rotated key is used without a restart. */
  ingestionKeyFile?: string;
}

function readKeyFile(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

export function parseProjectKeys(
  raw: string | undefined,
): Record<string, string> | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('PROJECT_KEYS must be valid JSON object');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PROJECT_KEYS must be a JSON object mapping namespace to key');
  }
  const result: Record<string, string> = {};
  for (const [namespace, key] of Object.entries(parsed)) {
    if (typeof key !== 'string' || !key.trim()) {
      throw new Error(`PROJECT_KEYS entry for "${namespace}" must be a non-empty string`);
    }
    result[namespace.trim()] = key.trim();
  }
  return result;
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
  const projectKeys = parseProjectKeys(process.env.PROJECT_KEYS);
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
    ...(projectKeys ? { projectKeys } : {}),
    ...(process.env.INGESTION_KEY_FILE ? { ingestionKeyFile: process.env.INGESTION_KEY_FILE } : {}),
    defaultEnvironment,
    maxBodyBytes: Number(process.env.ADAPTER_MAX_BODY_BYTES ?? 4 * 1024 * 1024),
    maxBatchEvents: Number(process.env.INGESTION_MAX_BATCH_EVENTS ?? 500),
    maxBatchBytes: Number(process.env.INGESTION_MAX_BATCH_BYTES ?? 1048576),
    maxRetries: Number(process.env.ADAPTER_MAX_RETRIES ?? 2),
    retryBaseDelayMs: Number(process.env.ADAPTER_RETRY_BASE_DELAY_MS ?? 100),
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function createJsonPostForwarder<T>(
  url: string,
  defaultKey: string,
  maxRetries: number,
  retryBaseDelayMs: number,
): (batch: T, keyOverride?: string) => Promise<ForwardResult> {
  return async (batch: T, keyOverride?: string): Promise<ForwardResult> => {
    const effectiveKey = keyOverride || defaultKey || '';
    const payload = JSON.stringify(batch);
    let lastResult: ForwardResult = { ok: false, status: 502 };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(effectiveKey ? { 'x-ingestion-key': effectiveKey } : {}),
          },
          body: payload,
        });

        let body: unknown;
        try {
          body = await response.json();
        } catch {
          body = undefined;
        }

        lastResult = { ok: response.ok, status: response.status, body };
        if (response.ok || !isRetryableStatus(response.status) || attempt === maxRetries) {
          return lastResult;
        }
      } catch {
        lastResult = { ok: false, status: 502 };
        if (attempt === maxRetries) {
          return lastResult;
        }
      }

      if (retryBaseDelayMs > 0) {
        await sleep(retryBaseDelayMs * 2 ** attempt);
      }
    }

    return lastResult;
  };
}

export function createHttpForwarder(
  apiBaseUrl: string,
  ingestionKey: string,
  options?: { maxRetries?: number; retryBaseDelayMs?: number },
): BatchForwarder {
  return createJsonPostForwarder<CanonicalTelemetryBatch>(
    `${apiBaseUrl}/api/v1/telemetry/logs`,
    ingestionKey,
    options?.maxRetries ?? 2,
    options?.retryBaseDelayMs ?? 100,
  );
}

export function createSpanHttpForwarder(
  apiBaseUrl: string,
  ingestionKey: string,
  options?: { maxRetries?: number; retryBaseDelayMs?: number },
): SpanBatchForwarder {
  return createJsonPostForwarder<CanonicalSpanBatch>(
    `${apiBaseUrl}/api/v1/telemetry/spans`,
    ingestionKey,
    options?.maxRetries ?? 2,
    options?.retryBaseDelayMs ?? 100,
  );
}

/** Records that the platform refused, counted from its answer to one batch. */
function rejectedIn(result: ForwardResult): number {
  const count = (result.body as { rejected_count?: unknown } | undefined)?.rejected_count;
  return typeof count === 'number' && count > 0 ? count : 0;
}

/** OTLP reports records that were refused in an accepted request, so a sender can notice them. */
function partialSuccess(field: 'rejectedLogRecords' | 'rejectedSpans', rejected: number): Record<string, unknown> {
  return rejected === 0
    ? {}
    : { [field]: String(rejected), errorMessage: `${rejected} records did not match the telemetry schema and were not stored` };
}

function resolveNamespaceKey(
  namespace: string | null,
  config: AdapterConfig,
  headerKey: string | undefined,
): { ok: true; key: string | undefined } | { ok: false; namespace: string } {
  // The caller's own key names its project. The keys configured here are only for senders without one.
  if (headerKey) {
    return { ok: true, key: headerKey };
  }
  if (namespace !== null && config.projectKeys) {
    const mapped = Object.prototype.hasOwnProperty.call(config.projectKeys, namespace)
      ? config.projectKeys[namespace]
      : undefined;
    if (!mapped) {
      return { ok: false, namespace };
    }
    return { ok: true, key: mapped };
  }
  const fileKey = config.ingestionKeyFile ? readKeyFile(config.ingestionKeyFile) : '';
  return { ok: true, key: fileKey || config.ingestionKey };
}

export function createAdapterServer(config: AdapterConfig): Server {
  const retryOptions = {
    maxRetries: config.maxRetries ?? 2,
    retryBaseDelayMs: config.retryBaseDelayMs ?? 100,
  };
  const logForwarder =
    config.forwarder ??
    createHttpForwarder(config.apiBaseUrl, config.ingestionKey, retryOptions);
  const spanForwarder =
    config.spanForwarder ??
    createSpanHttpForwarder(config.apiBaseUrl, config.ingestionKey, retryOptions);

  async function parseOtlpBody<T>(req: IncomingMessage): Promise<T | null> {
    const rawBody = await readBody(req, config.maxBodyBytes);
    const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase();
    const bodyBuf = encoding.includes('gzip') ? gunzipSync(rawBody) : rawBody;
    try {
      return JSON.parse(bodyBuf.toString('utf8')) as T;
    } catch {
      return null;
    }
  }

  return createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0];

    if (method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { status: 'ok', service: 'telemetry-adapter' });
      return;
    }

    if (method === 'GET' && urlPath === '/ready') {
      const hasProjectKeys =
        config.projectKeys !== undefined &&
        Object.keys(config.projectKeys).length > 0;
      if (
        !config.ingestionKey &&
        !(config.ingestionKeyFile && readKeyFile(config.ingestionKeyFile)) &&
        !hasProjectKeys &&
        !config.forwarder &&
        !config.spanForwarder
      ) {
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
        const parsed = await parseOtlpBody<OtlpExportLogsRequest>(req);
        if (parsed === null) {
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

        const groups = decodeOtlpLogsByNamespace(
          parsed,
          config.defaultEnvironment,
        );
        const headerKey =
          typeof req.headers['x-ingestion-key'] === 'string'
            ? req.headers['x-ingestion-key'].trim()
            : undefined;

        // Validate all namespaces before forwarding any batch
        const resolvedGroups: Array<{ key: string | undefined; events: typeof groups[number]['events'] }> = [];
        for (const group of groups) {
          if (group.events.length === 0) continue;
          const resolution = resolveNamespaceKey(group.namespace, config, headerKey);
          if (!resolution.ok) {
            sendJson(res, 403, {
              code: 'UNKNOWN_NAMESPACE',
              message: `Unknown service.namespace: ${resolution.namespace}`,
            });
            return;
          }
          resolvedGroups.push({ key: resolution.key, events: group.events });
        }

        if (resolvedGroups.length === 0) {
          sendJson(res, 200, { partialSuccess: {} });
          return;
        }

        let forwarded = 0;
        let rejected = 0;
        for (const group of resolvedGroups) {
          const batches = chunkTelemetryEvents(
            group.events,
            config.maxBatchEvents,
            config.maxBatchBytes,
          );
          for (const batch of batches) {
            const result = await logForwarder(batch, group.key);
            if (!result.ok) {
              sendJson(res, result.status >= 400 ? result.status : 502, {
                code: 'FORWARD_FAILED',
                message: `Platform API returned status ${result.status}`,
                details: { forwarded_events: forwarded },
              });
              return;
            }
            forwarded += batch.events.length;
            rejected += rejectedIn(result);
          }
        }

        sendJson(res, 200, { partialSuccess: partialSuccess('rejectedLogRecords', rejected) });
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

    if (method === 'POST' && urlPath === '/v1/traces') {
      try {
        const parsed = await parseOtlpBody<OtlpExportTracesRequest>(req);
        if (parsed === null) {
          sendJson(res, 400, {
            code: 'INVALID_JSON',
            message: 'Request body must be valid JSON',
          });
          return;
        }

        if (!parsed || !Array.isArray(parsed.resourceSpans)) {
          sendJson(res, 400, {
            code: 'VALIDATION_ERROR',
            message: 'Expected OTLP resourceSpans array',
          });
          return;
        }

        const groups = decodeOtlpTracesByNamespace(
          parsed,
          config.defaultEnvironment,
        );
        const headerKey =
          typeof req.headers['x-ingestion-key'] === 'string'
            ? req.headers['x-ingestion-key'].trim()
            : undefined;

        // Validate all namespaces before forwarding any batch
        const resolvedGroups: Array<{ key: string | undefined; spans: typeof groups[number]['spans'] }> = [];
        for (const group of groups) {
          if (group.spans.length === 0) continue;
          const resolution = resolveNamespaceKey(group.namespace, config, headerKey);
          if (!resolution.ok) {
            sendJson(res, 403, {
              code: 'UNKNOWN_NAMESPACE',
              message: `Unknown service.namespace: ${resolution.namespace}`,
            });
            return;
          }
          resolvedGroups.push({ key: resolution.key, spans: group.spans });
        }

        if (resolvedGroups.length === 0) {
          sendJson(res, 200, { partialSuccess: {} });
          return;
        }

        let forwarded = 0;
        let rejected = 0;
        for (const group of resolvedGroups) {
          const batches = chunkTraceSpans(
            group.spans,
            config.maxBatchEvents,
            config.maxBatchBytes,
          );
          for (const batch of batches) {
            const result = await spanForwarder(batch, group.key);
            if (!result.ok) {
              sendJson(res, result.status >= 400 ? result.status : 502, {
                code: 'FORWARD_FAILED',
                message: `Platform API returned status ${result.status}`,
                details: { forwarded_spans: forwarded },
              });
              return;
            }
            forwarded += batch.spans.length;
            rejected += rejectedIn(result);
          }
        }

        sendJson(res, 200, { partialSuccess: partialSuccess('rejectedSpans', rejected) });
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
