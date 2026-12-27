import { CollectorMetrics } from './metrics.js';
import { redactText, truncate } from './redact.js';
import {
  COLLECTOR_VERSION,
  type DeploymentRecord,
  type HeartbeatPayload,
  type InfraEvent,
  type InfraEventBatch,
  type SourceType,
} from './types.js';

export type SourceKeysMap = Partial<Record<SourceType, string>>;

export interface DeliveryClientOptions {
  apiBaseUrl: string;
  sourceKeys: SourceKeysMap;
  metrics?: CollectorMetrics;
  collectorVersion?: string;
  maxQueueSize?: number;
  maxDeploymentQueueSize?: number;
  maxBatchSize?: number;
  dedupWindowMs?: number;
  maxDedupEntries?: number;
  heartbeatIntervalMs?: number;
  flushIntervalMs?: number;
  requestTimeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxRetryAfterMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  nowFn?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>) => void;
}

interface SourceLane {
  sourceType: SourceType;
  sourceKey: string;
  eventQueue: InfraEvent[];
  deploymentQueue: DeploymentRecord[];
  dedupMap: Map<string, number>;
  delivered: number;
  dropped: number;
  lastError: string | null;
  flushing: Promise<void> | null;
}

export interface LaneSnapshot {
  source_type: SourceType;
  queue_depth: number;
  delivered: number;
  dropped: number;
  last_error: string | null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number, maxMs: number): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxMs, Math.round(seconds * 1000));
    }
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(maxMs, Math.max(0, parsedDate - nowMs));
  }
  return null;
}

function isPermanentStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function routeToSourceType(route: string): SourceType | null {
  const normalized = route === 'alertmanager' ? 'prometheus' : route;
  const known: SourceType[] = [
    'docker',
    'kubernetes',
    'terraform',
    'ansible',
    'helm',
    'argocd',
    'nginx',
    'postgresql',
    'redis',
    'linux',
    'prometheus',
    'deployment',
    'configuration',
  ];
  return known.includes(normalized as SourceType) ? (normalized as SourceType) : null;
}

export class DeliveryClient {
  private readonly apiBaseUrl: string;
  private readonly lanes = new Map<SourceType, SourceLane>();
  private readonly metrics: CollectorMetrics;
  private readonly collectorVersion: string;
  private readonly maxQueueSize: number;
  private readonly maxDeploymentQueueSize: number;
  private readonly maxBatchSize: number;
  private readonly dedupWindowMs: number;
  private readonly maxDedupEntries: number;
  private readonly heartbeatIntervalMs: number;
  private readonly flushIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
  private readonly onLog: (
    level: 'info' | 'warn' | 'error',
    msg: string,
    meta?: Record<string, unknown>,
  ) => void;

