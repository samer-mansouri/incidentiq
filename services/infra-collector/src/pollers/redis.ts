import { connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { URL } from 'node:url';
import { normalizeRedisInfo } from '../adapters/redis.js';
import type { AdapterContext, InfraEvent } from '../types.js';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface RedisPollerOptions {
  monitorUrl: string;
  ctx: AdapterContext;
  pollIntervalMs?: number;
  connectTimeoutMs?: number;
  readTimeoutMs?: number;
  onEvents: (events: InfraEvent[]) => void;
  onError: (err: unknown) => void;
}

function encodeRespCommand(args: string[]): string {
  const parts = [`*${args.length}\r\n`];
  for (const arg of args) {
    const byteLen = Buffer.byteLength(arg, 'utf8');
    parts.push(`$${byteLen}\r\n${arg}\r\n`);
  }
  return parts.join('');
}

function readRespBulk(socket: Socket, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Redis RESP read timeout'));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n');
      if (headerEnd < 0) {
        return;
      }
      const prefix = buffer.subarray(0, 1).toString('utf8');
      const header = buffer.subarray(1, headerEnd).toString('utf8');
      if (prefix === '+' || prefix === '-') {
        cleanup();
        if (prefix === '-') {
          reject(new Error(`Redis error: ${header}`));
        } else {
          resolve(header);
        }
        return;
      }
      if (prefix === '$') {
        const len = Number(header);
        if (!Number.isFinite(len) || len < 0) {
          cleanup();
          resolve('');
          return;
        }
        const totalNeeded = headerEnd + 2 + len + 2;
        if (buffer.length >= totalNeeded) {
          cleanup();
          resolve(buffer.subarray(headerEnd + 2, headerEnd + 2 + len).toString('utf8'));
        }
      }
    };

    socket.on('data', onData);
    socket.on('error', onError);
  });
}

export async function fetchRedisInfo(
  monitorUrl: string,
  connectTimeoutMs = DEFAULT_TIMEOUT_MS,
  readTimeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  const parsed = new URL(monitorUrl);
  const useTls = parsed.protocol === 'rediss:';
  const port = Number(parsed.port || (useTls ? 6380 : 6379));
  const host = parsed.hostname || '127.0.0.1';
  const password = parsed.password ? decodeURIComponent(parsed.password) : '';
  const username = parsed.username ? decodeURIComponent(parsed.username) : '';

  const socket = useTls
    ? tlsConnect({ host, port, servername: host })
    : tcpConnect({ host, port });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error(`Redis connect timeout after ${connectTimeoutMs}ms`));
    }, connectTimeoutMs);

    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      socket.destroy();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off(useTls ? 'secureConnect' : 'connect', onConnect);
      socket.off('error', onError);
    };

    socket.once(useTls ? 'secureConnect' : 'connect', onConnect);
    socket.once('error', onError);
  });

  try {
    if (password) {
      const authArgs = username ? ['AUTH', username, password] : ['AUTH', password];
      socket.write(encodeRespCommand(authArgs));
      await readRespBulk(socket, readTimeoutMs);
    }
    socket.write(encodeRespCommand(['INFO']));
    return await readRespBulk(socket, readTimeoutMs);
  } finally {
    socket.end();
    socket.destroy();
  }
}

export class RedisPoller {
  private readonly monitorUrl: string;
  private readonly ctx: AdapterContext;
  private readonly pollIntervalMs: number;
  private readonly connectTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly onEvents: (events: InfraEvent[]) => void;
  private readonly onError: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(options: RedisPollerOptions) {
    this.monitorUrl = options.monitorUrl;
    this.ctx = options.ctx;
    this.pollIntervalMs = Math.max(5_000, options.pollIntervalMs ?? 30_000);
    this.connectTimeoutMs = Math.max(100, options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.readTimeoutMs = Math.max(100, options.readTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.onEvents = options.onEvents;
    this.onError = options.onError;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    try {
      const info = await fetchRedisInfo(this.monitorUrl, this.connectTimeoutMs, this.readTimeoutMs);
      const events = normalizeRedisInfo(info, this.ctx);
      if (events.length > 0) {
        this.onEvents(events);
      }
    } catch (err) {
      this.onError(err);
    } finally {
      this.inFlight = false;
    }
  }
}
