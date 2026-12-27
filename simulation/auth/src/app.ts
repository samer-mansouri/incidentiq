import { createHash, randomBytes } from 'node:crypto';
import type http from 'node:http';
import {
  checkDbReady,
  createServiceServer,
  generateSpanId,
  HttpError,
  readJsonBody,
  sendJson,
  withClientSpan,
  type Logger,
  type SimDb,
  type SpanRecorder,
  type TraceContext
} from '@incidentiq/sim-shared';
import { createRespSessionCache, type SessionCacheClient } from './redis-cache.js';

export interface DemoUserRow {
  id: string;
  email: string;
  display_name: string;
}

interface SessionUserRow extends DemoUserRow {
  expires_at: string | Date;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function extractBearerToken(headers: http.IncomingHttpHeaders): string | null {
  const auth = headers['authorization'];
  const rawAuth = Array.isArray(auth) ? auth[0] : auth;
  if (rawAuth && rawAuth.toLowerCase().startsWith('bearer ')) {
    return rawAuth.slice(7).trim() || null;
  }
  const sessionHeader = headers['x-session-token'];
  const rawSession = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
  return rawSession?.trim() || null;
}

export type AuthFaultMode = 'none' | 'cache_unavailable';

export interface AuthFaultState {
  mode: AuthFaultMode;
  statusCode: number;
  fallbackLatencyMs: number;
  failRequests: boolean;
  expiresAtMs: number | null;
}

const DEFAULT_AUTH_FAULT: AuthFaultState = {
  mode: 'none',
  statusCode: 503,
  fallbackLatencyMs: 0,
  failRequests: false,
  expiresAtMs: null
};

interface CachedSessionEntry {
  user: DemoUserRow;
  expiresAtIso: string;
  expiresAtMs: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return 'CACHE_ERROR';
}

export function createAuthServer(options: {
  db: SimDb;
  logger: Logger;
  cache?: SessionCacheClient;
  sessionCacheUrl?: string;
  spanRecorder?: SpanRecorder;
}): http.Server {
  const { db, logger, spanRecorder } = options;
  const redisCache =
    options.cache ??
    (options.sessionCacheUrl ? createRespSessionCache(options.sessionCacheUrl, 500) : undefined);

  let faultState: AuthFaultState = { ...DEFAULT_AUTH_FAULT };
  const memoryCache = new Map<string, CachedSessionEntry>();

  function getActiveFault(): AuthFaultState {
    if (
      faultState.mode !== 'none' &&
      faultState.expiresAtMs !== null &&
      Date.now() > faultState.expiresAtMs
    ) {
      faultState = { ...DEFAULT_AUTH_FAULT };
    }
    return faultState;
  }

  function formatFaultResponse(state: AuthFaultState) {
    return {
      active: state.mode !== 'none',
      mode: state.mode,
      status_code: state.statusCode,
      fallback_latency_ms: state.fallbackLatencyMs,
      fail_requests: state.failRequests,
      cache_backend: redisCache ? 'redis' : 'memory',
      expires_at: state.expiresAtMs ? new Date(state.expiresAtMs).toISOString() : null
    };
  }

  function setMemoryCacheEntry(tokenHash: string, entry: CachedSessionEntry): void {
    if (memoryCache.size >= 1000) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey !== undefined) {
        memoryCache.delete(oldestKey);
      }
    }
    memoryCache.set(tokenHash, entry);
  }

  async function cacheGet(
    tokenHash: string,
    traceCtx: TraceContext
  ): Promise<{ hit: CachedSessionEntry | null; unavailable: boolean; errorCode?: string }> {
    const cacheKey = `session:${tokenHash}`;
    if (redisCache) {
      try {
        const raw = await withClientSpan(
          {
            name: 'CACHE GET',
            peerService: 'session-cache',
            peerKind: 'cache',
            spanId: generateSpanId(),
            traceCtx,
            recorder: spanRecorder,
            attributes: { 'db.system': 'redis', 'db.operation': 'GET' }
          },
          () => redisCache.get(cacheKey)
        );
        if (!raw) return { hit: null, unavailable: false };
        const parsed = JSON.parse(raw) as CachedSessionEntry;
        if (parsed.expiresAtMs > Date.now()) {
          return { hit: parsed, unavailable: false };
        }
        return { hit: null, unavailable: false };
      } catch (err) {
        return { hit: null, unavailable: true, errorCode: extractErrorCode(err) };
      }
    }

    const hit = await withClientSpan(
      {
        name: 'CACHE GET',
        peerService: 'session-cache',
        peerKind: 'cache',
        spanId: generateSpanId(),
        traceCtx,
        recorder: spanRecorder,
        attributes: { 'db.system': 'redis', 'db.operation': 'GET' }
      },
      async () => {
        const cached = memoryCache.get(tokenHash);
        if (cached && cached.expiresAtMs > Date.now()) {
          return cached;
        }
        memoryCache.delete(tokenHash);
        return null;
      }
    );
    return { hit, unavailable: false };
  }

  async function cacheSet(
    tokenHash: string,
    entry: CachedSessionEntry,
    traceCtx: TraceContext
  ): Promise<void> {
    const ttlSeconds = Math.max(1, Math.floor((entry.expiresAtMs - Date.now()) / 1000));
    const cacheKey = `session:${tokenHash}`;
    const refused = getActiveFault().mode === 'cache_unavailable';
    if (redisCache || refused) {
      try {
        await withClientSpan(
          {
            name: 'CACHE SET',
            peerService: 'session-cache',
            peerKind: 'cache',
            spanId: generateSpanId(),
            traceCtx,
            recorder: spanRecorder,
            attributes: { 'db.system': 'redis', 'db.operation': 'SET' }
          },
          async () => {
            if (refused) throw Object.assign(new Error('Session cache connection refused'), { code: 'ECONNREFUSED' });
            await redisCache!.set(cacheKey, JSON.stringify(entry), ttlSeconds);
          }
        );
      } catch (err) {
        logger.warn('Session cache write failed', traceCtx, {
          cache_status: 'unavailable',
          dependency: 'session-cache',
          dependency_status: 'unavailable',
          error_code: extractErrorCode(err)
        });
      }
      return;
    }

    await withClientSpan(
      {
        name: 'CACHE SET',
        peerService: 'session-cache',
        peerKind: 'cache',
        spanId: generateSpanId(),
        traceCtx,
        recorder: spanRecorder,
        attributes: { 'db.system': 'redis', 'db.operation': 'SET' }
      },
      async () => {
        setMemoryCacheEntry(tokenHash, entry);
      }
    );
  }

  return createServiceServer({
    serviceName: 'sim-auth',
    logger,
    spanRecorder,
    readinessCheck: () => checkDbReady(db),
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'GET' && url.pathname === '/internal/fault') {
        sendJson(res, 200, formatFaultResponse(getActiveFault()), traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<{
          mode?: unknown;
          status_code?: unknown;
          fallback_latency_ms?: unknown;
          latency_ms?: unknown;
          fail_requests?: unknown;
          duration_seconds?: unknown;
        }>(req);

        const mode = body.mode;
        if (mode !== 'none' && mode !== 'cache_unavailable') {
          throw new HttpError(400, 'invalid_request', 'mode must be none or cache_unavailable');
        }

        const durationSeconds = clampInt(body.duration_seconds, 60, 1, 300);
        const statusCode = clampInt(body.status_code, 503, 500, 599);
        const rawLatency = body.fallback_latency_ms ?? body.latency_ms;
        const fallbackLatencyMs = clampInt(rawLatency, 400, 0, 10_000);
        const failRequests = body.fail_requests === true;

        faultState =
          mode === 'none'
            ? { ...DEFAULT_AUTH_FAULT }
            : {
                mode,
                statusCode,
                fallbackLatencyMs,
                failRequests,
                expiresAtMs: Date.now() + durationSeconds * 1000
              };

        if (faultState.mode === 'cache_unavailable') {
          memoryCache.clear();
        }

        logger.info('Auth service configuration updated', traceCtx, {
          active: faultState.mode !== 'none'
        });

        sendJson(res, 200, formatFaultResponse(faultState), traceCtx);
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        faultState = { ...DEFAULT_AUTH_FAULT };
        logger.info('Auth service configuration reset', traceCtx, { active: false });
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/auth/login') {
        const body = await readJsonBody<{ email?: unknown }>(req);
        if (typeof body.email !== 'string' || !body.email.includes('@')) {
          throw new HttpError(400, 'invalid_request', 'Valid email is required');
        }
        const email = body.email.trim().toLowerCase();

        const userRes = await db.query<DemoUserRow>(
          'SELECT id, email, display_name FROM simulation.demo_users WHERE email = $1',
          [email]
        );
        const user = userRes.rows[0];
        if (!user) {
          throw new HttpError(401, 'invalid_credentials', 'Demo user not found');
        }

        const token = randomBytes(32).toString('hex');
        const tokenHash = hashToken(token);
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

        await db.query(
          `INSERT INTO simulation.demo_sessions (demo_user_id, token_hash, expires_at)
           VALUES ($1, $2, $3)`,
          [user.id, tokenHash, expiresAt.toISOString()]
        );

        await cacheSet(
          tokenHash,
          {
            user,
            expiresAtIso: expiresAt.toISOString(),
            expiresAtMs: expiresAt.getTime()
          },
          traceCtx
        );

        logger.info('Demo session created', traceCtx, { user_id: user.id });
        sendJson(
          res,
          200,
          {
            token,
            user,
            expires_at: expiresAt.toISOString()
          },
          traceCtx
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/auth/verify') {
        const token = extractBearerToken(req.headers);
        if (!token) {
          throw new HttpError(401, 'unauthorized', 'Missing session token');
        }
        const tokenHash = hashToken(token);
        const activeFault = getActiveFault();

        if (activeFault.mode === 'cache_unavailable') {
          await withClientSpan(
            {
              name: 'CACHE GET',
              peerService: 'session-cache',
              peerKind: 'cache',
              spanId: generateSpanId(),
              traceCtx,
              recorder: spanRecorder,
              attributes: { 'db.system': 'redis', 'db.operation': 'GET' }
            },
            async () => {
              const err = Object.assign(new Error('Session cache connection refused'), {
                code: 'ECONNREFUSED'
              });
              throw err;
            }
          ).catch(() => {
            // Recorded as error span above; handle fallback below
          });

          logger.warn('Session cache connection refused; using fallback store', traceCtx, {
            cache_status: 'unavailable',
            dependency: 'session-cache',
            dependency_status: 'unavailable',
            error_code: 'ECONNREFUSED'
          });
          if (activeFault.fallbackLatencyMs > 0) {
            await sleep(activeFault.fallbackLatencyMs);
          }
          if (activeFault.failRequests) {
            throw new HttpError(
              activeFault.statusCode,
              'cache_unavailable',
              'Session cache connection refused'
            );
          }
        } else {
          const cached = await cacheGet(tokenHash, traceCtx);
          if (cached.unavailable) {
            logger.warn('Session cache connection refused; using fallback store', traceCtx, {
              cache_status: 'unavailable',
              dependency: 'session-cache',
              dependency_status: 'unavailable',
              error_code: cached.errorCode ?? 'ECONNREFUSED'
            });
          } else if (cached.hit) {
            sendJson(
              res,
              200,
              {
                valid: true,
                user: cached.hit.user,
                expires_at: cached.hit.expiresAtIso
              },
              traceCtx
            );
            return;
          }
        }

        const sessionRes = await db.query<SessionUserRow>(
          `SELECT s.expires_at, u.id, u.email, u.display_name
           FROM simulation.demo_sessions s
           JOIN simulation.demo_users u ON u.id = s.demo_user_id
           WHERE s.token_hash = $1 AND s.expires_at > now()`,
          [tokenHash]
        );
        const row = sessionRes.rows[0];
        if (!row) {
          throw new HttpError(401, 'unauthorized', 'Invalid or expired session');
        }

        const expiresAt =
          row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at);
        const user: DemoUserRow = {
          id: row.id,
          email: row.email,
          display_name: row.display_name
        };

        if (activeFault.mode === 'none') {
          await cacheSet(
            tokenHash,
            {
              user,
              expiresAtIso: expiresAt,
              expiresAtMs: new Date(expiresAt).getTime()
            },
            traceCtx
          );
        }

        sendJson(
          res,
          200,
          {
            valid: true,
            user,
            expires_at: expiresAt
          },
          traceCtx
        );
      }
    }
  });
}
