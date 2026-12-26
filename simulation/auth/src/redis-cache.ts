import net from 'node:net';

export interface SessionCacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  close(): void;
}

export class CacheClientError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface ParsedRedisUrl {
  host: string;
  port: number;
  password?: string;
  db?: number;
}

export function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  const normalized = rawUrl.includes('://') ? rawUrl : `redis://${rawUrl}`;
  const url = new URL(normalized);
  const host = url.hostname || '127.0.0.1';
  const port = url.port ? Number(url.port) : 6379;
  const password = url.password ? decodeURIComponent(url.password) : undefined;
  const dbPath = url.pathname.replace(/^\//, '');
  const db = dbPath && /^\d+$/.test(dbPath) ? Number(dbPath) : undefined;
  return { host, port, password, db };
}

function encodeRespCommand(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'));
    parts.push(buf);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

interface ParseResult {
  value: string | number | null;
  bytesConsumed: number;
}

function tryParseResp(buf: Buffer): ParseResult | null {
  if (buf.length < 3) return null;
  const prefix = String.fromCharCode(buf[0]!);
  const crlf = buf.indexOf('\r\n');
  if (crlf === -1) return null;
  const line = buf.subarray(1, crlf).toString('utf8');

  if (prefix === '+') {
    return { value: line, bytesConsumed: crlf + 2 };
  }
  if (prefix === ':') {
    return { value: Number(line), bytesConsumed: crlf + 2 };
  }
  if (prefix === '-') {
    throw new CacheClientError('CACHE_PROTOCOL_ERROR', line || 'Redis command error');
  }
  if (prefix === '$') {
    const len = Number(line);
    if (len === -1) {
      return { value: null, bytesConsumed: crlf + 2 };
    }
    const start = crlf + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.subarray(start, end).toString('utf8'), bytesConsumed: end + 2 };
  }
  throw new CacheClientError('CACHE_PROTOCOL_ERROR', `Unsupported RESP prefix: ${prefix}`);
}

export function createRespSessionCache(
  redisUrl: string,
  timeoutMs = 500
): SessionCacheClient {
  const config = parseRedisUrl(redisUrl);

  async function sendCommands(commands: string[][]): Promise<Array<string | number | null>> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new net.Socket();
      let buffer = Buffer.alloc(0);
      const results: Array<string | number | null> = [];

      const fail = (code: string, message: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new CacheClientError(code, message));
      };

      socket.setTimeout(timeoutMs);

      socket.on('timeout', () => {
        fail('ETIMEDOUT', `Session cache timed out after ${timeoutMs}ms`);
      });

      socket.on('error', (err: NodeJS.ErrnoException) => {
        fail(err.code ?? 'ECONNREFUSED', err.message || 'Session cache connection failed');
      });

      socket.on('close', () => {
        if (!settled) {
          fail('ECONNRESET', 'Session cache connection closed unexpectedly');
        }
      });

      socket.on('connect', () => {
        const payload = Buffer.concat(commands.map(encodeRespCommand));
        socket.write(payload);
      });

      socket.on('data', (chunk: Buffer) => {
        if (settled) return;
        buffer = Buffer.concat([buffer, chunk]);
        try {
          while (results.length < commands.length) {
            const parsed = tryParseResp(buffer);
            if (!parsed) return;
            results.push(parsed.value);
            buffer = buffer.subarray(parsed.bytesConsumed);
          }
          settled = true;
          socket.end();
          resolve(results);
        } catch (err) {
          if (err instanceof CacheClientError) {
            fail(err.code, err.message);
          } else {
            fail('CACHE_PROTOCOL_ERROR', err instanceof Error ? err.message : String(err));
          }
        }
      });

      socket.connect(config.port, config.host);
    });
  }

  async function exec(command: string[]): Promise<string | number | null> {
    const pipeline: string[][] = [];
    if (config.password) {
      pipeline.push(['AUTH', config.password]);
    }
    if (config.db !== undefined && config.db > 0) {
      pipeline.push(['SELECT', String(config.db)]);
    }
    pipeline.push(command);
    const results = await sendCommands(pipeline);
    return results[results.length - 1] ?? null;
  }

  return {
    async get(key: string): Promise<string | null> {
      const res = await exec(['GET', key]);
      return typeof res === 'string' ? res : null;
    },
    async set(key: string, value: string, ttlSeconds: number): Promise<void> {
      const ttl = Math.max(1, Math.trunc(ttlSeconds));
      await exec(['SET', key, value, 'EX', String(ttl)]);
    },
    async del(key: string): Promise<void> {
      await exec(['DEL', key]);
    },
    close() {
      // Short-lived per-command sockets; nothing persistent to close
    }
  };
}
