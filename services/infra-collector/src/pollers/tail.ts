import { closeSync, openSync, readSync, statSync } from 'node:fs';

export interface FileTailOptions {
  files: string[];
  pollIntervalMs?: number;
  onChunk: (filePath: string, text: string) => void;
  onError: (filePath: string, err: unknown) => void;
}

export class FileTailPoller {
  private readonly files: string[];
  private readonly pollIntervalMs: number;
  private readonly onChunk: (filePath: string, text: string) => void;
  private readonly onError: (filePath: string, err: unknown) => void;
  private readonly offsets = new Map<string, number>();
  private readonly remainders = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(options: FileTailOptions) {
    this.files = options.files.map((f) => f.trim()).filter(Boolean);
    this.pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? 5_000);
    this.onChunk = options.onChunk;
    this.onError = options.onError;
  }

  start(): void {
    if (this.timer || this.files.length === 0) {
      return;
    }
    for (const file of this.files) {
      try {
        this.offsets.set(file, statSync(file).size);
      } catch {
        this.offsets.set(file, 0);
      }
    }
    this.timer = setInterval(() => {
      this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pollOnce(): void {
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    try {
      for (const file of this.files) {
        try {
          const size = statSync(file).size;
          let offset = this.offsets.get(file) ?? 0;
          if (size < offset) {
            // File was truncated or rotated
            offset = 0;
            this.remainders.set(file, '');
          }
          if (size === offset) {
            continue;
          }
          const length = Math.min(size - offset, 512 * 1024);
          const buffer = Buffer.alloc(length);
          const fd = openSync(file, 'r');
          try {
            readSync(fd, buffer, 0, length, offset);
          } finally {
            closeSync(fd);
          }
          this.offsets.set(file, offset + length);
          const combined = (this.remainders.get(file) ?? '') + buffer.toString('utf8');
          const lastNewline = combined.lastIndexOf('\n');
          if (lastNewline < 0) {
            this.remainders.set(file, combined);
            continue;
          }
          this.remainders.set(file, combined.slice(lastNewline + 1));
          const complete = combined.slice(0, lastNewline);
          if (complete.length > 0) {
            this.onChunk(file, complete);
          }
        } catch (err) {
          this.onError(file, err);
        }
      }
    } finally {
      this.inFlight = false;
    }
  }
}
