import { normalizeDockerEvent, normalizeDockerStats } from '../adapters/docker.js';
import { isRecord } from '../redact.js';
import type { AdapterContext, InfraEvent } from '../types.js';

export interface DockerPollerOptions {
  apiUrl: string;
  ctx: AdapterContext;
  pollIntervalMs?: number;
  onEvents: (events: InfraEvent[]) => void;
  onError: (err: unknown) => void;
}

export class DockerPoller {
  private readonly baseUrl: string;
  private readonly ctx: AdapterContext;
  private readonly pollIntervalMs: number;
  private readonly onEvents: (events: InfraEvent[]) => void;
  private readonly onError: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private lastSinceSec: number;
  private running = false;

  constructor(options: DockerPollerOptions) {
    this.baseUrl = options.apiUrl.replace(/\/+$/, '');
    this.ctx = options.ctx;
    this.pollIntervalMs = Math.max(5_000, options.pollIntervalMs ?? 15_000);
    this.onEvents = options.onEvents;
    this.onError = options.onError;
    this.lastSinceSec = Math.floor(Date.now() / 1000);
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
    if (!this.running) {
      return;
    }
    try {
      await this.pollEvents();
      await this.pollStats();
    } catch (err) {
      this.onError(err);
    }
  }

  // Only read-only GET endpoints: /events, /containers/json, /containers/{id}/json, /containers/{id}/stats
  private async pollEvents(): Promise<void> {
    const untilSec = Math.floor(Date.now() / 1000);
    const sinceSec = this.lastSinceSec;
    this.lastSinceSec = untilSec;
    const url = `${this.baseUrl}/events?since=${sinceSec}&until=${untilSec}`;
    const res = await fetch(url, { method: 'GET' });
    if (!res.ok) {
      throw new Error(`Docker GET /events returned ${res.status}`);
    }
    const text = await res.text();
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
    const listRes = await fetch(`${this.baseUrl}/containers/json`, { method: 'GET' });
    if (!listRes.ok) {
      throw new Error(`Docker GET /containers/json returned ${listRes.status}`);
    }
    const containers: unknown = await listRes.json();
    if (!Array.isArray(containers)) {
      return;
    }
    const collected: InfraEvent[] = [];
    for (const entry of containers) {
      if (!isRecord(entry) || typeof entry.Id !== 'string') {
        continue;
      }
      const id = encodeURIComponent(entry.Id);
      const inspectRes = await fetch(`${this.baseUrl}/containers/${id}/json`, { method: 'GET' });
      if (!inspectRes.ok) {
        continue;
      }
      const inspect: unknown = await inspectRes.json();
      const labels =
        isRecord(inspect) && isRecord(inspect.Config) && isRecord(inspect.Config.Labels)
          ? inspect.Config.Labels
          : isRecord(entry.Labels)
            ? entry.Labels
            : {};
      const name =
        isRecord(inspect) && typeof inspect.Name === 'string'
          ? inspect.Name
          : Array.isArray(entry.Names) && typeof entry.Names[0] === 'string'
            ? entry.Names[0]
            : undefined;

      const statsRes = await fetch(`${this.baseUrl}/containers/${id}/stats?stream=false`, {
        method: 'GET',
      });
      if (!statsRes.ok) {
        continue;
      }
      const stats: unknown = await statsRes.json();
      collected.push(...normalizeDockerStats(stats, this.ctx, { name, labels }));
    }
    if (collected.length > 0) {
      this.onEvents(collected);
    }
  }
}