  private flushTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(options: DeliveryClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl.replace(/\/+$/, '');
    this.metrics = options.metrics ?? new CollectorMetrics();
    this.collectorVersion = options.collectorVersion ?? COLLECTOR_VERSION;
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? 2000);
    this.maxDeploymentQueueSize = Math.max(1, options.maxDeploymentQueueSize ?? 500);
    this.maxBatchSize = Math.min(200, Math.max(1, options.maxBatchSize ?? 100));
    this.dedupWindowMs = Math.max(0, options.dedupWindowMs ?? 5 * 60 * 1000);
    this.maxDedupEntries = Math.max(100, options.maxDedupEntries ?? 10_000);
    this.heartbeatIntervalMs = Math.max(1000, options.heartbeatIntervalMs ?? 30_000);
    this.flushIntervalMs = Math.max(100, options.flushIntervalMs ?? 2_000);
    this.requestTimeoutMs = Math.max(50, options.requestTimeoutMs ?? 10_000);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 250);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 15_000);
    this.maxRetryAfterMs = Math.max(this.baseBackoffMs, options.maxRetryAfterMs ?? 60_000);
    this.maxRetries = Math.max(0, options.maxRetries ?? 4);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.randomFn = options.randomFn ?? Math.random;
    this.nowFn = options.nowFn ?? Date.now;
    this.onLog =
      options.onLog ??
      ((level, msg, meta) => {
        console.log(
          JSON.stringify({
            level,
            service: 'infra-collector',
            message: msg,
            ...(meta ? { meta } : {}),
          }),
        );
      });

    for (const [rawType, rawKey] of Object.entries(options.sourceKeys)) {
      const sourceType = routeToSourceType(rawType);
      const sourceKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!sourceType || !sourceKey) {
        continue;
      }
      this.lanes.set(sourceType, {
        sourceType,
        sourceKey,
        eventQueue: [],
        deploymentQueue: [],
        dedupMap: new Map<string, number>(),
        delivered: 0,
        dropped: 0,
        lastError: null,
        flushing: null,
      });
    }
  }

  /** Uses new keys for the sources that are already configured, without losing queued events. */
  rotateKeys(keys: SourceKeysMap): SourceType[] {
    const changed: SourceType[] = [];
    for (const [rawType, rawKey] of Object.entries(keys)) {
      const sourceType = routeToSourceType(rawType);
      const lane = sourceType ? this.lanes.get(sourceType) : undefined;
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (lane && key && key !== lane.sourceKey) {
        lane.sourceKey = key;
        changed.push(lane.sourceType);
      }
    }
    return changed;
  }

  get configuredSourceTypes(): SourceType[] {
    return [...this.lanes.keys()];
  }

  get queueDepth(): number {
    let total = 0;
    for (const lane of this.lanes.values()) {
      total += lane.eventQueue.length + lane.deploymentQueue.length;
    }
    return total;
  }

  get dropped(): number {
    return this.metrics.dropped;
  }

  get delivered(): number {
    return this.metrics.delivered;
  }

  resolveLaneForEvent(sourceType: SourceType): SourceLane | null {
    const direct = this.lanes.get(sourceType);
    if (direct) {
      return direct;
    }
    if (sourceType === 'deployment') {
      return this.lanes.get('configuration') ?? null;
    }
    if (sourceType === 'configuration') {
      return this.lanes.get('deployment') ?? null;
    }
    return null;
  }

  resolveLaneForDeployment(): SourceLane | null {
    return this.lanes.get('deployment') ?? this.lanes.get('configuration') ?? null;
  }

  hasKeyForSource(sourceType: SourceType): boolean {
    return this.resolveLaneForEvent(sourceType) !== null;
  }

  laneSnapshot(sourceType: SourceType): LaneSnapshot | null {
    const lane = this.lanes.get(sourceType);
    if (!lane) {
      return null;
    }
    return {
      source_type: lane.sourceType,
      queue_depth: lane.eventQueue.length + lane.deploymentQueue.length,
      delivered: lane.delivered,
      dropped: lane.dropped,
      last_error: lane.lastError,
    };
  }

  start(): void {
    if (this.flushTimer || this.heartbeatTimer) {
      return;
    }
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();

    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeats();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  async stopAndFlush(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    await this.flush();
  }

  enqueueEvents(events: InfraEvent[]): {
    enqueued: number;
    deduplicated: number;
    dropped: number;
    unconfigured: number;
  } {
    const nowMs = this.nowFn();
    let enqueued = 0;
    let deduplicated = 0;
    let dropped = 0;
    let unconfigured = 0;

    for (const event of events) {
      const lane = this.resolveLaneForEvent(event.source_type);
      if (!lane) {
        unconfigured += 1;
        continue;
      }

      this.pruneDedup(lane, nowMs);
      const dedupKey = `${event.event_key}\0${event.event_time}`;
      const seenAt = lane.dedupMap.get(dedupKey);
      if (this.dedupWindowMs > 0 && seenAt !== undefined && nowMs - seenAt < this.dedupWindowMs) {
        deduplicated += 1;
        this.metrics.deduplicated += 1;
        continue;
      }

      if (lane.dedupMap.size >= this.maxDedupEntries) {
        const oldestKey = lane.dedupMap.keys().next().value;
        if (oldestKey !== undefined) {
          lane.dedupMap.delete(oldestKey);
        }
      }
      lane.dedupMap.set(dedupKey, nowMs);

      if (lane.eventQueue.length >= this.maxQueueSize) {
        const dropIndex = lane.eventQueue.findIndex((item) => item.severity === 'info');
        if (dropIndex >= 0) {
          lane.eventQueue.splice(dropIndex, 1);
        } else {
          lane.eventQueue.shift();
        }
        dropped += 1;
        lane.dropped += 1;
        this.metrics.dropped += 1;
      }

      lane.eventQueue.push({
        ...event,
        ...(event.attributes ? { attributes: { ...event.attributes } } : {}),
      });
      enqueued += 1;
    }

    this.metrics.queueDepth = this.queueDepth;
    return { enqueued, deduplicated, dropped, unconfigured };
  }

  enqueueDeployments(records: DeploymentRecord[]): {
    enqueued: number;
    dropped: number;
    unconfigured: number;
  } {
    let enqueued = 0;
    let dropped = 0;
    const lane = this.resolveLaneForDeployment();

    if (!lane) {
      return { enqueued: 0, dropped: 0, unconfigured: records.length };
    }

    for (const record of records) {
      if (lane.deploymentQueue.length >= this.maxDeploymentQueueSize) {
        lane.deploymentQueue.shift();
        dropped += 1;
        lane.dropped += 1;
        this.metrics.dropped += 1;
      }
      lane.deploymentQueue.push({ ...record });
      enqueued += 1;
    }
    this.metrics.queueDepth = this.queueDepth;
    return { enqueued, dropped, unconfigured: 0 };
  }

  async flush(): Promise<void> {
    await Promise.all([...this.lanes.values()].map((lane) => this.flushLane(lane)));
    this.metrics.queueDepth = this.queueDepth;
  }

  heartbeatPayload(sourceType: SourceType): HeartbeatPayload | null {
    const lane = this.lanes.get(sourceType);
    if (!lane) {
      return null;
    }
    return {
      collector_version: this.collectorVersion,
      queue_depth: lane.eventQueue.length + lane.deploymentQueue.length,
      dropped: lane.dropped,
      delivered: lane.delivered,
      last_error: lane.lastError,
    };
  }

  async sendHeartbeats(): Promise<Record<string, boolean>> {
    const entries = await Promise.all(
      [...this.lanes.values()].map(async (lane): Promise<[string, boolean]> => {
        const ok = await this.sendHeartbeatForLane(lane);
        return [lane.sourceType, ok];
      }),
    );
    return Object.fromEntries(entries);
  }

  private async sendHeartbeatForLane(lane: SourceLane): Promise<boolean> {
    const payload: HeartbeatPayload = {
      collector_version: this.collectorVersion,
      queue_depth: lane.eventQueue.length + lane.deploymentQueue.length,
      dropped: lane.dropped,
      delivered: lane.delivered,
      last_error: lane.lastError,
    };
    try {
      const response = await this.fetchImpl(`${this.apiBaseUrl}/api/v1/infrastructure/heartbeat`, {
        method: 'POST',
        headers: this.buildHeaders(lane.sourceKey),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!response.ok) {
        this.recordLaneError(lane, `Heartbeat failed with HTTP ${response.status}`);
        return false;
      }
      return true;
    } catch (err) {
      this.recordLaneError(
        lane,
        `Heartbeat network error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private flushLane(lane: SourceLane): Promise<void> {
    if (lane.flushing) {
      return lane.flushing;
    }
    lane.flushing = this.drainLane(lane).finally(() => {
      lane.flushing = null;
      this.metrics.queueDepth = this.queueDepth;
    });
    return lane.flushing;
  }

  private async drainLane(lane: SourceLane): Promise<void> {
    while (lane.eventQueue.length > 0) {
      const batch = lane.eventQueue.splice(0, this.maxBatchSize);
      this.metrics.queueDepth = this.queueDepth;
      const body: InfraEventBatch = {
        schema_version: 1,
        events: batch,
      };
      const outcome = await this.postWithRetry(lane, '/api/v1/infrastructure/events', body);
      if (outcome === 'delivered') {
        lane.delivered += batch.length;
        this.metrics.delivered += batch.length;
        lane.lastError = null;
      } else if (outcome === 'permanent_failure') {
        lane.dropped += batch.length;
        this.metrics.dropped += batch.length;
      } else {
        const available = this.maxQueueSize - lane.eventQueue.length;
        if (available > 0) {
          const toRequeue = batch.slice(-available);
          const overflow = batch.length - toRequeue.length;
          lane.eventQueue.unshift(...toRequeue);
          if (overflow > 0) {
            lane.dropped += overflow;
            this.metrics.dropped += overflow;
          }
        } else {
          lane.dropped += batch.length;
          this.metrics.dropped += batch.length;
        }
        break;
      }
    }

    while (lane.deploymentQueue.length > 0) {
      const record = lane.deploymentQueue.shift()!;
      this.metrics.queueDepth = this.queueDepth;
      const outcome = await this.postWithRetry(lane, '/api/v1/infrastructure/deployments', record);
      if (outcome === 'delivered') {
        lane.delivered += 1;
        this.metrics.delivered += 1;
        lane.lastError = null;
      } else if (outcome === 'permanent_failure') {
        lane.dropped += 1;
        this.metrics.dropped += 1;
      } else {
        if (lane.deploymentQueue.length < this.maxDeploymentQueueSize) {
          lane.deploymentQueue.unshift(record);
        } else {
          lane.dropped += 1;
          this.metrics.dropped += 1;
        }
        break;
      }
    }
  }

  private async postWithRetry(
    lane: SourceLane,
    path: string,
    payload: InfraEventBatch | DeploymentRecord,
  ): Promise<'delivered' | 'permanent_failure' | 'retry_exhausted'> {
    const url = `${this.apiBaseUrl}${path}`;
    const serialized = JSON.stringify(payload);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: this.buildHeaders(lane.sourceKey),
          body: serialized,
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });

        if (response.ok) {
          return 'delivered';
        }

        if (isPermanentStatus(response.status)) {
          this.metrics.deliveryErrors += 1;
          this.recordLaneError(lane, `Permanent failure HTTP ${response.status} on ${path}`);
          this.onLog('error', 'Permanent delivery failure, dropping payload', {
            source_type: lane.sourceType,
            path,
            status: response.status,
          });
          return 'permanent_failure';
        }

        if (isRetryableStatus(response.status)) {
          this.metrics.deliveryErrors += 1;
          this.recordLaneError(lane, `Transient failure HTTP ${response.status} on ${path}`);
          if (attempt >= this.maxRetries) {
            return 'retry_exhausted';
          }
          const retryAfterMs = parseRetryAfterMs(
            response.headers?.get?.('retry-after') ?? null,
            this.nowFn(),
            this.maxRetryAfterMs,
          );
          const delayMs = retryAfterMs ?? this.computeBackoffMs(attempt);
          await this.sleepFn(delayMs);
          continue;
        }

        this.metrics.deliveryErrors += 1;
        this.recordLaneError(lane, `Unexpected HTTP ${response.status} on ${path}`);
        return 'permanent_failure';
      } catch (err) {
        this.metrics.deliveryErrors += 1;
        const msg = err instanceof Error ? err.message : String(err);
        this.recordLaneError(lane, `Network error on ${path}: ${msg}`);
        if (attempt >= this.maxRetries) {
          return 'retry_exhausted';
        }
        await this.sleepFn(this.computeBackoffMs(attempt));
      }
    }

    return 'retry_exhausted';
  }

  private computeBackoffMs(attempt: number): number {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
    const jitterFactor = 0.5 + this.randomFn() * 0.5;
    return Math.round(exp * jitterFactor);
  }

  private buildHeaders(sourceKey: string): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-source-key': sourceKey,
    };
  }

  private pruneDedup(lane: SourceLane, nowMs: number): void {
    if (this.dedupWindowMs <= 0) {
      lane.dedupMap.clear();
      return;
    }
    for (const [key, seenAt] of lane.dedupMap) {
      if (nowMs - seenAt >= this.dedupWindowMs) {
        lane.dedupMap.delete(key);
      }
    }
  }

  private recordLaneError(lane: SourceLane, rawMessage: string): void {
    lane.lastError = truncate(redactText(rawMessage), 256);
  }
}
