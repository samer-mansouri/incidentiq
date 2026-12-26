/**
 * Telemetry export must never slow the service down. Every attempt to an unknown host occupies one of
 * the few threads that Node uses for name lookups, even after the request itself is aborted. So each
 * collector gets one request at a time, and a pause after a failure.
 */
const FIRST_PAUSE_MS = 15_000;
const MAX_PAUSE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 2_000;

interface Collector {
  busy: boolean;
  pauseMs: number;
  pausedUntil: number;
  waiting: Array<() => void>;
}

const collectors = new Map<string, Collector>();

function collectorOf(url: string): Collector {
  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {
    // An invalid address fails in fetch and is paused like any other failure.
  }
  let found = collectors.get(origin);
  if (!found) {
    found = { busy: false, pauseMs: 0, pausedUntil: 0, waiting: [] };
    collectors.set(origin, found);
  }
  return found;
}

/** Milliseconds until the collector may be tried again; 0 when it may be tried now. */
export function exportPauseMs(url: string): number {
  return Math.max(0, collectorOf(url).pausedUntil - Date.now());
}

/** Sends one payload. Returns false when it was dropped because the collector is failing. */
export async function postTelemetry(url: string, payload: unknown): Promise<boolean> {
  const collector = collectorOf(url);
  while (collector.busy) {
    await new Promise<void>((resolve) => collector.waiting.push(resolve));
  }
  if (exportPauseMs(url) > 0) {
    collector.waiting.shift()?.();
    return false;
  }
  collector.busy = true;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    await response.arrayBuffer();
    collector.pauseMs = 0;
    return response.ok;
  } catch {
    collector.pauseMs = Math.min(MAX_PAUSE_MS, collector.pauseMs * 2 || FIRST_PAUSE_MS);
    collector.pausedUntil = Date.now() + collector.pauseMs;
    return false;
  } finally {
    collector.busy = false;
    collector.waiting.shift()?.();
  }
}

/** Collects items and sends them together, keeping the newest when the collector is away. */
export class TelemetryBuffer<T> {
  private items: T[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> | null = null;

  constructor(
    private readonly url: string,
    private readonly build: (items: T[]) => unknown,
    private readonly limits = { batch: 200, buffer: 2000, delayMs: 200 }
  ) {}

  add(item: T): void {
    if (this.items.length >= this.limits.buffer) this.items.shift();
    this.items.push(item);
    this.schedule();
  }

  async flush(): Promise<void> {
    if (this.sending) await this.sending;
    this.sending = this.send();
    await this.sending;
    this.sending = null;
  }

  private schedule(): void {
    if (this.timer) return;
    const delay = Math.max(this.limits.delayMs, exportPauseMs(this.url));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().then(() => {
        if (this.items.length > 0) this.schedule();
      });
    }, delay);
    this.timer.unref();
  }

  private async send(): Promise<void> {
    while (this.items.length > 0 && exportPauseMs(this.url) === 0) {
      await postTelemetry(this.url, this.build(this.items.splice(0, this.limits.batch)));
    }
  }
}
