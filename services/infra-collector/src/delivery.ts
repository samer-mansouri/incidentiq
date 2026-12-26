import { CollectorMetrics } from './metrics.js';
import { redactText, truncate } from './redact.js';
import {
  COLLECTOR_VERSION,
  type DeploymentRecord,
  type HeartbeatPayload,
  type InfraEvent,
  type InfraEventBatch,
} from './types.js';

export interface DeliveryClientOptions {
  apiBaseUrl: string;
  sourceKey: string;
  metrics?: CollectorMetrics;
  collectorVersion?: string;
  maxQueueSize?: number;
  maxDeploymentQueueSize?: number;
  maxBatchSize?: number;
  dedupWindowMs?: number;
  maxDedupEntries?: number;
  heartbeatIntervalMs?: number;
  flushIntervalMs?: number;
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

interface DedupEntry {
  firstSeenMs: number;
  lastSeenMs: number;
  count: number;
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

export class DeliveryClient {
  private readonly apiBaseUrl: string;
  private readonly sourceKey: string;
  private readonly metrics: CollectorMetrics;
  private readonly collectorVersion: string;
  private readonly maxQueueSize: number;
  private readonly maxDeploymentQueueSize: number;
  private readonly maxBatchSize: number;
  private readonly dedupWindowMs: number;
  private readonly maxDedupEntries: number;
  private readonly heartbeatIntervalMs: number;
  private readonly flushIntervalMs: number;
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

  private readonly eventQueue: InfraEvent[] = [];
  private readonly deploymentQueue: DeploymentRecord[] = [];
  private readonly dedupMap = new Map<string, DedupEntry>();
  private lastError: string | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private stopped = false;

  constructor(options: DeliveryClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl.replace(/\/+$/, '');
    this.sourceKey = options.sourceKey;
    this.metrics = options.metrics ?? new CollectorMetrics();
    this.collectorVersion = options.collectorVersion ?? COLLECTOR_VERSION;
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? 2000);
    this.maxDeploymentQueueSize = Math.max(1, options.maxDeploymentQueueSize ?? 500);
    this.maxBatchSize = Math.min(200, Math.max(1, options.maxBatchSize ?? 100));
    this.dedupWindowMs = Math.max(0, options.dedupWindowMs ?? 5 * 60 * 1000);
    this.maxDedupEntries = Math.max(100, options.maxDedupEntries ?? 10_000);
    this.heartbeatIntervalMs = Math.max(1000, options.heartbeatIntervalMs ?? 30_000);
    this.flushIntervalMs = Math.max(100, options.flushIntervalMs ?? 2_000);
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
  }

  get queueDepth(): number {
    return this.eventQueue.length + this.deploymentQueue.length;
  }

  get dropped(): number {
    return this.metrics.dropped;
  }

  get delivered(): number {
    return this.metrics.delivered;
  }

  get currentLastError(): string | null {
    return this.lastError;
  }

