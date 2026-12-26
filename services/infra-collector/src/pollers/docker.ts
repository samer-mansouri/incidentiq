import { normalizeDockerEvent, normalizeDockerStats } from '../adapters/docker.js';
import { isRecord } from '../redact.js';
import type { AdapterContext, InfraEvent } from '../types.js';

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const STATS_FETCH_TIMEOUT_MS = 15_000;
const MAX_STATS_CONCURRENCY = 5;

export interface DockerPollerOptions {
  apiUrl: string;
  ctx: AdapterContext;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  nowSec?: () => number;
  onEvents: (events: InfraEvent[]) => void;
  onError: (err: unknown) => void;
}

function buildLabelFiltersParam(filter: Record<string, string>): string {
  const entries = Object.entries(filter).map(([k, v]) => `${k}=${v}`);
  return encodeURIComponent(JSON.stringify({ label: entries }));
}

export class DockerPoller {
  private readonly baseUrl: string;
  private readonly ctx: AdapterContext;
  private readonly labelFilterParam: string;
  private readonly pollIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowSec: () => number;
  private readonly onEvents: (events: InfraEvent[]) => void;
  private readonly onError: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private lastSinceSec: number;
  private running = false;
  private inFlight = false;
  private lastCpu = new Map<string, { read: unknown; cpu: unknown; throttled: boolean }>();

  constructor(options: DockerPollerOptions) {
    const labelFilter = options.ctx.labelFilter;
    if (!labelFilter || Object.keys(labelFilter).length === 0) {
      throw new Error('COLLECTOR_LABEL_FILTER must be set before starting DockerPoller');
    }
    this.baseUrl = options.apiUrl.replace(/\/+$/, '');
    this.ctx = options.ctx;
    this.labelFilterParam = buildLabelFiltersParam(labelFilter);
    this.pollIntervalMs = Math.max(5_000, options.pollIntervalMs ?? 15_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.onEvents = options.onEvents;
    this.onError = options.onError;
    this.lastSinceSec = this.nowSec();
  }

  get currentSinceSec(): number {
    return this.lastSinceSec;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.running = true;
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<void> {
    if (!this.running && this.timer !== null) {
      return;
    }
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    try {
      await this.pollEvents();
    } catch (err) {
      this.onError(err);
    }
    try {
      await this.pollStats();
    } catch (err) {
      this.onError(err);
    } finally {
      this.inFlight = false;
    }
  }

  // Only read-only GET endpoints: /events, /containers/json, /containers/{id}/stats
  // Never calls /containers/{id}/json because it exposes container environment variables.
  private async pollEvents(): Promise<void> {
    const untilSec = this.nowSec();
    const sinceSec = this.lastSinceSec;
    const url = `${this.baseUrl}/events?since=${sinceSec}&until=${untilSec}&filters=${this.labelFilterParam}`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Docker GET /events returned ${res.status}`);
    }
    const text = await res.text();
    // Advance cursor only after the response has been read successfully.
    this.lastSinceSec = untilSec;
    const collected: InfraEvent[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        collected.push(...normalizeDockerEvent(parsed, this.ctx));
      } catch {
        // Ignore malformed event line
      }
    }
    if (collected.length > 0) {
      this.onEvents(collected);
    }
  }

  private async pollStats(): Promise<void> {
    const listUrl = `${this.baseUrl}/containers/json?filters=${this.labelFilterParam}`;
    const listRes = await this.fetchImpl(listUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!listRes.ok) {
      throw new Error(`Docker GET /containers/json returned ${listRes.status}`);
    }
    const containers: unknown = await listRes.json();
    if (!Array.isArray(containers)) {
      return;
    }

    const targets: Array<{ id: string; name?: string; labels: Record<string, unknown> }> = [];
    for (const entry of containers) {
      if (!isRecord(entry) || typeof entry.Id !== 'string') {
        continue;
      }
      const labels = isRecord(entry.Labels) ? entry.Labels : {};
      const name =
        Array.isArray(entry.Names) && typeof entry.Names[0] === 'string'
          ? entry.Names[0]
          : undefined;
      targets.push({ id: entry.Id, name, labels });
    }

    const present = new Set(targets.map((t) => t.id));
    for (const id of this.lastCpu.keys()) {
      if (!present.has(id)) {
        this.lastCpu.delete(id);
      }
    }

    const collected: InfraEvent[] = [];
    let nextIndex = 0;
    const workerCount = Math.min(MAX_STATS_CONCURRENCY, targets.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < targets.length) {
        const idx = nextIndex;
        nextIndex += 1;
        const target = targets[idx]!;
        try {
          const id = encodeURIComponent(target.id);
          const statsRes = await this.fetchImpl(
            `${this.baseUrl}/containers/${id}/stats?stream=false`,
            {
              method: 'GET',
              signal: AbortSignal.timeout(STATS_FETCH_TIMEOUT_MS),
            },
          );
          if (!statsRes.ok) {
            this.onError(new Error(`Docker GET /containers/${target.id}/stats returned ${statsRes.status}`));
            continue;
          }
          const stats: unknown = await statsRes.json();
          if (!isRecord(stats)) {
            continue;
          }
          const previous = this.lastCpu.get(target.id);
          const events = normalizeDockerStats(
            { ...stats, preread: previous?.read, precpu_stats: previous?.cpu },
            this.ctx,
            { name: target.name, labels: target.labels },
          );
          const throttled = events.some((e) => e.operation === 'cpu_throttled');
          this.lastCpu.set(target.id, { read: stats.read, cpu: stats.cpu_stats, throttled });
          // One busy interval is a burst, for example a start. Two in a row are reported.
          collected.push(...events.filter((e) => e.operation !== 'cpu_throttled' || previous?.throttled));
        } catch (err) {
          this.onError(err);
        }
      }
    });

    await Promise.all(workers);
    if (collected.length > 0) {
      this.onEvents(collected);
    }
  }
}
