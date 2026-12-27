import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { ingestNginxChunk, NginxAccessAggregator } from './adapters/nginx.js';
import { normalizePostgresql } from './adapters/postgresql.js';
import { DeliveryClient, routeToSourceType, type SourceKeysMap } from './delivery.js';
import { CollectorMetrics } from './metrics.js';
import { DockerPoller } from './pollers/docker.js';
import { KubernetesPoller } from './pollers/kubernetes.js';
import { RedisPoller } from './pollers/redis.js';
import { FileTailPoller } from './pollers/tail.js';
import { isRecord, parseEnvironment, redactText } from './redact.js';
import { createCollectorServer } from './server.js';
import type { AdapterContext } from './types.js';

function parseServiceMap(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {};
    }
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) {
        map[key] = value.trim();
      }
    }
    return map;
  } catch {
    return {};
  }
}

function parseSourceKeys(raw: string | undefined): SourceKeysMap {
  if (!raw || !raw.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {};
    }
    const keys: SourceKeysMap = {};
    for (const [rawType, rawKey] of Object.entries(parsed)) {
      const sourceType = routeToSourceType(rawType);
      if (sourceType && typeof rawKey === 'string' && rawKey.trim()) {
        keys[sourceType] = rawKey.trim();
      }
    }
    return keys;
  } catch {
    return {};
  }
}

function parseLabelFilter(raw: string | undefined): Record<string, string> | undefined {
  if (!raw || !raw.trim()) {
    return undefined;
  }
  const filter: Record<string, string> = {};
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key && val) {
      filter[key] = val;
    }
  }
  return Object.keys(filter).length > 0 ? filter : undefined;
}

function parseList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function logJson(level: string, message: string, meta?: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      level,
      service: 'infra-collector',
      message: redactText(message),
      ...(meta
        ? {
            meta: Object.fromEntries(
              Object.entries(meta).map(([k, v]) => [k, typeof v === 'string' ? redactText(v) : v]),
            ),
          }
        : {}),
    }),
  );
}

const portRaw = Number(process.env.COLLECTOR_PORT ?? process.env.PORT ?? 4330);
const port = Number.isFinite(portRaw) ? portRaw : 4330;
const inboundToken = (process.env.COLLECTOR_INBOUND_TOKEN ?? '').trim();
if (!inboundToken) {
  logJson('error', 'COLLECTOR_INBOUND_TOKEN is required to start the HTTP receiver');
  process.exit(1);
}