  start(): void {
    if (this.flushTimer || this.heartbeatTimer) {
      return;
    }
    this.stopped = false;
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();

    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  async stopAndFlush(): Promise<void> {
    this.stopped = true;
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

  enqueueEvents(events: InfraEvent[]): { enqueued: number; deduplicated: number; dropped: number } {
    const nowMs = this.nowFn();
    this.pruneDedup(nowMs);
    let enqueued = 0;
    let deduplicated = 0;
    let dropped = 0;

    for (const event of events) {
      const existing = this.dedupMap.get(event.event_key);
      if (this.dedupWindowMs > 0 && existing && nowMs - existing.firstSeenMs < this.dedupWindowMs) {
        existing.count += 1;
        existing.lastSeenMs = nowMs;
        deduplicated += 1;
        this.metrics.deduplicated += 1;
        this.aggregateQueuedEvent(event.event_key, event.observed_time, existing.count);
        continue;
      }

      if (this.dedupMap.size >= this.maxDedupEntries) {
        const oldestKey = this.dedupMap.keys().next().value;
        if (oldestKey !== undefined) {
          this.dedupMap.delete(oldestKey);
        }
      }
      this.dedupMap.set(event.event_key, {
        firstSeenMs: nowMs,
        lastSeenMs: nowMs,
        count: 1,
      });

      if (this.eventQueue.length >= this.maxQueueSize) {
        const dropIndex = this.eventQueue.findIndex((item) => item.severity === 'info');
        if (dropIndex >= 0) {
          this.eventQueue.splice(dropIndex, 1);
        } else {
          this.eventQueue.shift();
        }
        dropped += 1;
        this.metrics.dropped += 1;
      }

      this.eventQueue.push({
        ...event,
        ...(event.attributes ? { attributes: { ...event.attributes } } : {}),
      });
      enqueued += 1;
    }

    this.metrics.queueDepth = this.queueDepth;
    return { enqueued, deduplicated, dropped };
  }

  enqueueDeployments(records: DeploymentRecord[]): { enqueued: number; dropped: number } {
    let enqueued = 0;
    let dropped = 0;
    for (const record of records) {
      if (this.deploymentQueue.length >= this.maxDeploymentQueueSize) {
        this.deploymentQueue.shift();
        dropped += 1;
        this.metrics.dropped += 1;
      }
      this.deploymentQueue.push({ ...record });
      enqueued += 1;
    }
    this.metrics.queueDepth = this.queueDepth;
    return { enqueued, dropped };
  }

  async flush(): Promise<void> {
    if (this.flushing) {
      return this.flushing;
    }
    this.flushing = this.drainQueues().finally(() => {
      this.flushing = null;
      this.metrics.queueDepth = this.queueDepth;
    });
    return this.flushing;
  }

  heartbeatPayload(): HeartbeatPayload {
    return {
      collector_version: this.collectorVersion,
      queue_depth: this.queueDepth,
      dropped: this.metrics.dropped,
      delivered: this.metrics.delivered,
      last_error: this.lastError,
    };
  }

  async sendHeartbeat(): Promise<boolean> {
    const payload = this.heartbeatPayload();
    try {
      const response = await this.fetchImpl(`${this.apiBaseUrl}/api/v1/infrastructure/heartbeat`, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        this.recordError(`Heartbeat failed with HTTP ${response.status}`);
        return false;
      }
      return true;
    } catch (err) {
      this.recordError(
        `Heartbeat network error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  getDedupCount(eventKey: string): number {
    return this.dedupMap.get(eventKey)?.count ?? 0;
  }

  private async drainQueues(): Promise<void> {
    while (this.eventQueue.length > 0) {
      const batch = this.eventQueue.splice(0, this.maxBatchSize);
      this.metrics.queueDepth = this.queueDepth;
      const body: InfraEventBatch = {
        schema_version: 1,
        events: batch,
      };
      const outcome = await this.postWithRetry('/api/v1/infrastructure/events', body);
      if (outcome === 'delivered') {
        this.metrics.delivered += batch.length;
        this.lastError = null;
      } else if (outcome === 'permanent_failure') {
        this.metrics.dropped += batch.length;
      } else {
        // Requeue at front only if still running; count drop if shutting down or overflowing.
        const available = this.maxQueueSize - this.eventQueue.length;
        if (available > 0) {
          const toRequeue = batch.slice(-available);
          const overflow = batch.length - toRequeue.length;
          this.eventQueue.unshift(...toRequeue);
          if (overflow > 0) {
            this.metrics.dropped += overflow;
          }
        } else {
          this.metrics.dropped += batch.length;
        }
        if (!this.stopped) {
          break;
        }
        break;
      }
    }

    while (this.deploymentQueue.length > 0) {
      const record = this.deploymentQueue.shift()!;
      this.metrics.queueDepth = this.queueDepth;
      const outcome = await this.postWithRetry('/api/v1/infrastructure/deployments', record);
      if (outcome === 'delivered') {
        this.metrics.delivered += 1;
        this.lastError = null;
      } else if (outcome === 'permanent_failure') {
        this.metrics.dropped += 1;
      } else {
        if (this.deploymentQueue.length < this.maxDeploymentQueueSize) {
          this.deploymentQueue.unshift(record);
        } else {
          this.metrics.dropped += 1;
        }
        break;
      }
    }
  }

  private async postWithRetry(
    path: string,
    payload: InfraEventBatch | DeploymentRecord,
  ): Promise<'delivered' | 'permanent_failure' | 'retry_exhausted'> {
    const url = `${this.apiBaseUrl}${path}`;
    const serialized = JSON.stringify(payload);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: this.buildHeaders(),
          body: serialized,
        });

        if (response.ok) {
          return 'delivered';
        }

        if (isPermanentStatus(response.status)) {
          this.metrics.deliveryErrors += 1;
          this.recordError(`Permanent failure HTTP ${response.status} on ${path}`);
          this.onLog('error', 'Permanent delivery failure, dropping payload', {
            path,
            status: response.status,
          });
          return 'permanent_failure';
        }

        if (isRetryableStatus(response.status)) {
          this.metrics.deliveryErrors += 1;
          this.recordError(`Transient failure HTTP ${response.status} on ${path}`);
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
        this.recordError(`Unexpected HTTP ${response.status} on ${path}`);
        return 'permanent_failure';
      } catch (err) {
        this.metrics.deliveryErrors += 1;
        const msg = err instanceof Error ? err.message : String(err);
        this.recordError(`Network error on ${path}: ${msg}`);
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

  private buildHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-source-key': this.sourceKey,
    };
  }

  private aggregateQueuedEvent(eventKey: string, observedTime: string, count: number): void {
    const queued = this.eventQueue.find((item) => item.event_key === eventKey);
    if (!queued) {
      return;
    }
    if (Date.parse(observedTime) > Date.parse(queued.observed_time)) {
      queued.observed_time = observedTime;
    }
    const attrs = queued.attributes ?? {};
    if ('collector_occurrences' in attrs || Object.keys(attrs).length < 32) {
      attrs.collector_occurrences = count;
      queued.attributes = attrs;
    }
  }

  private pruneDedup(nowMs: number): void {
    if (this.dedupWindowMs <= 0) {
      this.dedupMap.clear();
      return;
    }
    for (const [key, entry] of this.dedupMap) {
      if (nowMs - entry.firstSeenMs >= this.dedupWindowMs) {
        this.dedupMap.delete(key);
      }
    }
  }

  private recordError(rawMessage: string): void {
    this.lastError = truncate(redactText(rawMessage), 256);
  }
}