const apiBaseUrl = (process.env.PLATFORM_API_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const sourceKeysFile = process.env.SOURCE_KEYS_FILE?.trim();
const readSourceKeys = (): SourceKeysMap => {
  if (!sourceKeysFile) return {};
  try {
    return parseSourceKeys(readFileSync(sourceKeysFile, 'utf8'));
  } catch {
    return {};
  }
};
const sourceKeys = { ...parseSourceKeys(process.env.SOURCE_KEYS), ...readSourceKeys() };
const queueSize = Number(process.env.COLLECTOR_MAX_QUEUE_SIZE ?? 2000);
const batchSize = Number(process.env.COLLECTOR_MAX_BATCH_SIZE ?? 100);
const heartbeatIntervalMs = Number(process.env.COLLECTOR_HEARTBEAT_INTERVAL_MS ?? 30_000);

const context: AdapterContext = {
  environment: parseEnvironment(process.env.COLLECTOR_ENVIRONMENT ?? process.env.APP_ENV),
  cluster: process.env.COLLECTOR_CLUSTER?.trim() || null,
  namespace: process.env.COLLECTOR_NAMESPACE?.trim() || null,
  host: process.env.COLLECTOR_HOST?.trim() || hostname(),
  serviceMap: parseServiceMap(process.env.SERVICE_MAP),
  labelFilter: parseLabelFilter(process.env.COLLECTOR_LABEL_FILTER),
  allowedUnits: process.env.COLLECTOR_LINUX_UNITS ? parseList(process.env.COLLECTOR_LINUX_UNITS) : undefined,
};

const metrics = new CollectorMetrics();
const delivery = new DeliveryClient({
  apiBaseUrl,
  sourceKeys,
  metrics,
  maxQueueSize: Number.isFinite(queueSize) ? queueSize : 2000,
  maxBatchSize: Number.isFinite(batchSize) ? batchSize : 100,
  heartbeatIntervalMs: Number.isFinite(heartbeatIntervalMs) ? heartbeatIntervalMs : 30_000,
});

const server = createCollectorServer({
  inboundToken,
  context,
  delivery,
  metrics,
});

const stopCallbacks: Array<() => void> = [];

if (sourceKeysFile) {
  const timer = setInterval(() => {
    const changed = delivery.rotateKeys(readSourceKeys());
    if (changed.length > 0) logJson('info', 'Source keys rotated', { sources: changed });
  }, 2_000);
  timer.unref();
  stopCallbacks.push(() => clearInterval(timer));
}

if (process.env.DOCKER_API_URL?.trim()) {
  if (!context.labelFilter || Object.keys(context.labelFilter).length === 0) {
    logJson('error', 'COLLECTOR_LABEL_FILTER is required when DOCKER_API_URL is configured');
    process.exit(1);
  }
  const dockerPoller = new DockerPoller({
    apiUrl: process.env.DOCKER_API_URL.trim(),
    ctx: context,
    onEvents: (events) => {
      metrics.recordAdapterEvents('docker', events.length);
      delivery.enqueueEvents(events);
    },
    onError: (err) => {
      metrics.recordAdapterError('docker');
      logJson('warn', 'Docker poller error', {
        error: err instanceof Error ? err.message : String(err),
      });
    },
  });
  dockerPoller.start();
  stopCallbacks.push(() => dockerPoller.stop());
}

if (process.env.KUBE_API_URL?.trim()) {
  const namespaces = parseList(process.env.KUBE_NAMESPACES);
  const kubePoller = new KubernetesPoller({
    apiUrl: process.env.KUBE_API_URL.trim(),
    namespaces,
    tokenFile: process.env.KUBE_TOKEN_FILE?.trim() || undefined,
    caFile: process.env.KUBE_CA_FILE?.trim() || undefined,
    ctx: context,
    onEvents: (events) => {
      metrics.recordAdapterEvents('kubernetes', events.length);
      delivery.enqueueEvents(events);
    },
    onError: (err) => {
      metrics.recordAdapterError('kubernetes');
      logJson('warn', 'Kubernetes poller error', {
        error: err instanceof Error ? err.message : String(err),
      });
    },
  });
  kubePoller.start();
  stopCallbacks.push(() => kubePoller.stop());
}

const nginxFiles = parseList(process.env.NGINX_LOG_FILES);
if (nginxFiles.length > 0) {
  const nginxAggregator = new NginxAccessAggregator();
  const nginxTail = new FileTailPoller({
    files: nginxFiles,
    onChunk: (_file, text) => {
      const events = ingestNginxChunk(text, context, nginxAggregator, Date.now());
      if (events.length > 0) {
        metrics.recordAdapterEvents('nginx', events.length);
        delivery.enqueueEvents(events);
      }
    },
    onError: (file, err) => {
      metrics.recordAdapterError('nginx');
      logJson('warn', 'Nginx tail error', {
        file,
        error: err instanceof Error ? err.message : String(err),
      });
    },
  });
  nginxTail.start();
  stopCallbacks.push(() => {
    nginxTail.stop();
    const trailing = nginxAggregator.flush(context);
    if (trailing.length > 0) {
      metrics.recordAdapterEvents('nginx', trailing.length);
      delivery.enqueueEvents(trailing);
    }
  });
}

const pgFiles = parseList(process.env.POSTGRES_LOG_FILES);
if (pgFiles.length > 0) {
  const pgTail = new FileTailPoller({
    files: pgFiles,
    onChunk: (_file, text) => {
      const events = normalizePostgresql(text, context);
      if (events.length > 0) {
        metrics.recordAdapterEvents('postgresql', events.length);
        delivery.enqueueEvents(events);
      }
    },
    onError: (file, err) => {
      metrics.recordAdapterError('postgresql');
      logJson('warn', 'PostgreSQL tail error', {
        file,
        error: err instanceof Error ? err.message : String(err),
      });
    },
  });
  pgTail.start();
  stopCallbacks.push(() => pgTail.stop());
}

if (process.env.REDIS_MONITOR_URL?.trim()) {
  const redisPoller = new RedisPoller({
    monitorUrl: process.env.REDIS_MONITOR_URL.trim(),
    ctx: context,
    onEvents: (events) => {
      metrics.recordAdapterEvents('redis', events.length);
      delivery.enqueueEvents(events);
    },
    onError: (err) => {
      metrics.recordAdapterError('redis');
      logJson('warn', 'Redis poller error', {
        error: err instanceof Error ? err.message : String(err),
      });
    },
  });
  redisPoller.start();
  stopCallbacks.push(() => redisPoller.stop());
}

delivery.start();
server.listen(port, '0.0.0.0', () => {
  logJson('info', `Listening on 0.0.0.0:${port}`);
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logJson('info', `Received ${signal}, flushing queues and shutting down`);
  for (const stop of stopCallbacks) {
    stop();
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await delivery.stopAndFlush();
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
